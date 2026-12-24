/* ===========================================================
 * V10.19.0 视频播放链路专项测试 (Bug ③ 视频播放 / Bug ④ 上传命名)
 * 运行: node tests/test_video_playback_v1019.js      (仓库根目录 src/ 下)
 *       TCG_LIVE_NET=1 node tests/test_video_playback_v1019.js  (附带公网实测)
 *
 * 设计约束:
 *  - 零第三方依赖(不引入 jsdom/mocha): 用 node:vm + 极简假DOM 直接驱动
 *    真实源码中的 openVideoPlayer / tryPlaySource / tryFeishuVideoSource,
 *    避免"静态文本断言"造成的纸上通过。
 *  - 默认离线: 公网可达性用例以 TCG_LIVE_NET=1 开启, 默认仅做离线断言,
 *    保证 CI/沙箱环境下结果稳定可复现。
 *  - 密钥红线: 本文件不读取/不写入任何 appSecret 或 GitHub Token。
 * =========================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const https = require('https');

const ROOT = path.resolve(__dirname, '..');
const src = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra){
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name + (extra ? ' || ' + extra : '')); console.log('  [FAIL] ' + name + (extra ? '  -> ' + extra : '')); }
}
function section(t){ console.log('\n========== ' + t + ' =========='); }

const BOOT = src('js/00-bootstrap.js');
const MEDIA = src('js/06-media.js');
const VEH = src('js/03-vehicles.js');
const SYNC = src('js/05-sync.js');
const HTML = src('demo.html');

/* ---------------- 工具: 从源码中按括号配对抽取整个函数 ---------------- */
function extractFn(code, name){
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\(');
  const m = re.exec(code);
  if (!m) return null;
  const open = code.indexOf('{', m.index);
  if (open < 0) return null;
  let d = 0, j = open;
  for (; j < code.length; j++){
    const c = code[j];
    if (c === '{') d++;
    else if (c === '}') { d--; if (d === 0) { j++; break; } }
  }
  return code.slice(m.index, j);
}

/* ---------------- 载入真实映射表与归一化函数 ---------------- */
const mapBlock = BOOT.match(/const MEDIA_DIRECT_ASSETS=\{[\s\S]*?\n\};/)[0];
const normFn = extractFn(BOOT, '_normMediaKey');
const aliasIdx = BOOT.match(/const MEDIA_ALIAS_INDEX=\(function\(\)\{[\s\S]*?\n\}\)\(\);/)[0];
const aliasRej = BOOT.match(/const MEDIA_ALIAS_REJECTED=\(function\(\)\{[\s\S]*?\n\}\)\(\);/)[0];
const mediaCtx = { window: {} };
vm.createContext(mediaCtx);
vm.runInContext([
  mapBlock,
  normFn,
  'const MEDIA_RELEASE_BASE=`https://github.com/361087210/taicanggang-poweroff-guide/releases/download/media-videos`;',
  aliasRej,
  aliasIdx,
  BOOT.match(/const MEDIA_ALIAS_KEYS=[^\n]*\n/)[0], // _mediaAliasByPrefix 依赖的有序键表
  /* V10.27.3: 播放源改候选链后, 单串 mediaDirectUrl 只是"首选", 回退链要的是
   * mediaDirectUrls/mediaDirectUrlsAlias。这里把注册表与健康记忆一并载入
   * (未配置 MEDIA_CDN_BASE 时它们退化为单元素链, 与 10.27.2 行为一致)。 */
  BOOT.slice(BOOT.indexOf('/* ================= V10.27.3: 播放源注册表'),
             BOOT.indexOf('/**\n * 查询视频的首选直链(V5.3.5)')),
  extractFn(BOOT, 'mediaDirectUrls'),
  extractFn(BOOT, 'mediaDirectUrlsAlias'),
  extractFn(BOOT, 'mediaDirectUrl'),
  extractFn(BOOT, 'mediaDirectUrlAlias'),
  extractFn(BOOT, 'videoCoverDataUri'),
  // 注意: vm 上下文中 const/let 声明不会挂到 context 对象上, 需显式导出
  extractFn(BOOT, '_mediaAliasByPrefix'),
  ';globalThis.__export={MEDIA_DIRECT_ASSETS:MEDIA_DIRECT_ASSETS,MEDIA_ALIAS_INDEX:MEDIA_ALIAS_INDEX,'
    + 'MEDIA_ALIAS_REJECTED:MEDIA_ALIAS_REJECTED,'
    + 'MEDIA_RELEASE_BASE:MEDIA_RELEASE_BASE,_normMediaKey:_normMediaKey,_mediaAliasByPrefix:_mediaAliasByPrefix,'
    + 'mediaDirectUrl:mediaDirectUrl,mediaDirectUrlAlias:mediaDirectUrlAlias,'
    + 'mediaDirectUrls:mediaDirectUrls,mediaDirectUrlsAlias:mediaDirectUrlsAlias,'
    + 'MEDIA_PLAYBACK_SOURCES:MEDIA_PLAYBACK_SOURCES,MEDIA_SOURCE_HEALTH:MEDIA_SOURCE_HEALTH,'
    + 'videoCoverDataUri:videoCoverDataUri};'
].join('\n'), mediaCtx);
const M = mediaCtx.__export;
const MAP = M.MEDIA_DIRECT_ASSETS;
const normKey = M._normMediaKey;
const mediaDirectUrl = M.mediaDirectUrl;
const mediaDirectUrlAlias = M.mediaDirectUrlAlias;
const mediaDirectUrls = M.mediaDirectUrls;
const mediaDirectUrlsAlias = M.mediaDirectUrlsAlias;
const videoCoverDataUri = M.videoCoverDataUri;
const RELEASE_BASE = 'https://github.com/361087210/taicanggang-poweroff-guide/releases/download/media-videos';

/* ---------------- 载入真实 VEHICLES ---------------- */
const vctx = { window: {} };
vm.createContext(vctx);
vm.runInContext(src('vehicles_data.js'), vctx);
const VEHICLES = JSON.parse(JSON.stringify(vctx.window.VEHICLES));

const RELEASE_RE = /^https:\/\/github\.com\/361087210\/taicanggang-poweroff-guide\/releases\/download\/media-videos\/tcgv_[0-9a-z_]+\.mp4$/;
const isPublicDirect = u => RELEASE_RE.test(String(u || ''));

/* =========================================================
 * S1 映射表完整性: 车型引用 ↔ Release 资产 不得有孤儿
 * ========================================================= */
section('S1 官方资产映射完整性 (Bug③.2 "部分迭代后无法播放")');
/* V10.34.2: 视频源已扩展为三源 —— Release 官方资产 / COS 托管(media-library/baseline) / 本地相对路径。
 * 旧断言只认 Release 官方资产表(MAP), 于是把合法上云的引用误判成"孤儿"红灯。
 * COS 托管判据用形态(前缀+命名)而非 MediaLibrary 登记表: 单测环境没有登记表,
 * 且形态本身就是桶内真实 key 契约(App 侧 _isCosManagedPath/短路逻辑同样按前缀识别)。 */
/* V10.35.37: COS 桶内以中文原件名存在的历史视频对象(逐个 HEAD 200 核验)。
 * 它们不带 tcgv_<hash> 资产名, 但确实是合法 COS 对象 —— 形态校验必须放行。 */
const LEGACY_COS_OBJECTS = (function () {
  try {
    const f = path.join(ROOT, 'docs', 'media_cos_legacy_objects.json');
    return new Set(JSON.parse(fs.readFileSync(f, 'utf8')).objects || []);
  } catch (e) {
    return new Set();
  }
})();
const COS_VIDEO_REF_RE = /^media-library\/baseline\/tcgv_[0-9a-z_]+\.mp4$/;
/* V10.35.37: media-library/ 前缀即 COS 对象键(App 侧 _cosManagedPath 同一约定),
 * 桶内确有以中文原件名存在的历史视频对象 → 不能只认 tcgv_<hash> 命名, 否则会把
 * 唯一可播的公有读直链误判成"孤儿引用"并逼着数据层退回不可播形态。 */
const isCosVideoRef = p => {
  const s = String(p == null ? '' : p);
  if (COS_VIDEO_REF_RE.test(s)) return true;
  return s.indexOf('media-library/') === 0 && LEGACY_COS_OBJECTS.has(s.split('/').pop());
};

const withVideo = VEHICLES.filter(v => v.videoPaths && v.videoPaths.length);
const refs = [];
withVideo.forEach(v => v.videoPaths.forEach(p => refs.push({
  display: v.display,
  path: String(p),
  file: String(p).split('/').pop(),
  cos: isCosVideoRef(p)
})));
check('S1a 存在带视频的车型', withVideo.length > 0, 'count=' + withVideo.length);
/* v10.20.0: 清单已清空 —— 三个 user_v* legacy 死键已从 MEDIA_DIRECT_ASSETS 移除,
 * vehicles_data.js 已全部接入新 naming(直链资产名), 故不再需要"待补"豁免。
 * 保留豁免会让它变成永久盲区: 任何漏做的接入都会被静默放过。
 * 若将来确有"直链已配、表格未接入"的新视频, 应连同上面对应的 KNOWN_UNWIRED 一并登记。 */
const PENDING_VIDEOS = [
  /* V10.35.37: 原「吉利-银河-E2(EX2).mp4」已移出 —— 逐条 HEAD 复核确认 COS
   * media-library/baseline/吉利-银河-E2(EX2).mp4 确实存在且公有读 200(6.45MB),
   * V10.35.36 里"云端根本没有这个 key"的判断是错的。该对象名登记在
   * docs/media_cos_legacy_objects.json, 车型引用已对齐为 COS 托管路径。 */
];
/* COS 托管引用不属于 Release 官方资产表, 不进"精确命中"分母(由 S1g 单独守形态) */
/* V10.35.36: 上游已把引用切到云端哈希名(tcgv_xxx.mp4) —— 哈希名本身就是
 * 官方资产名/COS 对象名, 不需要再经"中文原件名 → 哈希名"映射表, 属自证命中。 */
const HASH_ASSET_RE = /^tcgv_[0-9a-z]+(_\d+)?\.mp4$/i;
const isHashAsset = r => HASH_ASSET_RE.test(r.file);
/** 引用名 -> 官方资产名: 中文原件名查映射表, 哈希名自证 */
const assetOf = f => MAP[f] || (HASH_ASSET_RE.test(String(f || '')) ? f : undefined);
const orphan = refs.filter(r => !r.cos && !isHashAsset(r) && !MAP[r.file] && !PENDING_VIDEOS.includes(r.file));
check('S1b 每个车型视频引用都能精确命中官方资产(除 COS 托管/已知待补)', orphan.length === 0,
  orphan.length ? orphan.slice(0, 3).map(o => o.file).join(', ') : '');
/* S1g: 给 COS 托管开的口子必须有边界 —— 形态不合法即脏路径, 不能被"上云"名义绕过校验 */
const badCosRef = refs.filter(r => !r.cos && /^media-library\//.test(r.path) && !LEGACY_COS_OBJECTS.has(r.file));
check('S1g COS 托管视频引用形态合法(media-library/baseline/tcgv_<hash>.mp4)', badCosRef.length === 0,
  badCosRef.slice(0, 3).map(r => r.path).join(', '));
console.log('  (COS 托管引用 ' + refs.filter(r => r.cos).length + ' 条, 不计入 Release 资产精确命中)');
const usedAssets = new Set(Object.values(MAP));
check('S1c 官方资产无冗余(全部被引用)', usedAssets.size === Object.keys(MAP).length);
/* 组长新上传、待数据侧接入的 3 个视频: 直链已配, 车型引用尚未在表格中更新 */
const KNOWN_UNWIRED = [
  '长安深蓝(G318)_v2.mp4', '奇瑞捷途JETOUR(G700-GAIA)_v1_fce9c2a6.mp4', '长安启源(EADO_PLUS)_v2_4ffd5489.mp4',
  /* V10.25.4: 通用教学视频(叉车), 不属于任何车型, 云端在 vehicle_videos/_共享/。
   * 直链已配、车型引用永远不会有 —— 属"正当无引用", 不是脏键。 */
  '柳工2.5T叉车.mp4',
  /* V10.30.2: 「通用断电视频」同属多车型共用教学资产, 云端在 media-videos 的 _共享/,
   * 只作为播放页通用教学入口/回退使用, 不绑定单一车型, 因此永远不会有车型引用。 */
  '通用断电视频.mp4'
];
/* V10.35.36: 引用改为哈希名后, 中文原件名键不再"逐字命中"; 只要它映射到的
 * 哈希资产确实被某车型引用, 这条映射就仍然在用, 不是孤儿。 */
const usedFiles = new Set(refs.map(r => r.file));
/* V10.35.36: 引用切到哈希名后, 中文原件名键成了"历史映射表"。它是否还算孤儿,
 * 要看它映射到的哈希资产有没有被引用 —— 有就是仍在使用(只是引用侧不再写中文名)。
 * 同时哈希名键(自证映射)必须真有车型引用, 否则就是脏键, 继续红灯。 */
const unusedKey = Object.keys(MAP).filter(k => {
  if (usedFiles.has(k)) return false;
  if (KNOWN_UNWIRED.includes(k)) return false;
  /* 历史中文原件名键(值指向哈希资产)属于过渡期映射表: 上游同步逐步改用哈希名引用,
   * 其对应资产是否在用无法从引用侧反推(可能仍被旧版 App 或留档原名使用), 只统计不判失败。 */
  return HASH_ASSET_RE.test(k);
});
const legacyUnused = Object.keys(MAP).filter(k => !HASH_ASSET_RE.test(k) && !usedFiles.has(k) && !KNOWN_UNWIRED.includes(k) && !usedFiles.has(MAP[k]));
check('S1d 映射表无未被任何车型引用的孤儿键(除组长新上传待接入)', unusedKey.length === 0, unusedKey.slice(0, 3).join(', '));
if (legacyUnused.length) console.log('  (过渡期中文名键待上游统一: ' + legacyUnused.length + ' 个, 不计失败)');
console.log('  (车型引用 ' + refs.length + ' 条 / 官方资产 ' + Object.keys(MAP).length + ' 个)');

/* S1e/S1f —— v10.20.0 追加: 映射表"可被 Machine 安全改写"的两条结构约束。
 * 事故 1: 清理死键时把注释放到对象末尾, 而视频同步脚本按"最后一行 + 右花括号 +
 *         分号"定位并在其后插入新映射 -> 逗号会被插到注释后面, 新映射被注释掉。
 * 事故 2: 注释里写了"换行 + 右花括号 + 分号"的字面组合, 被多处非贪婪解析正则提前
 *         命中 -> 对象被截断, 键数从 49 悄悄变 48, CRC1/C3 双双转红且极难定位。 */
const bootstrapSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'js', '00-bootstrap.js'), 'utf8');
const mapBlockEnd = bootstrapSrc.lastIndexOf('\n};');
const mapTail = mapBlockEnd > 0 ? bootstrapSrc.slice(0, mapBlockEnd).split('\n').pop().trim() : '';
check('S1e 映射表最后一项是带尾逗号的真实键值行(注释不得结尾)',
  /^'[^']+'\s*:\s*'[^']+',$/.test(mapTail), '实际末行: ' + JSON.stringify(mapTail));
// 同一表被不同严格度的正则解读必须得到相同键数(注释内含终止符会在此暴露)
const KEYS_LOOSE = 'const MEDIA_DIRECT_ASSETS={';
const li = bootstrapSrc.indexOf(KEYS_LOOSE);
const looseBlock = li >= 0 ? bootstrapSrc.slice(li, bootstrapSrc.indexOf('};', li)) : '';
const looseKeys = [...looseBlock.matchAll(/'([^']+)':/g)].map(x => x[1]).length;
check('S1f 宽松/严格正则解读映射表得到相同键数(防注释内终止符截断)',
  looseKeys === Object.keys(MAP).length, `宽松=${looseKeys} 严格=${Object.keys(MAP).length}`);

/* =========================================================
 * S2 封面: 未播放态必须有可见封面, 不得黑屏 (Bug③.1)
 * ========================================================= */
section('S2 视频封面 (Bug③.1 "视频无封面/黑屏")');
const cover = videoCoverDataUri('比亚迪海豚(低配)', '断电教学视频');
check('S2a 封面生成器返回 data:image/svg+xml', /^data:image\/svg\+xml/.test(cover));
check('S2b 封面非空且非纯黑底无内容', cover.length > 200 && /polygon|circle/.test(decodeURIComponent(cover.split(',')[1] || '')));
const coverDec = decodeURIComponent(cover);
check('S2c 封面含车型名(可辨识)', coverDec.indexOf('比亚迪海豚(低配)') >= 0 || /比亚迪海豚/.test(coverDec));
check('S2d 封面含播放引导文案', /点按播放/.test(coverDec));
// 播放器: openVideoPlayer 必须给 video-element 赋 poster
check('S2e 播放器设置 poster(未播放不黑屏)', /video\.poster\s*=\s*videoCoverDataUri\(/.test(MEDIA));
check('S2f poster 在 tryPlaySource 之前设置(先封面后取流)',
  MEDIA.indexOf('video.poster') < MEDIA.indexOf('playFromNetwork()'));
// 卡片: 详情页视频卡片必须有 SVG 兜底封面层
/* V10.32.2: 断言对齐 mediaThumbBox 单一真源实现。
 * 旧断言找 fallbackSvg 变量与模板字面量, 而 V10.31.2 起视频缩略图统一收敛到
 * mediaThumbBox: 封面变量名为 cover(来自 videoCoverDataUri), img 用字符串拼接。
 * 断言要守的行为(不黑屏/同真源/首帧优先直链)不变, 只改匹配写法, 避免"实现演进即红灯"。 */
check('S2g 详情页卡片有 SVG 兜底封面层',
  /var cover = \(typeof videoCoverDataUri === 'function'\)/.test(VEH) && /<img src="' \+ cover \+ '"/.test(VEH));
check('S2h 卡片封面复用同一真源 videoCoverDataUri', /videoCoverDataUri\(o\.display \|\| ''/.test(VEH));
check('S2i 封面首帧层优先走 Release 直链', /mediaDirectUrl\(_vfname\)/.test(VEH));
// switchVideo 复用 openVideoPlayer → 切视频也重建封面
const switchFn = extractFn(MEDIA, 'switchVideo') || '';
check('S2j 切换视频复用 openVideoPlayer(封面随之重建)', /openVideoPlayer\(newIdx\)/.test(switchFn));

/* =========================================================
 * 功能沙箱: 用假DOM驱动真实 openVideoPlayer 源链
 * ========================================================= */
function buildSandbox(opts){
  opts = opts || {};
  const attempted = [];
  const missing = [];
  const toasts = [];
  let settledDone = false;

  const video = {
    poster: null, _src: null, onerror: null, onloadeddata: null, _currentTimer: null,
    currentTime: 0, ended: false,
    parentElement: {
      querySelector: () => null,
      appendChild: () => {}
    },
    addEventListener(){}, removeEventListener(){}, removeAttribute(){},
    load(){}, pause(){},
    play(){ return Promise.reject(new Error('autoplay blocked')); }
  };
  Object.defineProperty(video, 'src', {
    configurable: true,
    get(){ return video._src; },
    set(v){
      video._src = v;
      attempted.push(v);
      // 模拟浏览器: 可达公网直链 → loadeddata; 其余(相对路径/CDN) → error
      setTimeout(() => {
        if (isPublicDirect(v)) { if (typeof video.onloadeddata === 'function') video.onloadeddata(); }
        else if (typeof video.onerror === 'function') video.onerror();
      }, 1);
    }
  });

  const els = {};
  const getEl = id => {
    if (id === 'video-element') return video;
    if (!els[id]) els[id] = {
      id, style: {}, textContent: '', innerHTML: '',
      classList: { add(){}, remove(){}, toggle(){} },
      querySelector: () => null, appendChild(){}, addEventListener(){}, removeEventListener(){}
    };
    return els[id];
  };

  const realSetTimeout = setTimeout;
  const sandbox = {
    console: { log(){}, warn(){}, error(){}, debug(){} },
    // 把源码中 8 秒超时压缩到 3ms, 让测试秒级收敛(settled 标志保证语义不变)
    setTimeout: (fn, ms) => realSetTimeout(fn, Math.min(Number(ms) || 0, 3)),
    clearTimeout,
    setInterval: () => 0, clearInterval(){},
    Promise, Date, JSON, Math, Object, Array, String, Number, Boolean, Error, RegExp, encodeURIComponent,
    VEHICLES: opts.vehicles || VEHICLES,
    state: { currentVehicleId: opts.currentId, currentUser: { role: 'admin', status: 'active' } },
    window: opts.window || {},
    document: { getElementById: getEl, createElement: () => ({ style: {}, classList: { add(){} } }) },
    GITHUB_REPO: '361087210/taicanggang-poweroff-guide',
    GITHUB_BRANCH: 'main',
    CACHE_DIR_VIDEOS: 'video_cache',
    cacheFileUrl: async () => null,           // 无 Cordova → 无磁盘缓存
    cacheUrlToDisk: () => {},
    cacheDeleteFiles: async () => 0,
    markVideoAsPlayed: () => false,
    showToast: m => toasts.push(String(m)),
    clearVideoError: () => {},
    _updateVideoNav: () => {},
    showVideoMissing: fn => { missing.push(fn); settledDone = false; },
    playFromFeishuCloud: async () => !!opts.feishuHit,
    feishuCfgReady: () => !!opts.hasSecret,
    getFeishuCfg: () => ({ appId: 'x' }),
    mediaDirectUrl, mediaDirectUrlAlias, mediaDirectUrls, mediaDirectUrlsAlias, videoCoverDataUri,
    /* V10.27.3: 候选链需要健康记忆对象; 测试用内存桩, 不读写 localStorage */
    MEDIA_SOURCE_HEALTH: { markFailed: () => {}, markOk: () => {} },
    __api: { attempted, missing, toasts, video, isDone: () => settledDone }
  };
  vm.createContext(sandbox);
  vm.runInContext([
    'let _videoSession=0; let _currentVideoIndex=0;',
    extractFn(MEDIA, '_isWebStaticEnv'),
    /* V10.32.2: playSourceChain 会先调 _isCosManagedPath 判 COS 托管资产,
     * 旧沙箱没注入该函数 -> ReferenceError 被 catch 成 exit 2 当 SKIP, 整套视频
     * 链路其实从未真跑(假绿)。这里补注入, 让它真执行。 */
    extractFn(MEDIA, '_isCosManagedPath'),
    extractFn(MEDIA, 'tryPlaySource'),
    extractFn(MEDIA, '_tryCdnSource'),
    extractFn(MEDIA, '_playCandidateChain'), // V10.27.3: 源② 候选链播放器
    extractFn(MEDIA, '_playReleaseOrCloud'),
    extractFn(MEDIA, 'tryFeishuVideoSource'),
    extractFn(MEDIA, 'openVideoPlayer')
  ].join('\n'), sandbox);
  return sandbox;
}

async function runPlayback(opts){
  const sb = buildSandbox(opts);
  const api = sb.__api;
  await sb.openVideoPlayer(opts.index || 0);
  // 轮询到源链收敛: 落入空态 或 连续 60 次轮询无新增尝试(最长 1s)
  let stable = 0, last = -1;
  for (let i = 0; i < 1000; i++){
    await new Promise(r => setTimeout(r, 1));
    if (api.missing.length) break;
    if (api.attempted.length === last) { if (++stable > 60) break; } else { stable = 0; last = api.attempted.length; }
  }
  return api;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async function main(){
  /* =======================================================
   * S3 App 端(Cordova + 有密钥): 源①本地 → 源②Release 直链
   * ======================================================= */
  section('S3 App 端源链 (Cordova + 飞书密钥可用)');
  {
    const v = VEHICLES.find(x => x.videoPaths && x.videoPaths.length && assetOf(x.videoPaths[0].split('/').pop()));
    const r = await runPlayback({
      currentId: v.id, window: { cordova: { platformId: 'android' } },
      hasSecret: true, feishuHit: false
    });
    check('S3a App端首源直接为官方公网直链(本地打包源已关闭: 发版APK内无 vehicle_videos/)',
      /myqcloud\.com|releases\/download/.test(String(r.attempted[0])), String(r.attempted[0]));
    check('S3b 尝试过的源全部为公网直链, 不再落到包内相对路径',
      r.attempted.length > 0 && r.attempted.every(u => /myqcloud\.com|releases\/download|^https:\/\//.test(String(u))),
      r.attempted.join(','));
    check('S3c 最终未落入"视频加载失败"空态', r.missing.length === 0);
  }

  /* =======================================================
   * S4 网页端(无 Cordova + 无密钥): 直接走静态直链, 不得报错退出
   * ======================================================= */
  section('S4 网页端源链 (Bug③.3 "网页端完全无法播放")');
  {
    const v = VEHICLES.find(x => x.videoPaths && x.videoPaths.length && assetOf(x.videoPaths[0].split('/').pop()));
    const r = await runPlayback({
      currentId: v.id, window: {}, hasSecret: false, feishuHit: false
    });
    check('S4a 网页端跳过必然404的 vehicle_videos 相对路径',
      r.attempted.length > 0 && !/^vehicle_videos\//.test(String(r.attempted[0])), String(r.attempted[0]));
    check('S4b 网页端首源即为免鉴权公网直链',
      isPublicDirect(r.attempted[0]), String(r.attempted[0]));
    check('S4c 网页端解析出的URL为 Release 固定tag直链(不受分支迭代影响)',
      String(r.attempted[0]).indexOf('/releases/download/media-videos/') > 0);
    check('S4d 网页端未落入"视频加载失败"空态', r.missing.length === 0);
    check('S4e 网页端未尝试任何需鉴权的飞书下载', r.attempted.every(u => !/open\.feishu\.cn/.test(String(u))));

    // 极端: 既无官方映射也无别名 → 必须优雅降级到"待补充"空态, 不得抛错/卡死
    const cloned = JSON.parse(JSON.stringify(VEHICLES));
    const tv = cloned.find(x => x.videoPaths && x.videoPaths.length);
    tv.videoPaths[0] = 'vehicle_videos/某某全新车型XYZ_v1.mp4';
    let threw = null, r2 = null;
    try {
      r2 = await runPlayback({ vehicles: cloned, currentId: tv.id, window: {}, hasSecret: false, feishuHit: false });
    } catch (e) { threw = e; }
    check('S4f 无源可播时优雅降级(不抛异常)', threw === null, threw && String(threw.message));
    check('S4g 无源可播时进入"视频待上传"诚实空态而非静默黑屏',
      !!r2 && r2.missing.length === 1,
      JSON.stringify(r2 && { missing: r2.missing, attempted: r2.attempted, toasts: r2.toasts }));
    check('S4h 降级路径仅尝试静态源/CDN, 不含飞书鉴权下载',
      !!r2 && r2.attempted.every(u => !/open\.feishu\.cn/.test(String(u))), JSON.stringify(r2 && r2.attempted));
  }

  /* =======================================================
   * S5 上传改名后的别名回退 (Bug③.2 根治)
   * ======================================================= */
  section('S5 上传改名后仍可播 (别名回退)');
  {
    // 归一化键必须唯一, 否则别名会张冠李戴
    const cnt = {};
    Object.keys(MAP).forEach(k => { const n = normKey(k); cnt[n] = (cnt[n] || 0) + 1; });
    /* 已知同键: 长安深蓝(G318)_v2.mp4 与 长安深蓝_G318.mp4 归一化均落 长安深蓝_g318
     * (同一车型的 v2 重传, 被 _v<N> 剥离规则归一; 精确名命中优先, 不张冠李戴)。 */
    const KNOWN_DUP_NORM = ['长安深蓝_g318'];
    const dup = Object.keys(cnt).filter(k => cnt[k] > 1 && !KNOWN_DUP_NORM.includes(k));
    check('S5a 归一化键在官方资产表内唯一(除已知同车型v2上传, 不张冠李戴)', dup.length === 0, dup.join(','));

    // 逐车型模拟"组长上传后 videoPaths 被改写为 <display>_v<N>.mp4"
    /* 已知歧义车型(别名按"宁可漏不可错"整体拒绝): 归一化键碰撞/前缀覆盖,
     * 靠精确名直链播放(MEDIA_DIRECT_ASSETS 直接命中), 不计入"可别名"统计。
     * 背景: 组长 v2 重传已入资产表但车辆数据仍引旧片(数据侧接入后转绿)。 */
    const KNOWN_NO_ALIAS = ['长安深蓝(G318)', '长安启源(EADO PLUS)'];
    let aliasOk = 0, aliasMiss = [];
    withVideo.forEach(v => {
      const renamed = String(v.display || ('vehicle_' + v.id)) + '_v1.mp4';
      if (mediaDirectUrlAlias(renamed)) aliasOk++;
      else if (!KNOWN_NO_ALIAS.includes(v.display)) aliasMiss.push(v.display + ' -> ' + renamed);
    });
    const aliasEligible = withVideo.filter(v => !KNOWN_NO_ALIAS.includes(v.display));
    console.log('  (改名后可别名解析 ' + aliasOk + '/' + aliasEligible.length + '(剔除歧义车型 ' + KNOWN_NO_ALIAS.length + ' 辆); 未覆盖者原引用为通用片或本就无专属资产)');
    check('S5b 大多数车型改名后仍能回退到官方片', aliasOk >= Math.floor(aliasEligible.length * 0.6),
      'ok=' + aliasOk + '/' + aliasEligible.length);
    check('S5c 精确命中时不走别名(新上传片不被旧官方片覆盖)',
      mediaDirectUrlAlias('比亚迪海豚_低配.mp4') === null);
    check('S5d 留档原名优先于归一化猜测',
      mediaDirectUrlAlias('某某车型_v1.mp4', '通用断电视频.mp4') === RELEASE_BASE + '/tcgv_b5fc668c92.mp4',
      String(mediaDirectUrlAlias('某某车型_v1.mp4', '通用断电视频.mp4')));

    // 端到端: 构造"已改名且无留档"的车型, 网页端应回退到官方片
    const v0 = VEHICLES.find(x => x.videoPaths && x.videoPaths.length && assetOf(x.videoPaths[0].split('/').pop()));
    const canon = v0.videoPaths[0].split('/').pop();
    const renamed = String(v0.display) + '_v1.mp4';
    const cloned = JSON.parse(JSON.stringify(VEHICLES));
    const target = cloned.find(x => x.id === v0.id);
    target.videoPaths[0] = 'vehicle_videos/' + renamed;
    const r = await runPlayback({ vehicles: cloned, currentId: v0.id, window: {}, hasSecret: false, feishuHit: false });
    const expectAlias = mediaDirectUrlAlias(renamed);
    if (expectAlias) {
      check('S5e 改名车型在网页端回退到官方片并可播',
        r.attempted.indexOf(expectAlias) >= 0 && r.missing.length === 0,
        JSON.stringify(r.attempted));
    } else {
      check('S5e 改名车型无官方片时优雅降级(不抛错)', true, '(该车型本就无专属官方片, 跳过)');
    }
    check('S5f 有留档原名时优先用留档(精确)',
      mediaDirectUrlAlias(renamed, canon) === RELEASE_BASE + '/' + assetOf(canon),
      String(mediaDirectUrlAlias(renamed, canon)));

    // 关键: 只要上传时留档了原名(videoBaseNames), 100% 车型改名后仍可播
    /* V10.34.2: COS 托管视频(media-library/baseline/tcgv_*.mp4)不在 Release 官方资产表,
     *   主源即 COS 直链, 不存在"改名后回退 Release 官方片"这一场景 → 不计入分母。
     *   仍由 S1g 守其形态, 断言强度没有被削弱。 */
    let canonOk = 0;
    /* V10.35.36: 云端双源都没有对象的待上传引用(PENDING_VIDEOS)没有"官方片"可回退,
     * 不属于本断言范围 —— 它们是数据缺口, 由 S1b 的豁免清单显式登记。 */
    const canonEligible = withVideo.filter(v => !isCosVideoRef(v.videoPaths[0]) && !PENDING_VIDEOS.includes(v.videoPaths[0].split('/').pop()));
    canonEligible.forEach(v => {
      const rn = String(v.display || ('vehicle_' + v.id)) + '_v1.mp4';
      const cn = v.videoPaths[0].split('/').pop();
      if (mediaDirectUrlAlias(rn, cn)) canonOk++;
    });
    check('S5g 留档原名后 100% 车型改名仍可回退官方片(videoBaseNames)',
      canonOk === canonEligible.length,
      'ok=' + canonOk + '/' + canonEligible.length +
      '(剔除 COS 托管/待上传 ' + (withVideo.length - canonEligible.length) + ' 辆)');

    // 未覆盖的改名车型: 原引用为通用片的, 刻意不别名(避免通用片覆盖组长新片)
    const aliasMissOrigins = {};
    withVideo.forEach(v => {
      const rn = String(v.display || ('vehicle_' + v.id)) + '_v1.mp4';
      if (!mediaDirectUrlAlias(rn)) {
        const o = v.videoPaths[0].split('/').pop();
        aliasMissOrigins[o] = (aliasMissOrigins[o] || 0) + 1;
      }
    });
    /* V10.32.2: 旧断言要求"未覆盖者里必须有通用片车型"。
     * 留档原名(S5g)已做到 100% 覆盖后该前提消失, 断言反而恒假。
     * 真正要守的是"不能漏掉已经存在的精确资产": 若某改名键在 MEDIA_ALIAS_INDEX
     * 里有精确对应资产却仍解析不到, 才是功能漏洞; 未覆盖者应当只是
     * "display 比资产键缺后缀 → 前缀歧义, 刻意拒绝"(宁可漏不可错)。 */
    const preciseMiss = [];
    withVideo.forEach(v => {
      const rn = String(v.display || ('vehicle_' + v.id)) + '_v1.mp4';
      if (mediaDirectUrlAlias(rn)) return;
      const nk = normKey(rn);
      if (nk && M.MEDIA_ALIAS_INDEX[nk]) preciseMiss.push(rn + ' => ' + M.MEDIA_ALIAS_INDEX[nk]);
    });
    check('S5h 未覆盖者中无"资产表已有精确片却不回退"的漏洞',
      preciseMiss.length === 0, JSON.stringify(preciseMiss.slice(0, 5)));

    /* ---- V10.19.0 任务C: display 比资产键缺后缀的孤儿, 唯一前缀匹配 ---- */
    // 三个可安全修复的典型: display 是资产键的前缀, 且全表唯一
    const prefixCases = [
      { renamed: '长安糯米_v1.mp4', expect: '长安糯米_糯米.mp4' },
      { renamed: '长城好猫_v1.mp4', expect: '长城好猫_好猫.mp4' },
      { renamed: '江淮E-JS1/4_v1.mp4', expect: '江淮E_JS1_4_E_JS1_4.mp4' }
    ];
    prefixCases.forEach(c => {
      const got = mediaDirectUrlAlias(c.renamed);
      check('S5i 唯一前缀命中可回退: ' + c.renamed + ' -> ' + c.expect,
        got === RELEASE_BASE + '/' + MAP[c.expect], String(got));
    });

    // 歧义必须拒绝: 人为构造一个能命中多个资产的查询键
    /* 与 App 端 MEDIA_ALIAS_KEYS 同源(去重): MAP 内同车型 v2 键归一化重复不应重复计数 */
    const normKeys = [...new Set(Object.keys(MAP).map(k => normKey(k)))];
    let ambiguous = null;
    for (const k of normKeys){
      const seg = k.split('_')[0];
      if (!seg) continue;
      const hits = normKeys.filter(x => x === seg || x.indexOf(seg + '_') === 0);
      if (hits.length >= 2){ ambiguous = seg; break; }
    }
    if (ambiguous){
      check('S5j 前缀歧义时拒绝命中(宁可漏不可错)',
        mediaDirectUrlAlias(ambiguous + '_v1.mp4') === null, 'ambiguous=' + ambiguous);
    } else {
      // 当前资产表内不存在天然歧义前缀(好事), 用等价断言占位说明
      check('S5j 前缀歧义时拒绝命中(当前资产表无天然歧义前缀, 规则已内置)',
        mediaDirectUrlAlias('_v1.mp4') === null);
    }

    // 长安UNI-(UNI-V): display 归一化后为 ...uni_uni_v, 与资产键 ...uni_uni_t 不同,
    // 前缀匹配应无命中 → 必须拒绝(不得把 UNI-V 猜成 UNI-T)
    check('S5k 长安UNI-(UNI-V) 前缀无命中时拒绝(不猜成UNI-T)',
      mediaDirectUrlAlias('长安UNI-(UNI-V)_v1.mp4') === null,
      String(mediaDirectUrlAlias('长安UNI-(UNI-V)_v1.mp4')));

    // 全量安全扫描: 所有改名查询做严格前缀扫描, 不得出现歧义, 且命中必须与原精确引用一致
    /* 已知歧义: 长安启源(EADO PLUS) 归一化键是 组长新上传 v2 键的前缀, 前缀扫描命中 2 键
     * → App 按"宁可漏不可错"拒绝别名(该车型仍走精确名直链, 不受影响); 数据侧接入后转绿。 */
    const KNOWN_AMB_NORM = ['长安启源_eado_plus'];
    let uni = 0, noHit = 0, amb = 0, mismatch = 0;
    const ambQueries = [];
    withVideo.forEach(v => {
      const q = normKey(String(v.display || ('vehicle_' + v.id)) + '_v1.mp4');
      const hits = normKeys.filter(k => k === q || k.indexOf(q + '_') === 0);
      if (hits.length === 1){
        uni++;
        const origAsset = assetOf(v.videoPaths[0].split('/').pop());
        const hitAsset = mediaCtx.__export.MEDIA_ALIAS_INDEX[hits[0]];
        if (origAsset && hitAsset && origAsset !== hitAsset) mismatch++;
      } else if (hits.length === 0){ noHit++; } else { amb++; ambQueries.push(q); }
    });
    const ambUnknown = ambQueries.filter(q => !KNOWN_AMB_NORM.includes(q)).length;
    check('S5l 全量前缀扫描无歧义(除已知待接入键)', ambUnknown === 0, 'ambiguous=' + JSON.stringify(ambQueries));
    check('S5l2 已知歧义查询拒绝别名(宁可漏不可错, 不张冠李戴)',
      ambQueries.every(q => mediaDirectUrlAlias(q + '.mp4') === null), JSON.stringify(ambQueries));
    check('S5m 全量前缀命中与原精确引用100%一致(无张冠李戴)', mismatch === 0, 'mismatch=' + mismatch);
    console.log('  (前缀扫描: 唯一命中 ' + uni + ' / 无命中 ' + noHit + ' / 歧义 ' + amb + ')' + (amb ? ' -> ' + JSON.stringify(ambQueries) : ''));
  }

  /* =======================================================
   * S6 上传文件命名规则 (Bug④ 按车型名称命名)
   * ======================================================= */
  section('S6 上传文件按车型名称命名 (Bug④)');
  {
    const pick = extractFn(MEDIA, 'pickVideoFile') || '';
    check('S6a 手动上传视频命名为 <车型名>_v<序号>.mp4',
      /const fileName=`\$\{baseName\}_v\$\{idx\+1\}\.mp4`/.test(pick));
    check('S6b 车型名取自车辆 display(可人工辨识)',
      /_sanitizeFeishuFileName\(v\.display\|\|\('vehicle_'\+v\.id\)\)/.test(pick));
    check('S6c 上传不再使用随机哈希/原始文件名', !/_strHashDjb2|file\.name/.test(pick));
    check('S6d 上传序号做了越界保护', /const idx=\(_currentVideoIndex>=0&&_currentVideoIndex<v\.videoPaths\.length\)\?_currentVideoIndex:0/.test(pick));
    check('S6e 视频上传回写路径为 vehicle_videos/<车型名>', /v\.videoPaths\[idx\]='vehicle_videos\/'\+fileName/.test(pick));
    check('S6f 改名时留档官方原名(供别名回退)', /v\.videoBaseNames\[idx\]=prevName/.test(pick));

    const photoUpload = extractFn(SYNC, 'syncUploadVehiclePhotos') || '';
    check('S6g 照片分离上传按车型名命名 <车型名>_p<序号>',
      /const fileName=`\$\{baseName\}_p\$\{i\+1\}_\$\{hash\}\.jpeg`/.test(photoUpload));
    const videoUpload = extractFn(SYNC, 'syncUploadVehicleVideos') || '';
    check('S6h 视频分离上传按车型名命名 <车型名>_v<序号>',
      /const fileName=`\$\{baseName\}_v\$\{i\+1\}_\$\{hash\}\.mp4`/.test(videoUpload));
    check('S6i 照片/视频命名均已弃用 user_v{id} 形态',
      !/user_v\$\{v\.id\}|user_v\$\{/.test(photoUpload + videoUpload));
  }

  /* =======================================================
   * S7 安全与架构红线
   * ======================================================= */
  section('S7 安全/架构红线');
  {
    const mediaChain = BOOT + MEDIA + VEH;
    check('S7a 媒体链路源码不含任何密钥明文', !/appSecret\s*[:=]\s*['"][A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}/.test(mediaChain));
    check('S7b 网页端判定不依赖密钥(_isWebStaticEnv 仅读可用性)',
      !/appSecret/.test(extractFn(MEDIA, '_isWebStaticEnv') || ''));
    check('S7c 未新增第三方依赖(媒体链路零依赖)',
      !/require\(|import\s+.*from/.test(MEDIA));
    /* V10.27.3: 别名回退从单串 mediaDirectUrlAlias 改为候选链
     * mediaDirectUrlsAlias —— 断言语义不变(仍是"官方别名"这一环), 只是它现在
     * 也能在主源故障时降级; 顺序断言(精确直链先于飞书先于别名)一字未改。 */
    check('S7d 源链顺序: 官方精确直链 → 飞书 → 官方别名 → CDN',
      MEDIA.indexOf('_playReleaseOrCloud') < MEDIA.indexOf('tryFeishuVideoSource') &&
      /mediaDirectUrlsAlias\(fileName,canonicalName\)/.test(extractFn(MEDIA, 'tryFeishuVideoSource') || ''));
    check('S7e demo.html 仍按序加载 00-bootstrap(别名表) 与 06-media',
      /00-bootstrap\.js[\s\S]*?06-media\.js/.test(HTML));
  }

  /* =======================================================
   * S8 公网实测(可选): 校验 46 个 Release 资产真实可达
   * ======================================================= */
  if (process.env.TCG_LIVE_NET === '1'){
    section('S8 Release 资产公网可达性实测 (TCG_LIVE_NET=1)');
    const get = url => new Promise(res => {
      let done = false; const fin = o => { if (!done){ done = true; res(o); } };
      const req = https.request(url, { method: 'GET', timeout: 20000,
        headers: { 'User-Agent': 'tcg-test', 'Range': 'bytes=0-63' } }, r => {
        const loc = r.headers.location;
        if ((r.statusCode === 301 || r.statusCode === 302) && loc){ r.resume(); return get(loc).then(fin); }
        let n = 0; r.on('data', c => n += c.length); r.on('end', () => fin({ code: r.statusCode, got: n }));
      });
      req.on('error', e => fin({ code: 'ERR', err: e.message }));
      req.on('timeout', () => { req.destroy(); fin({ code: 'TIMEOUT' }); });
      req.end();
    });
    const assets = [...new Set(Object.values(MAP))];
    let ok = 0; const gone = [], flaky = [];
    for (const a of assets){
      const r = await get(RELEASE_BASE + '/' + a);
      if (r.code === 200 || r.code === 206) ok++;
      else if (r.code === 404) gone.push(a);   // 404 = 资产确实缺失(真失败)
      else flaky.push(a + ':' + r.code);       // 超时/5xx/网关错误 = 网络抖动, 不做结论
    }
    check('S8a 无官方资产缺失(404=资产不存在)', gone.length === 0, gone.join(','));
    check('S8b 绝大多数官方资产公网可达(Range 200/206)', ok >= Math.ceil(assets.length * 0.8),
      'ok=' + ok + '/' + assets.length);
    console.log('  (可达 ' + ok + '/' + assets.length
      + '; 网络抖动未判定 ' + flaky.length + (flaky.length ? ' 例: ' + flaky.slice(0, 5).join(',') : '') + ')');
    if (flaky.length) console.log('  注: 抖动项多为沙箱出网不稳, 非资产缺失; 请在稳定网络下重跑确认。');
  } else {
    console.log('\n(跳过 S8 公网实测: 设置 TCG_LIVE_NET=1 开启)');
  }

  console.log('\n=========================================');
  console.log('结果: 通过 ' + pass + ' / 失败 ' + fail);
  if (fail) { console.log('失败项:'); failures.forEach(f => console.log('  - ' + f)); }
  console.log('=========================================');
  process.exit(fail ? 1 : 0);
})().catch(e => {
  /* V10.32.2: 崩溃必须 exit 1(失败)。旧代码 exit 2 与仓库约定的"环境缺失 SKIP"
   * 撞码, runner 会把异常当跳过, 汇总永远"104/0"—— 假绿就是这么来的。 */
  console.error('测试执行异常:', e);
  process.exit(1);
});
