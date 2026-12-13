#!/usr/bin/env node
/**
 * ============================================================
 * test_v10289_media_library_cos_branches.js — js/13 COS 主源分支覆盖 (V10.29.0)
 * ============================================================
 * 目的: js/13 新增的 COS 集成分支(_cosReady/_cosManaged/_assetUrl + 上传/硬删/
 *   回收站/替换的 cos 路径)此前只在 v10287 用 extractFn 做逻辑断言, 没有真实执行
 *   → c8 不归因, 行覆盖率余量薄。本测试用 vm 加载完整 js/13(绝对路径 filename 归因),
 *   桩掉 CosStore / 飞书 / DOM, 真实跑这些分支, 顺带守住集成语义。
 */
'use strict';

require('./coverage-attribution');

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_13 = fs.readFileSync(path.join(ROOT, 'js', '13-media-library.js'), 'utf8');
const FILE_13 = path.join(ROOT, 'js', '13-media-library.js');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) pass++;
  else { fail++; failures.push(name); console.log('  ❌ ' + name + (extra ? ' — ' + extra : '')); }
}
function section(t) { console.log('\n=== ' + t + ' ==='); }

function parseButtons(html) {
  const out = []; const re = /data-ml-veh="([^"]+)"/g; let m;
  while ((m = re.exec(html))) {
    const id = m[1];
    out.push({ getAttribute: function (k) { return k === 'data-ml-veh' ? id : null; }, onclick: null });
  }
  return out;
}
function makeEl() {
  const el = {
    id: '', className: '', textContent: '', value: '', style: {}, files: null, _html: '', _buttons: [],
    classList: { add() {}, remove() {}, contains() { return false; } },
    addEventListener() {}, appendChild(c) { (el._kids = el._kids || []).push(c); return c; },
    removeChild() {}, querySelector() { return null; },
    getAttribute(k) { return null; },
    onclick: null, onchange: null,
    click() { if (el.onclick) el.onclick(); }
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(v) { el._html = v; el._buttons = parseButtons(v); }
  });
  el.querySelectorAll = function (sel) { return sel === '[data-ml-veh]' ? el._buttons : []; };
  return el;
}

/** 加载完整 js/13, 返回可操作句柄。seed 控制各桩行为。 */
function load13(seed) {
  seed = seed || {};
  const store = Object.assign({}, seed.store || {});
  let throwRegWrite = !!seed.throwRegWrite;
  const ls = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { if (throwRegWrite && k === 'tcg_media_registry') throw new Error('disk full'); store[k] = String(v); },
    removeItem: (k) => { delete store[k]; }
  };
  const els = {};
  const doc = {
    getElementById: (id) => els[id] || null,
    createElement: () => makeEl(),
    body: { appendChild(c) { if (c && c.id) els[c.id] = c; (this._kids = this._kids || []).push(c); }, removeChild() {} },
    addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; }
  };
  // 让 createElement 返回的元素也能被 getElementById 找到(uploadFlow 的 picker)
  const origCreate = doc.createElement;
  doc.createElement = () => { const e = origCreate(); if (e.id) els[e.id] = e; return e; };

  const toasts = [];
  const driveCalls = [];
  const cosCalls = { upload: [], remove: [], copy: [] };
  const cos = {
    isConfigured: () => seed.cosConfigured !== false,
    upload: (file, key, opts) => { cosCalls.upload.push({ file: file, key: key }); return seed.uploadReject ? Promise.reject(new Error(seed.uploadReject)) : Promise.resolve({ key: key }); },
    remove: (key) => { cosCalls.remove.push(key); return seed.removeReject ? Promise.reject(new Error(seed.removeReject)) : Promise.resolve({ deleted: true }); },
    copy: (s, d) => { cosCalls.copy.push([s, d]); return seed.copyReject ? Promise.reject(new Error(seed.copyReject)) : Promise.resolve({ copied: true }); }
  };
  const httpCalls = [];
  const sandbox = {
    window: {}, console: console, document: doc, localStorage: ls,
    fetch: () => Promise.reject(new Error('no net')),
    canEdit: () => seed.canEdit !== false,
    showToast: (m) => { toasts.push(m); },
    showConfirm: (t, b, cb) => { if (cb) cb(); },
    mediaCosPrimary: () => seed.cosPrimary !== false,
    mediaCosObjectUrl: (p) => seed.cosPrimary === false ? '' : ('https://cos.example/' + encodeURIComponent(p)),
    getDataFolderToken: async () => 'root-token',
    feishuListFiles: async () => [{ type: 'folder', name: 'vehicle_images', token: 'top' }, { type: 'folder', name: seed.vehFolder || 'A', token: 'sub' }],
    /* _ensureFolder 在找不到同名目录时会调 httpFetch 建目录; 真实环境由 js/06 提供,
     * 这里桩成返回 token, 让 COS-first 与回退链路都能跑通 */
    httpFetch: async () => ({ data: { token: 'created-token' } }),
    httpUploadFileSmart: async () => { httpCalls.push(1); return { code: 0, data: { file_token: 'ftok' } }; },
    setTimeout: (fn) => 0, clearTimeout: () => {},
    Date: Date
  };
  sandbox.window.localStorage = ls;
  sandbox.window.CosStore = seed.noCosStore ? null : cos;
  sandbox.window.VEHICLES = [{ id: 1, display: 'A车', photoPaths: [], videoPaths: [] }];
  sandbox.window.FeishuAPI = {
    getTenantToken: async () => 'tenant-token',
    driveDeleteFile: async () => { driveCalls.push(1); return { ok: true }; }
  };
  vm.createContext(sandbox);
  vm.runInContext(SRC_13, sandbox, { filename: FILE_13 });
  return { ML: sandbox.window.MediaLibrary, cos, cosCalls, store, ls, toasts, doc, els, driveCalls, httpCalls, throwRegWrite: (v) => { throwRegWrite = v; } };
}

const COS_PATH = 'vehicle_images/A车/cos_p1_deadbeef.jpg';
const FEI_PATH = 'vehicle_images/A车/feishu_p2_cafebabe.jpg';

function seedStore() {
  return {
    tcg_media_registry: JSON.stringify({
      version: 1, updatedAt: 1, rows: {
        [COS_PATH]: { path: COS_PATH, kind: 'photo', source: 'upload-cos', vehicleId: 1, display: 'A车', at: 1 },
        [FEI_PATH]: { path: FEI_PATH, kind: 'photo', source: 'upload', vehicleId: 1, display: 'A车', at: 1 }
      }
    }),
    tcg_media_trash: JSON.stringify([{ path: COS_PATH, name: 'cos.jpg', kind: 'photo', at: 1, purged: false }])
  };
}
function fakeFile(name) {
  return { name: name || 'new.jpg', type: 'image/jpeg', size: 100,
    slice: (s, e) => ({ arrayBuffer: async () => new ArrayBuffer(4) }) };
}

/* ============================================================ */
(async function () {

/* A. 纯函数 _cosReady / _cosManaged / _assetUrl */
section('A. 纯函数分支');
{
  const h = load13({ store: seedStore() });
  check('A1 _cosReady 配置存在 → true', h.ML._cosReady() === true);
  h.cos.isConfigured = () => false;
  check('A2 _cosReady 未配置 → false', h.ML._cosReady() === false);
  const h2 = load13({ store: seedStore(), cosConfigured: true });
  check('A3 _cosManaged COS 行 → true', h2.ML._cosManaged(COS_PATH) === true);
  check('A4 _cosManaged 飞书行 → false', h2.ML._cosManaged(FEI_PATH) === false);
  check('A5 _cosManaged 未知 → false', h2.ML._cosManaged('nope/x.jpg') === false);
  check('A6 _assetUrl COS 主源 → COS 直链', h2.ML._assetUrl(COS_PATH) === 'https://cos.example/' + encodeURIComponent(COS_PATH));
  check('A7 _assetUrl 飞书行 → 原路径回退', h2.ML._assetUrl(FEI_PATH) === FEI_PATH);
  const h3 = load13({ store: seedStore(), cosPrimary: false });
  check('A8 _assetUrl 主源关闭 → 原路径回退', h3.ML._assetUrl(COS_PATH) === COS_PATH);
}

/* B. 硬删除 runHardDelete 的 COS 即时删除分支 */
section('B. 硬删除 → 立即删 COS 对象');
{
  const h = load13({ store: seedStore() });
  h.ML.openDeleteChoice(COS_PATH);
  h.ML.hardDeleteChosen(); // showConfirm 同步执行 → runHardDelete
  await new Promise((r) => setTimeout(r, 0));
  check('B1 硬删 COS 托管资产 → CosStore.remove 被调用', h.cosCalls.remove.indexOf(COS_PATH) >= 0, JSON.stringify(h.cosCalls.remove));
  check('B2 硬删未走飞书 driveDeleteFile', h.driveCalls.length === 0);
  check('B3 登记表写了 purged 墓碑', (function () {
    const r = JSON.parse(h.store.tcg_media_registry || '{}').rows[COS_PATH];
    return r && (r.purgedAt || r.purged);
  })());
  // 非 cos 资产不触发 remove
  const h2 = load13({ store: seedStore() });
  h2.ML.openDeleteChoice(FEI_PATH);
  h2.ML.hardDeleteChosen();
  await new Promise((r) => setTimeout(r, 0));
  check('B4 硬删飞书资产 → 不调 CosStore.remove', h2.cosCalls.remove.length === 0);
}

/* C. 回收站清空 purgeFromTrash 的 COS 分支 */
section('C. 回收站彻底删除 → 直接删 COS 对象');
{
  const h = load13({ store: seedStore() });
  await h.ML.purgeFromTrash(COS_PATH); // showConfirm 同步 → doPurge async
  await new Promise((r) => setTimeout(r, 0));
  check('C1 purge cos 托管 → CosStore.remove 调用', h.cosCalls.remove.indexOf(COS_PATH) >= 0);
  check('C2 purge cos 托管 → 未走飞书删除', h.driveCalls.length === 0);
  check('C3 purge 后提示已彻底删除', h.toasts.some((t) => /已彻底删除/.test(t)));
}

/* D. 替换 onReplaceFile: 成功 / 失败回滚 / 守卫 */
section('D. 原地替换(备份→覆盖→失败还原)');
{
  // D1 成功
  const h = load13({ store: seedStore() });
  await h.ML.onReplaceFile(COS_PATH, fakeFile('r.jpg'));
  check('D1 替换成功 → copy 备份 + upload 覆盖', h.cosCalls.copy.length === 1 && h.cosCalls.upload.length === 1,
    'copy=' + h.cosCalls.copy.length + ' upload=' + h.cosCalls.upload.length);
  check('D2 备份键前缀 media-library/history/', /^media-library\/history\//.test(h.cosCalls.copy[0][1]), h.cosCalls.copy[0] && h.cosCalls.copy[0][1]);
  check('D3 upload 覆盖原 path', h.cosCalls.upload[0].key === COS_PATH);
  check('D4 提示替换成功', h.toasts.some((t) => /替换成功/.test(t)));

  // D2 失败回滚: upload 失败 → 从备份还原
  const h2 = load13({ store: seedStore(), uploadReject: 'upload boom' });
  await h2.ML.onReplaceFile(COS_PATH, fakeFile('r.jpg'));
  check('D5 upload 失败 → 触发还原 copy(backup→path)', h2.cosCalls.copy.length === 2 && h2.cosCalls.copy[1][1] === COS_PATH,
    JSON.stringify(h2.cosCalls.copy));
  check('D6 失败提示替换失败', h2.toasts.some((t) => /替换失败/.test(t)));

  // D3 守卫
  const h3 = load13({ store: seedStore() });
  await h3.ML.onReplaceFile(FEI_PATH, fakeFile('r.jpg'));
  check('D7 非 COS 托管 → 拒绝替换', h3.toasts.some((t) => /仅 COS 直传/.test(t)) && h3.cosCalls.upload.length === 0);
  const h4 = load13({ store: seedStore(), noCosStore: true });
  await h4.ML.onReplaceFile(COS_PATH, fakeFile('r.jpg'));
  check('D8 CosStore 缺失 → 提示 COS 未配置', h4.toasts.some((t) => /COS 未配置/.test(t)));
  const h5 = load13({ store: seedStore(), canEdit: false });
  await h5.ML.onReplaceFile(COS_PATH, fakeFile('r.jpg'));
  check('D9 非组长 → 拒绝替换', h5.toasts.some((t) => /仅组长/.test(t)));
}

/* E. replaceFlow 守卫(非 COS / 非组长) */
section('E. replaceFlow 入口守卫');
{
  const h = load13({ store: seedStore() });
  h.ML.replaceFlow(FEI_PATH);
  check('E1 非 COS 资源 → 提示仅 COS 直传', h.toasts.some((t) => /仅 COS 直传/.test(t)));
  const h2 = load13({ store: seedStore(), canEdit: false });
  h2.ML.replaceFlow(COS_PATH);
  check('E2 非组长 → 提示仅组长', h2.toasts.some((t) => /仅组长/.test(t)));
}

/* F. onUploadFiles: COS 直传成功 / 失败回退飞书 / 登记失败回滚 */
section('F. 上传主链路 COS-first');
function openUploadTarget(h) {
  h.ML.uploadFlow(); // 渲染车型 picker
  const picker = h.els['ml-pick-vehicle'];
  const btns = picker ? picker.querySelectorAll('[data-ml-veh]') : [];
  if (btns.length && btns[0].onclick) btns[0].onclick(); // 设 _uploadTarget + 触发 input(click 为 noop)
  return btns.length > 0;
}

// F1 COS 直传成功
{
  const h = load13({ store: seedStore(), vehFolder: 'A' });
  check('F0 uploadFlow 渲染出车型选择按钮', openUploadTarget(h));
  await h.ML.onUploadFiles([fakeFile('up.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('F1 COS 直传 → CosStore.upload 被调用(file, key)', h.cosCalls.upload.length === 1 && h.cosCalls.upload[0].key.indexOf('vehicle_images/A') === 0,
    JSON.stringify(h.cosCalls.upload.map((c) => c.key)));
  check('F2 登记 source=upload-cos', (function () {
    const rows = JSON.parse(h.store.tcg_media_registry || '{}').rows;
    return Object.keys(rows).some((k) => rows[k].source === 'upload-cos');
  })());
  check('F3 直传成功未走飞书 httpUploadFileSmart', h.httpCalls.length === 0);
}

// F2 COS 上传失败 → 回退飞书通道(source=upload)
{
  const h = load13({ store: seedStore(), uploadReject: 'cos down', vehFolder: 'A' });
  openUploadTarget(h);
  await h.ML.onUploadFiles([fakeFile('up.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('F4 COS 失败 → 尝试了 CosStore.upload', h.cosCalls.upload.length === 1);
  check('F5 回退 → 走了飞书 httpUploadFileSmart', h.httpCalls.length === 1);
  check('F6 回退后登记 source=upload(非 upload-cos)', (function () {
    const rows = JSON.parse(h.store.tcg_media_registry || '{}').rows;
    const added = Object.keys(rows).filter((k) => rows[k].at > 1);
    return added.length && rows[added[0]].source === 'upload';
  })());
}

// F3 登记失败 → 回滚删除 COS 对象
{
  const h = load13({ store: seedStore(), vehFolder: 'A' });
  openUploadTarget(h);
  h.throwRegWrite(true); // 让 registryAdd 写盘失败 → 触发回滚
  await h.ML.onUploadFiles([fakeFile('up.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('F7 登记失败 → 回滚调用 CosStore.remove', h.cosCalls.remove.length === 1 && h.cosCalls.remove[0].indexOf('vehicle_images/A') === 0,
    JSON.stringify(h.cosCalls.remove));
}

/* ---- 汇总 ---- */
console.log('\n==============================================================');
console.log('js/13 COS 分支覆盖: ' + pass + ' passed, ' + fail + ' failed');
if (fail) console.log('失败项: ' + failures.join(' / '));
console.log('==============================================================');
process.exit(fail ? 1 : 0);
})();
