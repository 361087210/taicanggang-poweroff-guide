#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * test_v10336_cos_real_delete_and_release.js — V10.33.6 回归
 * ============================================================
 * 现场两个诉求:
 *   R1 「COS 里仍无法删除 media-library/baseline/tcgv_f68be9db.mp4,
 *       多做几轮测试, 确保从手机端可以删除媒体」
 *      根因: 资源库视频条目 path 是裸资产名(tcgv_xxx.mp4), 旧 _cosKeyFor 对裸名
 *            原样返回 → remove 删桶根同名对象(不存在) → 404 被当成功 → HEAD 也 404
 *            → 界面显示已删除, 而 baseline 真对象一直活着。
 *            后台队列又只收 vehicle_images/ / vehicle_videos/, 裸名被判非法跳过。
 *
 * 运行: node tests/test_v10336_cos_real_delete_and_release.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const LIB = fs.readFileSync(path.join(ROOT, 'js', '13-media-library.js'), 'utf8');

let pass = 0;
const fails = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fails.push(name + (extra ? ' -> ' + extra : '')); console.log('  [FAIL] ' + name); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

/* ---------------- 沙箱(与 v10335 同构, 只保留本测试需要的最小依赖) ---------------- */
const store = {};
const sandbox = {
  window: {},
  console: console,
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
  document: {
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: () => ({ style: {}, appendChild: () => {}, setAttribute: () => {} }),
    addEventListener: () => {},
    body: { appendChild: () => {}, classList: { add: () => {}, remove: () => {} } },
  },
  localStorage: {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  },
  fetch: () => Promise.reject(new Error('no net')),
  VEHICLES: [],
  markLocalDirty: () => {},
  persistVehicles: () => Promise.resolve(),
  canEdit: () => true,
  MEDIA_DIRECT_ASSETS: { '通用断电视频.mp4': 'tcgv_aaa111.mp4' },
  _normMediaKey: (s) => String(s || '').replace(/\.[a-z0-9]+$/i, '').toLowerCase(),
  _mediaAliasByPrefix: () => null,
};
sandbox.window.navigator = {};
sandbox.window.localStorage = sandbox.localStorage;
vm.createContext(sandbox);
vm.runInContext(LIB, sandbox, { filename: path.join(ROOT, 'js', '13-media-library.js') });
vm.runInContext('render = function(){}; _toast = function(){}; closeDeleteChoice = function(){}; closePreview = function(){};', sandbox);
const ML = sandbox.window.MediaLibrary;
const K = (p) => ML._cosKeyFor(p);
const DEL = (p) => ML._cosDeleteVerified(p);

/* remove/head 可控 stub: headSeq 决定连续几次 HEAD 的返回序列 */
function stubCos(headSeq, removeImpl) {
  sandbox.window.TCG_COS = {
    remove: removeImpl || (() => Promise.resolve({ ok: true })),
    head: () => Promise.resolve({ exists: headSeq.length > 1 ? headSeq.shift() : headSeq[0] }),
  };
}

(async function () {
  /* ---------------- A. 裸资产名 → baseline 真键 ---------------- */
  section('A 资源库视频裸资产名必须换算成 baseline 真键');
  check('Aa 模块加载', !!ML);
  check('Ab 裸资产名 tcgv_f68be9db.mp4 → media-library/baseline/',
    K('tcgv_f68be9db.mp4') === 'media-library/baseline/tcgv_f68be9db.mp4', K('tcgv_f68be9db.mp4'));
  check('Ac 完整 baseline 键原样返回',
    K('media-library/baseline/tcgv_f68be9db.mp4') === 'media-library/baseline/tcgv_f68be9db.mp4');
  check('Ad 已带 vehicle_videos/ 的展示路径仍走资产表映射',
    K('vehicle_videos/通用车/通用断电视频.mp4') === 'media-library/baseline/tcgv_aaa111.mp4',
    K('vehicle_videos/通用车/通用断电视频.mp4'));
  check('Ae 照片路径不被改写',
    K('vehicle_images/比亚迪海豹/image13.jpeg') === 'vehicle_images/比亚迪海豹/image13.jpeg');
  check('Af 非视频的裸文件名保持原样(不瞎猜)',
    K('notes.txt') === 'notes.txt', K('notes.txt'));
  check('Ag 导出 isBareVideoAsset 供现场排查', typeof ML.isBareVideoAsset === 'function'
    && ML.isBareVideoAsset('tcgv_x.mp4') === true && ML.isBareVideoAsset('a/tcgv_x.mp4') === false);

  /* ---------------- B. 删前存在性预检 ---------------- */
  section('B 删前 HEAD 预检: 杜绝"删了个不存在的键还报成功"');
  // 键===原路径 且删前不存在 → 必须失败
  stubCos([false]);
  let r = await DEL('unknown/orphan.mp4');
  check('Ba 键与原路径相同且对象本不存在 → 判失败(交后台核验)',
    r.ok === false && /未命中 COS 真键/.test(r.reason || ''), JSON.stringify(r));
  // 键!==原路径(可信映射) 且删前不存在 → 幂等成功
  stubCos([false]);
  r = await DEL('tcgv_gone.mp4');
  check('Bb 可信映射命中且对象已不存在 → 幂等成功(不误报失败)',
    r.ok === true && r.key === 'media-library/baseline/tcgv_gone.mp4', JSON.stringify(r));

  /* ---------------- C. 裸资产名真实删除全链路 ---------------- */
  section('C 手机端删裸资产名 → 真实键删除 + 删后复核');
  let removedKeys = [];
  stubCos([true, false], (key) => { removedKeys.push(key); return Promise.resolve({ ok: true }); });
  r = await DEL('tcgv_f68be9db.mp4');
  check('Ca 删前存在 + 删后 404 → ok 且 verified', r.ok === true && r.verified === true, JSON.stringify(r));
  check('Cb remove 收到的是 baseline 真键, 不是裸名',
    removedKeys.length === 1 && removedKeys[0] === 'media-library/baseline/tcgv_f68be9db.mp4',
    JSON.stringify(removedKeys));
  check('Cc 返回的 key 为真键', r.key === 'media-library/baseline/tcgv_f68be9db.mp4', r.key);

  // 404 假成功: remove 说成功(alreadyAbsent), 但删后 HEAD 仍存在
  stubCos([true, true], () => Promise.resolve({ ok: true, alreadyAbsent: true }));
  r = await DEL('tcgv_f68be9db.mp4');
  check('Cd remove 说 404 成功但删后 HEAD 仍存在 → 判失败',
    r.ok === false && /复核仍存在/.test(r.reason || ''), JSON.stringify(r));

  // remove 抛错
  stubCos([true, true], () => Promise.reject(new Error('AccessDenied')));
  r = await DEL('tcgv_f68be9db.mp4');
  check('Ce remove 抛错 → 失败并透出原因', r.ok === false && /AccessDenied/.test(r.reason || ''), JSON.stringify(r));

  // HEAD 不可用(删前后都抛错) → 不否决
  sandbox.window.TCG_COS = {
    remove: () => Promise.resolve({ ok: true }),
    head: () => Promise.reject(new Error('head down')),
  };
  r = await DEL('tcgv_f68be9db.mp4');
  check('Cf HEAD 不可用 → 不否决删除结果, 但 verified=false',
    r.ok === true && r.verified === false, JSON.stringify(r));

  /* ---------------- D. 接线: 所有删除入口同源 ---------------- */
  section('D 删除入口接线');
  const RH = (LIB.match(/async function runHardDelete[\s\S]{0,4000}/) || [''])[0];
  check('Da runHardDelete 走 _cosDeleteVerified', /const del = await _cosDeleteVerified\(path\)/.test(RH));
  check('Db 回收站彻底删除同源', /purgeFromTrash[\s\S]{0,2500}?_cosDeleteVerified\(path\)/.test(LIB));
  // 只看真实代码行, 注释里讲历史根因('旧代码 TCG_COS.remove(path)')不算
  const codeLines = LIB.split('\n').filter((l) => {
    const t = l.trim();
    return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
  }).join('\n');
  check('Dc 代码里没有把原始 path 直接丢给 remove 的旧写法',
    !/TCG_COS\.remove\(\s*(path|p)\s*\)/.test(codeLines)
    && /TCG_COS\.remove\(_cosKeyFor\(rowPath\)\)/.test(codeLines));

  /* ---------------- E. 后台脚本: 裸名/完整键都能进流程 ---------------- */
  section('E 后台删除队列支持裸资产名与 baseline 完整键');
  const py = `
import sys, json
sys.path.insert(0, 'scripts')
import process_media_delete_queue as q
out = {
 'bare': q.is_bare_video_asset('tcgv_f68be9db.mp4'),
 'bare_dir': q.is_bare_video_asset('media-library/baseline/tcgv_f68be9db.mp4'),
 'kind_bare': q.kind_of('tcgv_f68be9db.mp4', None),
 'kind_base': q.kind_of('media-library/baseline/tcgv_f68be9db.mp4', None),
 'keys_bare': q.cos_keys_for('tcgv_f68be9db.mp4', None, {}, None)[:3],
 'allow_src': 'media-library/baseline/' in open('scripts/process_media_delete_queue.py', encoding='utf-8').read(),
}
print(json.dumps(out, ensure_ascii=False))
`;
  let pyOut = {};
  try {
    pyOut = JSON.parse(execFileSync('python3', ['-c', py], { cwd: ROOT }).toString().trim().split('\n').pop());
  } catch (e) {
    pyOut = { error: String(e.message || e) };
  }
  check('Ea is_bare_video_asset 判定裸名', pyOut.bare === true, JSON.stringify(pyOut));
  check('Eb 完整 baseline 键不算裸名', pyOut.bare_dir === false, JSON.stringify(pyOut));
  check('Ec kind 统一按路径判定为 video', pyOut.kind_bare === 'video' && pyOut.kind_base === 'video', JSON.stringify(pyOut));
  check('Ed cos_keys_for(裸名) 能给出 baseline 候选键',
    Array.isArray(pyOut.keys_bare) && pyOut.keys_bare.some((k) => k === 'media-library/baseline/tcgv_f68be9db.mp4'),
    JSON.stringify(pyOut.keys_bare));
  check('Ee handle_item/enqueue 白名单包含 media-library/baseline/', pyOut.allow_src === true);

  const scriptSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'process_media_delete_queue.py'), 'utf8');
  check('Ef 新增 --head-key / --purge-key / --list-keys 排查兜底入口',
    /--head-key/.test(scriptSrc) && /--purge-key/.test(scriptSrc) && /--list-keys/.test(scriptSrc));
  check('Eg purge_keys 对裸名同时尝试 baseline 与桶根',
    /media-library\/baseline\//.test(scriptSrc) && /def purge_keys/.test(scriptSrc));

  /* ---------------- H. version.json ---------------- */
  section('H version.json 版本字段');
  const vj = JSON.parse(fs.readFileSync(path.join(ROOT, 'version.json'), 'utf8'));
  const cfg = fs.readFileSync(path.join(ROOT, 'config.xml'), 'utf8');
  const cfgVer = (cfg.match(/version="([0-9.]+)"/) || [])[1];
  check('Ha version.json 与 config.xml 版本一致', vj.version === cfgVer, vj.version + ' vs ' + cfgVer);
  check('Hc 保留 GitHub downloadUrl 作为兜底', /^https:\/\/github\.com\//.test(vj.downloadUrl || ''), vj.downloadUrl);

  /* ---------------- I. 裸资产名删除稳健性 ---------------- */
  section('I 裸名真删稳健性');
  const pyDel = fs.readFileSync(path.join(ROOT, 'scripts', 'process_media_delete_queue.py'), 'utf8');
  check('Ia purge_keys 自行展开裸资产名到 baseline 真键',
    /cands = \('media-library\/baseline\/' \+ k, k\) if is_bare_video_asset\(k\) else \(k,\)/.test(pyDel));
  check('Ib selftest 覆盖手机端裸名删除用例',
    /裸名: handle_item 判成功/.test(pyDel) && /裸名: purge_keys 按裸名删掉 baseline 真键/.test(pyDel));
  check('Ic selftest 汇总文案包含裸资产名',
    /照片\+视频\+裸资产名业务删除链路端到端通过/.test(pyDel));

  /* ---------------- 汇总 ---------------- */
  console.log('\n============================================');
  console.log('  通过 ' + pass + ' / 失败 ' + fails.length);
  if (fails.length) {
    fails.forEach((f) => console.log('  ✗ ' + f));
    process.exit(1);
  }
  console.log('  V10.33.6 COS 媒体真删 回归全部通过');
})();
