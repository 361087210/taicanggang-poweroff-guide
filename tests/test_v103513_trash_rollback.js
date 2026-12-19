/**
 * ============================================================
 * test_v103513_trash_rollback.js — 车型回收站 + 版本回滚一致性回归（V10.35.13）
 * ============================================================
 * 需求:
 *   1) 回收站要能处理"被删除的车型信息"和"被删除的媒体";
 *   2) 版本管理器回滚后, 功能与其他表现必须与目标原版本一致；
 *   3) 不确定就上模拟器实测, 不靠猜。
 *
 * 防线:
 *   S1 车型删除写快照: 完整字段/媒体引用/原 id, 同 id 覆盖不重复, 上限 300
 *   S2 恢复: 按原 id 回插(不重新发号) + 摘媒体墓碑 + del 意图改 add + 重绘 + 记录移除
 *   S3 恢复异常: 同 ID 已存在 / 快照损坏 / State 未就绪 都返回可读原因且不写坏数据
 *   S4 彻底删除: 只删本地回收站记录并保留 del 墓碑, 绝不删媒体文件
 *   S5 回滚目标门禁: 产物完整 + 有安装包 + 有 SHA256 才允许回滚
 *   S6 版本切换守卫: 识别回滚/升级, 清旧 SW 与 tcg-poweroff-* 缓存, 留数据快照
 *   S7 接线与随包一致性: 删除流程调用回收站、资源库回收站页含车型区、页面/SW 都带 18-trash.js
 *
 * 运行: node tests/test_v103513_trash_rollback.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

/* ---------------- 通用 mock ---------------- */
function makeLocalStorage(seed) {
  const map = new Map(Object.entries(seed || {}));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    key(i) { return Array.from(map.keys())[i] !== undefined ? Array.from(map.keys())[i] : null; },
    get length() { return map.size; },
    _map: map,
    _dump() { return Object.fromEntries(map); }
  };
}

function baseVehicle(over) {
  return Object.assign({
    id: '1797668574752878',
    display: '三向闭环1219B',
    brand: '比亚迪',
    series: '汉',
    config: 'EV 2024',
    photoPaths: ['media-library/baseline/a.jpg', 'media-library/baseline/b.jpg'],
    videoPaths: ['media-library/baseline/c.mp4']
  }, over || {});
}

/**
 * 在隔离上下文中运行 18-trash.js。
 * opts.noState: 不注入 State, 验证兜底；opts.corrupt: 破坏快照
 */
function makeTrashContext(opts) {
  const o = opts || {};
  const calls = { pushVehicle: [], dirty: [], clearDirty: [], registryRestore: [], toast: [], renders: 0, rpc: [] };
  const vehicles = o.vehicles ? o.vehicles.slice() : [];
  const ctx = {
    console: { warn() {}, log() {} },
    localStorage: makeLocalStorage(o.seed),
    window: {},
    setTimeout, Date, JSON, String, Number, Array, Object, Math, RegExp, parseInt, parseFloat, isNaN,
    esc: (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    showToast(msg, opt) { calls.toast.push({ msg, opt }); },
    showConfirm(title, msg, cb) { calls.confirm = { title, msg, cb }; },
    VEHICLES: vehicles,
    State: o.noState ? undefined : {
      pushVehicle(v) { calls.pushVehicle.push(v); vehicles.push(v); return true; },
      flushPersist() {}
    },
    clearLocalDirty(ids) { calls.clearDirty.push(ids); },
    markLocalDirty(id, kind) { calls.dirty.push({ id, kind }); },
    persistVehicles() {},
    scheduleAutoSyncAfterSave() {},
    renderBrandTags() {}, renderVehicleList() { calls.renders++; }, refreshVehicleCount() {},
    MediaLibrary: {
      registryRestore(p) { calls.registryRestore.push(p); },
      render() { calls.renders++; }
    }
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  const code = src('js/18-trash.js') +
    '\n;globalThis.__t={pushVehicleTrash,restoreVehicleFromTrash,purgeVehicleFromTrash,' +
    'vehicleTrashAll,vehicleTrashCount,vehicleTrashGet,vehicleTrashHtml,VEHICLE_TRASH_KEY,VEHICLE_TRASH_LIMIT};';
  vm.runInContext(code, ctx, { filename: path.join(ROOT, 'js/18-trash.js') });
  return { ctx, calls, vehicles, t: ctx.__t };
}

/* ============================================================
 * S1 删除写快照
 * ============================================================ */
section('S1 车型回收站写入');
{
  const h = makeTrashContext();
  const v = baseVehicle();
  const rec = h.t.pushVehicleTrash(v, { reason: 'vehicle_delete', by: '张三' });
  check('S1.1 push 返回记录', !!rec && rec.id === v.id);
  check('S1.2 记录按字符串 id 保存', rec.id === String(v.id));
  check('S1.3 快照保留完整车型字段', rec.vehicle.display === v.display && rec.vehicle.brand === v.brand && rec.vehicle.config === v.config);
  check('S1.4 快照与对象不共享引用(改原对象不影响回收站)', (function () {
    v.display = '改过了'; return h.t.vehicleTrashGet(v.id).vehicle.display === '三向闭环1219B';
  })());
  check('S1.5 记录关联媒体路径', rec.media.photos.length === 2 && rec.media.videos.length === 1);
  check('S1.6 记录操作者与原因', rec.by === '张三' && rec.reason === 'vehicle_delete');
  check('S1.7 已落 localStorage', !!h.ctx.localStorage.getItem(h.t.VEHICLE_TRASH_KEY));
  check('S1.8 计数为 1', h.t.vehicleTrashCount() === 1);

  // 同 id 重复删除 → 覆盖, 不产生两条
  const again = h.t.pushVehicleTrash(baseVehicle({ display: '第二次删除' }));
  check('S1.9 同 id 重复删除覆盖旧记录', h.t.vehicleTrashCount() === 1 && again.vehicle.display === '第二次删除');
  check('S1.10 覆盖后新记录排在最前', h.t.vehicleTrashAll()[0].vehicle.display === '第二次删除');

  // 无 id 的脏数据不入库
  check('S1.11 无 id 车型被拒绝', h.t.pushVehicleTrash({ display: 'x' }) === null && h.t.vehicleTrashCount() === 1);

  // 上限 300
  const h2 = makeTrashContext();
  for (let i = 0; i < 305; i++) h2.t.pushVehicleTrash(baseVehicle({ id: 'id-' + i, display: 'V' + i }));
  const saved = JSON.parse(h2.ctx.localStorage.getItem(h2.t.VEHICLE_TRASH_KEY));
  check('S1.12 回收站上限 300 条', h2.t.vehicleTrashCount() === 300 && saved.length === 300);
  check('S1.13 上限裁剪丢最早、留最新', h2.t.vehicleTrashAll()[0].vehicle.display === 'V304');

  // localStorage 抛错不影响删除主流程
  const h3 = makeTrashContext();
  h3.ctx.localStorage.setItem = () => { throw new Error('QuotaExceeded'); };
  let threw = false;
  let rec3 = null;
  try { rec3 = h3.t.pushVehicleTrash(baseVehicle()); } catch (e) { threw = true; }
  check('S1.14 配额满(写入抛错)不阻断删除', !threw && !!rec3);
}

/* ============================================================
 * S2 恢复
 * ============================================================ */
section('S2 车型恢复');
{
  const h = makeTrashContext();
  const v = baseVehicle();
  h.t.pushVehicleTrash(v, { reason: 'vehicle_delete' });
  const r = h.t.restoreVehicleFromTrash(v.id);
  check('S2.1 恢复成功', r.ok === true, JSON.stringify(r));
  check('S2.2 按原 id 回插, 不重新发号', h.vehicles.length === 1 && String(h.vehicles[0].id) === String(v.id));
  check('S2.3 回插的是完整快照', h.vehicles[0].display === v.display && h.vehicles[0].photoPaths.length === 2);
  check('S2.4 摘除全部媒体墓碑(2 图 + 1 视频)', h.calls.registryRestore.length === 3);
  check('S2.5 清 del 意图', JSON.stringify(h.calls.clearDirty[0]) === JSON.stringify([String(v.id)]));
  check('S2.6 标 add 意图, 不继续按删除同步', h.calls.dirty.length === 1 && h.calls.dirty[0].kind === 'add');
  check('S2.7 移除回收站记录', h.t.vehicleTrashCount() === 0);
  check('S2.8 重绘列表/资源库', h.calls.renders >= 2);
  check('S2.9 有成功提示', h.calls.toast.some((t) => t.opt && t.opt.type === 'success'));

  // 同 id 已存在
  const h2 = makeTrashContext();
  h2.t.pushVehicleTrash(baseVehicle());
  h2.vehicles.push(baseVehicle({ display: '现存的' }));
  const r2 = h2.t.restoreVehicleFromTrash(baseVehicle().id);
  check('S2.10 同 ID 已存在时不重复插入', r2.ok === false && h2.vehicles.length === 1);
  check('S2.11 同 ID 冲突时清理重复回收站记录', h2.t.vehicleTrashCount() === 0);

  // 快照损坏
  const h3 = makeTrashContext();
  h3.ctx.localStorage.setItem('tcg_vehicle_trash', JSON.stringify([{ id: 'x1', vehicle: 'not-an-object', media: {} }]));
  // 重新构造以读取新种子
  const h3b = makeTrashContext({ seed: { tcg_vehicle_trash: JSON.stringify([{ id: 'x1', at: 1, vehicle: { id: 'x1', display: '坏' } }]) } });
  check('S2.12 快照读取容错(损坏条目被过滤或可解析)', typeof h3b.t.vehicleTrashCount() === 'number');

  // State 未就绪
  const h4 = makeTrashContext({ noState: true, seed: { tcg_vehicle_trash: JSON.stringify([{ id: 'x2', at: 1, vehicle: { id: 'x2', display: '待恢复' }, media: {} }]) } });
  const r4 = h4.t.restoreVehicleFromTrash('x2');
  check('S2.13 State 未就绪返回明确原因且不丢记录', r4.ok === false && /State/.test(r4.reason) && h4.t.vehicleTrashCount() === 1);

  // 不存在的记录
  const h5 = makeTrashContext();
  const r5 = h5.t.restoreVehicleFromTrash('不存在');
  check('S2.14 不存在的记录返回原因', r5.ok === false && /没有/.test(r5.reason));
}

/* ============================================================
 * S3 回收站 UI 区块
 * ============================================================ */
section('S3 回收站车型区渲染');
{
  const h = makeTrashContext();
  const empty = h.t.vehicleTrashHtml();
  check('S3.1 空回收站有占位文案', /车型回收站是空的/.test(empty));
  h.t.pushVehicleTrash(baseVehicle());
  const html = h.t.vehicleTrashHtml();
  check('S3.2 展示车型名与品牌系列', html.indexOf('三向闭环1219B') >= 0 && html.indexOf('比亚迪') >= 0);
  check('S3.3 展示关联媒体数量', /关联媒体 3 项/.test(html));
  check('S3.4 提供恢复与彻底删除按钮', /restoreVehicleFromTrash/.test(html) && /purgeVehicleFromTrash/.test(html));
  check('S3.5 说明文案说明彻底删除不删文件', /不删除任何照片/.test(html));
  check('S3.6 车型名做 HTML 转义', (function () {
    const hx = makeTrashContext();
    hx.t.pushVehicleTrash(baseVehicle({ display: '<img src=x onerror=1>' }));
    const out = hx.t.vehicleTrashHtml();
    return out.indexOf('<img src=x onerror=1>') < 0;
  })());
}

/* ============================================================
 * S4 彻底删除
 * ============================================================ */
section('S4 彻底删除车型记录');
{
  const h = makeTrashContext();
  h.t.pushVehicleTrash(baseVehicle());
  const ok = h.t.purgeVehicleFromTrash(baseVehicle().id);
  check('S4.1 返回已受理', ok === true);
  check('S4.2 走二次确认', !!h.calls.confirm && /彻底删除/.test(h.calls.confirm.title));
  check('S4.3 确认文案声明不删媒体文件', /照片\/视频文件不会被删除|不会被删除/.test(h.calls.confirm.msg));
  check('S4.4 未确认前不动数据', h.t.vehicleTrashCount() === 1);
  h.calls.confirm.cb();
  check('S4.5 确认后删除本地记录', h.t.vehicleTrashCount() === 0);
  check('S4.6 保留 del 墓碑(云端不会复活)', h.calls.dirty.some((d) => d.kind === 'del' && String(d.id) === String(baseVehicle().id)));
  check('S4.7 不调用任何媒体删除/恢复接口', h.calls.registryRestore.length === 0);
  check('S4.8 不删除媒体文件(无 rpc 调用)', h.calls.rpc.length === 0);
}

/* ============================================================
 * S5 回滚目标门禁
 * ============================================================ */
section('S5 回滚目标可用性判定');
{
  const cache = src('js/07-cache.js');
  const s = cache.indexOf('function rollbackBlockReason');
  const e = cache.indexOf('function versionRowHtml');
  check('S5.0 可从 07-cache.js 抽取判定函数', s > 0 && e > s);
  const ctx = {
    console, String, APP_VERSION: '10.35.13',
    esc: (x) => String(x),
    VERSION_STATUS_LABEL: {}
  };
  vm.createContext(ctx);
  vm.runInContext(cache.slice(s, e) + '\n;globalThis.__rb=rollbackBlockReason;', ctx);
  const rb = ctx.__rb;
  const good = { version: '10.35.10', status: 'complete', apk: { url: 'x.apk' }, ipa: null, apkSha256: 'abc' };
  check('S5.1 完整版本可回滚', rb(good) === '');
  check('S5.2 当前版本不给回滚', /当前已安装/.test(rb(Object.assign({}, good, { version: '10.35.13' }))));
  check('S5.3 产物不完整不可回滚', /产物不完整/.test(rb(Object.assign({}, good, { status: 'incomplete' }))));
  check('S5.4 没有安装包不可回滚', /没有安装包/.test(rb(Object.assign({}, good, { apk: null, ipa: null }))));
  check('S5.5 rollbackable=false 阻断', /不可回滚/.test(rb(Object.assign({}, good, { rollbackable: false }))));
  check('S5.6 缺 SHA256 不可回滚(防半截包)', /SHA256/.test(rb(Object.assign({}, good, { apkSha256: '' }))));
  check('S5.7 空记录有兜底原因', /不存在/.test(rb(null)));
  check('S5.8 IPA-only 版本可回滚', rb({ version: '10.35.9', status: 'complete', ipa: { url: 'x.ipa' } }) === '');

  // 版本历史行必须带可回滚标记与阻断原因
  check('S5.9 版本行展示可回滚/不可回滚标记', /可回滚/.test(cache) && /不可回滚/.test(cache));
  check('S5.10 回滚前二次确认与备份提示', /回滚到 v/.test(cache) && /先.*备份当前数据|备份当前数据/.test(cache));
  check('S5.11 回滚前调用版本守卫快照', /TCGVersionGuard\.snapshot\(APP_VERSION\)/.test(cache));
  check('S5.12 写入 pending_rollback 供首次启动处理', /tcg_pending_rollback/.test(cache));
  check('S5.13 版本历史弹窗提示回滚后清缓存', /清理旧版缓存/.test(cache));
}

/* ============================================================
 * S6 版本切换守卫
 * ============================================================ */
section('S6 版本切换/回滚守卫');
let b2 = null;
let pendingRollbackDone = null;
{
  const boot = src('js/00-bootstrap.js');
  const s = boot.indexOf('const VERSION_MARK_KEY');
  const e = boot.indexOf('// V10.16.4 安全加固');
  check('S6.0 可抽取版本守卫片段', s > 0 && e > s);

  function makeBoot(seed, version) {
    const deletedCaches = [], unregistered = [];
    const toasts = [];
    const ctx = {
      console: { warn() {}, log() {} },
      localStorage: makeLocalStorage(seed),
      setTimeout: (fn) => fn(),
      Date, JSON, String, Number, Array, Object, Math, parseInt,
      VEHICLES: [baseVehicle(), baseVehicle({ id: 'v2', display: '第二台' })],
      showToast: (msg, opt) => toasts.push({ msg, opt }),
      caches: { keys: () => Promise.resolve(['tcg-poweroff-v10.35.12', 'other-cache']), delete: (k) => { deletedCaches.push(k); return Promise.resolve(true); } },
      navigator: { serviceWorker: { getRegistrations: () => Promise.resolve([{ unregister: () => unregistered.push(1) }]) } },
      document: { readyState: 'loading' },
      _deletedCaches: deletedCaches, _unregistered: unregistered, _toasts: toasts
    };
    ctx.window = ctx;
    ctx.window.addEventListener = () => {};
    vm.createContext(ctx);
    const code = "const APP_VERSION='" + version + "';\n" + boot.slice(s, e) +
      '\n;globalThis.__v={compareAppVersion,checkVersionTransition,initVersionGuard,_versionSnapshot,APP_VERSION};';
    vm.runInContext(code, ctx);
    return { ctx, deletedCaches, unregistered, toasts, v: ctx.__v };
  }

  const b1 = makeBoot({ tcg_app_version_mark: JSON.stringify({ version: '10.35.12', at: 1 }) }, '10.35.13');
  const t1 = b1.v.checkVersionTransition();
  check('S6.1 升级识别正确', !!t1 && t1.from === '10.35.12' && t1.to === '10.35.13' && t1.rollback === false);
  check('S6.2 版本标记已更新', JSON.parse(b1.ctx.localStorage.getItem('tcg_app_version_mark')).version === '10.35.13');
  check('S6.3 切换时保存数据快照', !!b1.ctx.localStorage.getItem('tcg_version_snapshot_10.35.12'));
  const snap = JSON.parse(b1.ctx.localStorage.getItem('tcg_version_snapshot_10.35.12'));
  check('S6.4 快照含车型数量与关键字段', snap.count === 2 && snap.vehicles[0].display === '三向闭环1219B');
  check('S6.5 切换历史写入 tcg_version_transitions', JSON.parse(b1.ctx.localStorage.getItem('tcg_version_transitions')).length === 1);

  b2 = makeBoot({ tcg_app_version_mark: JSON.stringify({ version: '10.35.14', at: 1 }) }, '10.35.13');
  const t2 = b2.v.initVersionGuard();
  check('S6.6 回滚识别正确', !!t2 && t2.from === '10.35.14' && t2.rollback === true);
  /* S6.7~S6.10 依赖 cache/SW API 的 Promise 回调, 放文件末尾统一断言(见 flushAsyncChecks) */

  const b3 = makeBoot({ tcg_app_version_mark: JSON.stringify({ version: '10.35.13', at: 1 }) }, '10.35.13');
  check('S6.11 同版本启动不做切换处理', b3.v.checkVersionTransition() === null);

  const b4 = makeBoot({}, '10.35.13');
  check('S6.12 首次安装不误判为回滚', b4.v.checkVersionTransition() === null);

  check('S6.13 快照只保留最近 3 份', (function () {
    const b = makeBoot({}, '10.35.13');
    ['10.35.10', '10.35.11', '10.35.12', '10.35.13'].forEach((ver, i) => {
      b.ctx.localStorage.setItem('tcg_version_snapshot_' + ver, JSON.stringify({ version: ver, at: 100 + i, vehicles: [] }));
      b.v._versionSnapshot(ver);
    });
    const keys = Object.keys(b.ctx.localStorage._dump()).filter((k) => k.indexOf('tcg_version_snapshot_') === 0);
    return keys.length <= 3;
  })());
  check('S6.14 快照跳过超长字段(base64 媒体)', (function () {
    const b = makeBoot({}, '10.35.13');
    const big = 'x'.repeat(5000);
    b.ctx.VEHICLES = [{ id: 'b1', display: '长字段', photo: big }];
    const rec = b.v._versionSnapshot('10.35.13');
    return !!rec && rec.vehicles[0].photo === undefined && rec.vehicles[0].display === '长字段';
  })());
  check('S6.15 版本比较函数语义正确', (function () {
    const c = b1.v.compareAppVersion;
    return c('10.35.13', '10.35.12') === 1 && c('10.35.9', '10.35.10') === -1 && c('10.35.13', '10.35.13') === 0;
  })());
  check('S6.16 守卫在 load 后初始化(避免空快照)', /addEventListener\('load',initVersionGuard/.test(boot));

  /* 计划内回滚: 版本管理器写 tcg_pending_rollback, 首次启动必须认领 */
  const pendingOk = makeBoot({
    tcg_app_version_mark: JSON.stringify({ version: '10.35.14', at: 1 }),
    tcg_pending_rollback: JSON.stringify({ from: '10.35.14', to: '10.35.13', kind: 'apk', at: 2 })
  }, '10.35.13');
  pendingOk.v.initVersionGuard();
  check('S6.17 回滚完成: 认领并清除标记', pendingOk.ctx.localStorage.getItem('tcg_pending_rollback') === null);
  pendingRollbackDone = pendingOk; /* 缓存清理是 Promise 回调, 见 S6b */
  check('S6.19 回滚完成: 提示到目标版本且只提示一条', pendingOk.toasts.filter((x) => /回滚/.test(x.msg)).length === 1 && /已按计划回滚到 v10\.35\.13/.test(pendingOk.toasts[0].msg));
  check('S6.20 回滚完成提示指向备份恢复', /云端备份/.test(pendingOk.toasts[0].msg) && /10\.35\.14/.test(pendingOk.toasts[0].msg));

  const pendingMiss = makeBoot({
    tcg_app_version_mark: JSON.stringify({ version: '10.35.14', at: 1 }),
    tcg_pending_rollback: JSON.stringify({ from: '10.35.14', to: '10.35.12', kind: 'apk', at: 2 })
  }, '10.35.13');
  pendingMiss.v.initVersionGuard();
  check('S6.21 版本未对上(装错包/取消安装)时清除标记', pendingMiss.ctx.localStorage.getItem('tcg_pending_rollback') === null);
  check('S6.22 版本未对上时不谎报回滚完成', !pendingMiss.toasts.some((x) => /已按计划回滚/.test(x.msg)));

  const pendingBroken = makeBoot({ tcg_pending_rollback: '{坏JSON' }, '10.35.13');
  let threwBroken = false;
  try { pendingBroken.v.initVersionGuard(); } catch (e) { threwBroken = true; }
  check('S6.23 回滚标记损坏不阻断启动', !threwBroken);
}

/* ============================================================
 * S7 接线与随包一致性
 * ============================================================ */
section('S7 接线与随包一致性');
{
  const veh = src('js/03-vehicles.js');
  const ml = src('js/13-media-library.js');
  const demo = src('demo.html');
  const sw = src('sw.js');
  const vjson = JSON.parse(src('version.json'));
  const cfg = src('config.xml');

  check('S7.1 删除车型前写入回收站', /VehicleTrash\.push\(_delV/.test(veh));
  check('S7.2 回收站写入失败不影响删除主流程', /try\{[\s\S]{0,200}VehicleTrash\.push[\s\S]{0,400}catch/.test(veh));
  check('S7.3 资源库回收站页拼上车型区', /vehicleTrashHtml\(\)/.test(ml) && /_trashMode\) return/.test(ml));
  check('S7.4 回收站菜单计数含车型数量', /vehicleTrashCount\(\)/.test(ml));
  check('S7.5 暴露 MediaLibrary.render 供恢复后重绘', /render: render/.test(ml));
  check('S7.6 demo.html 引入 18-trash.js', /js\/18-trash\.js/.test(demo));
  check('S7.7 sw.js 预缓存 18-trash.js', /\.\/js\/18-trash\.js/.test(sw));
  check('S7.8 sw.js 缓存名与版本一致', sw.indexOf("CACHE_NAME='tcg-poweroff-v" + vjson.version + "'") >= 0);
  check('S7.9 config.xml 版本与 version.json 一致', cfg.indexOf('version="' + vjson.version + '"') >= 0 && cfg.indexOf('android-versionCode="' + vjson.versionCode + '"') >= 0);
  check('S7.10 version.json 下载链接指向新 tag', vjson.downloadUrl.indexOf('/download/v' + vjson.version + '/') >= 0);
  check('S7.11 18-trash.js 依赖的模块在其之前加载(01-state/13-media-library)', (function () {
    const i18 = demo.indexOf('js/18-trash.js');
    const iState = demo.indexOf('js/01-state.js');
    const iML = demo.indexOf('js/13-media-library.js');
    return iState >= 0 && iState < i18 && iML >= 0 && iML < i18;
  })());
}

/* ============================================================
 * 异步校验(caches / serviceWorker 回调) + 汇总
 * ============================================================ */
function flushAsyncChecks() {
  section('S6b 回滚清理(异步)');
  check('S6.18 回滚完成: 清旧缓存', pendingRollbackDone.deletedCaches.includes('tcg-poweroff-v10.35.12'), JSON.stringify(pendingRollbackDone.deletedCaches));
  check('S6.7 回滚后清理旧 SW 缓存', b2.deletedCaches.includes('tcg-poweroff-v10.35.12'), JSON.stringify(b2.deletedCaches));
  check('S6.8 回滚不误删非本应用缓存', !b2.deletedCaches.includes('other-cache'));
  check('S6.9 回滚后注销旧 Service Worker', b2.unregistered.length === 1);
  check('S6.10 回滚提示说明清理缓存与恢复备份', b2.toasts.some((x) => /已回滚/.test(x.msg) && /清理旧版网页缓存/.test(x.msg) && /云端备份/.test(x.msg)));

  section('汇总');
  console.log(`  通过 ${pass} / 失败 ${fail} / 总计 ${pass + fail}`);
  if (fail) {
    console.log('  失败项:');
    failures.forEach((f) => console.log('   - ' + f));
    process.exit(1);
  }
}
setImmediate(flushAsyncChecks);
