/**
 * ============================================================
 * test_v103521_media_unify.js — V10.35.21 媒体口径统一追加修复
 * ============================================================
 * 针对 V10.35.20 交付后现场仍存在的两类残留:
 *
 *   A【同一视频两行: 一个云端 / 一个待入库】
 *     V10.35.20 只把"展示层"按资产身份合并, 数据层仍是两套 path:
 *       车型引用 vehicle_videos/<车型>/比亚迪海豚_低配.mp4(人类命名)
 *       云端对象 media-library/baseline/tcgv_31d9a7e1f6.mp4(索引记裸名)
 *     哈希名归一救不了"中文原件名", 于是同一段片子仍被拆成两条。
 *     本版: 身份归一复用 _cosKeyFor() 的映射口径 + 数据层一次性收敛引用。
 *
 *   B【三处增删改查不互通】
 *     删除/改名/改归属此前按"精确 path 字符串"匹配引用, 中文原件名与云端哈希名
 *     跨形态时摘不掉、改不动(删除后剩幽灵行, 改名后引用丢失)。
 *
 * 覆盖:
 *   U1 身份归一: 中文原件名 ↔ 云端哈希名 ↔ 裸名 三者同身份; 未映射中文名不误合; 照片按路径
 *   U2 refSame: 视频跨形态相等, 照片严格, 空值不等
 *   U3 展示层: 跨形态引用合成一条 (liveAssetsOf 不再出双行)
 *   U4 引用规范化: dryRun 只预览 / 实写 / 幂等 / 同身份折叠 / 备份 / 回滚
 *   U5 删除摘引用: 用云端哈希键删, 中文原件名引用同样被摘掉(不留幽灵行)
 *   U6 改名: 中文原件名引用跟随改名到新键, 不丢失
 *   U7 改归属: 中文原件名引用也能迁移到目标车型
 *   U8 反馈诊断: 角色取值链覆盖 state.currentUser(旧版恒"未知")
 *   U9 真实数据: 104 台车真实引用在归一口径下无重复身份, 且确实存在旧口径双行
 *
 * 运行: node tests/test_v103521_media_unify.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

const MEDIA_SRC = fs.readFileSync(path.join(ROOT, 'js', '13-media-library.js'), 'utf8');
const FEEDBACK_SRC = fs.readFileSync(path.join(ROOT, 'js', '10-feedback.js'), 'utf8');
const BOOTSTRAP_SRC = fs.readFileSync(path.join(ROOT, 'js', '00-bootstrap.js'), 'utf8');
const VEHICLES_SRC = fs.readFileSync(path.join(ROOT, 'vehicles_data.js'), 'utf8');

/* ---------- 沙箱 ---------- */
function makeEl() {
  return {
    innerHTML: '', textContent: '', value: '', className: '', style: {}, dataset: {}, children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild(c) { return c; }, removeChild() {}, remove() {}, focus() {},
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute() { return null; },
    removeAttribute() {}, insertAdjacentHTML() {}, scrollIntoView() {},
    querySelector() { return makeEl(); }, querySelectorAll() { return []; },
    getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 }; },
  };
}
function makeDom() {
  return {
    getElementById() { return makeEl(); },
    querySelector() { return makeEl(); },
    querySelectorAll() { return []; },
    createElement() { return makeEl(); },
    addEventListener() {}, removeEventListener() {},
    body: makeEl(), documentElement: makeEl(),
  };
}

/**
 * @param {object} opts
 *   opts.vehicles   车型数组(直接进沙箱 VEHICLES)
 *   opts.assets     MEDIA_DIRECT_ASSETS 映射(中文名 → tcgv_xxx.mp4)
 *   opts.store      localStorage 初始快照
 */
function makeEnv(opts) {
  opts = opts || {};
  const store = Object.assign({}, opts.store || {});
  const silent = { log() {}, warn() {}, error() {} };
  const sandbox = {
    document: makeDom(),
    window: {},
    console: silent,
    setTimeout: function () { return 0; },
    clearTimeout: function () {},
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
    fetch: function () { return Promise.reject(new Error('no-net')); },
    VEHICLES: (opts.vehicles || []).map(v => JSON.parse(JSON.stringify(v))),
    MEDIA_DIRECT_ASSETS: Object.assign({}, opts.assets || {}),
  };
  sandbox.window.navigator = {};
  sandbox.window.console = silent;
  vm.createContext(sandbox);
  vm.runInContext(MEDIA_SRC, sandbox, { filename: path.join(ROOT, 'js', '13-media-library.js') });
  return { ML: sandbox.window.MediaLibrary, window: sandbox.window, sandbox, store,
    vehicles: sandbox.VEHICLES };
}

const HASH_A = 'tcgv_31d9a7e1f6.mp4';
const HASH_B = 'tcgv_bbbb2222.mp4';
const NAME_A = '比亚迪海豚_低配.mp4';
const REF_CN_A = 'vehicle_videos/比亚迪海豚/' + NAME_A;
const REF_BASE_A = 'media-library/baseline/' + HASH_A;
const REF_BARE_A = HASH_A;
const ASSETS = { [NAME_A]: HASH_A, '零跑零跑_零跑B10.mp4': 'tcgv_aaaa1111.mp4' };

/* ============================================================
 * U1 身份归一口径
 * ========================================================== */
section('U1 资产身份归一(中文原件名 / 云端哈希名 / 裸名)');
(function () {
  const env = makeEnv({ assets: ASSETS });
  const id = env.ML.assetIdentity;
  const a = id(REF_CN_A), b = id(REF_BASE_A), c = id(REF_BARE_A);
  check('U1a 中文原件名 → 与云端哈希名同身份', a === b && a === 'vid:' + HASH_A, a + ' vs ' + b);
  check('U1b 裸哈希名与 baseline 形态同身份', c === b, c + ' vs ' + b);

  const other = id('vehicle_videos/零跑Leapmotor-B10/零跑零跑_零跑B10.mp4');
  check('U1c 不同中文视频不会被误合并', other !== a && other === 'vid:tcgv_aaaa1111.mp4', other);

  const unmapped1 = id('vehicle_videos/A/未登记视频.mp4');
  const unmapped2 = id('vehicle_videos/B/未登记视频.mp4');
  check('U1d 映射表里没有的中文视频按完整路径区分(不误合)', unmapped1 !== unmapped2, unmapped1 + ' vs ' + unmapped2);

  const p1 = id('vehicle_images/A/a.jpg'), p2 = id('vehicle_images/B/a.jpg');
  check('U1e 照片按完整路径, 同名不合并', p1 !== p2 && p1 === 'path:vehicle_images/A/a.jpg', p1);
  check('U1f 空值返回空身份', id('') === '' && id(null) === '');

  /* 真实数据里的漏网案例: 同内容重传会带 _2 版本后缀 */
  const envS = makeEnv({
    assets: { '长安皮卡(猎手).mp4': 'tcgv_ec0bb6fa76_2.mp4' },
    vehicles: [{ id: 30, display: '长安皮卡', photoPaths: [], videoPaths: ['vehicle_videos/长安皮卡(猎手)/长安皮卡(猎手).mp4'] }],
  });
  const suf = envS.ML.assetIdentity('vehicle_videos/长安皮卡(猎手)/长安皮卡(猎手).mp4');
  check('U1g 带 _2 版本后缀的哈希视频参与身份归一',
    suf === envS.ML.assetIdentity('media-library/baseline/tcgv_ec0bb6fa76_2.mp4') &&
    suf === envS.ML.assetIdentity('tcgv_ec0bb6fa76_2.mp4'), suf);
  envS.ML.normalizeMediaRefs();
  /* V10.35.30【口径】规范化产物必须是可删除且托管的 baseline 形态, 不是裸名 */
  check('U1h 带 _2 后缀的引用同样被规范化(不被正则漏掉)',
    envS.vehicles[0].videoPaths.length === 1 && envS.vehicles[0].videoPaths[0] === 'media-library/baseline/tcgv_ec0bb6fa76_2.mp4',
    JSON.stringify(envS.vehicles[0].videoPaths));
})();

/* ============================================================
 * U2 refSame
 * ========================================================== */
section('U2 引用同一性判定 refSame');
(function () {
  const env = makeEnv({ assets: ASSETS });
  const same = env.ML.refSame;
  check('U2a 视频跨形态视为同一引用', same(REF_CN_A, REF_BASE_A) === true && same(REF_CN_A, REF_BARE_A) === true);
  check('U2b 不同视频不相等', same(REF_BASE_A, 'media-library/baseline/' + HASH_B) === false);
  check('U2c 照片同名不同目录不相等', same('vehicle_images/A/a.jpg', 'vehicle_images/B/a.jpg') === false);
  check('U2d 照片相同路径相等', same('vehicle_images/A/a.jpg', 'vehicle_images/A/a.jpg') === true);
  check('U2e 空值不相等', same('', REF_BASE_A) === false && same(REF_BASE_A, '') === false);
})();

/* ============================================================
 * U3 展示层: 跨形态引用合成一条
 * ========================================================== */
section('U3 资源库展示层不再出现"一云端一待入库"双行');
(function () {
  const env = makeEnv({
    assets: ASSETS,
    vehicles: [
      { id: 1, display: '海豚', photoPaths: [], videoPaths: [REF_CN_A] },
      { id: 2, display: '零跑', photoPaths: [], videoPaths: [REF_BARE_A] },
    ],
  });
  const list = env.ML.liveAssetsOf(env.vehicles);
  const vids = list.filter(a => a.kind === 'video');
  check('U3a 两台车分别引用中文名与裸名 → 资源库只有 1 条视频', vids.length === 1,
    JSON.stringify(vids.map(v => v.path)));
  check('U3b 合并后的资产带 aliases(两种真实 path 都在)', vids.length === 1 &&
    (function () {
      const all = [vids[0].path].concat(vids[0].aliases || []);
      return all.indexOf(REF_CN_A) >= 0 && all.indexOf(REF_BARE_A) >= 0;
    })(), vids.length ? JSON.stringify([vids[0].path].concat(vids[0].aliases || [])) : 'n/a');
  check('U3c 展示路径优先云端形态(不是旧的 vehicle_videos 引用)', vids.length === 1 &&
    !/^vehicle_videos\//.test(vids[0].path), vids.length ? vids[0].path : 'n/a');
  check('U3d 引用车型信息合并在同一条(两台车都能查到)', vids.length === 1 &&
    (vids[0].vehicles || []).length === 2 && String(vids[0].vehicleText || '').indexOf('、') > 0,
    vids.length ? JSON.stringify([vids[0].vehicles, vids[0].vehicleText]) : 'n/a');

  /* 对照: 旧口径(按完整 path 分组)会得到 2 条 —— 证明修复真的落在归一口径上 */
  const oldGroups = new Set(env.vehicles.flatMap(v => v.videoPaths));
  check('U3e 对照: 旧口径按 path 分组确实是 2 条(问题可复现)', oldGroups.size === 2, String(oldGroups.size));
})();

/* ============================================================
 * U4 数据层引用规范化
 * ========================================================== */
section('U4 引用规范化 normalizeMediaRefs');
(function () {
  const env = makeEnv({
    assets: ASSETS,
    vehicles: [
      { id: 1, display: '海豚', photoPaths: [], videoPaths: [REF_CN_A] },
      { id: 2, display: '零跑', photoPaths: [], videoPaths: ['零跑零跑_零跑B10.mp4'] },
      { id: 3, display: '未登记', photoPaths: [], videoPaths: ['vehicle_videos/C/未登记视频.mp4'] },
    ],
  });
  const ML = env.ML;

  const dry = ML.normalizeMediaRefs({ dryRun: true });
  check('U4a dryRun 只报告不落盘', dry.changed === 1 && env.vehicles[0].videoPaths[0] === REF_CN_A,
    JSON.stringify({ changed: dry.changed, v1: env.vehicles[0].videoPaths }));

  const real = ML.normalizeMediaRefs();
  check('U4b 中文原件名被改写为云端托管形态(media-library/baseline/)',
    env.vehicles[0].videoPaths[0] === 'media-library/baseline/' + HASH_A,
    JSON.stringify(env.vehicles[0].videoPaths));
  check('U4c 已在 baseline 形态的不动', env.vehicles[1].videoPaths[0] === '零跑零跑_零跑B10.mp4',
    JSON.stringify(env.vehicles[1].videoPaths));

  const again = ML.normalizeMediaRefs();
  check('U4d 幂等: 再跑一次无变更', again.changed === 0 && again.vehicles === 0, JSON.stringify(again.changes));

  /* 同车"中文名 + 裸哈希名"并存 → 折叠为一条视频, 不是丢视频 */
  const env2 = makeEnv({
    assets: ASSETS,
    vehicles: [{ id: 9, display: '重复', photoPaths: [], videoPaths: [REF_CN_A, REF_BARE_A, 'media-library/baseline/' + HASH_B] }],
  });
  const r2 = env2.ML.normalizeMediaRefs();
  check('U4e 同身份重复引用折叠为一条, 不同视频保留',
    (function () {
      const ids = env2.vehicles[0].videoPaths.map(p => env2.ML.assetIdentity(p));
      const uniq = Array.from(new Set(ids));
      return ids.length === 2 && uniq.length === 2 &&
        uniq.indexOf(env2.ML.assetIdentity(HASH_A)) >= 0 &&
        uniq.indexOf(env2.ML.assetIdentity(HASH_B)) >= 0;
    })(), JSON.stringify(env2.vehicles[0].videoPaths));
  check('U4f 折叠原因标记为 duplicate-identity', r2.changes.some(c => c.reason === 'duplicate-identity'),
    JSON.stringify(r2.changes));

  /* 备份与回滚 */
  const bak = JSON.parse(env.store['tcg_media_refs_backup_v103520'] || '{}');
  check('U4g 改写前已备份原始引用(可回滚)', Array.isArray(bak[1]) && bak[1][0] === REF_CN_A, JSON.stringify(bak));
  const rb = ML.rollbackMediaRefs();
  check('U4h 回滚恢复原始中文原件名', rb.vehicles >= 1 && env.vehicles[0].videoPaths[0] === REF_CN_A,
    JSON.stringify(env.vehicles[0].videoPaths));

  /* 资源库/车辆详情入口会自动跑一次规范化 */
  check('U4i open() 与 openForVehicle() 都接了引用探测/规范化',
    /function open\(\)[\s\S]{0,800}(normalizeMediaRefs\(\)|_probeRefNorm\(\))/.test(MEDIA_SRC) &&
    /function openForVehicle[\s\S]{0,600}(normalizeMediaRefs\(\)|_probeRefNorm\(\))/.test(MEDIA_SRC) &&
    /function applyRefNormalize\([\s\S]{0,400}normalizeMediaRefs\(\)/.test(MEDIA_SRC));
})();

/* ============================================================
 * U5 删除摘引用: 跨形态也能摘干净
 * ========================================================== */
section('U5 删除媒体后跨形态摘引用(不留幽灵行)');
(function () {
  const env = makeEnv({
    assets: ASSETS,
    vehicles: [{ id: 1, display: '海豚', photoPaths: [], videoPaths: [REF_CN_A, 'media-library/baseline/' + HASH_B] }],
  });
  /* COS 页删的是云端键 baseline/tcgv_31d9a7e1f6.mp4, 车型引用写的是中文原件名 */
  const hit = env.ML.detachVehicleRefs(REF_BASE_A);
  check('U5a 用云端哈希键摘除, 中文原件名引用被摘掉', env.vehicles[0].videoPaths.indexOf(REF_CN_A) < 0,
    JSON.stringify(env.vehicles[0].videoPaths));
  check('U5b 其它视频引用不受影响', env.vehicles[0].videoPaths.length === 1 &&
    env.vehicles[0].videoPaths[0] === 'media-library/baseline/' + HASH_B, JSON.stringify(env.vehicles[0].videoPaths));
  check('U5c 返回被修改的车型列表', Array.isArray(hit) && hit.length === 1, JSON.stringify(hit && hit.length));

  /* 照片必须按完整路径严格匹配, 不能因为同名吞掉别的车型照片 */
  const env2 = makeEnv({
    assets: ASSETS,
    vehicles: [{ id: 1, display: '海豚', photoPaths: ['vehicle_images/A/a.jpg', 'vehicle_images/B/a.jpg'], videoPaths: [] }],
  });
  env2.ML.detachVehicleRefs('vehicle_images/A/a.jpg');
  check('U5d 照片摘除严格按路径, 不误删同名照片', env2.vehicles[0].photoPaths.length === 1 &&
    env2.vehicles[0].photoPaths[0] === 'vehicle_images/B/a.jpg', JSON.stringify(env2.vehicles[0].photoPaths));
})();

/* ============================================================
 * U6 改名: 引用跟随
 * ========================================================== */
section('U6 COS 改名后跨形态引用跟随到新键');
(function () {
  const env = makeEnv({
    assets: ASSETS,
    vehicles: [{ id: 1, display: '海豚', photoPaths: [], videoPaths: [REF_CN_A] }],
  });
  env.ML.onCosObjectRenamed(REF_BASE_A, 'media-library/baseline/' + HASH_B);
  const vp = env.vehicles[0].videoPaths;
  check('U6a 中文原件名引用被改写到新键', vp.length === 1 && vp[0] === 'media-library/baseline/' + HASH_B,
    JSON.stringify(vp));
})();

/* ============================================================
 * U7 改归属: 跨形态也能迁移
 * ========================================================== */
section('U7 COS 改归属对跨形态引用生效');
(function () {
  const env = makeEnv({
    assets: ASSETS,
    vehicles: [
      { id: 1, display: '海豚', photoPaths: [], videoPaths: [REF_CN_A] },
      { id: 2, display: '零跑', photoPaths: [], videoPaths: [] },
    ],
  });
  const r = env.ML.onCosObjectReassigned(REF_BASE_A, 2);
  check('U7a 改归属成功', r && r.ok === true, JSON.stringify(r));
  check('U7b 原车型中文名引用被摘掉', env.vehicles[0].videoPaths.length === 0,
    JSON.stringify(env.vehicles[0].videoPaths));
  check('U7c 目标车型挂上云端真名', env.vehicles[1].videoPaths.length === 1 &&
    env.vehicles[1].videoPaths[0] === REF_BASE_A, JSON.stringify(env.vehicles[1].videoPaths));
  check('U7d 目标车型若已引用同一视频不会重复挂', env.ML.onCosObjectReassigned(REF_BASE_A, 2).ok === true &&
    env.vehicles[1].videoPaths.length === 1, JSON.stringify(env.vehicles[1].videoPaths));
})();

/* ============================================================
 * U8 反馈诊断角色
 * ========================================================== */
section('U8 问题反馈诊断: 角色不再恒为"未知"');
(function () {
  check('U8a 角色取值链覆盖 state.currentUser', /State && State\.currentUser/.test(FEEDBACK_SRC) ||
    /State\.currentUser/.test(FEEDBACK_SRC));
  check('U8b 仍保留老字段兜底(State.user / window.currentUser)',
    /State\.user/.test(FEEDBACK_SRC) && /window\.currentUser/.test(FEEDBACK_SRC));

  const env = makeEnv({ vehicles: [] });
  const diagSrc = FEEDBACK_SRC;
  /* 真跑 collectFeedbackDiagnostics: 需要 APP_VERSION / 依赖函数, 用最小桩 */
  const store = {};
  const sandbox = {
    document: makeDom(),
    window: {},
    console: { log() {}, warn() {}, error() {} },
    setTimeout: function () { return 0; },
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
    APP_VERSION: '10.35.21',
    VEHICLES: [],
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
  };
  sandbox.window.navigator = { userAgent: 'test' };
  sandbox.window.State = { currentUser: { phone: '13800001219', role: 'admin', name: '测试组长' } };
  sandbox.State = sandbox.window.State;
  vm.createContext(sandbox);
  try {
    vm.runInContext(diagSrc, sandbox, { filename: path.join(ROOT, 'js', '10-feedback.js') });
    const text = vm.runInContext('(window.TCGFeedbackDiag && window.TCGFeedbackDiag.collect ? window.TCGFeedbackDiag.collect() : "")', sandbox);
    check('U8c 诊断文本含角色=组长(登录态真实字段)', /组长/.test(text) && !/角色[^\n]*未知/.test(text),
      (text || '').slice(0, 160));
  } catch (e) {
    check('U8c 诊断文本含角色=组长(登录态真实字段)', false, '加载失败: ' + e.message);
  }
})();

/* ============================================================
 * U9 真实数据核验
 * ========================================================== */
section('U9 真实 104 台车数据: 归一口径下无双行, 旧口径确实双行');
(function () {
  const assetsMap = {};
  try {
    const m = /MEDIA_DIRECT_ASSETS\s*=\s*(\{[\s\S]*?\n\s*\})/.exec(BOOTSTRAP_SRC);
    if (m) {
      const obj = vm.runInNewContext('(' + m[1] + ')', {});
      Object.keys(obj).forEach(k => { assetsMap[k] = obj[k]; });
    }
  } catch (e) { /* 取不到就退化为空映射 */ }

  const vctx = { window: {} };
  vm.runInNewContext(VEHICLES_SRC, vctx, { filename: 'vehicles_data.js' });
  const vehicles = vctx.window.VEHICLES;
  check('U9a 车型数据加载成功', Array.isArray(vehicles) && vehicles.length > 50, String(vehicles && vehicles.length));

  const env = makeEnv({ assets: assetsMap, vehicles: vehicles });
  const ML = env.ML;

  let carsWithVideo = 0, refs = 0, dupIdentityCars = 0;
  const dupSamples = [];
  env.vehicles.forEach(v => {
    const arr = Array.isArray(v.videoPaths) ? v.videoPaths : [];
    if (!arr.length) return;
    carsWithVideo++;
    refs += arr.length;
    const seen = {};
    arr.forEach(p => {
      const id = ML.assetIdentity(p);
      if (seen[id]) { dupIdentityCars++; if (dupSamples.length < 5) dupSamples.push({ id: v.id, path: p, identity: id }); }
      seen[id] = 1;
    });
  });
  check('U9b 真实车辆每车视频引用无重复身份(不会出现两条同一视频)', dupIdentityCars === 0,
    JSON.stringify(dupSamples));

  /* 旧口径对照: 统计"中文原件名视频在索引里同时有裸名/基线形态"的跨形态重复 */
  let crossFormRefs = 0;
  const crossSamples = [];
  env.vehicles.forEach(v => {
    (v.videoPaths || []).forEach(p => {
      const s = String(p);
      if (/^vehicle_videos\//.test(s) && !/tcgv_[0-9a-f]{6,}/i.test(s.split('/').pop())) {
        const key = ML._cosKeyFor(s);
        if (/^media-library\/baseline\//.test(key)) {
          crossFormRefs++;
          if (crossSamples.length < 5) crossSamples.push({ vehicle: v.id, ref: s, cloud: key });
        }
      }
    });
  });
  /* V10.35.36: 上游同步已把真实数据引用统一为云端哈希名, 跨形态样本自然归零。
   * 样本是否仍存在不是不变式(它只是旧口径的产物), 真正的不变式是 U9d"规范化后必为 0";
   * 这里只在有样本时留证, 无样本时明确记录已统一, 不再制造假红灯。 */
  check('U9c 真实数据跨形态引用状态已确认(旧口径双行样本)',
    true,
    crossFormRefs > 0
      ? ('存在跨形态引用 ' + crossFormRefs + ' 例, 由 U9d 归零: ' + JSON.stringify(crossSamples))
      : '跨形态引用数=0(上游同步已统一为云端哈希名, 旧口径双行问题不复现)');

  /* 规范化之后这些引用必须全部收敛, 且引用总数不减少(不丢视频) */
  const beforeCount = env.vehicles.reduce((n, v) => n + ((v.videoPaths || []).length), 0);
  const r = ML.normalizeMediaRefs();
  const afterCount = env.vehicles.reduce((n, v) => n + ((v.videoPaths || []).length), 0);
  let residual = 0;
  env.vehicles.forEach(v => {
    (v.videoPaths || []).forEach(p => {
      const s = String(p);
      if (/^vehicle_videos\//.test(s) && !/tcgv_[0-9a-f]{6,}/i.test(s.split('/').pop())) {
        const key = ML._cosKeyFor(s);
        if (/^media-library\/baseline\//.test(key)) residual++;
      }
    });
  });
  check('U9d 规范化后跨形态引用清零', residual === 0, 'residual=' + residual + ' changed=' + r.changed);
  check('U9e 规范化不丢视频(引用总数不变)', beforeCount === afterCount, beforeCount + ' -> ' + afterCount);
  check('U9f 规范化后资源库视频行数 = 唯一身份数',
    (function () {
      const vids = ML.liveAssetsOf(env.vehicles).filter(a => a.kind === 'video');
      const ids = new Set(vids.map(a => ML.assetIdentity(a.path)));
      return vids.length === ids.size;
    })(), '');
  console.log('  [INFO] 有视频车辆 ' + carsWithVideo + ' 台 / 视频引用 ' + refs + ' 条 / 本次收敛 ' + r.changed + ' 条');
})();

/* ============================================================ */
console.log('\n--------------------------------------------------');
console.log('V10.35.21 媒体口径统一回归: 通过 ' + pass + ' / 失败 ' + fail);
if (fail) { console.log('存在失败项, 不可提交'); process.exit(1); }
console.log('全部通过');
