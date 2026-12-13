#!/usr/bin/env node
/**
 * ============================================================
 * test_v10288_cos_store_coverage.js — js/14-cos-store.js 行覆盖率补全 (V10.29.0)
 * ============================================================
 * 为什么单独有这一版:
 *   test_v10287 只覆盖了 js/14 的纯函数(validateKey/multipartPlan/fingerprint 等),
 *   真实写链路(_fetchStsCredential / _cos / upload / remove / head / copy / signedUrl /
 *   DOM 设置方法)全是未覆盖分支, 把行覆盖率从基线 ~95% 拉到 92.93%, 卡门禁。
 *   本测试用 vm 加载真实 js/14 源文件(绝对路径 filename → c8 可归因), 桩掉
 *   COS SDK / XHR / document / localStorage, 把写链路每条分支都跑到。
 *   顺带修复并守住了 _multipartUpload 的并发竞态(首片完成即误 reject)。
 * 设计约束: 零真实网络、零真实 COS; 所有异步 Promise 用微任务驱动。
 */
'use strict';

require('./coverage-attribution'); // 安装 vm filename → 绝对路径映射, 供 c8 归因

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_14 = path.join(ROOT, 'js', '14-cos-store.js');
const SRC_14_TEXT = fs.readFileSync(SRC_14, 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; }
  else { fail++; failures.push(name); console.log('  ❌ ' + name + (extra ? ' — ' + extra : '')); }
}
function section(t) { console.log('\n=== ' + t + ' ==='); }

/* ---------------- 桩工厂 ---------------- */

function makeStorage(seed) {
  const m = Object.assign({}, seed || {});
  return {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null; },
    setItem: function (k, v) { m[k] = String(v); },
    removeItem: function (k) { delete m[k]; },
    _raw: m
  };
}

/** 可排队响应的假 XHR, 同时记录每个实例 */
function makeXhr() {
  const queue = []; // {status, body} | {network:true} | {timeout:true}
  const instances = [];
  function FakeXHR() {
    this.headers = {};
    this.readyState = 0;
    this.timeout = 0;
    instances.push(this);
  }
  FakeXHR.prototype.open = function (m, u) { this.method = m; this.url = u; this.readyState = 1; };
  FakeXHR.prototype.setRequestHeader = function (k, v) { this.headers[k] = v; };
  FakeXHR.prototype.send = function () {
    const self = this;
    const r = queue.shift();
    if (!r) { setTimeout(function () { self.readyState = 4; self.status = 0; self.onreadystatechange && self.onreadystatechange(); }, 0); return; }
    if (r.network) { setTimeout(function () { self.onerror && self.onerror(); }, 0); return; }
    if (r.timeout) { setTimeout(function () { self.ontimeout && self.ontimeout(); }, 0); return; }
    setTimeout(function () {
      self.readyState = 4;
      self.status = r.status;
      self.responseText = r.body;
      self.onreadystatechange && self.onreadystatechange();
    }, 0);
  };
  return { Ctor: FakeXHR, queue: queue, instances: instances };
}

/** 假 COS SDK: 每次操作前先调 getAuthorization(真实 SDK 行为), 鉴权空则报错 */
function makeCosSdk() {
  const log = [];
  const responders = {};
  let lastOpts = null;
  function runResponder(method, params, cb) {
    log.push({ method: method, params: params });
    const q = responders[method] || [];
    const r = q.shift();
    setTimeout(function () {
      if (typeof r === 'function') { r(cb, params); return; }
      if (r) cb(r.err, r.data);
      else cb(null, {});
    }, 0);
  }
  function withAuth(method, params, cb) {
    if (lastOpts && typeof lastOpts.getAuthorization === 'function') {
      lastOpts.getAuthorization(params, function (auth) {
        // 真实 SDK 拿到空凭证会让本次请求失败
        if (!auth || !auth.TmpSecretId) { cb(new Error('COS 鉴权失败: 临时凭证为空'), null); return; }
        runResponder(method, params, cb);
      });
    } else {
      runResponder(method, params, cb);
    }
  }
  const inst = {
    putObject: function (p, cb) { withAuth('putObject', p, cb); },
    uploadPart: function (p, cb) { withAuth('uploadPart', p, cb); },
    multipartInit: function (p, cb) { withAuth('multipartInit', p, cb); },
    multipartComplete: function (p, cb) { withAuth('multipartComplete', p, cb); },
    deleteObject: function (p, cb) { withAuth('deleteObject', p, cb); },
    headObject: function (p, cb) { withAuth('headObject', p, cb); },
    putObjectCopy: function (p, cb) { withAuth('putObjectCopy', p, cb); },
    getObjectUrl: function (p) {
      log.push({ method: 'getObjectUrl', params: p });
      return 'https://signed.example/';
    }
  };
  function Ctor(opts) { lastOpts = opts; return inst; }
  return { inst: inst, log: log, responders: responders, Ctor: Ctor, getOpts: function () { return lastOpts; } };
}

function makeDocument() {
  const els = {};
  function el(id) { if (!els[id]) els[id] = { id: id, value: '', textContent: '', className: '' }; return els[id]; }
  return { getElementById: function (id) { return el(id); }, _els: els };
}

/** 加载 js/14 到全新 vm 沙箱 */
function load14(opts) {
  opts = opts || {};
  const ls = makeStorage(opts.ls);
  const xhr = makeXhr();
  const sdk = makeCosSdk();
  const doc = makeDocument();
  const sandbox = {
    console: console,
    localStorage: ls,
    XMLHttpRequest: xhr.Ctor,
    document: doc,
    window: { COS: sdk.Ctor },
    COS_BUCKET: opts.bucket || 'tcg-poweroff-guide-1539213542',
    COS_REGION: opts.region || 'ap-shanghai',
    MEDIA_COS_BASE: opts.base === undefined ? 'https://tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com' : opts.base,
    MEDIA_COS_PRIMARY: opts.primary !== false
  };
  sandbox.window.localStorage = ls;
  vm.createContext(sandbox);
  vm.runInContext(SRC_14_TEXT, sandbox, { filename: SRC_14 });
  return { sandbox: sandbox, CosStore: sandbox.window.CosStore, ls: ls, xhr: xhr, sdk: sdk, doc: doc };
}

/* ---------------- 工具 ---------------- */
const MB = 1024 * 1024;
function futureCred(sec) {
  const now = Math.floor(Date.now() / 1000);
  return { tmpSecretId: 'id', tmpSecretKey: 'key', sessionToken: 'tok', startTime: now, expiredTime: now + (sec || 100000) };
}
function stsOkBody(cred) { return JSON.stringify(Object.assign({ code: 0 }, cred || futureCred())); }
const CFG = function () { return { tcg_cos_config: JSON.stringify({ stsUrl: 'https://sts/x', token: 't' }) }; };

/* ============================================================ */
(async function () {

/* ---- A. 配置 / 主源 / 公有读 URL ---- */
section('A. 配置读取 + buildUrl + 主源开关');
{
  const h = load14({ primary: true });
  const C = h.CosStore;
  check('A1 isConfigured 无 stsUrl/token → false', C.isConfigured() === false);
  check('A2 isPrimary 默认 true', C.isPrimary() === true);
  check('A3 buildUrl base 已注入 → 非空', C.buildUrl('vehicle_images/a.jpg') !== '');
  check('A4 buildUrl = base + 编码路径',
    C.buildUrl('vehicle_images/foo/a b.jpg') ===
    'https://tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com/vehicle_images/foo/' + encodeURIComponent('a b.jpg'));
  check('A5 buildUrl 空 key → 空', C.buildUrl('') === '');
  check('A6 buildUrl 去前导斜杠不重复拼', C.buildUrl('/vehicle_images/a.jpg').indexOf('//vehicle') < 0);
}
{
  const h = load14({ primary: false, base: '' });
  check('A7 isPrimary false 可关闭', h.CosStore.isPrimary() === false);
  check('A8 buildUrl 无 base → 空串', h.CosStore.buildUrl('vehicle_images/a.jpg') === '');
}

/* ---- B. STS 缓存命中 → 上传不走 XHR ---- */
section('B. STS 缓存命中 + putObject 小文件上传');
{
  const h = load14({ ls: CFG() });
  const C = h.CosStore;
  h.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  h.sdk.responders.putObject = [{ err: null, data: { ETag: '"e1"' } }];
  const res = await C.upload({ size: 10, name: 'a.jpg' }, 'vehicle_images/A/a.jpg');
  check('B1 缓存命中 → upload 成功', !!res && res.multipart === false && res.key === 'vehicle_images/A/a.jpg');
  check('B2 走 putObject(非分片)', h.sdk.log.some(function (l) { return l.method === 'putObject'; }));
  check('B3 缓存命中 → 未发 XHR', h.xhr.instances.length === 0);
  check('B4 SDK 配置 ChunkSize=5MB / FileParallelLimit=3', (function () {
    const o = h.sdk.getOpts();
    return o && o.ChunkSize === 5 * MB && o.FileParallelLimit === 3;
  })());
  const p = h.sdk.log.find(function (l) { return l.method === 'putObject'; }).params;
  check('B5 putObject 传了正确 Bucket/Region/Key',
    p.Bucket === 'tcg-poweroff-guide-1539213542' && p.Region === 'ap-shanghai' && p.Key === 'vehicle_images/A/a.jpg');
}

/* ---- C. STS 网络成功(无缓存) ---- */
section('C. STS 网络签发成功 → 上传');
{
  const h = load14({ ls: CFG() });
  const C = h.CosStore;
  h.xhr.queue.push({ status: 200, body: stsOkBody() });
  h.sdk.responders.putObject = [{ err: null, data: { ETag: '"e2"' } }];
  const res = await C.upload({ size: 20, name: 'b.jpg' }, 'vehicle_images/B/b.jpg');
  check('C1 无缓存 → XHR 签发后上传成功', !!res && res.etag === '"e2"');
  check('C2 XHR 带了 x-tcg-token 头', h.xhr.instances.length === 1 && h.xhr.instances[0].headers['x-tcg-token'] === 't');
  const sent = JSON.parse(h.ls.getItem('tcg_cos_cred') || 'null');
  check('C3 签发后凭证写入 localStorage 缓存', !!sent && sent.tmpSecretId === 'id');
}

/* ---- D. STS 失败分支(各分支都应让 upload reject) ---- */
section('D. STS 失败: 非 JSON / code≠0 / HTTP 错 / 网络错 / 超时 / 无地址');
{
  async function rejCheck(name, bodyOrOpt) {
    const h = load14({ ls: CFG() });
    if (bodyOrOpt) h.xhr.queue.push(bodyOrOpt);
    let rejected = false;
    try { await h.CosStore.upload({ size: 1 }, 'vehicle_images/A/a.jpg'); } catch (e) { rejected = true; }
    check(name, rejected === true);
  }
  const h0 = load14({ ls: { tcg_cos_config: JSON.stringify({ stsUrl: '', token: 't' }) } });
  let r0; try { await h0.CosStore.upload({ size: 1 }, 'vehicle_images/A/a.jpg'); r0 = false; } catch (e) { r0 = true; }
  check('D1 无 stsUrl → reject', r0 === true);
  await rejCheck('D2 STS 非 JSON → reject', { status: 200, body: 'not json' });
  await rejCheck('D3 STS code≠0 → reject', { status: 200, body: JSON.stringify({ code: 500, msg: 'denied' }) });
  await rejCheck('D4 STS HTTP 500 → reject', { status: 500, body: '' });
  await rejCheck('D5 STS 网络错误 → reject', { network: true });
  await rejCheck('D6 STS 超时 → reject', { timeout: true });
}

/* ---- E. _getAuthorization 成功 / 失败 ---- */
section('E. _getAuthorization 回调分支');
{
  const h = load14({ ls: CFG() });
  h.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  let got = null;
  await new Promise(function (res) { h.CosStore.__test._getAuthorization({}, function (c) { got = c; res(); }); });
  check('E1 成功 → 回传 TmpSecretId/Key/SecurityToken', !!got && got.TmpSecretId === 'id' && got.SecurityToken === 'tok');

  const h2 = load14({ ls: { tcg_cos_config: JSON.stringify({ stsUrl: '', token: 't' }) } });
  let got2 = null;
  await new Promise(function (res) { h2.CosStore.__test._getAuthorization({}, function (c) { got2 = c; res(); }); });
  check('E2 失败 → 回传空对象(让 SDK 本次报错)', !!got2 && Object.keys(got2).length === 0);
}

/* ---- F. upload 入参校验 ---- */
section('F. upload 校验: 未配置 / 空文件 / 非法 key');
{
  const h = load14({ ls: {} });
  let a; try { await h.CosStore.upload({ size: 1 }, 'vehicle_images/A/a.jpg'); a = false; } catch (e) { a = /未配置/.test(e.message); }
  check('F1 未配置 → reject', a === true);

  const h2 = load14({ ls: CFG() });
  h2.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  let b; try { await h2.CosStore.upload(null, 'vehicle_images/A/a.jpg'); b = false; } catch (e) { b = /文件为空/.test(e.message); }
  check('F2 空文件 → reject', b === true);
  let c; try { await h2.CosStore.upload({ size: 1 }, '../etc/passwd'); c = false; } catch (e) { c = /对象键不合法/.test(e.message); }
  check('F3 非法 key(穿越) → reject', c === true);
  let d; try { await h2.CosStore.upload({ size: 1 }, 'secrets/a.jpg'); d = false; } catch (e) { d = /对象键不合法/.test(e.message); }
  check('F4 非法 key(非允许前缀) → reject', d === true);
}

/* ---- G. putObject 失败 ---- */
section('G. putObject SDK 报错 → upload reject');
{
  const h = load14({ ls: CFG() });
  h.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  h.sdk.responders.putObject = [{ err: { statusCode: 403, code: 'AccessDenied' } }];
  let g; try { await h.CosStore.upload({ size: 5 }, 'vehicle_images/A/a.jpg'); g = false; } catch (e) { g = e && (e.code === 'AccessDenied' || e.statusCode === 403); }
  check('G1 putObject 403 → reject', g === true);
}

/* ---- H. 分片上传: 全成功 + 续传 + 分片失败 + init 失败 ---- */
section('H. multipart 大文件上传(含并发竞态修复)');
const big = { size: 12 * MB + 100, name: 'big.mp4', slice: function (s, e) { return { size: e - s }; } };

// H1 全成功(3 片并发 —— 修复前首片完成即误 reject)
{
  const h = load14({ ls: CFG() });
  h.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  h.sdk.responders.multipartInit = [{ err: null, data: { UploadId: 'up1' } }];
  h.sdk.responders.uploadPart = [
    { err: null, data: { ETag: 'p1' } },
    { err: null, data: { ETag: 'p2' } },
    { err: null, data: { ETag: 'p3' } }
  ];
  h.sdk.responders.multipartComplete = [{ err: null, data: { ETag: '"done"' } }];
  const res = await h.CosStore.upload(big, 'vehicle_videos/A/big.mp4');
  check('H1 3 片并发全成功', !!res && res.multipart === true && res.uploadId === 'up1');
  check('H2 完成后续传记录被清理', !/up1/.test(h.ls.getItem('tcg_cos_uploads') || ''));
  const complete = h.sdk.log.find(function (l) { return l.method === 'multipartComplete'; }).params;
  check('H3 complete 带了 3 个分片 ETag', Array.isArray(complete.Parts) && complete.Parts.length === 3);
}

// H2 续传(复用已有 uploadId + 第1片已完成)
{
  const h = load14({ ls: CFG() });
  h.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  const fp = h.CosStore.__test._fingerprint('vehicle_videos/A/big.mp4', big);
  const store = {};
  store[fp] = { key: 'vehicle_videos/A/big.mp4', size: big.size, uploadId: 'resume1', parts: { 1: 'p1' } };
  h.ls.setItem('tcg_cos_uploads', JSON.stringify(store));
  h.sdk.responders.uploadPart = [
    { err: null, data: { ETag: 'p2' } },
    { err: null, data: { ETag: 'p3' } }
  ];
  h.sdk.responders.multipartComplete = [{ err: null, data: { ETag: '"done2"' } }];
  const res = await h.CosStore.upload(big, 'vehicle_videos/A/big.mp4');
  check('H4 续传复用 uploadId, 不再 multipartInit', !!res && !h.sdk.log.some(function (l) { return l.method === 'multipartInit'; }));
  check('H5 续传只传剩余 2 片', h.sdk.log.filter(function (l) { return l.method === 'uploadPart'; }).length === 2);
}

// H3 分片失败
{
  const h = load14({ ls: CFG() });
  h.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  h.sdk.responders.multipartInit = [{ err: null, data: { UploadId: 'upX' } }];
  h.sdk.responders.uploadPart = [{ err: { message: 'boom' } }];
  let h3; try { await h.CosStore.upload(big, 'vehicle_videos/A/big.mp4'); h3 = false; } catch (e) { h3 = /boom/.test(e.message || ''); }
  check('H6 分片失败 → reject', h3 === true);
}

// H4 init 失败
{
  const h = load14({ ls: CFG() });
  h.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  h.sdk.responders.multipartInit = [{ err: { message: 'init fail' } }];
  let h4; try { await h.CosStore.upload(big, 'vehicle_videos/A/big.mp4'); h4 = false; } catch (e) { h4 = /init fail/.test(e.message || ''); }
  check('H7 multipartInit 失败 → reject', h4 === true);
}

/* ---- I. remove ---- */
section('I. remove 删除');
{
  const h = load14({ ls: CFG() });
  h.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  h.sdk.responders.deleteObject = [{ err: null }];
  const r = await h.CosStore.remove('vehicle_images/A/a.jpg');
  check('I1 remove 成功 → deleted:true', !!r && r.deleted === true);
  h.sdk.responders.deleteObject = [{ err: { statusCode: 404, code: 'NoSuchKey' } }];
  const r2 = await h.CosStore.remove('vehicle_images/A/gone.jpg');
  check('I2 404/NoSuchKey 视为删除成功(幂等)', !!r2 && r2.deleted === true);
  h.sdk.responders.deleteObject = [{ err: { statusCode: 403, code: 'AccessDenied' } }];
  let r3; try { await h.CosStore.remove('vehicle_images/A/a.jpg'); r3 = false; } catch (e) { r3 = true; }
  check('I3 其它错误 → reject', r3 === true);
  let r4; try { await h.CosStore.remove('bad/key'); r4 = false; } catch (e) { r4 = /对象键不合法/.test(e.message); }
  check('I4 非法 key → reject', r4 === true);
}

/* ---- J. head ---- */
section('J. head 连通性');
{
  const h = load14({ ls: CFG() });
  h.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  h.sdk.responders.headObject = [{ err: null, data: { headers: { 'content-length': '123' } } }];
  const r = await h.CosStore.head('vehicle_images/A/a.jpg');
  check('J1 存在 → exists:true + size', !!r && r.exists === true && r.size === '123' && r.connected === true);
  h.sdk.responders.headObject = [{ err: { statusCode: 404, code: 'NoSuchKey' } }];
  const r2 = await h.CosStore.head('vehicle_images/A/missing.jpg');
  check('J2 404 → connected:true 但 exists:false', !!r2 && r2.exists === false && r2.connected === true);
  h.sdk.responders.headObject = [{ err: { statusCode: 500, message: 'x' } }];
  let r3; try { await h.CosStore.head('vehicle_images/A/a.jpg'); r3 = false; } catch (e) { r3 = true; }
  check('J3 其它错误 → reject', r3 === true);
}

/* ---- K. copy ---- */
section('K. copy 复制(替换备份用)');
{
  const h = load14({ ls: CFG() });
  h.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  h.sdk.responders.putObjectCopy = [{ err: null, data: {} }];
  const r = await h.CosStore.copy('vehicle_images/A/a.jpg', 'media-library/history/1-a.jpg');
  check('K1 copy 成功 → copied:true', !!r && r.copied === true && r.key === 'media-library/history/1-a.jpg');
  const call = h.sdk.log.find(function (l) { return l.method === 'putObjectCopy'; }).params;
  check('K2 CopySource = /bucket/源键', /\/tcg-poweroff-guide-1539213542\/vehicle_images\/A\/a\.jpg$/.test(call.CopySource), call.CopySource);
  h.sdk.responders.putObjectCopy = [{ err: { message: 'copy fail' } }];
  let r2; try { await h.CosStore.copy('vehicle_images/A/a.jpg', 'media-library/history/x.jpg'); r2 = false; } catch (e) { r2 = /copy fail/.test(e.message || ''); }
  check('K3 copy 失败 → reject', r2 === true);
  let r3; try { await h.CosStore.copy('bad', 'media-library/history/x.jpg'); r3 = false; } catch (e) { r3 = /对象键不合法/.test(e.message); }
  check('K4 copy 非法源 key → reject', r3 === true);
}

/* ---- L. signedUrl ---- */
section('L. signedUrl 签名读 URL');
{
  const h = load14({ ls: CFG() });
  h.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  const url = await h.CosStore.signedUrl('vehicle_images/A/a.jpg');
  check('L1 signedUrl 返回字符串', typeof url === 'string');
  const c = h.sdk.log.find(function (l) { return l.method === 'getObjectUrl'; });
  check('L2 getObjectUrl Sign:true + Expires:900', !!c && c.params.Sign === true && c.params.Expires === 900);
}

/* ---- M. DOM 设置页方法 ---- */
section('M. loadConfigToUI / saveConfigFromUI / testConnection / _setStatus');
{
  const h = load14({ ls: { tcg_cos_config: JSON.stringify({ stsUrl: 'https://sts/x', token: 'tok' }) } });
  const C = h.CosStore;
  C.loadConfigToUI();
  check('M1 loadConfigToUI 写进 input', h.doc._els['cos-sts-url'].value === 'https://sts/x' && h.doc._els['cos-sts-token'].value === 'tok');
  check('M2 loadConfigToUI 写状态文案 未连接', h.doc._els['cos-status'].textContent === '未连接');
  h.doc._els['cos-sts-url'].value = 'https://sts/new';
  h.doc._els['cos-sts-token'].value = 'newtok';
  check('M3 saveConfigFromUI 返回 true', C.saveConfigFromUI() === true);
  const cfg = JSON.parse(h.ls.getItem('tcg_cos_config'));
  check('M4 保存内容含新 stsUrl/token', cfg.stsUrl === 'https://sts/new' && cfg.token === 'newtok');
  h.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  h.sdk.responders.headObject = [{ err: { statusCode: 404, code: 'NoSuchKey' } }];
  check('M5 testConnection 探针 404 → true(鉴权正常)', (await C.testConnection()) === true);
  check('M6 成功状态文案含 已连接', /已连接/.test(h.doc._els['cos-status'].textContent));
  h.sdk.responders.headObject = [{ err: { statusCode: 500, message: 'x' } }];
  check('M7 testConnection 失败 → false', (await C.testConnection()) === false);
  check('M8 失败状态文案含 失败', /失败/.test(h.doc._els['cos-status'].textContent));
}

/* ---- N. 无 document 时 DOM 方法安全短路 ---- */
section('N. 无 document 环境不抛错');
{
  const ls2 = makeStorage({});
  const sdk2 = makeCosSdk();
  const sb = { console: console, localStorage: ls2, window: { COS: sdk2.Ctor }, COS_BUCKET: 'b', COS_REGION: 'r', MEDIA_COS_BASE: '', MEDIA_COS_PRIMARY: true };
  sb.window.localStorage = ls2;
  vm.createContext(sb);
  vm.runInContext(SRC_14_TEXT, sb, { filename: SRC_14 });
  let n1 = false, n2 = false;
  try { sb.window.CosStore.loadConfigToUI(); n1 = true; } catch (e) {}
  try { n2 = (sb.window.CosStore.saveConfigFromUI() === false); } catch (e) {}
  check('N1 无 document: loadConfigToUI 不抛', n1 === true);
  check('N2 无 document: saveConfigFromUI 返回 false', n2 === true);
}

/* ---- O. _cos() SDK 未加载抛错 + _resetCos ---- */
section('O. SDK 未加载 / 实例重置');
{
  // 无 window.COS 但已配置 → _cos 抛错(head 在 isConfigured 通过后才调 _cos)
  const sb = { console: console, localStorage: makeStorage(CFG()), window: {}, COS_BUCKET: 'b', COS_REGION: 'r', MEDIA_COS_BASE: '', MEDIA_COS_PRIMARY: true };
  vm.createContext(sb);
  vm.runInContext(SRC_14_TEXT, sb, { filename: SRC_14 });
  sb.window.CosStore.__test._resetCos();
  let o1; try { await sb.window.CosStore.head('vehicle_images/A/a.jpg'); o1 = false; } catch (e) { o1 = /SDK 未加载/.test(e.message); }
  check('O1 无 COS SDK → 抛 未加载', o1 === true);

  // _resetCos 后重建实例
  const h = load14({ ls: CFG() });
  h.ls.setItem('tcg_cos_cred', JSON.stringify(futureCred()));
  h.sdk.responders.putObject = [{ err: null, data: {} }, { err: null, data: {} }];
  await h.CosStore.upload({ size: 1 }, 'vehicle_images/A/a.jpg');
  h.CosStore.__test._resetCos();
  await h.CosStore.upload({ size: 1 }, 'vehicle_images/A/a.jpg');
  check('O2 reset 后再次上传仍拿到 SDK 配置', !!h.sdk.getOpts() && h.sdk.getOpts().ChunkSize === 5 * MB);
}

/* ---- 汇总 ---- */
console.log('\n==============================================================');
console.log('js/14 覆盖率补全: ' + pass + ' passed, ' + fail + ' failed');
if (fail) { console.log('失败项: ' + failures.join(' / ')); }
console.log('==============================================================');
process.exit(fail ? 1 : 0);
})();
