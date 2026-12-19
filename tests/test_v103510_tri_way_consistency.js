/**
 * ============================================================
 * test_v103510_tri_way_consistency.js — 三向媒体闭环状态口径回归
 * ============================================================
 * 背景（安卓模拟器 v10.35.9 三向实测发现）:
 *   同一份媒体，从「车型详情上传」后资源库显示「待入库 · 云端✗」，
 *   而从「资源库上传」后显示「正常 · 云端✓」。三个入口对同一份文件给两种答案，
 *   跨端媒体引用一致性在展示层是断的。根因有三条:
 *     ① liveAssetsOf() 对车型 photoPaths/videoPaths 的引用一律给 status:'new'，
 *        而 'new' 的徽标文案正是「待入库」（详情上传的媒体永远进不了这个状态机）;
 *     ② 只有资源库上传顺手写 _cloud.byPath，车型详情 / COS 页上传只写登记表;
 *     ③ allAssets() 拿增量 byPath 当"云端全量存在性"，未命中即判 absent。
 *
 * 修复口径（V10.35.10）:
 *   _applyKnownCloudState()：登记表在册(未删/未清) 或 byPath 命中 → present + status 归 ok;
 *   只有完整云端核对(_cloud.checked) 之后，byPath 缺失才允许判 absent。
 *   registryAdd()：COS 类来源登记成功即补 byPath，三个入口共用一份云端标记。
 *
 * 覆盖:
 *   T1 详情上传（写回 payload + 登记）→ 不再「待入库」，徽标口径为 normal
 *   T2 资源库上传 → 仍 present
 *   T3 COS 页改归属(manual_fix) → present
 *   T4 未登记且未核对 → 不编造 absent，保留 new
 *   T5 核对后云端确实没有 → absent
 *   T6 墓碑登记行不算在册
 *   T7 归一不就地污染静态索引对象
 *   T8 registryAdd 补齐 byPath（三个入口同一口径）
 *
 * 运行: node tests/test_v103510_tri_way_consistency.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const MOD = path.join(ROOT, 'js', '13-media-library.js');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

/* ---------------- localStorage 桩 ---------------- */
const store = {};
const localStorage = {
  getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
  setItem: function (k, v) { store[k] = String(v); },
  removeItem: function (k) { delete store[k]; }
};

const sandbox = {
  window: {},
  console: console,
  localStorage: localStorage,
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
  Date: Date,
  fetch: function () { return Promise.reject(new Error('no net')); }
};
sandbox.window.localStorage = localStorage;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(MOD, 'utf8'), sandbox, { filename: path.join(ROOT, 'js/13-media-library.js') });
const ML = sandbox.window.MediaLibrary;

const V = [{
  id: 1797657779825111,
  display: '三向闭环1219A',
  photoPaths: ['vehicle_images/三向闭环1219A/三向闭环1219A_p1_cf3424d4.jpeg'],
  videoPaths: ['media-library/baseline/tcgv_fed28ac.mp4']
}];
sandbox.window.VEHICLES = V;

const PHOTO = V[0].photoPaths[0];
const VIDEO = V[0].videoPaths[0];

function seedRegistry(rows) {
  store['tcg_media_registry'] = JSON.stringify({ version: 1, updatedAt: 1, rows: rows || {} });
  /* _regCache 在模块内部惰性缓存，清掉缓存靠重新加载模块太重；这里用 after 步骤直接覆盖 */
}
/* 模块首次访问 localStorage 时构建 _regCache，所以每段用例前用 registryAdd 写入真实缓存 */
function reset(cloudState) {
  seedRegistry({});
  ML._setCloudForTest(cloudState || null);
}

section('T0 模块可用');
check('T0a MediaLibrary 加载', !!ML);
check('T0b 导出 _applyKnownCloudState', typeof ML._applyKnownCloudState === 'function');
check('T0c 导出 registryAdd/liveAssetsOf', typeof ML.registryAdd === 'function' && typeof ML.liveAssetsOf === 'function');

section('T1 车型详情上传（写回 payload + COS 登记）不再显示待入库');
reset(null);
ML.registryAdd({ path: PHOTO, kind: 'photo', vehicleId: V[0].id, display: V[0].display, source: 'upload-cos' });
ML.registryAdd({ path: VIDEO, kind: 'video', vehicleId: V[0].id, display: V[0].display, source: 'upload-cos' });
let live = ML.liveAssetsOf(V);
check('T1a 详情侧引用初始为 new（未归一时会显示待入库）',
  live.every(function (a) { return a.status === 'new'; }), JSON.stringify(live.map(a => a.status)));
let fixed = ML._applyKnownCloudState(live);
check('T1b 归一后 status 不是 new（徽标不再是待入库）',
  fixed.every(function (a) { return a.status !== 'new'; }), JSON.stringify(fixed.map(a => a.status)));
check('T1c 归一后 cloudState=present（云端✓）',
  fixed.every(function (a) { return a.cloudState === 'present'; }), JSON.stringify(fixed.map(a => a.cloudState)));
check('T1d 归一后 marked registered',
  fixed.every(function (a) { return a.registered === true; }));
check('T1e 照片与视频都给同一答案',
  fixed.filter(a => a.kind === 'photo').length === 1 && fixed.filter(a => a.kind === 'video').length === 1);

section('T2 资源库上传路径口径不变');
reset({ at: 1, checked: false, byPath: {}, orphans: [] });
ML.registryAdd({ path: 'vehicle_images/三向闭环1219A/三向闭环1219A_p2_040e1ae0.jpg', kind: 'photo', vehicleId: V[0].id, display: V[0].display, source: 'upload-cos' });
const p2 = ML.registryAssets(ML.registryRows(), V).map(function (a) { return a.path; });
check('T2a 登记行进入台账', p2.indexOf('vehicle_images/三向闭环1219A/三向闭环1219A_p2_040e1ae0.jpg') >= 0, JSON.stringify(p2));
const regRows = ML._applyKnownCloudState(ML.registryAssets(ML.registryRows(), V));
check('T2b 资源库上传行 cloudState=present',
  regRows.every(function (a) { return a.cloudState === 'present'; }));
check('T2c 资源库上传行 status=ok',
  regRows.every(function (a) { return a.status === 'ok'; }));

section('T3 COS 页改归属(manual_fix)同口径');
reset(null);
ML.registryAdd({ path: 'vehicle_images/三向闭环1219A/tcg_cos_photo.jpg', kind: 'photo', vehicleId: V[0].id, display: V[0].display, source: 'manual_fix' });
const mf = ML._applyKnownCloudState(ML.registryAssets(ML.registryRows(), V));
const mfRow = mf.filter(function(a){ return a.path === 'vehicle_images/三向闭环1219A/tcg_cos_photo.jpg'; })[0];
check('T3a manual_fix 登记行 present', !!mfRow && mfRow.cloudState === 'present', JSON.stringify(mf.map(function(a){ return a.path + '/' + a.cloudState; })));
check('T3b manual_fix 行 status 归一为 ok', !!mfRow && mfRow.status === 'ok', mfRow && mfRow.status);

section('T4 未登记且未核对: 不编造 absent');
reset(null);
const orphan = [{ path: 'vehicle_images/三向闭环1219A/unknown.jpg', kind: 'photo', kindLabel: '照片', status: 'new', vehicles: [{ id: V[0].id, display: V[0].display }] }];
const o4 = ML._applyKnownCloudState(orphan);
check('T4a 未核对时不判 absent', o4[0].cloudState !== 'absent', o4[0].cloudState);
check('T4b 未登记时保留 new（待入库语义不变）', o4[0].status === 'new', o4[0].status);

section('T5 云端核对后确实不存在 → absent');
reset({ at: 2, checked: true, byPath: { 'vehicle_images/三向闭环1219A/keep.jpg': { name: 'keep.jpg' } }, orphans: [] });
const o5 = ML._applyKnownCloudState([
  { path: 'vehicle_images/三向闭环1219A/keep.jpg', kind: 'photo', kindLabel: '照片', status: 'new' },
  { path: 'vehicle_images/三向闭环1219A/gone.jpg', kind: 'photo', kindLabel: '照片', status: 'new' }
]);
check('T5a 核对命中 → present + ok', o5[0].cloudState === 'present' && o5[0].status === 'ok', JSON.stringify(o5[0]));
check('T5b 核对未命中 → absent', o5[1].cloudState === 'absent', o5[1].cloudState);

section('T6 墓碑登记行不算在册');
reset({ at: 3, checked: true, byPath: {}, orphans: [] });
ML.registryTombstone(PHOTO, 'user', [V[0].id], 'photo');
const o6 = ML._applyKnownCloudState([{ path: PHOTO, kind: 'photo', kindLabel: '照片', status: 'new' }]);
check('T6a 已删登记不计 present', o6[0].cloudState === 'absent', o6[0].cloudState);
check('T6b 已删登记不把状态刷成 ok', o6[0].status === 'new', o6[0].status);

section('T7 归一不就地污染静态索引对象');
reset({ at: 4, checked: true, byPath: { 'vehicle_images/三向闭环1219A/static.jpg': { name: 'static.jpg' } }, orphans: [] });
const origin = { path: 'vehicle_images/三向闭环1219A/static.jpg', kind: 'photo', kindLabel: '照片', status: 'new' };
const out7 = ML._applyKnownCloudState([origin]);
check('T7a 返回新对象', out7[0] !== origin);
check('T7b 原对象未被改写', origin.status === 'new' && origin.cloudState === undefined, origin.status + '/' + origin.cloudState);
check('T7c 返回对象已归一', out7[0].status === 'ok' && out7[0].cloudState === 'present');

section('T8 registryAdd 为三个入口统一补云端标记');
reset(null);
const rec = ML.registryAdd({ path: 'vehicle_images/三向闭环1219A/tcg_cos_photo.jpg', kind: 'photo', vehicleId: V[0].id, display: V[0].display, source: 'manual_fix' });
const snap = ML._cloudSnapshot ? ML._cloudSnapshot() : null;
check('T8a 登记成功', !!rec && rec.path === 'vehicle_images/三向闭环1219A/tcg_cos_photo.jpg');
check('T8b COS 类来源自动补 byPath', !!(snap && snap.byPath && snap.byPath['vehicle_images/三向闭环1219A/tcg_cos_photo.jpg']), JSON.stringify(snap && snap.byPath));
check('T8c 增量快照不冒充"已核对"', !snap || snap.checked !== true, snap && snap.checked);

section('T9 非媒体路径不受影响');
reset(null);
const o9 = ML._applyKnownCloudState([{ path: 'js/app.js', kind: 'photo', status: 'new' }]);
check('T9a 非 media 路径原样返回', o9[0].status === 'new' && o9[0].cloudState === undefined);

console.log('\n==============================================================');
console.log('三向闭环状态口径回归汇总: ' + pass + ' passed, ' + fail + ' failed');
if (fail) { console.log('失败项: ' + failures.join(' / ')); process.exit(1); }
console.log('全部通过 OK');
