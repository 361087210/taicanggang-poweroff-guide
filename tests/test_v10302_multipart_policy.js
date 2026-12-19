#!/usr/bin/env node
/**
 * V10.30.2 分片上传双通道回归
 * 背景(现场根因): cos-js-sdk-v5 的 sliceUploadFile 上传前会 GET /?uploads&prefix=<key>
 * 做断点续传预检(ListMultipartUploads), STS 临时凭证未授权该 bucket 级动作时 403,
 * 表现就是手机端组长"图片能传、稍大的视频完全传不上去"。
 * 契约定死:
 *   A. STS policy 必须包含分片全套动作(ListMultipartUploads/ListParts/UploadPart/...),
 *      且 resource 仍只限定 3 个允许前缀 —— 修复根因, 不能靠放大权限。
 *   B. 前端 sliceUploadFile 被拒时必须退回 multipartUpload 手动分片通道, 保证旧环境可传。
 *   C. 非权限类错误(如网络/大小)不触发退避重传, 避免重复上传浪费流量。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  [PASS] ' + name + (detail ? ' -> ' + detail : '')); }
  else { fail++; console.log('  [FAIL] ' + name + (detail ? ' -> ' + detail : '')); }
}

/* ---------- A. 云函数 policy ---------- */
const cf = require(path.join(ROOT, 'cloudfunctions/cos-sts/index.js'));
const policy = cf.__test && cf.__test.buildPolicy
  ? cf.__test.buildPolicy('tcg-poweroff-guide-1539213542', 'ap-shanghai')
  : null;
check('A1 policy 可构造', !!policy);
const actions = (policy && policy[0].action) || [];
const need = ['name/cos:InitiateMultipartUpload', 'name/cos:UploadPart',
  'name/cos:CompleteMultipartUpload', 'name/cos:AbortMultipartUpload',
  'name/cos:ListMultipartUploads', 'name/cos:ListParts'];
need.forEach(function (a) {
  check('A2 policy 含 ' + a, actions.indexOf(a) >= 0);
});
const res = (policy && policy[0].resource) || [];
check('A3 资源仍限定 3 个允许前缀', res.length === 3, res.length + ' 条');
check('A4 未放开桶根', res.every(function (r) { return /\/[A-Za-z0-9_-]+\/\*$/.test(r); }), res.join(' | '));

/* ---------- B/C. 前端双通道 ---------- */
function loadTransport() {
  const ctx = {
    console: { log: function () {}, warn: function () {}, error: function () {} },
    setTimeout: setTimeout, clearTimeout: clearTimeout, Promise: Promise,
    Date: Date, Math: Math, JSON: JSON,
    location: { origin: 'file://', protocol: 'file:' },
    navigator: { userAgent: 'node-test' },
    document: { addEventListener: function () {}, createElement: function () { return {}; }, head: { appendChild: function () {} }, currentScript: null },
  };
  ctx.window = ctx; ctx.globalThis = ctx; ctx.self = ctx;
  ctx.window.TCG_CONFIG = { COS_BUCKET: 'b-1250000000', COS_REGION: 'ap-shanghai', COS_STS_ENDPOINT: 'https://sts.example.com', COS_PRIMARY_ENABLED: true };
  ctx.window.COS_BUCKET = 'b-1250000000';
  ctx.window.COS_REGION = 'ap-shanghai';
  ctx.window.COS_STS_ENDPOINT = 'https://sts.example.com';
  ctx.window.COS_PRIMARY_ENABLED = true;
  ctx.window.TCG_MEDIA_PATHS = { folderNameForVehicle: function () { return '比亚迪鲨鱼皮卡（SHARK）'; } };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/14-cos-transport.js'), 'utf8'), ctx, { filename: path.join(ROOT, 'js/14-cos-transport.js') });
  return ctx;
}

function runCase(name, sdkFactory, expect) {
  return new Promise(function (resolve) {
    const ctx = loadTransport();
    ctx.window.TCG_COS.setLinkKey('LK');
    ctx.window.TCG_COS.__setAdapterForTest && ctx.window.TCG_COS.__setAdapterForTest('js');
    const calls = [];
    ctx.window.COS = sdkFactory(calls, ctx);
    ctx.window.fetch = function () {
      var body = { code: 0, credentials: { tmpSecretId: 'i', tmpSecretKey: 'k', securityToken: 't', expiredTime: Math.floor(Date.now() / 1000) + 900 }, bucket: 'b-1250000000', region: 'ap-shanghai' };
      var txt = JSON.stringify(body);
      return Promise.resolve({
        ok: true, status: 200,
        headers: { get: function () { return 'application/json'; } },
        json: function () { return Promise.resolve(body); },
        text: function () { return Promise.resolve(txt); },
      });
    };
    const blob = { size: 8 * 1024 * 1024, slice: function (a, b) { return { size: b - a }; } };
    ctx.window.TCG_COS.upload({ key: 'media-library/baseline/x.mp4', blob: blob, sha256: 'h', mime: 'video/mp4' })
      .then(function (r) { resolve({ ok: true, r: r, calls: calls }); },
        function (e) { resolve({ ok: false, err: String(e && e.message || e), calls: calls }); });
  }).then(function (out) {
    check(name, expect(out), (out.err ? 'ERR=' + out.err + ' ' : '') + JSON.stringify(out.calls));
  });
}

function mkSDK(calls, opts) {
  opts = opts || {};
  return function COS(conf) {
    this.getAuthorization = conf.getAuthorization;
    this.putObject = function (p, cb) { calls.push('putObject'); cb(null, { ETag: '"e"' }); };
    this.sliceUploadFile = function (p, cb) { calls.push('sliceUploadFile'); cb(opts.sliceErr || null, { ETag: '"s"' }); };
    this.multipartUpload = function (p, cb) { calls.push('multipartUpload'); cb(opts.mpErr || null, { ETag: '"m"' }); };
    this.multipartAbort = function (p, cb) { calls.push('multipartAbort'); cb(null, {}); };
  };
}

(async function () {
  await runCase('B1 slice 被 403 拒绝 -> 退回 multipartUpload 并成功',
    function (calls) { return mkSDK(calls, { sliceErr: new Error('Access Denied.') }); },
    function (o) { return o.ok && o.calls.join(',') === 'sliceUploadFile,multipartUpload'; });

  await runCase('B2 slice 正常 -> 不触发手动分片',
    function (calls) { return mkSDK(calls); },
    function (o) { return o.ok && o.calls.join(',') === 'sliceUploadFile'; });

  await runCase('C1 非权限错误(网络) -> 直接失败不重传',
    function (calls) { return mkSDK(calls, { sliceErr: new Error('Network Error') }); },
    function (o) { return !o.ok && o.calls.join(',') === 'sliceUploadFile' && /Network Error/.test(o.err); });

  await runCase('C2 手动分片也失败 -> 错误来源可辨识',
    function (calls) { return mkSDK(calls, { sliceErr: new Error('Access Denied'), mpErr: new Error('NoSuchBucket') }); },
    function (o) { return !o.ok && /multipartUpload/.test(o.err) && /NoSuchBucket/.test(o.err); });

  console.log('\nV10.30.2 分片双通道: ' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
