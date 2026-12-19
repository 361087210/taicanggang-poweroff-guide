/**
 * ============================================================
 * test_v103515_restore_media_and_id.js — V10.35.15 回归
 * ============================================================
 * 修复点(模拟器实测发现):
 *   1) 恢复车型后, 关联媒体只摘了登记表墓碑, 媒体回收站(tcg_media_trash)记录还在,
 *      isTrashed() 仍为真 -> 资源库仍显示已删除, 车型详情看不到照片/视频。
 *   2) State 用 v.id === id 严格比较, 字符串 id 来源(恢复后的 DOM/深链)会静默失败:
 *      removeVehicle 返回 false、updateVehicle 返回 null、mediaShare 返回空。
 *
 * 运行: node tests/test_v103515_restore_media_and_id.js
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

function makeLocalStorage(seed) {
  const map = new Map(Object.entries(seed || {}));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    key(i) { return Array.from(map.keys())[i] !== undefined ? Array.from(map.keys())[i] : null; },
    get length() { return map.size; }
  };
}

function makeTrashContext(opts) {
  const o = opts || {};
  const calls = { registryRestore: [], restoreFromTrash: [], renders: 0, toast: [], pushVehicle: [] };
  const vehicles = [];
  const media = Object.assign({
    isTrashed() { return false; },
    registryRestore(p) { calls.registryRestore.push(p); },
    restoreFromTrash(p) { calls.restoreFromTrash.push(p); return true; },
    render() { calls.renders++; }
  }, o.media || {});
  const ctx = {
    console: { warn() {}, log() {} },
    localStorage: makeLocalStorage(),
    window: {},
    setTimeout, Date, JSON, String, Number, Array, Object, Math, RegExp, parseInt, parseFloat, isNaN,
    esc: (s) => String(s || ''),
    showToast(msg) { calls.toast.push(msg); },
    showConfirm() {},
    VEHICLES: vehicles,
    State: { pushVehicle(v) { calls.pushVehicle.push(v); vehicles.push(v); return true; }, flushPersist() {} },
    clearLocalDirty() {}, markLocalDirty() {}, persistVehicles() {}, scheduleAutoSyncAfterSave() {},
    renderBrandTags() {}, renderVehicleList() { calls.renders++; }, refreshVehicleCount() {},
    MediaLibrary: media
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(src('js/18-trash.js') +
    '\n;globalThis.__t={pushVehicleTrash,restoreVehicleFromTrash,vehicleTrashGet,vehicleTrashCount};', ctx,
    { filename: path.join(ROOT, 'js/18-trash.js') });
  return { ctx, calls, vehicles, t: ctx.__t };
}

const V = {
  id: 1797999000123,
  display: '恢复一致性1220',
  brand: '测试',
  photoPaths: ['media-library/test/a.jpg'],
  videoPaths: ['media-library/test/b.mp4']
};

section('S1 恢复车型时把关联媒体一并退出媒体回收站');
{
  const h = makeTrashContext({ media: { isTrashed: () => true } });
  h.t.pushVehicleTrash(JSON.parse(JSON.stringify(V)), { reason: 'vehicle_delete' });
  const r = h.t.restoreVehicleFromTrash(V.id);
  check('S1.1 恢复成功', r.ok === true, JSON.stringify(r));
  check('S1.2 两条(图+视频)都走 restoreFromTrash, 真正移出媒体回收站',
    h.calls.restoreFromTrash.length === 2 && h.calls.registryRestore.length === 0,
    JSON.stringify(h.calls));
  check('S1.3 恢复后车型引用原媒体路径',
    h.vehicles[0].photoPaths[0] === 'media-library/test/a.jpg' && h.vehicles[0].videoPaths[0] === 'media-library/test/b.mp4');
}

section('S2 不在媒体回收站里的只摘登记表墓碑(不误报)');
{
  const h = makeTrashContext({ media: { isTrashed: () => false } });
  h.t.pushVehicleTrash(JSON.parse(JSON.stringify(V)), { reason: 'vehicle_delete' });
  h.t.restoreVehicleFromTrash(V.id);
  check('S2.1 走 registryRestore', h.calls.registryRestore.length === 2 && h.calls.restoreFromTrash.length === 0,
    JSON.stringify(h.calls));
}

section('S3 媒体恢复异常不阻断车型恢复');
{
  const h = makeTrashContext({ media: { isTrashed: () => true, restoreFromTrash() { throw new Error('boom'); } } });
  h.t.pushVehicleTrash(JSON.parse(JSON.stringify(V)), { reason: 'vehicle_delete' });
  let threw = false, r = null;
  try { r = h.t.restoreVehicleFromTrash(V.id); } catch (e) { threw = true; }
  check('S3.1 不抛异常且车型已回插', !threw && r && r.ok === true && h.vehicles.length === 1);
}

section('S4 State 车型查找不再被字符串/数字 id 类型卡住');
{
  const state = src('js/01-state.js');
  check('S4.1 removeVehicle 用 String 比较', /removeVehicle\(id\)\{[\s\S]{0,200}String\(v\.id\)===String\(id\)/.test(state));
  check('S4.2 updateVehicle 用 String 比较', /updateVehicle\(id,patch\)\{[\s\S]{0,200}String\(x\.id\)===String\(id\)/.test(state));
  check('S4.3 mediaShare 用 String 比较', /mediaShare\(id\)\{[\s\S]{0,200}String\(x\.id\)===String\(id\)/.test(state));

  // 用抽取出来的真实方法体验证行为
  const vehicles = [{ id: 1797999000123, display: 'A', photoPaths: [], videoPaths: [] }];
  const fnSrc = state.match(/removeVehicle\(id\)\{[\s\S]*?\n  \},/)[0].replace(/,$/, '');
  const ctx = {
    VEHICLES: vehicles, String, JSON, Object, Array, Date, console,
    markLocalDirty() {}, window: {},
    persistVehicles() {}
  };
  const objSrc = '({_enqueuePersist(){},' + fnSrc + '})';
  const o = vm.runInNewContext(objSrc, ctx);
  check('S4.4 字符串 id 也能删掉数字 id 车型', o.removeVehicle('1797999000123') === true && vehicles.length === 0);
}

section('S5 接线健壮性');
{
  const v3 = src('js/03-vehicles.js');
  check('S5.1 车型详情按 String 比较查找', /function _renderVehicleDetail\(id\)\{[\s\S]{0,120}String\(x\.id\)===String\(id\)/.test(v3));
  check('S5.2 编辑页按 String 比较查找', /VEHICLES\.find\(x=>String\(x\.id\)===String\(id\)\)/.test(v3));
  const trash = src('js/18-trash.js');
  check('S5.3 恢复媒体优先 restoreFromTrash', /isTrashed\(p\)[\s\S]{0,120}restoreFromTrash\(p\)/.test(trash));
}

console.log('\n========================================');
console.log('通过 ' + pass + ' / 失败 ' + fail + ' / 总计 ' + (pass + fail));
if (fail) { console.log('失败项: ' + failures.join(' | ')); process.exit(1); }
