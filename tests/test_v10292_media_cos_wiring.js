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
  const events = [];      // 上传顺序审计: 'cos' / 'feishu'
  const cosCalls = { upload: [], remove: [] };
  const cos = {
    getCredentials: () => Promise.resolve({ credentials: { tmpSecretId: 't', tmpSecretKey: 'k', securityToken: 's' } }),
    upload: (opts) => {
      cosCalls.upload.push(opts);
      events.push('cos');
      /* uploadRejectAt=N: 第 N 次 upload 调用拒绝(模拟"备份成功→覆盖失败→还原成功") */
      if (seed.uploadRejectAt && cosCalls.upload.length === seed.uploadRejectAt) {
        return Promise.reject(new Error('覆盖失败'));
      }
      if (seed.uploadReject) return Promise.reject(new Error(seed.uploadReject));
      return Promise.resolve({ key: opts.key, etag: 'etag' });
    },
    remove: (key) => { cosCalls.remove.push(key); return seed.removeReject ? Promise.reject(new Error(seed.removeReject)) : Promise.resolve({ ok: true }); },
    publicUrl: (key) => 'https://cos.example/' + encodeURIComponent(key),
    /* 门面在真实环境会暴露 getStsConfig; 这里按 seed 注入, 用于验证 linkKey 模式判定 */
    getStsConfig: seed.getStsConfig,
    setStsOverride: () => {}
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
    httpUploadFileSmart: async () => {
      if (seed.httpReject) throw new Error(seed.httpReject);
      events.push('feishu');
      httpCalls.push(1); return { code: 0, data: { file_token: 'ftok' } };
    },
    setTimeout: (fn) => 0, clearTimeout: () => {},
    Date: Date
  };
  sandbox.window.localStorage = ls;
  sandbox.window.TCG_COS = seed.noCosStore ? null : cos;
  sandbox.window.TCG_CONFIG = { MEDIA_COS_BASE: 'https://cos.example' };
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
  return { ML: sandbox.window.MediaLibrary, cos, cosCalls, store, toasts, driveCalls, httpCalls, events, els, throwRegWrite: (v) => { throwRegWrite = v; } };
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
function fakeVideo(name) {
  return { name: name || 'v.mp4', type: 'video/mp4', size: 100,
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
  check('A3 _cosManaged COS 行 → true', h.ML._cosManaged(COS_PATH) === true);
  check('A4 _cosManaged 飞书行 → false', h.ML._cosManaged(FEI_PATH) === false);
  check('A5 _cosManaged 未知 → false', h.ML._cosManaged('nope/x.jpg') === false);
  check('A6 _assetUrl COS 行 → 公有读直链', h.ML._assetUrl(COS_PATH) === 'https://cos.example/' + encodeURIComponent(COS_PATH));
  check('A7 _assetUrl 飞书行 → 原路径回退', h.ML._assetUrl(FEI_PATH) === FEI_PATH);
  /* V10.29.6: linkKey 模式(仅端点无共享令牌)也必须认作"COS 可用",
   * 否则数据同步页显示"已配置"而上传永远回退飞书。 */
  const hLK = load13({ store: {}, stsConfigured: false,
    getStsConfig: () => ({ url: 'https://sts.example/', hasToken: false, mode: 'linkkey' }) });
  check('A8 _cosReady linkKey 模式(仅端点) → true', hLK.ML._cosReady() === true);
  const hNoUrl = load13({ store: {}, stsConfigured: false,
    getStsConfig: () => ({ url: '', hasToken: false, mode: 'linkkey' }) });
  check('A9 _cosReady 端点为空 → false', hNoUrl.ML._cosReady() === false);
  /* V10.29.7: 视频 COS 键 ≠ 登记路径, 必须换算到 media-library/baseline/ */
  check('A10 _cosKeyOf 照片 → 原路径', h.ML._cosKeyOf(COS_PATH) === COS_PATH);
  check('A11 _cosKeyOf 视频 → media-library/baseline/<名>',
    h.ML._cosKeyOf('vehicle_videos/甲车/甲车_v1_ab.mp4') === 'media-library/baseline/甲车_v1_ab.mp4');
  check('A12 _cosKeyOf 基线键幂等',
    h.ML._cosKeyOf('media-library/baseline/tcgv_ab.mp4') === 'media-library/baseline/tcgv_ab.mp4');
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
  /* V10.29.7: 视频对象键在 baseline, 删除必须换算, 否则删不到真实对象 */
  const V = 'vehicle_videos/甲车/甲车_v1_ab.mp4';
  const h3 = load13({ store: {
    tcg_media_registry: JSON.stringify({ version: 1, updatedAt: 1, rows: {
      [V]: { path: V, kind: 'video', source: 'upload-cos', vehicleId: 1, display: '甲车', at: 1 } } }),
    tcg_media_trash: JSON.stringify([{ path: V, name: 'v.mp4', kind: 'video', at: 1, purged: false }])
  } });
  await h3.ML.purgeFromTrash(V);
  check('B4 purge 视频 → 删 media-library/baseline/<名>',
    h3.cosCalls.remove[0] === 'media-library/baseline/甲车_v1_ab.mp4', JSON.stringify(h3.cosCalls.remove));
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

/* D. 原地替换: 成功 / 失败还原 / 守卫 */
section('D. 原地替换(备份→覆盖→失败还原)');
{
  const h = load13({ store: seedStore() });
  await h.ML.onReplaceFile(COS_PATH, fakeFile('r.jpg'));
  check('D1 替换成功 → 2 次 upload(备份+覆盖)', h.cosCalls.upload.length === 2, 'uploads=' + h.cosCalls.upload.length);
  check('D2 备份键落在 media-library/history/', /^media-library\/history\//.test(h.cosCalls.upload[0].key), h.cosCalls.upload[0] && h.cosCalls.upload[0].key);
  check('D3 覆盖上传键 = 原 path', h.cosCalls.upload[1].key === COS_PATH);
  check('D4 提示替换成功', h.toasts.some((t) => /替换成功/.test(t)));

  const h2 = load13({ store: seedStore(), uploadRejectAt: 2 }); // 备份(1)成功, 覆盖(2)失败, 还原(3)成功
  await h2.ML.onReplaceFile(COS_PATH, fakeFile('r.jpg'));
  const restoreCall = h2.cosCalls.upload.filter((c) => c.key === COS_PATH).length;
  check('D5 覆盖失败 → 还原上传(原键)', restoreCall >= 2, '原键上传次数=' + restoreCall);
  check('D6 失败提示替换失败', h2.toasts.some((t) => /替换失败/.test(t)));

  const h3 = load13({ store: seedStore() });
  await h3.ML.onReplaceFile(FEI_PATH, fakeFile('r.jpg'));
  check('D7 非 COS 托管 → 拒绝替换', h3.toasts.some((t) => /仅 COS 直传/.test(t)) && h3.cosCalls.upload.length === 0);
  const h4 = load13({ store: seedStore(), noCosStore: true });
  await h4.ML.onReplaceFile(COS_PATH, fakeFile('r.jpg'));
  check('D8 TCG_COS 缺失 → 提示 COS 未配置', h4.toasts.some((t) => /COS 未配置/.test(t)));
  const h5 = load13({ store: seedStore(), canEdit: false });
  await h5.ML.onReplaceFile(COS_PATH, fakeFile('r.jpg'));
  check('D9 非组长 → 拒绝替换', h5.toasts.some((t) => /仅组长/.test(t)));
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
  check('E3 双写: COS 成功后仍写飞书镜像', h.httpCalls.length === 1 && h.events.join(',') === 'cos,feishu', h.events.join(','));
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
/* V10.29.7: 视频也双写 —— 先 COS(键换算到 media-library/baseline/), 再飞书。
 * 键不换算会写到 vehicle_videos/ 前缀, 与删除队列映射不一致 → 永久孤儿。 */
{
  const h = load13({ store: seedStore(), vehFolder: '甲车' });
  pickVehicle(h);
  await h.ML.onUploadFiles([fakeVideo('v.mp4')]);
  await new Promise((r) => setTimeout(r, 0));
  check('E8 视频先传 COS', h.cosCalls.upload.length === 1 && h.events[0] === 'cos', h.events.join(','));
  check('E9 视频 COS 键在 media-library/baseline/', /^media-library\/baseline\//.test(h.cosCalls.upload[0].key || ''),
    h.cosCalls.upload[0] && h.cosCalls.upload[0].key);
  check('E9b 视频再写飞书镜像', h.httpCalls.length === 1 && h.events.join(',') === 'cos,feishu', h.events.join(','));
}
/* COS 成功但飞书镜像失败: 不能整体算失败, 仍要登记(读走 COS)并明示 */
{
  const h = load13({ store: seedStore(), vehFolder: '甲车', httpReject: '飞书 500' });
  pickVehicle(h);
  await h.ML.onUploadFiles([fakeFile('up.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  const rows = JSON.parse(h.store.tcg_media_registry || '{}').rows;
  const added = Object.keys(rows).filter((k) => rows[k].at > 1);
  check('E12 COS 成功+飞书失败 → 仍登记 upload-cos', added.length === 1 && rows[added[0]].source === 'upload-cos',
    JSON.stringify(added.map((k) => rows[k].source)));
  check('E13 提示明示飞书镜像失败', h.toasts.some((t) => /镜像失败/.test(t)), JSON.stringify(h.toasts));
}
/* 回退可见性: COS 失败但飞书成功时, 提示必须说明"已改存飞书" */
{
  const h = load13({ store: seedStore(), vehFolder: '甲车', uploadReject: 'COS 403 AccessDenied' });
  pickVehicle(h);
  await h.ML.onUploadFiles([fakeFile('up.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('E10 COS 失败 → 提示已存飞书', h.toasts.some((t) => /已存飞书/.test(t)), JSON.stringify(h.toasts));
}
/* 全链路失败: 提示必须带首个原因, 不能只回一句"上传失败" */
{
  const h = load13({ store: seedStore(), vehFolder: '甲车', uploadReject: 'cos down', httpReject: '飞书拒绝上传' });
  pickVehicle(h);
  await h.ML.onUploadFiles([fakeFile('up.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('E11 全链路失败 → 提示含原因', h.toasts.some((t) => /上传失败/.test(t) && /飞书拒绝上传/.test(t)), JSON.stringify(h.toasts));
}

/* F. 核对云端: COS 托管资产不能被误判"云端✗" */
section('F. 核对云端并入 COS 托管行');
{
  const store = {
    tcg_media_registry: JSON.stringify({
      version: 1, updatedAt: 1, rows: {
        [COS_PATH]: { path: COS_PATH, kind: 'photo', source: 'upload-cos', vehicleId: 1, display: '甲车', at: 1 }
      }
    })
  };
  const h = load13({ store: store });
  await h.ML.checkCloud();
  const row = (h.ML.allAssets ? h.ML.allAssets() : []).find((a) => a.path === COS_PATH);
  check('F1 COS 托管资产核对后 = 云端✓', !!row && row.cloudState === 'present', JSON.stringify(row && row.cloudState));
  check('F2 核对提示计入 COS 照片', h.toasts.some((t) => /核对完成/.test(t) && /照片 1/.test(t)), JSON.stringify(h.toasts));
}

/* ---- 汇总 ---- */
console.log('\n==============================================================');
console.log('js/13 COS 接线回归: ' + pass + ' passed, ' + fail + ' failed');
if (fail) console.log('失败项: ' + failures.join(' / '));
console.log('==============================================================');
process.exit(fail ? 1 : 0);
})();
