/* ===========================================================
 * V10.35.39 资源库视频取链 / 别名检索测试
 * 运行: node tests/test_v103539_library_play.js   (仓库根目录)
 *
 * 背景(现场反馈): "部分车辆信息视频在 COS 端可以播放, 但资源库端无法播放或查询不到"。
 * 根因一: 资源库 `_assetUrl` 只认 media-library/ 前缀, 而资源库视频行大多来自
 *   车型实时引用 vehicle_videos/<车型>/tcgv_x.mp4 → 返回相对路径 → App 内
 *   解析成 file:///android_asset/... → 必然加载失败; 详情页走 _cosKeyFor, 所以能播。
 * 根因二: 资源库搜索 hay 只有 vehicleText/path/kindLabel, 哈希文件名搜不到原名。
 *
 * 覆盖:
 *  1) _cosKeyFor 对 vehicle_videos 路径命中官方映射 → media-library/baseline/<hash>
 *  2) _assetUrl 对 vehicle_videos 路径返回 COS 公有读直链(不再返回相对路径)
 *  3) _assetUrl 对 media-library/ 路径保持原样映射
 *  4) _libVideoCands 首源为 COS 键直链, 且包含官方多源 + 历史中文名兜底
 *  5) _libVideoCands 去重(同一 URL 只出现一次)
 *  6) _aliasTextOf 用 MEDIA_DIRECT_ASSETS 反查出可读原名
 *  7) filterAssets 能用原名命中哈希视频行(查询不到回归)
 *  8) 无法映射的路径 _assetUrl 仍原样返回(不伪造 URL)
 *
 * 零第三方依赖: node:vm 抽取真实源码函数, mock TCG_COS 与映射表。
 * =========================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'js/13-media-library.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? '  -> ' + extra : '')); }
}

function extractFn(code, name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\(');
  const m = re.exec(code);
  if (!m) throw new Error('function not found: ' + name);
  const open = code.indexOf('{', m.index);
  let d = 0, j = open;
  for (; j < code.length; j++) {
    const c = code[j];
    if (c === '{') d++;
    else if (c === '}') { d--; if (d === 0) { j++; break; } }
  }
  return code.slice(m.index, j);
}

/* 与源码同序抽取(保证函数互相可见) */
const fns = [
  'filterAssets',
  '_isBareVideoAsset',
  '_cosManaged',
  '_cosKeyFor',
  '_assetUrl',
  '_libVideoCands',
  '_hashAliasIndexBuild',
  '_flattenNameReadable',
  '_aliasTextOf'
];

const SRC_MEDIA = fs.readFileSync(path.join(ROOT, 'js/06-media.js'), 'utf8');

const sandbox = {
  console: console,
  setTimeout: setTimeout,
  MEDIA_DIRECT_ASSETS: {
    '上汽名爵_ZS_HS_EHS_PHEV_.mp4': 'tcgv_104bb1ef84.mp4',
    '长安深蓝S7_S5_S05.mp4': 'tcgv_34bd98ed.mp4',
    '吉利_银河_E2(EX2).mp4': 'tcgv_7c2c1a90bb.mp4',
    '零跑Leapmotor_C10.mp4': 'tcgv_e6e7f70cf0.mp4'
  },
  _VIDEO_EXT_RE: /\.(mp4|mov|m4v|webm)$/i,
  _COS_SOURCES: ['cos'],
  /* 桶内真实存在的键(测试 3 条正常 + 1 条中文历史对象) */
  __bucket: {
    'media-library/baseline/tcgv_104bb1ef84.mp4': true,
    'media-library/baseline/tcgv_34bd98ed.mp4': true,
    'media-library/baseline/tcgv_7c2c1a90bb.mp4': true,
    'media-library/baseline/吉利-银河-E2(EX2).mp4': true,
    'vehicle_images/v66/a.jpg': true
  }
};
sandbox.window = sandbox;
sandbox.TCG_COS = {
  publicUrl: function (key) {
    return 'https://cdn.example.com/' + String(key).split('/').map(encodeURIComponent).join('/');
  }
};
/* 登记表: 默认没有登记行 */
sandbox.registryRow = function () { return null; };
/* 官方资产多源: 返回 COS + Release 两个源 */
sandbox.mediaDirectUrls = function (name) {
  const n = String(name || '');
  if (!/^tcgv_[0-9a-z]+(_\d+)?\.mp4$/i.test(n)) return [];
  return [
    { sourceId: 'release', label: 'Release', url: 'https://release.example.com/media-videos/' + n },
    { sourceId: 'cos', label: 'COS', url: 'https://cos.example.com/media-library/baseline/' + n }
  ];
};
sandbox.mediaDirectUrlsAlias = function (name) {
  /* 故意返回与 mediaDirectUrls 相同的 URL 用于验证去重 */
  if (name === 'tcgv_34bd98ed.mp4') {
    return [{ sourceId: 'release', label: 'Release', url: 'https://release.example.com/media-videos/' + name }];
  }
  return [];
};
sandbox._normMediaKey = function (s) { return String(s || '').toLowerCase(); };
sandbox._mediaAliasByPrefix = function () { return null; };
/* 历史中文原名对象兜底(COS 遗留) */
sandbox._cosLegacyVideoCands = function (name, p) {
  if (name === '吉利-银河-E2(EX2).mp4') {
    return [{ sourceId: 'cos-legacy', label: 'COS历史原名', url: 'https://legacy.example.com/media-library/baseline/' + encodeURIComponent(name) }];
  }
  return [];
};

const ctx = vm.createContext(sandbox);
vm.runInContext('var _hashAliasIndex = null;', ctx);
fns.forEach(function (n) {
  vm.runInContext(extractFn(SRC, n), ctx, { filename: '13-media-library.js#' + n });
});

const S = sandbox;

console.log('\n[1] _cosKeyFor: vehicle_videos 路径 → 官方哈希键');
{
  const key = S._cosKeyFor('vehicle_videos/上汽名爵_ZS_HS_EHS_PHEV_/上汽名爵_ZS_HS_EHS_PHEV_.mp4');
  check('命中 MEDIA_DIRECT_ASSETS', key === 'media-library/baseline/tcgv_104bb1ef84.mp4', key);
  const key2 = S._cosKeyFor('vehicle_videos/长安深蓝S7_S5_S05/长安深蓝S7_S5_S05.mp4');
  check('第二台车同样命中', key2 === 'media-library/baseline/tcgv_34bd98ed.mp4', key2);
  const key3 = S._cosKeyFor('media-library/baseline/tcgv_34bd98ed.mp4');
  check('media-library/ 原样返回', key3 === 'media-library/baseline/tcgv_34bd98ed.mp4', key3);
}

console.log('\n[2] _assetUrl: 不再把 vehicle_videos 相对路径丢给播放器');
{
  const u = S._assetUrl('vehicle_videos/上汽名爵_ZS_HS_EHS_PHEV_/上汽名爵_ZS_HS_EHS_PHEV_.mp4');
  check('返回 https 直链', /^https:\/\//.test(u), u);
  check('指向 baseline 哈希键', u.indexOf('tcgv_104bb1ef84.mp4') >= 0, u);
  check('不再是相对路径', u.indexOf('vehicle_videos/') === -1, u);

  const u2 = S._assetUrl('media-library/baseline/tcgv_34bd98ed.mp4');
  check('media-library/ 路径继续可用', u2.indexOf('tcgv_34bd98ed.mp4') >= 0 && /^https:/.test(u2), u2);

  const u3 = S._assetUrl('vehicle_images/v66/a.jpg');
  check('照片路径仍按原键取直链', u3.indexOf('vehicle_images/v66/a.jpg') >= 0, u3);
}

console.log('\n[3] _assetUrl: 无法映射时不伪造 URL');
{
  const p = 'media-library/baseline/长安深蓝S05.mp4';
  const u = S._assetUrl(p);
  check('中文脏登记返回 COS 键直链(真实探测交给播放器/HEAD)', u.indexOf('tcgv') === -1 && u.indexOf('%E9%95%BF') >= 0, u);
  const weird = 'vehicle_images/v1/x.jpg';
  check('照片键保持原样', S._assetUrl(weird).indexOf('vehicle_images/v1/x.jpg') >= 0);
}

console.log('\n[4] _libVideoCands: 候选链顺序与兜底');
{
  const cands = S._libVideoCands('vehicle_videos/长安深蓝S7_S5_S05/长安深蓝S7_S5_S05.mp4');
  check('至少 2 个候选', cands.length >= 2, JSON.stringify(cands.map(c => c.sourceId)));
  check('首源是 COS 键直链', cands[0].url.indexOf('media-library/baseline/tcgv_34bd98ed.mp4') >= 0, cands[0] && cands[0].url);
  check('包含 Release 备源', cands.some(c => /release\.example\.com/.test(c.url)));
  const urls = cands.map(c => c.url);
  check('URL 去重', new Set(urls).size === urls.length, urls.join(' | '));

  const cands2 = S._libVideoCands('media-library/baseline/吉利-银河-E2(EX2).mp4');
  check('中文历史对象进候选链', cands2.some(c => c.sourceId === 'cos-legacy'), JSON.stringify(cands2.map(c => c.sourceId)));
}

console.log('\n[5] _aliasTextOf: 哈希 → 可读原名');
{
  check('反查命中', S._aliasTextOf('media-library/baseline/tcgv_104bb1ef84.mp4').indexOf('上汽名爵') >= 0,
    S._aliasTextOf('media-library/baseline/tcgv_104bb1ef84.mp4'));
  check('带 _2 版本号也能反查', S._aliasTextOf('media-library/baseline/tcgv_34bd98ed_2.mp4').indexOf('长安深蓝') >= 0,
    S._aliasTextOf('media-library/baseline/tcgv_34bd98ed_2.mp4'));
  check('未知哈希返回空串', S._aliasTextOf('media-library/baseline/tcgv_deadbeef00.mp4') === '');
}

console.log('\n[6] filterAssets: 按原名搜得到哈希视频行');
{
  const rows = [
    { path: 'media-library/baseline/tcgv_104bb1ef84.mp4', kind: 'video', kindLabel: '视频', vehicleText: '上汽名爵 ZS', status: 'ok' },
    { path: 'vehicle_images/v1/a.jpg', kind: 'photo', kindLabel: '照片', vehicleText: '别的车', status: 'ok' }
  ];
  const hitBefore = S.filterAssets(rows, 'all', '名爵 ZS').length;
  check('未带 aliasText 时只能靠车型命中(1 条)', hitBefore === 1, String(hitBefore));
  const withAlias = rows.map(function (r) {
    const t = S._aliasTextOf(r.path);
    return t ? Object.assign({}, r, { aliasText: t }) : r;
  });
  const hit = S.filterAssets(withAlias, 'all', '上汽名爵');
  check('别名可命中', hit.length === 1 && hit[0].path.indexOf('tcgv_104bb1ef84') >= 0, JSON.stringify(hit.map(h => h.path)));
  const hit2 = S.filterAssets(withAlias, 'video', '上汽名爵');
  check('视频筛选 + 别名同时生效', hit2.length === 1, String(hit2.length));
  const miss = S.filterAssets(withAlias, 'all', '不存在的车');
  check('无关查询仍为空', miss.length === 0, String(miss.length));
}

console.log('\n---------------------------------------------');
console.log('通过 ' + pass + ' / ' + (pass + fail));
if (fail) { console.log('失败 ' + fail); process.exit(1); }
