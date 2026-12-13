#!/usr/bin/env node
/**
 * ============================================================
 * test_v10287_cos_write.js — COS 端上直传与图片/视频主源（V10.29.0）
 * ============================================================
 * 为什么要有这一版测试：
 *   把 COS 从"只读备源"升级成"可写主源"后，最容易悄悄坏掉的是：
 *     ① 键契约漂移（照片/视频/基线三条前缀被拼错 → 上传成功但播放 404）；
 *     ② 分块续传把已传分片重传，或漏传一片 → multipartComplete 直接失败；
 *     ③ STS 口令没带上/带错头 → 网页端正常、App 全挂；
 *     ④ 未配置 STS 时旧链路（飞书上传）被新分支短路 → 老用户无法上传；
 *     ⑤ 播放顺序回退（COS 失败后不再走本地/飞书）。
 * 设计约束：零依赖 + vm 跑真实源码 + 断言行为而不是文本。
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

const CONFIG = src('js/00-config.js');
const COS_STORE = src('js/14-cos-store.js');
const MGMT = src('cloudfunctions/cos-sts/index.js');
const DEMO = src('demo.html');
const SW = src('sw.js');
const VEHICLES = src('js/03-vehicles.js');
const MEDIA = src('js/06-media.js');
const LIB = src('js/13-media-library.js');

/* ---------------- A. 静态契约 ---------------- */
section('A. 静态契约：配置 / 加载顺序 / 白名单');

const cfgCtx = { window: {} };
vm.createContext(cfgCtx);
vm.runInContext(CONFIG, cfgCtx);
const cfg = cfgCtx.window.TCG_CONFIG || {};
check('A1 配置了 COS 桶与地域', cfg.COS_BUCKET === 'tcg-poweroff-guide-1539213542' && cfg.COS_REGION === 'ap-shanghai');
check('A2 STS 地址默认留空（未部署时旧行为不变）', cfg.COS_STS_URL === '');
check('A3 默认把 COS 作为播放主源', cfg.MEDIA_COS_PRIMARY === true);
check('A4 demo.html 先加载 13 资源库再加载 14 COS 模块',
  DEMO.indexOf('js/13-media-library.js') > 0 && DEMO.indexOf('js/14-cos-store.js') > DEMO.indexOf('js/13-media-library.js'));
check('A5 PWA 预缓存包含端上模块与 SDK',
  SW.indexOf("'./js/14-cos-store.js'") > 0 && SW.indexOf("'./vendor/cos-js-sdk-v5.min.js'") > 0);
check('A6 SDK 已随仓库分发', fs.existsSync(path.join(ROOT, 'vendor/cos-js-sdk-v5.min.js')));

/* 云函数纯函数 */
const sts = require(path.join(ROOT, 'cloudfunctions/cos-sts/index.js'));
const T = sts.__test;
check('A7 云函数可加载并暴露纯函数', !!(T && T.buildPolicy && T.verifyToken && T.corsHeaders));
const policy = T.buildPolicy('1539213542', null);
const resources = policy.statement[0].resource.join('\n');
check('A8 只授权三个媒体前缀', resources.includes('/vehicle_images/*') &&
  resources.includes('/vehicle_videos/*') && resources.includes('/media-library/*') &&
  !resources.includes('/*/*'));
check('A9 没有桶级/通配动作', !policy.statement[0].action.some(a => a === 'name/cos:*' || a === 'name/cos:PutBucket*'));
check('A9b 分块链路动作齐全（UploadPart/Complete 必须单列）',
  ['name/cos:InitiateMultipartUpload', 'name/cos:UploadPart', 'name/cos:CompleteMultipartUpload',
    'name/cos:ListParts', 'name/cos:AbortMultipartUpload'].every(a => policy.statement[0].action.indexOf(a) >= 0));
check('A10 口令比较：正确通过、错误拒绝', T.verifyToken('abc', 'abc') === true && T.verifyToken('abc', 'abd') === false);
const corsHit = T.corsHeaders('https://a.example', 'https://a.example');
const corsMiss = T.corsHeaders('https://b.example', 'https://a.example');
check('A11 CORS 白名单命中回显，未命中不下发 ACAO',
  corsHit['Access-Control-Allow-Origin'] === 'https://a.example' &&
  corsMiss['Access-Control-Allow-Origin'] === undefined);
check('A12 源码不含永久密钥形态的硬编码',
  !/AKID[A-Za-z0-9]{10,}/.test(MGMT) && !/SecretKey\s*[:=]\s*['"][A-Za-z0-9]{16,}/.test(MGMT));

/* ---------------- B. 纯函数 ---------------- */
section('B. CosStore 纯函数：键 / 分片 / STS 形状');

function makeStorage(seed) {
  const store = Object.assign({}, seed || {});
  return {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
    _dump: () => store
  };
}
function makeCosMock(state) {
  const calls = [];
  function COS(opts) { this.opts = opts; }
  COS.prototype.putObject = function (p, cb) {
    calls.push({ m: 'putObject', p });
    if (p.onProgress) { p.onProgress({ loaded: p.Body.size, total: p.Body.size }); }
    cb(null, { ETag: '"single"' });
  };
  COS.prototype.multipartInit = function (p, cb) { calls.push({ m: 'multipartInit', p }); cb(null, { UploadId: state.uploadId }); };
  COS.prototype.multipartListPart = function (p, cb) { calls.push({ m: 'multipartListPart', p }); cb(null, { Part: state.remoteParts || [] }); };
  COS.prototype.multipartUpload = function (p, cb) {
    calls.push({ m: 'multipartUpload', p });
    if (p.onProgress) p.onProgress({ loaded: p.Body.size, total: p.Body.size });
    cb(null, { ETag: '"E' + p.PartNumber + '"' });
  };
  COS.prototype.multipartComplete = function (p, cb) { calls.push({ m: 'multipartComplete', p }); cb(null, { ETag: '"done"' }); };
  COS.prototype.multipartAbort = function (p, cb) { calls.push({ m: 'multipartAbort', p }); cb(null, {}); };
  COS.prototype.deleteObject = function (p, cb) { calls.push({ m: 'deleteObject', p }); cb(null, {}); };
  COS.prototype.headObject = function (p, cb) {
    calls.push({ m: 'headObject', p });
    if (state.headStatus === 404) { const e = new Error('404'); e.statusCode = 404; e.code = 'NoSuchKey'; cb(e); return; }
    cb(null, { headers: { 'content-length': '12', etag: '"H"', 'content-type': 'image/jpeg' } });
  };
  COS.prototype.putObjectCopy = function (p, cb) { calls.push({ m: 'putObjectCopy', p }); cb(null, {}); };
  COS.prototype.getObjectUrl = function (p, cb) { calls.push({ m: 'getObjectUrl', p }); cb(null, { Url: 'https://signed.example/x' }); };
  return { COS, calls };
}

function buildCtx(seed, cosState) {
  const storage = makeStorage(seed);
  const mock = makeCosMock(cosState || { uploadId: 'U1' });
  const xhrs = [];
  function XHR() { this.headers = {}; xhrs.push(this); }
  XHR.prototype.open = function (m, u) { this.method = m; this.url = u; };
  XHR.prototype.setRequestHeader = function (k, v) { this.headers[k.toLowerCase()] = v; };
  XHR.prototype.send = function () {
    this.status = 200;
    this.responseText = JSON.stringify({
      credentials: { tmpSecretId: 'tmp-id', tmpSecretKey: 'tmp-key', sessionToken: 'tmp-token' },
      expiredTime: Date.now() + 900000
    });
    if (this.onload) this.onload();
  };
  const window = {
    TCG_CONFIG: { COS_BUCKET: 'tcg-poweroff-guide-1539213542', COS_REGION: 'ap-shanghai', MEDIA_COS_BASE: 'https://tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com' },
    localStorage: storage,
    COS: mock.COS
  };
  const ctx = {
    window, localStorage: storage, COS: mock.COS, XMLHttpRequest: XHR,
    console, Date, JSON, Object, String, Array, Number, Math, RegExp, Error, Promise,
    encodeURIComponent, decodeURIComponent, isFinite, parseInt
  };
  vm.createContext(ctx);
  vm.runInContext(COS_STORE, ctx, { filename: 'js/14-cos-store.js' });
  return { ctx, CS: ctx.window.CosStore, calls: mock.calls, xhrs, storage };
}

function fakeBlob(size) {
  return { size: size, type: 'application/octet-stream', slice: (s, e) => ({ size: e - s, start: s, end: e }) };
}

(async function main() {
  const base = buildCtx({ tcg_cos_sts_url: 'https://sts.example/cos-sts', tcg_cos_sts_token: 'tok-1' });
  const I = base.CS._internals;

  check('B1 validateKey 放行三前缀', ['vehicle_images/a/b.jpg', 'vehicle_videos/a/b.mp4', 'media-library/baseline/x.mp4'].every(k => I.validateKey(k).ok));
  check('B2 validateKey 拒绝 URL/绝对路径/穿越/反斜杠',
    !I.validateKey('https://evil/x').ok && !I.validateKey('/vehicle_images/x').ok &&
    !I.validateKey('vehicle_images/../../etc').ok && !I.validateKey('vehicle_images\\x').ok);
  check('B3 validateKey 拒绝其它前缀', !I.validateKey('other/x.jpg').ok);
  check('B4 buildUrl 中文只编码一次', base.CS.buildUrl('vehicle_images/比亚迪/图 1.jpg') ===
    'https://tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com/vehicle_images/%E6%AF%94%E4%BA%9A%E8%BF%AA/%E5%9B%BE%201.jpg');
  check('B5 pathToKey 去掉查询串与前导斜杠', base.CS.pathToKey('/vehicle_images/a.jpg?v=1') === 'vehicle_images/a.jpg');
  const plan = I.multipartPlan(12 * 1024 * 1024);
  check('B6 12MB 分 3 片（5/5/2）', plan.multipart === true && plan.totalParts === 3);
  check('B7 5MB 走直传', I.multipartPlan(5 * 1024 * 1024).multipart === false);
  check('B8 normalizeParts 兼容对象与数组', JSON.stringify(I.normalizeParts(['1', { PartNumber: 2 }])) === '[1,2]' &&
    JSON.stringify(I.normalizeParts({ 3: 'E3', 1: 'E1' })) === '[1,3]');
  check('B9 nextMissingParts 只补缺片', JSON.stringify(I.nextMissingParts({ 1: 'E1', 3: 'E3' }, [], 4)) === '[2,4]');
  const p1 = I.mergeProgress(40, 0, 10, 100);
  const p2 = I.mergeProgress(p1.percent, 0, 5, 100);
  check('B10 进度不回退', p1.percent === 40 && p2.percent === 40);
  check('B11 解析 STS 多种形状', !!I.parseStsResponse({ credentials: { tmpSecretId: 'a', tmpSecretKey: 'b', sessionToken: 'c', expiredTime: 1 } }) &&
    !!I.parseStsResponse({ data: { Credentials: { TmpSecretId: 'a', TmpSecretKey: 'b', Token: 'c' } } }));

  /* ---------------- C. 上传 / 续传 / 删除 ---------------- */
  section('C. 上传：直传 / 分块 / 断点续传 / 删除');

  const small = await base.CS.upload('vehicle_images/A/a.jpg', fakeBlob(1024), { onProgress: () => {} });
  check('C1 小文件走 putObject', base.calls.some(c => c.m === 'putObject') && small.size === 1024);
  check('C2 返回直链与 ETag', small.url.indexOf('/vehicle_images/A/a.jpg') > 0 && small.etag === '"single"');
  check('C3 STS 请求带 x-tcg-token', base.xhrs[0] && base.xhrs[0].headers['x-tcg-token'] === 'tok-1');

  const bigKey = 'vehicle_videos/A/big.mp4';
  const big = await base.CS.upload(bigKey, fakeBlob(12 * 1024 * 1024), {});
  const ups = base.calls.filter(c => c.m === 'multipartUpload').map(c => c.p.PartNumber).sort((a, b) => a - b);
  check('C4 12MB 分块上传 1/2/3', JSON.stringify(ups) === '[1,2,3]' && big.uploadId === 'U1');
  check('C5 分块后 multipartComplete', base.calls.some(c => c.m === 'multipartComplete'));

  const resume = buildCtx(
    { tcg_cos_sts_url: 'https://sts.example/cos-sts', tcg_cos_sts_token: 'tok-1' },
    { uploadId: 'U2', remoteParts: [{ PartNumber: 1, ETag: '"R1"' }] }
  );
  const r = await resume.CS.upload('vehicle_videos/A/resume.mp4', fakeBlob(12 * 1024 * 1024), {});
  const rus = resume.calls.filter(c => c.m === 'multipartUpload').map(c => c.p.PartNumber).sort((a, b) => a - b);
  check('C6 续传只补缺失分片', JSON.stringify(rus) === '[2,3]' && r.resumedParts === 1, JSON.stringify(rus));

  const delState = buildCtx({ tcg_cos_sts_url: 'https://sts.example/cos-sts', tcg_cos_sts_token: 'tok-1' }, { uploadId: 'U3', headStatus: 404 });
  const okDel = await delState.CS.remove('vehicle_images/A/gone.jpg');
  const headGone = await delState.CS.head('vehicle_images/A/gone.jpg');
  check('C7 删除成功返回 true', okDel === true && delState.calls.some(c => c.m === 'deleteObject'));
  check('C8 HEAD 404 返回 null（不抛错）', headGone === null);

  const headState = buildCtx({ tcg_cos_sts_url: 'https://sts.example/cos-sts', tcg_cos_sts_token: 'tok-1' }, { uploadId: 'U4' });
  const h = await headState.CS.head('vehicle_images/A/a.jpg');
  check('C9 HEAD 命中返回大小/ETag/类型', h && h.exists === true && h.size === 12 && h.contentType === 'image/jpeg');

  /* 探测键必然不存在: 404 代表"签名有效、能访问桶", 必须显示连接正常而不是失败 */
  const probe404 = buildCtx({ tcg_cos_sts_url: 'https://sts.example/cos-sts', tcg_cos_sts_token: 'tok-1' }, { uploadId: 'U5', headStatus: 404 });
  const nodes = { 'cos-status': { textContent: '' } };
  probe404.ctx.document = { getElementById: (id) => nodes[id] || null };
  probe404.ctx.window.showToast = function () {};
  await probe404.CS.testConnection();
  check('C10 测试连接把探测键 404 视为连通', /连接正常/.test(nodes['cos-status'].textContent), nodes['cos-status'].textContent);

  /* ---------------- D. 播放与资源库接线 ---------------- */
  section('D. 播放主源与资源库接线');

  check('D1 照片主源函数存在且 COS 优先', /function mediaPhotoSrc/.test(src('js/00-bootstrap.js')) &&
    /mediaCosPhotoUrl\(p\)/.test(src('js/00-bootstrap.js')));
  check('D2 详情格/缩略图带 data-local 供回退', /data-local="\$\{esc\(src\)\}"/.test(VEHICLES) &&
    /data-local="\$\{esc\(photoPaths\[0\]\)\}"/.test(VEHICLES));
  check('D3 视频候选链新增 cos-object，且位于飞书回退之前',
    MEDIA.indexOf("sourceId:'cos-object'") > 0 &&
    MEDIA.indexOf("sourceId:'cos-object'") < MEDIA.indexOf('tryFeishuVideoSource(video,fileName,cdnBase,videoPath,session,canonicalName)'));
  check('D4 资源库上传优先 COS 并标记来源', /const cosMode = _cosReady\(\)/.test(LIB) &&
    /source: cosMode \? 'upload-cos' : 'upload'/.test(LIB));
  check('D5 资源库预览使用 COS 直链', /const mediaSrc = _assetUrl\(a\.path\)/.test(LIB));
  check('D6 替换文件带旧版本备份', /replaceHistory: true/.test(LIB) && /media-library\/history\//.test(COS_STORE));
  check('D7 彻底删除即时清理 COS', /C\.remove\(path\)/.test(LIB));

  /* ---------------- E. 预览源判定（跑真实模块） ---------------- */
  section('E. 资源库预览源判定：直传行优先 COS，基线行可配');

  function loadML(primary, withCos) {
    const rows = {
      'vehicle_images/A/cos.jpg': { path: 'vehicle_images/A/cos.jpg', kind: 'photo', vehicleId: 'v1', display: 'A', source: 'upload-cos', at: 2 },
      'vehicle_images/A/local.jpg': { path: 'vehicle_images/A/local.jpg', kind: 'photo', vehicleId: 'v1', display: 'A', source: 'upload', at: 1 }
    };
    const mem = { tcg_media_registry: JSON.stringify({ version: 1, updatedAt: 1, rows }) };
    const ls = {
      getItem: (k) => (k in mem ? mem[k] : null),
      setItem: (k, v) => { mem[k] = String(v); },
      removeItem: (k) => { delete mem[k]; }
    };
    const sandbox = {
      window: { TCG_CONFIG: { MEDIA_COS_PRIMARY: primary }, navigator: {} },
      console, localStorage: ls, Date, JSON, Promise,
      setTimeout: setTimeout, clearTimeout: clearTimeout
    };
    if (withCos) {
      sandbox.window.CosStore = {
        isConfigured: () => true,
        pathToKey: (p) => (/^(vehicle_images|vehicle_videos|media-library)\//.test(p) ? p : ''),
        buildUrl: (k) => 'https://cos.example/' + k
      };
    }
    vm.createContext(sandbox);
    vm.runInContext(LIB, sandbox, { filename: 'js/13-media-library.js' });
    return sandbox.window.MediaLibrary;
  }

  const ml1 = loadML(true, true);
  check('E1 直传行预览走 COS 直链',
    ml1._cosReady() === true && ml1._cosManaged('vehicle_images/A/cos.jpg') === true &&
    ml1._assetUrl('vehicle_images/A/cos.jpg') === 'https://cos.example/vehicle_images/A/cos.jpg');
  check('E2 主源开启时基线行也让 COS 先出图',
    ml1._assetUrl('vehicle_images/A/local.jpg') === 'https://cos.example/vehicle_images/A/local.jpg');
  const ml2 = loadML(false, true);
  check('E3 主源关闭时基线行保持相对路径，直传行仍走 COS',
    ml2._assetUrl('vehicle_images/A/local.jpg') === 'vehicle_images/A/local.jpg' &&
    ml2._assetUrl('vehicle_images/A/cos.jpg') === 'https://cos.example/vehicle_images/A/cos.jpg');
  const ml3 = loadML(true, false);
  check('E4 未配置 STS 时预览完全退回相对路径', ml3._cosReady() === false &&
    ml3._assetUrl('vehicle_images/A/cos.jpg') === 'vehicle_images/A/cos.jpg');
  check('E5 非法键不拼 COS 地址', ml1._assetUrl('other/x.jpg') === 'other/x.jpg');

  /* ---------------- F. 替换入口的自由度守卫 ---------------- */
  section('F. 替换文件：权限 / 配置 / 类型 三条守卫');

  function loadReplace(sandboxExtra) {
    const toasts = [];
    const uploads = [];
    const input = {
      style: {}, value: '', accept: '', click: function () { input.clicked = (input.clicked || 0) + 1; },
      addEventListener: function () {}
    };
    const mem = {};
    const ls = {
      getItem: (k) => (k in mem ? mem[k] : null),
      setItem: (k, v) => { mem[k] = String(v); },
      removeItem: (k) => { delete mem[k]; }
    };
    const sandbox = {
      window: { TCG_CONFIG: { MEDIA_COS_PRIMARY: true }, navigator: {} },
      console, localStorage: ls, Date, JSON, Promise, setTimeout, clearTimeout,
      encodeURIComponent,
      document: {
        createElement: () => input,
        getElementById: () => null,
        body: { appendChild: function () {} }
      },
      canEdit: function () { return sandbox.__canEdit !== false; },
      showToast: function (m) { toasts.push(m); },
      showConfirm: function (t, m, cb) { cb(); },
      humanSize: () => '1KB'
    };
    sandbox.window.CosStore = {
      isConfigured: function () { return sandbox.__cosReady !== false; },
      pathToKey: (p) => (/^(vehicle_images|vehicle_videos|media-library)\//.test(p) ? p : ''),
      buildUrl: (k) => 'https://cos.example/' + k,
      upload: function (key, file, opts) { uploads.push({ key, file, opts }); return Promise.resolve({ key }); },
      remove: function () { return Promise.resolve(true); }
    };
    vm.createContext(sandbox);
    vm.runInContext(LIB, sandbox, { filename: 'js/13-media-library.js' });
    return { ML: sandbox.window.MediaLibrary, sandbox, toasts, uploads, input };
  }

  const f1 = loadReplace();
  f1.sandbox.__canEdit = false;
  f1.ML.replaceFlow('vehicle_images/A/cos.jpg');
  check('F1 无编辑权限直接拒绝', f1.toasts.some(m => /仅组长/.test(m)) && !f1.input.clicked);

  const f2 = loadReplace();
  f2.sandbox.__cosReady = false;
  f2.ML.replaceFlow('vehicle_images/A/cos.jpg');
  check('F2 未配置 COS 时提示先配置', f2.toasts.some(m => /COS 直传/.test(m)));

  const f3 = loadReplace();
  f3.ML.replaceFlow('vehicle_images/A/cos.jpg');
  check('F3 配置就绪时打开替换选择器并限定图片', f3.input.clicked === 1 && f3.input.accept === 'image/*');

  const f4 = loadReplace();
  f4.ML.replaceFlow('vehicle_images/A/cos.jpg');
  await f4.ML.onReplaceFile({ files: [{ name: 'x.mp4', type: 'video/mp4', size: 10 }] });
  check('F4 图片位选到视频时拒绝', f4.toasts.some(m => /请选择图片/.test(m)) && f4.uploads.length === 0);

  const f5 = loadReplace();
  f5.ML.replaceFlow('vehicle_images/A/cos.jpg');
  await f5.ML.onReplaceFile({ files: [{ name: 'x.jpg', type: 'image/jpeg', size: 2048 }] });
  check('F5 合法替换走同键覆盖并备份旧版本',
    f5.uploads.length === 1 && f5.uploads[0].key === 'vehicle_images/A/cos.jpg' &&
    f5.uploads[0].opts.replaceHistory === true);

  console.log('\n==============================================================');
  console.log('COS 端上直传回归汇总: ' + pass + ' passed, ' + fail + ' failed');
  if (failures.length) { console.log('失败项: ' + failures.join(' / ')); process.exit(1); }
})().catch((e) => {
  console.error('[FATAL] ' + (e && e.stack || e));
  process.exit(1);
});
