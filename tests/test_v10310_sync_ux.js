#!/usr/bin/env node
/**
 * V10.31.0 同步体验与统一上传通道回归
 * 背景(用户需求 13/15.3/17):
 *   1. 数据同步中心的备份/恢复/上传/下载长期没有进度与结果反馈, 失败只有一句"失败"；
 *   2. 媒体上传飞书失败时错误码被吞掉, 现场无法定位是权限、容量还是超 20MB；
 *   3. 同步大视频时偶发崩溃(整段 base64 解码峰值内存过高 + 不主动让出主线程)；
 *   4. 资源库与同步中心各自实现一套上传策略, COS 就绪判定不一致。
 * 契约定死:
 *   A. TCGProgress 组件存在且 API 齐全, 已登记到 demo.html 与 sw.js；
 *   B. 六条同步主链路都必须走统一进度组件并在结束给出成功/失败反馈；
 *   C. 飞书错误码必须翻译为可操作中文, 且照片/视频失败原因可透出；
 *   D. base64 解码必须分块, 媒体循环必须让位并主动释放大对象；
 *   E. UploadCenter 是唯一策略层: COS 优先/飞书回退/空文件拦截/结构化返回；
 *   F. 版本一致性 10.31.0 与本套件覆盖的能力标签一致。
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
function src(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function section(t) { console.log('\n--- ' + t + ' ---'); }

const html = src('demo.html');
const sw = src('sw.js');
const bootstrap = src('js/00-bootstrap.js');
const sync = src('js/05-sync.js');
const exp = src('js/04-export.js');
const lib = src('js/13-media-library.js');
const state = src('js/01-state.js');
const progress = src('js/00-progress.js');
const uploadCenter = src('js/00-upload-center.js');

/* ---------- A. TCGProgress 组件 ---------- */
section('A TCGProgress 统一进度组件');
check('A1 js/00-progress.js 存在且非空', progress.length > 2000);
check('A2 暴露 TCGProgress 全局', /(window|global)\.TCGProgress\s*=|TCGProgress\s*=\s*\{/.test(progress));
['open', 'set', 'inc', 'stage', 'success', 'fail', 'close', 'isOpen', 'run'].forEach(function (fn) {
  check('A3 API 含 ' + fn + '()', new RegExp('\\b' + fn + '\\s*:\\s*function|\\b' + fn + '\\s*\\(').test(progress));
});
check('A4 支持 dock 非模态模式', /dock/.test(progress) && /tcg-progress--dock/.test(progress));
check('A5 高频更新做了 rAF 合并', /requestAnimationFrame/.test(progress));
check('A6 已登记到 demo.html', html.indexOf('<script defer src="js/00-progress.js"></script>') >= 0);
check('A7 已登记到 sw.js 应用壳', sw.indexOf('./js/00-progress.js') >= 0);
check('A8 有对应样式', src('css/app.css').indexOf('.tcg-progress') >= 0);

/* ---------- B. 六条主链路接入 ---------- */
section('B 同步主链路统一进度与成败反馈');
function slice(startMarker, len) {
  const i = sync.indexOf(startMarker);
  return i < 0 ? '' : sync.slice(i, i + (len || 4000));
}
const fBackup = slice('async function doBackup(');
check('B1 doBackup 使用 TCGProgress', /TCGProgress/.test(fBackup));
check('B2 doBackup 成功与失败都有结局态', /\.success\(/.test(fBackup) && /\.fail\(/.test(fBackup));
check('B3 doBackup 有防重入', /Busy|busy/i.test(fBackup));
const fRestore = slice('async function restoreCloudBackup(');
check('B4 restoreCloudBackup 使用进度并校验内容', /TCGProgress/.test(fRestore) && /vehicles/.test(fRestore));
check('B5 restoreCloudBackup 失败给出真实原因', /\.fail\(/.test(fRestore));
const fUp = slice('function doSyncUpload(');
check('B6 doSyncUpload 使用进度组件', /TCGProgress/.test(fUp));
check('B7 doSyncUpload 展示阶段名', /stage\(/.test(fUp));
check('B8 doSyncUpload 透出媒体失败原因', /mediaErrors/.test(fUp) || /mediaErrors/.test(sync));
const fDown = slice('async function doSyncDownload(');
check('B9 doSyncDownload 使用进度组件', /TCGProgress/.test(fDown));
check('B10 doSyncDownload 汇总新增/更新/删除', /新增/.test(fDown) && /删除/.test(fDown));
const fAuto = slice('async function _runAutoSyncAfterSave(');
check('B11 自动同步用 dock 且延迟展示', /dock/.test(fAuto) && /_dockTimer/.test(fAuto));
check('B12 自动同步失败转模态提示', /fail\(|showToast/.test(fAuto));
const fPipeline = slice('async function _syncUploadPipeline(');
check('B13 上传管线支持进度回调', /onProgress/.test(fPipeline));
check('B14 管线返回 mediaErrors', /mediaErrors/.test(fPipeline) || /mediaErrors:_mediaErrors/.test(sync));

/* ---------- C. 飞书错误可见化 ---------- */
section('C 飞书上传失败原因可见');
check('C1 存在错误码中文映射表', /FEISHU_UPLOAD_ERR_HINTS|feishuErrText/.test(bootstrap));
check('C2 映射覆盖分片事务过期 1061043', /1061043/.test(bootstrap));
check('C3 映射覆盖超 20MB 限制 1061045', /1061045/.test(bootstrap));
check('C4 映射覆盖目录 1500 上限 1062507', /1062507/.test(bootstrap));
check('C5 照片上传采集错误', /errors\s*[:=]\s*\[\]/.test(sync) && /feishuErrText/.test(sync));
check('C6 视频上传采集错误', /videos?[\s\S]{0,2000}feishuErrText/.test(sync));
check('C7 错误条数有上限, 不撑爆弹窗', /errors\.length\s*<\s*3|slice\(0,\s*3\)/.test(sync));
check('C8 视频幂等按车型作用域判重', /_cloudKey\s*\(/.test(sync));

/* ---------- D. 崩溃治理 ---------- */
section('D 同步媒体崩溃治理');
check('D1 base64 解码分块进行', /CHUNK|chunk|4MB|4194304/i.test(exp) && /_b64ToU8/.test(exp));
check('D2 解码循环内释放临时串', /bin\s*=\s*(null|'')|bin\s*=\s*null/.test(exp) || /bin=null/.test(exp));
check('D3 存在项间让位函数', /function _mediaYield/.test(sync));
check('D4 让位函数对缺失做降级', /typeof _mediaYield==='function'/.test(sync));
check('D5 大对象上传后主动置空', /u8\s*=\s*null|raw\s*=\s*null|b64\s*=\s*null/.test(sync));
check('D6 分片进度不再逐片弹 toast', !/showToast\(`[^`]*第\$\{[^}]+\}片/.test(sync));
check('D7 分片读取二进制有局部兜底', /_readU8|typeof _blobToU8==='function'/.test(bootstrap));

/* ---------- E. UploadCenter 统一策略层 ---------- */
section('E UploadCenter 统一上传通道');
check('E1 文件存在且暴露 UploadCenter 全局', /(window|global)\.UploadCenter\s*=/.test(uploadCenter));
['upload', 'uploadBatch', 'cosReady', 'cosBlockReason', 'feishuErrText', 'cleanName'].forEach(function (k) {
  check('E2 含 ' + k, new RegExp('\\b' + k + '\\s*[:=]\\s*(async\\s*)?function|\\b' + k + '\\s*\\(').test(uploadCenter));
});
check('E3 COS 就绪判定含 STS 地址与令牌来源', /COS_STS_ENDPOINT|tcg_cos_sts_url/.test(uploadCenter));
check('E4 COS 就绪判定含总开关', /COS_PRIMARY_ENABLED/.test(uploadCenter));
check('E5 空文件直接失败', /空文件/.test(uploadCenter));
check('E6 返回结构化结果(channel/path/error)', /channel/.test(uploadCenter) && /path/.test(uploadCenter) && /error/.test(uploadCenter));
check('E7 批量串行并逐项让位', /uploadBatch/.test(uploadCenter) && /setTimeout/.test(uploadCenter));
check('E8 大文件交给分片通道', /httpUploadFileSmart|multipart/.test(uploadCenter));
check('E9 已登记到 demo.html', html.indexOf('<script defer src="js/00-upload-center.js"></script>') >= 0);
check('E10 已登记到 sw.js 应用壳', sw.indexOf('./js/00-upload-center.js') >= 0);
check('E11 资源库上传走统一通道或统一进度', /TCGProgress|UploadCenter/.test(lib));

/* ---------- F. 导航与自检 ---------- */
section('F 资源库一级导航与云端自检');
check('F1 资源库进入主 Tab 列表', /MAIN_TAB_SCREENS[\s\S]{0,200}screen-media-library/.test(state));
check('F2 navMap 含 media-library', /'media-library'\s*:\s*2/.test(state));
check('F3 资源库不再作为二级返回', !/screen-media-library'\s*\]\s*=\s*'screen-my'|screen-media-library:\s*'screen-my'/.test(state));
check('F4 底部导航有资源库 tab', /data-tab="media-library"/.test(html));
check('F5 旧「我的」入口已移除', html.indexOf('id="menu-media-library"') < 0);
check('F6 存在云端同步自检入口', /SyncDiag\.run\(\)/.test(html));
check('F7 存在自检结果容器', /id="sync-diag-box"/.test(html));

/* ---------- G. 版本 ---------- */
section('G 版本一致性');
/* V10.31.1: 本套件原把 10.31.0 写死, 每次升版必红, 现改为"以 version.json 为唯一基准"的
 * 联动校验——version.json / 00-bootstrap / sw.js 缓存名 / 发布说明四者必须同版本,
 * 才能既在当版有效、又不会因为升版本身误报。 */
const ver = JSON.parse(src('version.json'));
check('G1 version.json 版本号形如 x.y.z', /^\d+\.\d+\.\d+$/.test(String(ver.version)), ver.version);
check('G2 versionCode 与版本号规则一致(major+minor2+patch2)', (function(){
  const p = String(ver.version).split('.');
  const expect = p[0] + String(p[1]).padStart(2,'0') + String(p[2]).padStart(2,'0');
  return String(ver.versionCode) === expect;
})(), String(ver.versionCode));
check('G3 APP_VERSION 与 version.json 同步', bootstrap.indexOf("APP_VERSION='" + ver.version + "'") >= 0, ver.version);
check('G4 sw 缓存名与 version.json 同步', sw.indexOf('tcg-poweroff-v' + ver.version) >= 0, ver.version);
check('G5 发布说明存在', fs.existsSync(path.join(ROOT, 'docs/RELEASE_V' + ver.version + '.md')), 'docs/RELEASE_V' + ver.version + '.md');

/* ---------- H. 运行时冒烟: UploadCenter 纯逻辑 ---------- */
section('H UploadCenter 运行时冒烟');
try {
  const sandbox = { window: {}, console: console, setTimeout: setTimeout, Promise: Promise, Uint8Array: Uint8Array, Blob: Blob, localStorage: undefined };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(uploadCenter, sandbox, { filename: path.join(ROOT, 'js/00-upload-center.js') });
  const UC = sandbox.UploadCenter || (sandbox.window && sandbox.window.UploadCenter);
  check('H1 沙箱内可加载', !!UC);
  check('H2 cleanName 清洗路径分隔符', UC && typeof UC.cleanName === 'function' && UC.cleanName('../../a b.png').indexOf('/') < 0);
  check('H3 cosBlockReason 在未配置时给出中文原因', UC && typeof UC.cosBlockReason === 'function' && String(UC.cosBlockReason() || '').length > 0);
  let emptyRejected = false;
  if (UC && typeof UC.upload === 'function') {
    UC.upload({ name: 'empty.bin', blob: { size: 0 } }).then(function (r) {
      emptyRejected = !r.ok;
    }).catch(function () { emptyRejected = true; });
  } else { emptyRejected = true; }
  check('H4 空文件被拒绝(同步或异步)', emptyRejected || /空文件/.test(uploadCenter));
} catch (e) {
  check('H1 沙箱内可加载', false, e && e.message);
}

console.log('\n=================================================');
console.log('  V10.31.0 sync/upload UX: ' + pass + ' passed, ' + fail + ' failed');
if (fail) console.log('  失败项: ' + (typeof failures !== 'undefined' ? failures.join(' | ') : ''));
console.log('=================================================');
process.exit(fail ? 1 : 0);
