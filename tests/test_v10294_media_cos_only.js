#!/usr/bin/env node
/**
 * ============================================================
 * test_v10294_media_cos_only.js — V10.30.0「COS 通道与飞书解耦」回归
 * ============================================================
 * 背景(真机事故):
 *   组长在手机 App 里点上传, 界面只显示"上传失败"或干脆没有任何云端文件。
 *   旧实现 onUploadFiles() 在进入循环前硬性要求 httpUploadFileSmart /
 *   feishuListFiles 存在, 并同步执行 FeishuAPI.getTenantToken() + _dataRoot();
 *   真机上飞书接口未注入或租户 token 取不到时直接 throw —— 即使 COS 主源
 *   完全可用, 也一个文件都传不上去。
 *
 * 本测试守住的新契约:
 *   F1 COS 就绪 + 飞书接口全缺失 → 仍然 COS 直传成功, 登记 upload-cos
 *   F2 COS 与飞书都不可用      → 明确告知"无法上传"并说明 COS 阻塞原因
 *   F3 FeishuAPI 对象缺失(但 httpUploadFileSmart 存在) → 不走飞书准备, COS 成功
 *   F4 COS 失败 + 飞书 token 取不到 → 不静默, 提示失败且带 COS 原因
 *   F5 COS 不可用 + 飞书可用   → 明确提示"本次改存飞书"+ 原因
 *   F6 未登录(无 linkKey)      → 阻塞原因直指"登录身份缺失"
 *   F7 有 linkKey 但无本机 token/URL + 默认端点 → COS 视为就绪(组长真实路径)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const FILE_13 = path.join(ROOT, 'js', '13-media-library.js');
const SRC_13 = fs.readFileSync(FILE_13, 'utf8');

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
    getAttribute() { return null; }, onclick: null,
    click() { if (el.onclick) el.onclick(); }
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(v) { el._html = v; el._buttons = parseButtons(v); }
  });
  el.querySelectorAll = function (sel) { return sel === '[data-ml-veh]' ? el._buttons : []; };
  return el;
}

function load13(seed) {
  seed = seed || {};
  const store = Object.assign({}, seed.store || {});
  const ls = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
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
  const httpCalls = [];
  const cosCalls = { upload: [], remove: [] };
  const cos = {
    getCredentials: () => Promise.resolve({ credentials: { tmpSecretId: 't', tmpSecretKey: 'k', securityToken: 's' } }),
    upload: (opts) => {
      cosCalls.upload.push(opts);
      if (seed.uploadReject) return Promise.reject(new Error(seed.uploadReject));
      return Promise.resolve({ key: opts.key, etag: 'etag' });
    },
    remove: (k) => { cosCalls.remove.push(k); return Promise.resolve({ ok: true }); },
    publicUrl: (k) => 'https://cos.example/' + encodeURIComponent(k),
    setStsOverride: () => {},
    hasLinkKey: () => !!seed.linkKey,
    getStsConfig: () => ({ enabled: true, endpoint: seed.defaultEndpoint || '', token: '', mode: 'linkkey', source: 'config' })
  };

  const sandbox = {
    window: {}, console, document: doc, localStorage: ls,
    fetch: () => Promise.resolve({ ok: true, status: 200,
      blob: async () => ({ type: 'image/jpeg', size: 4 }),
      headers: { get: () => 'image/jpeg' } }),
    canEdit: () => true,
    showToast: (m) => { toasts.push(m); },
    showConfirm: (t, b, cb) => { if (cb) cb(); },
    getDataFolderToken: async () => 'root-token',
    setTimeout: (fn) => 0, clearTimeout: () => {},
    Date: Date
  };
  /* 飞书接口: noFeishu 时全部不注入 —— 复现"真机飞书接口未加载" */
  if (!seed.noFeishu) {
    sandbox.feishuListFiles = async () => [{ type: 'folder', name: 'vehicle_images', token: 'top' }, { type: 'folder', name: '甲车', token: 'sub' }];
    sandbox.httpFetch = async () => ({ data: { token: 'created-token' } });
    sandbox.httpUploadFileSmart = async () => { httpCalls.push(1); return { code: 0, data: { file_token: 'ftok' } }; };
  }
  if (!seed.noFeishuApi) {
    sandbox.window.FeishuAPI = {
      getTenantToken: async () => { if (seed.tokenReject) throw new Error(seed.tokenReject); return 'tenant-token'; },
      driveDeleteFile: async () => ({ ok: true })
    };
  }
  if (seed.noUploadSmartOnly) {
    /* httpUploadFileSmart 存在但列表接口缺失(部分真机灰度包形态) */
    sandbox.httpUploadFileSmart = async () => { httpCalls.push(1); return { code: 0, data: { file_token: 'ftok' } }; };
  }

  sandbox.window.localStorage = ls;
  sandbox.window.TCG_COS = seed.noCosStore ? null : cos;
  sandbox.window.TCG_CONFIG = {
    MEDIA_COS_BASE: 'https://cos.example',
    COS_PRIMARY_ENABLED: seed.cosPrimary === false ? false : true,
    COS_STS_ENDPOINT: seed.defaultEndpoint || ''
  };
  sandbox.window.VEHICLES = [{ id: 1, display: '甲车', photoPaths: [], videoPaths: [] }];

  if (seed.stsConfigured !== false) {
    store['tcg_cos_sts_url'] = 'https://sts.example/';
    store['tcg_cos_sts_token'] = 'x'.repeat(40);
  }
  vm.createContext(sandbox);
  vm.runInContext(SRC_13, sandbox, { filename: FILE_13 });
  return { ML: sandbox.window.MediaLibrary, cosCalls, store, toasts, httpCalls, els };
}

function fakeFile(name) {
  return { name: name || 'new.jpg', type: 'image/jpeg', size: 100,
    slice: () => ({ arrayBuffer: async () => new ArrayBuffer(4) }) };
}
function pickVehicle(h) {
  h.ML.uploadFlow();
  const p = h.els['ml-pick-vehicle'];
  const btns = p ? p.querySelectorAll('[data-ml-veh]') : [];
  if (btns.length && btns[0].onclick) btns[0].onclick();
  return btns.length > 0;
}
function rowsOf(h) { try { return JSON.parse(h.store.tcg_media_registry || '{}').rows || {}; } catch (e) { return {}; } }

(async function () {

section('F1 COS 就绪 + 飞书接口全缺失 → 仍直传成功');
{
  const h = load13({ noFeishu: true, noFeishuApi: true });
  check('F1a 车型可选', pickVehicle(h));
  await h.ML.onUploadFiles([fakeFile('a.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('F1b COS upload 被调 1 次', h.cosCalls.upload.length === 1, 'uploads=' + h.cosCalls.upload.length);
  check('F1c 未调用飞书上传', h.httpCalls.length === 0);
  const rows = rowsOf(h);
  check('F1d 登记 source=upload-cos', Object.keys(rows).some((k) => rows[k].source === 'upload-cos'), JSON.stringify(Object.keys(rows)));
  check('F1e 提示上传完成', h.toasts.some((t) => /上传完成/.test(t)), JSON.stringify(h.toasts));
}

section('F2 COS 与飞书都不可用 → 明确无法上传 + 原因');
{
  const h = load13({ noFeishu: true, noFeishuApi: true, cosPrimary: false });
  pickVehicle(h);
  await h.ML.onUploadFiles([fakeFile('a.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('F2a 未发生任何上传', h.cosCalls.upload.length === 0 && h.httpCalls.length === 0);
  check('F2b 提示含"无法上传"', h.toasts.some((t) => /无法上传/.test(t)), JSON.stringify(h.toasts));
  check('F2c 提示含总开关原因', h.toasts.some((t) => /COS_PRIMARY_ENABLED/.test(t)), JSON.stringify(h.toasts));
}

section('F3 httpUploadFileSmart 存在但 FeishuAPI 缺失 → 不走飞书准备, COS 成功');
{
  const h = load13({ noFeishuApi: true, noUploadSmartOnly: true });
  pickVehicle(h);
  await h.ML.onUploadFiles([fakeFile('b.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('F3a COS 直传成功', h.cosCalls.upload.length === 1);
  check('F3b 未走飞书', h.httpCalls.length === 0);
}

section('F4 COS 失败 + 飞书 token 取不到 → 不静默, 提示带 COS 原因');
{
  const h = load13({ uploadReject: 'cos down', tokenReject: 'tenant token 401' });
  pickVehicle(h);
  await h.ML.onUploadFiles([fakeFile('c.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('F4a 提示上传失败', h.toasts.some((t) => /上传失败/.test(t)), JSON.stringify(h.toasts));
  check('F4b 提示包含 COS 失败原因', h.toasts.some((t) => /cos down/.test(t)), JSON.stringify(h.toasts));
  check('F4c 没有登记假成功行', Object.keys(rowsOf(h)).length === 0, JSON.stringify(Object.keys(rowsOf(h))));
}

section('F5 COS 不可用 + 飞书可用 → 明确改存飞书');
{
  const h = load13({ cosPrimary: false });
  pickVehicle(h);
  await h.ML.onUploadFiles([fakeFile('d.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('F5a 走飞书上传', h.httpCalls.length === 1);
  check('F5b 提前告知改存飞书', h.toasts.some((t) => /改存飞书/.test(t)), JSON.stringify(h.toasts));
  const rows = rowsOf(h);
  check('F5c 登记 source=upload', Object.keys(rows).some((k) => rows[k].source === 'upload'));
}

section('F6/F7 就绪判定与阻塞原因文案');
{
  const h = load13({ stsConfigured: false, defaultEndpoint: 'https://sts.example/' });
  check('F6a 有端点但未登录 → _cosReady=false', h.ML._cosReady() === false);
  check('F6b 阻塞原因指向登录身份', /登录身份缺失/.test(h.ML._cosBlockReason()), h.ML._cosBlockReason());

  const h2 = load13({ stsConfigured: false, linkKey: 'lk', defaultEndpoint: 'https://sts.example/' });
  check('F7a 端点+linkKey → _cosReady=true', h2.ML._cosReady() === true);
  check('F7b 就绪时阻塞原因为空', h2.ML._cosBlockReason() === '', h2.ML._cosBlockReason());
  pickVehicle(h2);
  await h2.ML.onUploadFiles([fakeFile('e.jpg')]);
  await new Promise((r) => setTimeout(r, 0));
  check('F7c 组长真实路径可直传', h2.cosCalls.upload.length === 1);
}

console.log('\n==============================================================');
console.log('V10.30.0 COS/飞书解耦回归: ' + pass + ' passed, ' + fail + ' failed');
if (fail) console.log('失败项: ' + failures.join(' / '));
console.log('==============================================================');
process.exit(fail ? 1 : 0);
})();
