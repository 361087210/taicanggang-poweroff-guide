/**
 * ============================================================
 * test_v10360_trash_edge.js — 车型回收站边界/降级分支回归（V10.35.60）
 * ============================================================
 * 背景:
 *   test_v103513 覆盖了回收站主流程, 但几条"出问题时才会走到"的降级分支
 *   没有断言。它们恰恰是脏数据、隐私模式、自动操作场景下最容易崩的地方。
 *
 * 防线:
 *   E1 localStorage 读取抛错(隐私模式/配额满) → 视为空回收站, 不抛异常
 *   E2 媒体墓碑恢复抛错 → 单条失败被吞掉, 车型恢复仍成功
 *   E3 恢复后必须调度上云, 否则云端旧快照会把车再删一次
 *   E4 无 showConfirm 的环境 → 彻底删除直接执行(不能静默什么都不做)
 *   E5 快照上限 300 条, 超出裁剪最旧的, 防 localStorage 被拖垮
 *
 * 运行: node tests/test_v10360_trash_edge.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_FILE = path.join(ROOT, 'js/18-trash.js');

let pass = 0, fail = 0;
const failures = [];

function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name + (extra ? ' | ' + extra : '')); console.log('  [FAIL] ' + name + (extra ? ' | ' + extra : '')); }
}

function section(t) { console.log('\n========== ' + t + ' =========='); }

function makeLocalStorage(seed, opts) {
  const o = opts || {};
  const map = new Map(Object.entries(seed || {}));
  return {
    getItem(k) { if (o.throwOnGet) throw new Error('SecurityError: storage disabled'); return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { if (o.throwOnSet) throw new Error('QuotaExceededError'); map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    _map: map
  };
}

function baseVehicle(over) {
  return Object.assign({
    id: '1797668574752878',
    display: '边界测试车型',
    brand: '比亚迪',
    series: '汉',
    photoPaths: ['media-library/baseline/a.jpg'],
    videoPaths: ['media-library/baseline/c.mp4']
  }, over || {});
}

/**
 * 在隔离上下文中加载 18-trash.js（绝对路径 filename: 让覆盖率能按文件归因）。
 */
function makeContext(opts) {
  const o = opts || {};
  const calls = { toast: [], warn: [], sync: 0, pushVehicle: [], dirty: [] };
  const vehicles = o.vehicles ? o.vehicles.slice() : [];
  const ctx = {
    console: { warn() { calls.warn.push(Array.prototype.slice.call(arguments).join(' ')); }, log() {} },
    localStorage: o.localStorage || makeLocalStorage(),
    setTimeout, Date, JSON, String, Number, Array, Object, Math, RegExp, parseInt, parseFloat, isNaN,
    esc: (s) => String(s || ''),
    showToast(msg) { calls.toast.push(msg); },
    VEHICLES: vehicles,
    State: { pushVehicle(v) { calls.pushVehicle.push(v); vehicles.push(v); return true; }, flushPersist() {} },
    clearLocalDirty(ids) { calls.dirty.push(ids); },
    markLocalDirty() {},
    persistVehicles() {},
    scheduleAutoSyncAfterSave() { calls.sync++; },
    renderBrandTags() {}, renderVehicleList() {}, refreshVehicleCount() {},
    MediaLibrary: o.MediaLibrary || { isTrashed: () => false, registryRestore() {}, render() {} }
  };
  if (!o.noConfirm) {
    ctx.showConfirm = function (title, msg, cb) { calls.confirm = { title, msg, cb }; };
  }
  ctx.window = ctx;
  vm.createContext(ctx);
  const code = fs.readFileSync(SRC_FILE, 'utf8') +
    '\n;globalThis.__t={pushVehicleTrash,restoreVehicleFromTrash,purgeVehicleFromTrash,' +
    'vehicleTrashAll,vehicleTrashCount,vehicleTrashGet,vehicleTrashLimit:VEHICLE_TRASH_LIMIT};';
  vm.runInContext(code, ctx, { filename: SRC_FILE });
  return { ctx, calls, vehicles, t: ctx.__t };
}

/* ---------------- E1 存储不可用降级 ---------------- */
section('E1 localStorage 读取抛错 → 空回收站, 不抛');
(function () {
  const h = makeContext({ localStorage: makeLocalStorage({}, { throwOnGet: true }) });
  let threw = null, all = null;
  try { all = h.t.vehicleTrashAll(); } catch (e) { threw = e; }
  check('E1.1 读取回收站不抛异常', threw === null, threw && threw.message);
  check('E1.2 降级为空数组', Array.isArray(all) && all.length === 0, JSON.stringify(all));
  check('E1.3 计数为 0', h.t.vehicleTrashCount() === 0);
  // 写入同样被拒: 不能把删除主流程带崩
  let pushThrew = null, rec = null;
  try { rec = h.t.pushVehicleTrash(baseVehicle()); } catch (e) { pushThrew = e; }
  check('E1.4 写入被拒时不抛(降级为内存态)', pushThrew === null, pushThrew && pushThrew.message);
  check('E1.5 快照仍能在本次运行内读取', !!rec && h.t.vehicleTrashCount() === 1);
})();

/* ---------------- E2/E3 媒体恢复异常 + 上云调度 ---------------- */
section('E2 媒体恢复抛错 → 车型恢复仍成功且留告警');
section('E3 恢复后调度上云');
(function () {
  const media = {
    isTrashed: () => true,
    restoreFromTrash() { throw new Error('boom-media'); },
    registryRestore() {},
    render() {}
  };
  const h = makeContext({ MediaLibrary: media });
  h.t.pushVehicleTrash(baseVehicle({ id: 'edge-1' }));
  const r = h.t.restoreVehicleFromTrash('edge-1');
  check('E2.1 恢复返回 ok', r && r.ok === true, JSON.stringify(r));
  check('E2.2 车型已回插', h.vehicles.some((v) => String(v.id) === 'edge-1'));
  check('E2.3 媒体恢复失败被记录', h.calls.warn.some((w) => /恢复媒体失败/.test(w)), JSON.stringify(h.calls.warn));
  check('E2.4 回收站记录已移除', h.t.vehicleTrashGet('edge-1') === null);
  check('E3.1 恢复后调度了上云', h.calls.sync === 1, 'sync=' + h.calls.sync);
  check('E3.2 del 意图被清除', h.calls.dirty.length >= 1);
})();

/* ---------------- E4 无 showConfirm 直接彻底删除 ---------------- */
section('E4 无 showConfirm 环境 → 彻底删除直接执行');
(function () {
  const h = makeContext({ noConfirm: true });
  h.t.pushVehicleTrash(baseVehicle({ id: 'edge-2' }));
  let threw = null, ok = null;
  try { ok = h.t.purgeVehicleFromTrash('edge-2'); } catch (e) { threw = e; }
  check('E4.1 不抛异常', threw === null, threw && threw.message);
  check('E4.2 返回 true', ok === true, String(ok));
  check('E4.3 记录已删除', h.t.vehicleTrashGet('edge-2') === null);
  check('E4.4 有删除提示', h.calls.toast.some((t) => /彻底删除/.test(t)), JSON.stringify(h.calls.toast));
  check('E4.5 提示说明媒体文件未删除', h.calls.toast.some((t) => /媒体文件未删除/.test(t)));
})();

/* ---------------- E5 上限裁剪 ---------------- */
section('E5 快照上限 300 条');
(function () {
  const h = makeContext();
  check('E5.1 上限常量为 300', h.t.vehicleTrashLimit === 300, String(h.t.vehicleTrashLimit));
  for (let i = 0; i < 305; i++) h.t.pushVehicleTrash(baseVehicle({ id: 'cap-' + i, display: '上限' + i }));
  check('E5.2 条数被裁剪到 300', h.t.vehicleTrashCount() === 300, String(h.t.vehicleTrashCount()));
  check('E5.3 保留最新一条', h.t.vehicleTrashGet('cap-304') !== null);
  check('E5.4 最旧的已被裁掉', h.t.vehicleTrashGet('cap-0') === null);
  check('E5.5 落盘内容同样受限', JSON.parse(h.ctx.localStorage.getItem('tcg_vehicle_trash')).length === 300);
})();

/* ---------------- 汇总 ---------------- */
section('汇总');
console.log('  通过 ' + pass + ' / 失败 ' + fail + ' / 总计 ' + (pass + fail));
if (fail) {
  console.log('  失败项:');
  failures.forEach((f) => console.log('   - ' + f));
  process.exit(1);
}
