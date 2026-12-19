#!/usr/bin/env node
/**
 * V10.31.1 飞书单文件上限治理与"大视频改走 COS"回归
 * 背景(实测结论, 2026-12 用同一 AppID 直调 /drive/v1/files/upload_prepare 扫描):
 *   5/6/10/15/18/19/20MB → code=0 成功;
 *   21/22/25/30MB → 1061043 "file size beyond limit.";
 *   即: 官方分片(upload_prepare/upload_finish)并不放行 >20MB 的文件,
 *   旧代码"超 16MB 走分片就能传任意大视频"的假设是错的,
 *   现场表现为"媒体数据上传到飞书无法成功上云"(需求 13.1)且日志只有一句失败。
 * 契约:
 *   A. 主源自带真实上限常量与判定函数, 且可被 localStorage 覆盖;
 *   B. httpUploadFileSmart 对超限 blob 前置拦截, 不发起任何网络请求;
 *   C. UploadCenter 在 COS 不可用时对超限文件给出明确原因, 不误报"网络错误";
 *   D. 同步管线(j05)对超限视频优先走 COS 并写媒体登记表, 而不是直接判失败;
 *   E. 车型媒体上传(j06)与资源库降级路径(j13)同样遵守上限并给出可执行指引;
 *   F. 版本号 10.31.1 在全部引导位置一致。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  [PASS] ' + name + (detail ? ' -> ' + detail : '')); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (detail ? ' -> ' + detail : '')); }
}
function src(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function section(t) { console.log('\n--- ' + t + ' ---'); }

const bootstrap = src('js/00-bootstrap.js');
const uploadCenter = src('js/00-upload-center.js');
const sync = src('js/05-sync.js');
const media = src('js/06-media.js');
const lib = src('js/13-media-library.js');

/* ---------- A. 上限常量与判定 ---------- */
section('A 飞书单文件真实上限');
check('A1 声明 FEISHU_MAX_FILE_BYTES', /FEISHU_MAX_FILE_BYTES\s*=/.test(bootstrap));
check('A2 默认值为 20MB', /FEISHU_MAX_FILE_BYTES\s*=\s*\(function\(\)\{[\s\S]{0,400}return\s+20\s*\*\s*1024\s*\*\s*1024/.test(bootstrap));
check('A3 支持 localStorage 覆盖上限', /tcg_feishu_max_file_mb/.test(bootstrap));
check('A4 暴露 feishuTooLarge()', /function feishuTooLarge\s*\(/.test(bootstrap));
check('A5 暴露 feishuTooLargeText()', /function feishuTooLargeText\s*\(/.test(bootstrap));
check('A6 提示文案含"20MB 上限"与"COS"引导',
  /超过飞书单文件[\s\S]{0,40}上限/.test(bootstrap) && /COS/.test(bootstrap));
check('A7 1061043 文案不再误导为"改用分片即可"',
  !/1061043\s*:\s*'[^']*需改用分片上传/.test(bootstrap) && /1061043\s*:\s*'[^']*COS/.test(bootstrap));
check('A8 注释记录了实测 size 扫描结论', /21MB|21\s*MB/.test(bootstrap) || /21\/22\/25\/30/.test(bootstrap));

/* ---------- B. 端上前置拦截 ---------- */
section('B httpUploadFileSmart 前置拦截');
const smartIdx = bootstrap.indexOf('async function httpUploadFileSmart');
const smartBody = smartIdx < 0 ? '' : bootstrap.slice(smartIdx, smartIdx + 2600);
check('B1 上传前调用 feishuTooLarge 判定', /feishuTooLarge\s*\(/.test(smartBody));
check('B2 返回 1061043', /code\s*:\s*1061043/.test(smartBody));
check('B3 返回 __tooLarge 与 __maxBytes 结构化字段',
  /__tooLarge\s*:\s*true/.test(smartBody) && /__maxBytes/.test(smartBody));
check('B4 返回 __hint 供 UI 直接展示', /__hint/.test(smartBody));
check('B5 拦截发生在 upload_all/分片分支之前',
  smartBody.indexOf('feishuTooLarge') < smartBody.indexOf('upload_all') || smartBody.indexOf('feishuTooLarge') < 600);

/* ---------- C. UploadCenter 超限早判 ---------- */
section('C UploadCenter 统一通道');
check('C1 内置错误码表 1061043 指向 COS', /1061043\s*:\s*'[^']*COS/.test(uploadCenter));
check('C2 limits 暴露 FEISHU_MAX_FILE_BYTES',
  /FEISHU_MAX_FILE_BYTES\s*:\s*FEISHU_HARD_LIMIT/.test(uploadCenter));
check('C3 飞书分支对超限文件早判返回', /blob\.size\s*>\s*FEISHU_HARD_LIMIT/.test(uploadCenter));
check('C4 超限错误文案包含 MB 与 COS 可选性提示',
  /超过飞书单文件\s*20MB\s*上限/.test(uploadCenter) && /COS/.test(uploadCenter));

/* ---------- D. 同步管线的 COS 兜底 ---------- */
section('D 同步管线大视频走 COS');
const vSecIdx = sync.indexOf('async function syncUploadVehicleVideos');
const vSec = vSecIdx < 0 ? '' : sync.slice(vSecIdx, vSecIdx + 9000);
/* V10.35.0: 上传动作已抽到模块级 helper _syncMediaToCos(照片与视频共用, 避免两份实现漂移),
 * 断言口径随之从"视频段内联"改为"视频段调用 helper + helper 自身满足契约"。 */
const cosHelperIdx = sync.indexOf('async function _syncMediaToCos');
const cosHelper = cosHelperIdx < 0 ? '' : sync.slice(cosHelperIdx, cosHelperIdx + 4000);
check('D1 视频段识别 feishuTooLarge', /feishuTooLarge\s*\(blob\.size\)/.test(vSec));
check('D2 COS 就绪时通过 UploadCenter 以 prefer:cos 上传',
  /_syncMediaToCos\(/.test(vSec) && /prefer\s*:\s*'cos'/.test(cosHelper));
check('D3 COS 对象 key 走 buildKey 单一真源', /TCG_COS\.buildKey/.test(vSec));
check('D4 成功后写媒体登记表 source=upload-cos',
  /registryAdd\(\{\s*path:\s*path[^}]*source\s*:\s*'upload-cos'/.test(cosHelper.replace(/\s+/g, '')) ||
  (/registryAdd/.test(cosHelper) && /upload-cos/.test(cosHelper)));
check('D5 车型 payload 写回 COS 相对 key', /v\.videoPaths\[i\]\s*=\s*cosPathInner/.test(vSec));
check('D6 COS 未就绪时给出具体原因而非静默失败', /COS 主源未就绪/.test(vSec));
check('D7 飞书段被 !cosPathInner 包裹, 不会重复上传', /if\s*\(\s*!cosPathInner\s*\)/.test(vSec));
check('D8 统一通道缺失时仍可直连 COS 兜底', /TCG_COS\.upload\(\{\s*key\s*:\s*cosKey/.test(cosHelper));

/* ---------- E. 其它入口一致 ---------- */
section('E 车型媒体与资源库入口');
check('E1 车型视频上传遵守上限', /feishuTooLarge/.test(media));
check('E2 车型超限提示引导到资源库/COS', /资源库/.test(media) && /COS|cosReady/.test(media));
check('E3 资源库降级路径遵守上限', /feishuTooLarge/.test(lib));
check('E4 资源库失败提示优先用统一错误翻译', /feishuErrText\(res\)/.test(lib));

/* ---------- F. 运行时行为 ---------- */
section('F 运行时行为(沙箱)');
let feishuTooLarge = null, feishuTooLargeText = null, httpUploadFileSmart = null;
try {
  const sb = {
    console: console, setTimeout: setTimeout, clearTimeout: clearTimeout, setInterval: function () { return 0; }, clearInterval: function () {},
    Promise: Promise, Uint8Array: Uint8Array, Blob: Blob, TextEncoder: TextEncoder, TextDecoder: TextDecoder,
    Date: Date, Math: Math, JSON: JSON, encodeURIComponent: encodeURIComponent, decodeURIComponent: decodeURIComponent,
    localStorage: { getItem: function () { return null; }, setItem: function () {}, removeItem: function () {} },
    navigator: { userAgent: 'node', onLine: true },
    location: { href: 'file:///x/demo.html', search: '', hash: '' },
    fetch: function () { return Promise.reject(new Error('network disabled in test')); },
    addEventListener: function () {}, removeEventListener: function () {}, requestAnimationFrame: function (fn) { return setTimeout(fn, 0); },
    document: {
      addEventListener: function () {}, removeEventListener: function () {},
      querySelector: function () { return null; }, querySelectorAll: function () { return []; },
      getElementById: function () { return null; }, createElement: function () {
        return { style: {}, setAttribute: function () {}, appendChild: function () {}, classList: { add: function () {}, remove: function () {} }, addEventListener: function () {} };
      },
      body: { appendChild: function () {}, classList: { add: function () {}, remove: function () {} } },
      documentElement: { style: {}, classList: { add: function () {}, remove: function () {} } }
    }
  };
  sb.window = sb; sb.globalThis = sb;
  vm.createContext(sb);
  try { vm.runInContext(bootstrap, sb, { filename: '00-bootstrap.js' }); } catch (e) { /* 初始化副作用在 node 缺失, 函数已定义即可 */ }
  feishuTooLarge = sb.feishuTooLarge;
  feishuTooLargeText = sb.feishuTooLargeText;
  httpUploadFileSmart = sb.httpUploadFileSmart;
} catch (e) {
  console.log('  [WARN] 沙箱构建失败: ' + (e && e.message));
}
check('F1 feishuTooLarge 可调用', typeof feishuTooLarge === 'function');
if (typeof feishuTooLarge === 'function') {
  check('F2 20MB 判为未超限', feishuTooLarge(20 * 1024 * 1024) === false, String(feishuTooLarge(20 * 1024 * 1024)));
  check('F3 20MB+1 判为超限', feishuTooLarge(20 * 1024 * 1024 + 1) === true, String(feishuTooLarge(20 * 1024 * 1024 + 1)));
  check('F4 22MB 判为超限', feishuTooLarge(22 * 1024 * 1024) === true);
}
check('F5 feishuTooLargeText 可调用', typeof feishuTooLargeText === 'function');
if (typeof feishuTooLargeText === 'function') {
  const t = String(feishuTooLargeText(22 * 1024 * 1024) || '');
  check('F6 文案含 22 与 20 与 COS', /22/.test(t) && /20/.test(t) && /COS/.test(t), t.slice(0, 80));
}
check('F7 httpUploadFileSmart 可调用', typeof httpUploadFileSmart === 'function');
if (typeof httpUploadFileSmart === 'function') {
  const big = new Blob([new Uint8Array(21 * 1024 * 1024)], { type: 'video/mp4' });
  const r = httpUploadFileSmart({ token: 't', fileName: 'x.mp4', folderToken: 'f', blob: big });
  const done = (r && typeof r.then === 'function') ? r : Promise.resolve(r);
  done.then(function (res) {
    check('F8 21MB 返回 1061043', res && res.code === 1061043, JSON.stringify(res && res.code));
    check('F9 返回 __tooLarge 且带 __hint', !!(res && res.__tooLarge) && !!(res && res.__hint));
    check('F10 未产生 file_token(未发起真实上传)', !(res && res.data && res.data.file_token));
    finish();
  }).catch(function (e) {
    check('F8 21MB 返回 1061043', false, e && e.message);
    finish();
  });
  return;
}
finish();

function finish() {
  console.log('\n=================================================');
  console.log('  V10.31.1 feishu limit: ' + pass + ' passed, ' + fail + ' failed');
  if (fail) console.log('  失败项: ' + failures.join(' | '));
  console.log('=================================================');
  process.exit(fail ? 1 : 0);
}
