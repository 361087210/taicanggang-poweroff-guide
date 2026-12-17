#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * test_v10335_cloud_chain.js — V10.33.5「云端同步真打通 + COS 真删除」回归
 * ============================================================
 * 现场两个症状:
 *   S1 「云端同步并未真正打通」
 *      根因: media_library.json 随包发布, App 永远优先读本地那份;
 *            CI 每 15 分钟重建的新索引(已剔除删除项)永远进不到 App,
 *            于是车型/COS/云端索引都更新了, 资源库界面还是旧快照。
 *   S2 「COS 无法成功删除媒体」
 *      根因: 视频的引用路径(vehicle_videos/<车型>/<原名>.mp4)与 COS 对象键
 *            (media-library/baseline/<tcgv_hash>.mp4)不是同一个字符串,
 *            旧代码 remove(path) 删的是不存在的 key, 404 又被当成幂等成功。
 *            照片路径恰好等于 key, 所以只有视频"删不掉还显示成功"。
 *
 * 运行: node tests/test_v10335_cloud_chain.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const LIB = fs.readFileSync(path.join(ROOT, 'js', '13-media-library.js'), 'utf8');

let pass = 0;
const fails = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fails.push(name + (extra ? ' -> ' + extra : '')); console.log('  [FAIL] ' + name); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

/* ---------------- 沙箱 ---------------- */
const store = {};
const sandbox = {
  window: {},
  console: console,
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
  document: {
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    getElementById: function () { return null; },
    createElement: function () { return { style: {}, appendChild: function () {}, setAttribute: function () {} }; },
    addEventListener: function () {},
    body: { appendChild: function () {}, classList: { add: function () {}, remove: function () {} } },
  },
  localStorage: {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  },
  fetch: function () { return Promise.reject(new Error('no net')); },
  VEHICLES: [],
  markLocalDirty: function () {},
  persistVehicles: function () { return Promise.resolve(); },
  canEdit: function () { return true; },
  /* 视频原名 → Release 资产名(与 00-bootstrap.js 同结构) */
  MEDIA_DIRECT_ASSETS: {
    '通用断电视频.mp4': 'tcgv_aaa111.mp4',
    '上汽名爵_ZS_HS_EHS_PHEV_.mp4': 'tcgv_104bb1ef84.mp4',
  },
  /* 归一化 + 别名(与 00-bootstrap.js 同语义, 仅供模块内分支调用) */
  _normMediaKey: function (s) {
    return String(s || '').replace(/\.[a-z0-9]+$/i, '')
      .replace(/[^\w\u4e00-\u9fa5]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
  },
  _mediaAliasByPrefix: function (q) {
    if (!q) return null;
    if (q.indexOf('上汽名爵_zs_hs_ehs_phev') === 0) return 'tcgv_104bb1ef84.mp4';
    return null;
  },
};
sandbox.window.navigator = {};
sandbox.window.localStorage = sandbox.localStorage;
vm.createContext(sandbox);
vm.runInContext(LIB, sandbox, { filename: path.join(ROOT, 'js', '13-media-library.js') });
const ML = sandbox.window.MediaLibrary;
/* DOM 相关副作用不应影响本测试 */
vm.runInContext('render = function(){}; _toast = function(){}; closeDeleteChoice = function(){}; closePreview = function(){};', sandbox);
/* 模块是 IIFE, 内部函数只能通过 window.MediaLibrary 导出访问 */
const K = (p) => ML._cosKeyFor(p);
const DEL = (p) => ML._cosDeleteVerified(p);

/* ---------------- S1: 路径 → COS 键 ---------------- */
section('S1 媒体路径到 COS 对象键的转换');
check('S1a 模块加载', !!ML);
check('S1b 照片路径即键(不做任何改写)',
  K('vehicle_images/比亚迪海豹(海豹EV)/image13.jpeg') === 'vehicle_images/比亚迪海豹(海豹EV)/image13.jpeg');
check('S1c 已是 baseline 键时原样返回',
  K('media-library/baseline/tcgv_abc.mp4') === 'media-library/baseline/tcgv_abc.mp4');
check('S1d 视频原名精确命中资产表 → baseline/<asset>',
  K('vehicle_videos/通用车/通用断电视频.mp4') === 'media-library/baseline/tcgv_aaa111.mp4',
  K('vehicle_videos/通用车/通用断电视频.mp4'));
check('S1e 文件名带括号后缀漂移时靠前缀别名解析到同一资产',
  K('vehicle_videos/上汽名爵/上汽名爵_ZS_HS_EHS_PHEV_(1).mp4') === 'media-library/baseline/tcgv_104bb1ef84.mp4',
  K('vehicle_videos/上汽名爵/上汽名爵_ZS_HS_EHS_PHEV_(1).mp4'));
check('S1f 无法映射时不瞎猜, 原样返回交给后台队列',
  K('vehicle_videos/未知车/unknown.mp4') === 'vehicle_videos/未知车/unknown.mp4');
check('S1g 空值安全', K('') === '' && K(null) === '');

/* ---------------- S2: 删除后 HEAD 复核 ---------------- */
section('S2 COS 删除必须 HEAD 复核(不再靠 remove 是否抛错)');
function stubCos(removeImpl, headImpl) {
  sandbox.window.TCG_COS = {
    remove: removeImpl,
    head: headImpl,
  };
}
(async function () {
  stubCos(
    () => Promise.resolve({ ok: true, alreadyAbsent: false }),
    () => Promise.resolve({ exists: false })
  );
  let r = await DEL('vehicle_videos/通用车/通用断电视频.mp4');
  check('S2a remove 成功 + HEAD 不存在 → ok 且 verified',
    r.ok === true && r.verified === true, JSON.stringify(r));
  check('S2b 删除用的是映射后的真实键(不是车型引用路径)',
    r.key === 'media-library/baseline/tcgv_aaa111.mp4', r.key);

  stubCos(
    () => Promise.resolve({ ok: true, alreadyAbsent: true }),
    () => Promise.resolve({ exists: true })
  );
  r = await DEL('vehicle_videos/通用车/通用断电视频.mp4');
  check('S2c 404 假成功被识破: HEAD 仍存在 → 判定失败', r.ok === false, JSON.stringify(r));
  check('S2d 失败原因写明复核仍存在', /复核仍存在/.test(r.reason || ''), r.reason);

  stubCos(() => Promise.reject(new Error('AccessDenied')), () => Promise.resolve({ exists: true }));
  r = await DEL('vehicle_images/x/y.jpeg');
  check('S2e remove 抛错 → 失败并透出原因', r.ok === false && /AccessDenied/.test(r.reason || ''), JSON.stringify(r));

  stubCos(() => Promise.resolve({ ok: true }), () => Promise.reject(new Error('head down')));
  r = await DEL('vehicle_images/x/y.jpeg');
  check('S2f HEAD 不可用时不否决删除结果(交给后台二次核验)',
    r.ok === true && r.verified === false, JSON.stringify(r));

  /* ---------------- S3: 接线 ---------------- */
  section('S3 彻底删除入口接线');
  const RH = (LIB.match(/async function runHardDelete[\s\S]{0,4000}/) || [''])[0];
  check('S3a runHardDelete 段内不再直接 remove(path)', !/TCG_COS\.remove\(path\)/.test(RH), RH.slice(0, 80));
  check('S3a2 回收站 purgeFromTrash 也走真键 + HEAD 复核',
    /purgeFromTrash[\s\S]{0,2500}?_cosDeleteVerified\(path\)/.test(LIB));
  check('S3a3 上传失败回滚用真实键删除', /TCG_COS\.remove\(_cosKeyFor\(rowPath\)\)/.test(LIB));
  check('S3b runHardDelete 改用 _cosDeleteVerified(path)',
    /const del = await _cosDeleteVerified\(path\)/.test(LIB));
  check('S3c 视频真实键与引用路径不同时登记资产名墓碑',
    /cosKey !== path[\s\S]{0,200}?registryTombstone\(asset, 'cos_asset_alias'/.test(LIB));
  check('S3d 资产名墓碑同时在回收站留痕(markPurged(asset))',
    /registryTombstone\(asset, 'cos_asset_alias'[\s\S]{0,120}?markPurged\(asset\)/.test(LIB));
  check('S3e 结果对象透出 cosKey 便于现场排查',
    /out\.cosKey = cosKey/.test(LIB));
  check('S3f 无 COS 直删权限时不影响主流程(仍提交云端队列)',
    /当前身份无 COS 直删权限/.test(LIB));

  /* ---------------- S4: 索引云端跟进 ---------------- */
  section('S4 云端索引必须能进到 App');
  const OLD = { generatedAt: '2026-12-01T00:00:00.000Z', assets: [{ path: 'a' }] };
  const NEW = { generatedAt: '2026-12-17T00:00:00.000Z', assets: [{ path: 'a' }, { path: 'b' }] };
  sandbox.__remote = NEW;
  sandbox.__remoteCalls = 0;
  sandbox.__local = OLD;
  const REMOTE_URL = 'https://361087210.github.io/taicanggang-poweroff-guide/media_library.json';
  const pushStubs = () => vm.runInContext(
    'fetch = function(url){' +
    '  if(String(url).indexOf("361087210.github.io") >= 0){ __remoteCalls++; return Promise.resolve({ ok:true, json:function(){ return Promise.resolve(__remote); } }); }' +
    '  return Promise.resolve({ ok:true, json:function(){ return Promise.resolve(__local); } });' +
    '};', sandbox);

  // 首屏: 本地索引命中 → 后台跟进线上更新的索引
  pushStubs();
  await ML.ensureIndex(false);
  await new Promise((r) => setTimeout(r, 40));
  let st = ML.indexState();
  check('S4a 首屏先用本地索引(不阻塞)', st.checked === true && st.assets === 2 && st.generatedAt === NEW.generatedAt,
    JSON.stringify(st));
  check('S4b 线上更新后索引被替换并记录时间戳',
    ML.indexState().stamp === NEW.generatedAt, ML.indexState().stamp);
  check('S4c 后台跟进确实请求了线上索引', sandbox.__remoteCalls === 1, 'calls=' + sandbox.__remoteCalls);

  // 线上更旧 → 不覆盖
  sandbox.__local = OLD; sandbox.__remote = OLD; sandbox.__remoteCalls = 0; pushStubs();
  await ML.ensureIndex(true);
  await new Promise((r) => setTimeout(r, 40));
  const afterOld = ML.indexState();
  check('S4d 线上索引更旧 → 不覆盖本地', afterOld.generatedAt === NEW.generatedAt, JSON.stringify(afterOld));

  // 同一会话只比对一次
  sandbox.__remote = NEW; sandbox.__remoteCalls = 0; pushStubs();
  sandbox.__local = OLD;
  await ML.pullCloudIndexIfNewer();
  await ML.pullCloudIndexIfNewer();
  check('S4e 同一会话只比对一次(避免反复拉取)', sandbox.__remoteCalls <= 1, 'calls=' + sandbox.__remoteCalls);

  // force 可以强制重比
  sandbox.__remote = { generatedAt: '2026-12-20T00:00:00.000Z', assets: [{ path: 'z' }] };
  sandbox.__remoteCalls = 0;
  const forced = await ML.pullCloudIndexIfNewer({ force: true });
  check('S4f force 强制重新比对云端', forced === true && ML.indexState().assets === 1 && sandbox.__remoteCalls === 1,
    JSON.stringify(ML.indexState()));

  // 线上格式异常 → 不动
  sandbox.__remote = {}; pushStubs();
  const bad = await ML.pullCloudIndexIfNewer({ force: true });
  check('S4g 线上格式异常 → 保持现有索引不崩', bad === false && ML.indexState().assets === 1);

  // 离线 → 不崩
  sandbox.__remoteCalls = 0;
  vm.runInContext('fetch = function(url){ if(String(url).indexOf("361087210.github.io") >= 0) return Promise.reject(new Error("offline")); return Promise.resolve({ ok:true, json:function(){ return Promise.resolve(__local); } }); };', sandbox);
  const off = await ML.pullCloudIndexIfNewer({ force: true });
  check('S4h 离线时静默失败, 不影响本地索引', off === false && ML.indexState().assets === 1);

  check('S4i 首屏用本地索引后触发后台跟进(不阻塞渲染)',
    /_data = j; _indexPromise = null;[\s\S]{0,220}?Promise\.resolve\(\)\.then\(pullCloudIndexIfNewer\)/.test(LIB));
  check('S4j 用户点「刷新」会强制重新比对云端',
    /if\(force\)\{[\s\S]{0,160}?pullCloudIndexIfNewer\(\{ force: true \}\)/.test(LIB));

  /* ---------------- 汇总 ---------------- */
  console.log('\n============================================');
  if (fails.length) {
    console.log('V10.33.5 云端链路回归: ' + pass + ' passed, ' + fails.length + ' failed');
    fails.forEach((f) => console.log('  FAILED: ' + f));
    process.exit(1);
  }
  console.log('V10.33.5 云端链路回归: ' + pass + ' passed, 0 failed');
})().catch((e) => {
  console.log('\n[FAIL] 测试执行异常: ' + (e && e.stack || e));
  process.exit(1);
});
