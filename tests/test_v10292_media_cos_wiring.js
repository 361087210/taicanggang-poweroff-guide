#!/usr/bin/env node
/**
 * ============================================================
 * test_v10292_media_cos_wiring.js — js/13 COS 主源接线回归 (V10.29.2)
 * ============================================================
 * 覆盖: V10.29.2 在 js/13 新增/改动的 COS 分支 ——
 *   助手(_cosReady/_cosManaged/_assetUrl)、上传 COS-first(成功/失败回退/
 *   登记失败回滚)、硬删即时删、回收站清空 COS 分支、原地替换(备份/覆盖/
 *   失败还原/守卫)。
 * 方式: vm.runInContext 加载完整 js/13(绝对路径 filename 供 c8 归因),
 *   桩掉 TCG_COS 门面 / 飞书接口 / DOM。未配置 STS 的行为等价性由
 *   "未配置 → 不调 upload" 断言守住。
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
    getAttribute(k) { return null; }, onclick: null,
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
    body: { appendChild(c) { if (c && c.id) els[c.id] = c; }, removeChild() {} },
    addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; }
  };

  const toasts = [];
  const driveCalls = [];
  const cosCalls = { upload: [], remove: [] };
  const cos = {
    getCredentials: () => Promise.resolve({ credentials: { tmpSecretId: 't', tmpSecretKey: 'k', securityToken: 's' } }),
    upload: (opts) => {
      cosCalls.upload.push(opts);
      /* uploadRejectAt=N: 第 N 次 upload 调用拒绝(模拟"备份成功→覆盖失败→还原成功") */
      if (seed.uploadRejectAt && cosCalls.upload.length === seed.uploadRejectAt) {
        return Promise.reject(new Error('覆盖失败'));
      }
      if (seed.uploadReject) return Promise.reject(new Error(seed.uploadReject));
      return Promise.resolve({ key: opts.key, etag: 'etag' });
    },
    remove: (key) => { cosCalls.remove.push(key); return seed.removeReject ? Promise.reject(new Error(seed.removeReject)) : Promise.resolve({ ok: true }); },
    publicUrl: (key) => 'https://cos.example/' + encodeURIComponent(key),
    setStsOverride: () => {},
    /* V10.29.3: _cosReady 通过 hasLinkKey 判断是否持有登录身份(内存态, 不入 localStorage) */
    hasLinkKey: () => !!seed.linkKey,
    getStsConfig: () => ({ enabled: true, endpoint: seed.defaultEndpoint || '', token: '', mode: 'tcg', source: 'config' })
  };
  const httpCalls = [];
  const sandbox = {
    window: {}, console, document: doc, localStorage: ls,
    /* fetch 桩: 备份/还原走公有读拉回旧对象 → 返回最小 blob 形响应 */
    fetch: () => Promise.resolve({ ok: true, status: 200,
      blob: async () => ({ type: 'image/jpeg', size: 4 }),
      headers: { get: () => 'image/jpeg' } }),
    canEdit: () => seed.canEdit !== false,
    showToast: (m) => { toasts.push(m); },
    showConfirm: (t, b, cb) => { if (cb) cb(); },
    /* tcg_cos_sts_url/token 在本机持久层 → _cosReady() 判定 */
    getDataFolderToken: async () => 'root-token',
    feishuListFiles: async () => [{ type: 'folder', name: 'vehicle_images', token: 'top' }, { type: 'folder', name: seed.vehFolder || '甲车', token: 'sub' }],
    httpFetch: async () => ({ data: { token: 'created-token' } }),
    httpUploadFileSmart: async () => { httpCalls.push(1); return { code: 0, data: { file_token: 'ftok' } }; },
    /* 桩不能吞掉回调: onUploadFiles 每个文件后 await 一拍让位, 直接返回 0 会让整个上传链永不 resolve;
     * 但 >=1s 的超时保护不能被提前触发(否则 HEAD/删除的 10s/20s 计时器会秒杀正常操作) */
    setTimeout: (fn, ms) => { if (typeof fn === 'function' && !(ms >= 1000)) Promise.resolve().then(fn); return 0; }, clearTimeout: () => {},
    Date: Date
  };
  sandbox.window.localStorage = ls;
  sandbox.window.TCG_COS = seed.noCosStore ? null : cos;
  /* V10.29.3: _cosReady 现在同时受产品总开关 COS_PRIMARY_ENABLED 约束
     (安全阀: 关掉总开关即整体停止 COS 直传, 不受本机残留配置影响) */
  sandbox.window.TCG_CONFIG = {
    MEDIA_COS_BASE: 'https://cos.example',
    COS_PRIMARY_ENABLED: seed.cosPrimary === false ? false : true,
    /* 默认端点: 真机上由 00-config.js 填 SCF 函数 URL, 测试里按 seed 注入 */
    COS_STS_ENDPOINT: seed.defaultEndpoint || ''
  };
  sandbox.window.VEHICLES = [{ id: 1, display: '甲车', photoPaths: [], videoPaths: [] }];
  sandbox.window.FeishuAPI = {
    getTenantToken: async () => 'tenant-token',
    driveDeleteFile: async () => { driveCalls.push(1); return { ok: true }; }
  };
  if (seed.stsConfigured === undefined ? true : seed.stsConfigured) {
    store['tcg_cos_sts_url'] = 'https://sts.example/';
    store['tcg_cos_sts_token'] = 'x'.repeat(40);
  }
  vm.createContext(sandbox);
  vm.runInContext(SRC_13, sandbox, { filename: FILE_13 });
  return { ML: sandbox.window.MediaLibrary, cos, cosCalls, store, toasts, driveCalls, httpCalls, els, throwRegWrite: (v) => { throwRegWrite = v; } };
}

const COS_PATH = 'vehicle_images/甲车/cos_p1_deadbeef.jpg';
const FEI_PATH = 'vehicle_images/甲车/feishu_p2_cafebabe.jpg';

function seedStore() {
  return {
    tcg_media_registry: JSON.stringify({
      version: 1, updatedAt: 1, rows: {
        [COS_PATH]: { path: COS_PATH, kind: 'photo', source: 'upload-cos', vehicleId: 1, display: '甲车', at: 1 },
        [FEI_PATH]: { path: FEI_PATH, kind: 'photo', source: 'upload', vehicleId: 1, display: '甲车', at: 1 }
      }
    }),
    tcg_media_trash: JSON.stringify([{ path: COS_PATH, name: 'cos.jpg', kind: 'photo', at: 1, purged: false }])
  };
}
function fakeFile(name) {
  return { name: name || 'new.jpg', type: 'image/jpeg', size: 100,
    slice: () => ({ arrayBuffer: async () => new ArrayBuffer(4) }) };
}

/* ============================================================ */
(async function () {

/* A. 纯函数助手 */
section('A. 助手 _cosReady/_cosManaged/_assetUrl');
{
  const h = load13({ store: seedStore() });
  check('A1 _cosReady 已配置 → true', h.ML._cosReady() === true);
  const h0 = load13({ store: seedStore(), stsConfigured: false });
  check('A2 _cosReady 未配置 → false', h0.ML._cosReady() === false);
  const hOff = load13({ store: seedStore(), cosPrimary: false });
  check('A2b _cosReady 总开关关闭 → false(安全阀)', hOff.ML._cosReady() === false);
  /* 组长手机端真实路径: 本机没有共享 URL/token, 只有登录态 linkKey + 默认端点 */
  const hLk = load13({ store: seedStore(), stsConfigured: false, linkKey: 'lk', defaultEndpoint: 'https://sts.example/' });
  check('A2c _cosReady 无本机配置但有默认端点+linkKey → true', hLk.ML._cosReady() === true);
  const hNoLk = load13({ store: seedStore(), stsConfigured: false, defaultEndpoint: 'https://sts.example/' });
  check('A2d _cosReady 有默认端点但既无 token 也未登录 → false', hNoLk.ML._cosReady() === false);
  check('A3 _cosManaged COS 行 → true', h.ML._cosManaged(COS_PATH) === true);
  check('A4 _cosManaged 飞书行 → false', h.ML._cosManaged(FEI_PATH) === false);
  check('A5 _cosManaged 未知 → false', h.ML._cosManaged('nope/x.jpg') === false);
  check('A6 _assetUrl COS 行 → 公有读直链', h.ML._assetUrl(COS_PATH) === 'https://cos.example/' + encodeURIComponent(COS_PATH));
  check('A7 _assetUrl 飞书行 → 原路径回退', h.ML._assetUrl(FEI_PATH) === FEI_PATH);
}

/* B. 硬删除 → 立即删 COS 对象 */
section('B. 硬删除 → 立即删 COS 对象');
{
  const h = load13({ store: seedStore() });
  h.ML.openDeleteChoice(COS_PATH);
  h.ML.hardDeleteChosen();
  await new Promise((r) => setTimeout(r, 0));
  check('B1 硬删 COS 托管 → remove 被调', h.cosCalls.remove.indexOf(COS_PATH) >= 0, JSON.stringify(h.cosCalls.remove));
  check('B2 硬删未走飞书 driveDeleteFile', h.driveCalls.length === 0);
  const h2 = load13({ store: seedStore() });
  h2.ML.openDeleteChoice(FEI_PATH);
  h2.ML.hardDeleteChosen();
  await new Promise((r) => setTimeout(r, 0));
  check('B3 硬删飞书资产 → 不调 remove', h2.cosCalls.remove.length === 0);
}

/* C. 回收站彻底删除 → COS 分支(不需要飞书句柄) */
section('C. 回收站清空 → COS 分支');
{
  const h = load13({ store: seedStore() });
  await h.ML.purgeFromTrash(COS_PATH);
  await new Promise((r) => setTimeout(r, 0));
  check('C1 purge COS 托管 → remove 被调', h.cosCalls.remove.indexOf(COS_PATH) >= 0);
  check('C2 purge COS 托管 → 未走飞书删除', h.driveCalls.length === 0);
  check('C3 purge 提示已彻底删除', h.toasts.some((t) => /已彻底删除/.test(t)));
}

/* D. 替换文件: 新文件走正常上传 → 旧文件移入回收站(由组长在回收站决定软/硬删) */
section('D. 替换文件(新上传 → 旧件进回收站, 不再原地覆盖)');
function storeNoTrash() {
  const st = seedStore();
  delete st['tcg_media_trash'];
  return st;
}
{
  const h = load13({ store: storeNoTrash() });
  await h.ML.onReplaceFile(COS_PATH, fakeFile('r.jpg'));
  await new Promise((r) => setTimeout(r, 0));
  check('D1 替换成功 → 只上传新文件一次(不再备份+覆盖)', h.cosCalls.upload.length === 1, 'uploads=' + h.cosCalls.upload.length);
  const newKey = h.cosCalls.upload[0] && h.cosCalls.upload[0].key;
  check('D2 新文件走正常上传通道, 键在 vehicle_images/甲车/ 且不等于旧键',
    !!newKey && newKey.indexOf('vehicle_images/甲车/') === 0 && newKey !== COS_PATH, newKey);
  const trash = JSON.parse(h.store.tcg_media_trash || '[]');
  const tOld = trash.filter((t) => t.path === COS_PATH);
  check('D3 旧文件移入回收站且 reason=replaced, 未被彻底删除',
    tOld.length === 1 && tOld[0].reason === 'replaced' && !tOld[0].purged, JSON.stringify(tOld));
  const rows = JSON.parse(h.store.tcg_media_registry || '{}').rows;
  check('D4 旧文件写墓碑(deletedReason=replaced)', !!rows[COS_PATH] && rows[COS_PATH].deletedReason === 'replaced' && rows[COS_PATH].deletedAt > 0);
  const view = h.ML.mediaPathsFor({ id: 1, display: '甲车', photoPaths: [COS_PATH] }, 'photo');
  check('D5 详情视图出现新文件且旧引用不再显示',
    view.indexOf(newKey) >= 0 && view.indexOf(COS_PATH) < 0, JSON.stringify(view));
  check('D6 提示里明确"原文件已移入回收站"', h.toasts.some((t) => /移入回收站/.test(t)), JSON.stringify(h.toasts));
}
{
  /* 上传/登记失败 → 旧文件绝不能被清理 */
  const h2 = load13({ store: storeNoTrash() });
  h2.throwRegWrite(true);
  await h2.ML.onReplaceFile(COS_PATH, fakeFile('r.jpg'));
  await new Promise((r) => setTimeout(r, 0));
  const trash2 = JSON.parse(h2.store.tcg_media_trash || '[]');
  check('D7 上传/登记失败 → 旧文件不进回收站', trash2.filter((t) => t.path === COS_PATH && t.reason === 'replaced').length === 0, JSON.stringify(trash2));
  const rows2 = JSON.parse(h2.store.tcg_media_registry || '{}').rows;
  check('D8 上传/登记失败 → 旧文件无墓碑', !rows2[COS_PATH] || !rows2[COS_PATH].deletedAt);
  check('D9 失败提示明确原文件保持不动', h2.toasts.some((t) => /原文件保持不动/.test(t)), JSON.stringify(h2.toasts));
}
{
  const h3 = load13({ store: storeNoTrash() });
  await h3.ML.onReplaceFile(COS_PATH, { name: 'clip.mp4', type: 'video/mp4', size: 100,
    slice: () => ({ arrayBuffer: async () => new ArrayBuffer(4) }) });
  check('D10 照片槽塞视频 → 类型不符拒绝且不上传',
    h3.toasts.some((t) => /类型不符/.test(t)) && h3.cosCalls.upload.length === 0, JSON.stringify(h3.toasts));
  const h4 = load13({ store: storeNoTrash(), canEdit: false });
  await h4.ML.onReplaceFile(COS_PATH, fakeFile('r.jpg'));
  check('D11 非组长 → 拒绝替换且不上传',
    h4.toasts.some((t) => /仅组长/.test(t)) && h4.cosCalls.upload.length === 0, JSON.stringify(h4.toasts));
}

/* E. 上传主链路 COS-first */
section('E. 上传主链路 COS-first');
function pickVehicle(h) {
  h.ML.uploadFlow(); // 渲染车型 picker
  const picker = h.els['ml-pick-vehicle'];
  const btns = picker ? picker.querySelectorAll('[data-ml-veh]') : [];
  if (btns.length && btns[0].onclick) btns[0].onclick(); // 设定 _uploadTarget
  return btns.length > 0;
}
{
  const h = load13({ store: seedStore(), vehFolder: '甲车' });
  check('E0 uploadFlow 渲染出车型选择按钮', pickVehicle(h));
  await h.ML.onUploadFiles([fakeFile('up.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('E1 COS 直传 → upload 被调且键在 vehicle_images/甲车/', h.cosCalls.upload.length === 1 && h.cosCalls.upload[0].key.indexOf('vehicle_images/甲车/') === 0,
    JSON.stringify(h.cosCalls.upload.map((c) => c.key)));
  check('E2 登记 source=upload-cos', (function () {
    const rows = JSON.parse(h.store.tcg_media_registry || '{}').rows;
    return Object.keys(rows).some((k) => rows[k].source === 'upload-cos' && rows[k].at > 1);
  })());
  check('E3 直传成功未走飞书 httpUploadFileSmart', h.httpCalls.length === 0);
}
{
  const h = load13({ store: seedStore(), uploadReject: 'cos down', vehFolder: '甲车' });
  pickVehicle(h);
  await h.ML.onUploadFiles([fakeFile('up.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('E4 COS 失败 → 回退走了飞书 httpUploadFileSmart', h.httpCalls.length === 1);
  check('E5 回退后登记 source=upload', (function () {
    const rows = JSON.parse(h.store.tcg_media_registry || '{}').rows;
    const added = Object.keys(rows).filter((k) => rows[k].at > 1);
    return added.length > 0 && rows[added[0]].source === 'upload';
  })());
}
{
  const h = load13({ store: seedStore(), vehFolder: '甲车' });
  pickVehicle(h);
  h.throwRegWrite(true);
  await h.ML.onUploadFiles([fakeFile('up.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('E6 登记失败 → 回滚 remove 被调', h.cosCalls.remove.length === 1 && h.cosCalls.remove[0].indexOf('vehicle_images/甲车/') === 0,
    JSON.stringify(h.cosCalls.remove));
}
{
  const h = load13({ store: seedStore(), stsConfigured: false, vehFolder: '甲车' });
  pickVehicle(h);
  await h.ML.onUploadFiles([fakeFile('up.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('E7 未配置 STS → 不调 upload(等价旧行为)', h.cosCalls.upload.length === 0 && h.httpCalls.length === 1);
}

/* ---- 汇总 ---- */
console.log('\n==============================================================');
console.log('js/13 COS 接线回归: ' + pass + ' passed, ' + fail + ' failed');
if (fail) console.log('失败项: ' + failures.join(' / '));
console.log('==============================================================');
process.exit(fail ? 1 : 0);
})();
