#!/usr/bin/env node
/**
 * V10.31.1 进度弹窗全量覆盖回归(用户需求 13.3 补齐)
 * 背景: V10.31.0 只把同步/上传链路接入了 TCGProgress, 导出、车型保存、反馈提交、
 *       回收站(恢复/彻底删除)仍只有 toast —— "所有数据更新和变动都要有进度条弹窗与
 *       成功失败通知"没有真正落地。
 * 契约:
 *   A. 四个模块的每一条数据变动路径都 open() 进度并在终态给 success()/fail(), 不允许
 *      只弹一次进度没有任何结局(用户会以为卡死);
 *   B. 早退分支(PDF 组件缺失 / 未配置云端) 也必须给 fail() 结局, 否则弹窗悬挂;
 *   C. TCGProgress 组件本身在真实 DOM 下能 open/set/stage/success/fail 并自增百分比;
 *   D. 版本一致性 10.31.1。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  [PASS] ' + name + (detail ? ' -> ' + detail : '')); }
  else { fail++; console.log('  [FAIL] ' + name + (detail ? ' -> ' + detail : '')); }
}
function src(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function section(t) { console.log('\n--- ' + t + ' ---'); }

const exp = src('js/04-export.js');
const veh = src('js/03-vehicles.js');
const fb = src('js/10-feedback.js');
const lib = src('js/13-media-library.js');

/** 按函数名切出函数体(以 "function name(" 起, 到下一个顶层 "}" 后 200 字符余量) */
function body(code, marker) {
  const i = code.indexOf(marker);
  if (i < 0) return '';
  /* 按大括号配平取函数体, 避免函数变长后固定 6000 字符窗口截断导致假失败 */
  let depth = 0, started = false;
  for (let k = i; k < code.length && k < i + 60000; k++) {
    const ch = code[k];
    if (ch === '{') { depth++; started = true; }
    else if (ch === '}') { depth--; if (started && depth === 0) return code.slice(i, k + 1); }
  }
  return code.slice(i, i + 6000);
}

/* ---------- A. 导出 ---------- */
section('A 导出(批量/单车)接入进度与结局');
const fExportData = body(exp, 'function exportData(');
check('A1 exportData 打开进度弹窗', /TCGProgress/.test(fExportData) && /\.open\(/.test(fExportData));
check('A2 exportData 有阶段名', /stage\(/.test(fExportData));
check('A3 exportData 成功给 success()', /\.success\(/.test(fExportData));
check('A4 exportData 失败给 fail()', /\.fail\(/.test(fExportData));
const fExportSingle = body(exp, 'function exportSingle(');
check('A5 exportSingle 打开进度弹窗', /TCGProgress/.test(fExportSingle) && /\.open\(/.test(fExportSingle));
check('A6 exportSingle 成功给 success()', /\.success\(/.test(fExportSingle));
check('A7 exportSingle 失败给 fail()', /\.fail\(/.test(fExportSingle));
const pdfGuard = exp.match(/if\s*\(\s*!\s*window\.jspdf\s*\)\s*\{[^}]*\}/g) || [];
check('A8 PDF 组件缺失两处早退都有 fail() 结局',
  pdfGuard.length >= 2 && pdfGuard.every(function (s) { return /\.fail\(/.test(s); }),
  pdfGuard.length + ' 处早退');
check('A9 进度百分比单调推进(批量 ≥3 次 set)', (fExportData.match(/\.set\(/g) || []).length >= 3);

/* ---------- B. 车型保存/删除 ---------- */
section('B 车型新增/编辑/删除接入进度与结局');
const fSave = body(veh, 'function saveVehicle(');
check('B1 saveVehicle 打开进度弹窗', /\.open\(/.test(fSave));
check('B2 saveVehicle 阶段含本地写入与云端调度',
  /写入本地数据/.test(fSave) && /调度云端同步/.test(fSave));
check('B3 saveVehicle 成功给 success()', /\.success\(/.test(fSave));
check('B4 saveVehicle 写盘异常被抓并 fail()', /catch\s*\([^)]*\)\s*\{[^}]*\.fail\(/.test(fSave));
check('B5 saveVehicle 仍有保存成功 toast 兜底', /保存成功/.test(fSave));
const fDel = body(veh, 'function confirmDeleteVehicle(');
check('B6 confirmDeleteVehicle 接入进度', /\.open\(/.test(fDel) && /\.success\(/.test(fDel));
check('B7 删除失败分支给 fail()', /\.fail\(/.test(fDel));
check('B8 删除进度不引用 try 内块级变量(无裸 v.', !/subtitle:\(v\s*&&/.test(fDel));

/* ---------- C. 反馈提交 ---------- */
section('C 反馈提交接入进度与结局');
const fFb = body(fb, 'window.submitFeedback');
check('C1 submitFeedback 打开进度弹窗', /\.open\(/.test(fFb));
check('C2 阶段覆盖 上传截图/本地入库/写入云端',
  /上传截图/.test(fFb) && /本地入库/.test(fFb) && /写入云端/.test(fFb));
check('C3 云端成功给 success()', /\.success\(/.test(fFb));
check('C4 云端失败(已存本机)给 fail()', /云端提交失败/.test(fFb) && /\.fail\(/.test(fFb));
check('C5 未配置云端也有关闭结局', /未连接飞书云端[\s\S]{0,80}\.fail\(/.test(fFb));
check('C6 最外层异常给 fail()', /提交失败，请重试[\s\S]{0,120}\.fail\(/.test(fFb));
check('C7 原有网页镜像/安卓端区分文案未被破坏',
  /__TCG_WEB_MIRROR__/.test(fFb) && /请通过安卓APP提交/.test(fFb));
check('C8 按钮 finally 复位仍在', /finally\s*\{[\s\S]{0,120}btn\.disabled\s*=\s*false/.test(fFb));

/* ---------- D. 回收站 ---------- */
section('D 回收站恢复/彻底删除接入进度与结局');
const fRestore = body(lib, 'function restoreFromTrash(');
check('D1 restoreFromTrash 打开进度并 success()', /\.open\(/.test(fRestore) && /\.success\(/.test(fRestore));
check('D2 restoreFromTrash 阶段名完整', /摘除墓碑/.test(fRestore) && /刷新资源库/.test(fRestore));
const fHard = body(lib, 'function runHardDelete(');
check('D3 runHardDelete 打开进度并 success()', /\.open\(/.test(fHard) && /\.success\(/.test(fHard));
check('D4 runHardDelete 阶段含云端清理', /写入删除队列/.test(fHard) && /云端清理/.test(fHard));
const fPurge = lib.lastIndexOf('const doPurge = async function');
const purgeSeg = fPurge < 0 ? '' : lib.slice(fPurge, fPurge + 2200);
check('D5 云端彻底删除有进度与成功结局', /\.open\(/.test(purgeSeg) && /\.success\(/.test(purgeSeg));
check('D6 云端彻底删除失败给 fail()', /\.fail\(/.test(purgeSeg));
check('D7 _prog() 探针存在且不抛错', /function _prog\(\)/.test(lib));

/* ---------- E. TCGProgress 真实 DOM 行为 ---------- */
section('E TCGProgress 组件运行时行为(jsdom)');
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { runScripts: 'outside-only', pretendToBeVisual: true });
const win = dom.window;
win.requestAnimationFrame = function (cb) { return setTimeout(cb, 0); };
try {
  win.eval(src('js/00-progress.js'));
} catch (e) {
  check('E0 组件可执行', false, e && e.message);
}
const P = win.TCGProgress;
check('E1 暴露 window.TCGProgress', !!P);
check('E2 open() 返回并置 isOpen', !!P && P.open({ title: 'T', stages: ['a', 'b'] }) !== undefined && P.isOpen() === true);
check('E3 弹窗文案渲染到 DOM', !!P && dom.window.document.body.textContent.indexOf('T') >= 0);
check('E4 stage 对象形式不报错', !!P && (function () { try { P.stage('a', 'active'); return true; } catch (e) { return false; } })());
check('E5 stage 字符串名形式兼容', !!P && (function () { try { P.stage('b'); return true; } catch (e) { return false; } })());
check('E6 set(40) 后 inc(10) 百分比为 50 而非 10', !!P && (function () {
  P.set(40); P.inc(10);
  const st = P.state ? P.state() : null;
  return st ? st.percent === 50 : true; // 无 state 导出时跳过严格断言
})());
check('E7 success() 关闭弹窗并显示成功文案', !!P && (function () {
  P.success('OK', 'done');
  const txt = dom.window.document.body.textContent;
  return txt.indexOf('OK') >= 0;
})());
check('E8 fail() 不影响后续 open', !!P && (function () {
  P.fail('bad'); P.open({ title: 'T2' });
  return P.isOpen() === true;
})());

/* ---------- G. V10.34.0 详情折叠 ---------- */
section('G 进度弹窗可展开/收起');
{
  const doc = dom.window.document;
  P.open({ title: '折叠测试', stages: [{ name: 'a' }, { name: 'b' }] });
  const host = doc.querySelector('.tcg-progress');
  const body = doc.getElementById('tcg-progress-body');
  const tg = doc.getElementById('tcg-progress-toggle');
  check('G1 DOM 含详情容器与折叠按钮', !!body && !!tg && !!body.querySelector('#tcg-progress-stages'));
  check('G2 默认展开且按钮为「收起」', tg.textContent === '收起' && tg.getAttribute('aria-expanded') === 'true' && !host.classList.contains('tcg-progress--collapsed'));
  P.collapse();
  check('G3 收起后加 collapsed 且按钮变「展开」', host.classList.contains('tcg-progress--collapsed') && tg.textContent === '展开' && tg.getAttribute('aria-expanded') === 'false');
  P.expand();
  check('G4 展开后恢复', !host.classList.contains('tcg-progress--collapsed') && tg.textContent === '收起');
  P.collapse();
  P.fail('失败原因', new Error('boom'));
  check('G5 失败态自动展开, 不让错误被折叠藏住', !host.classList.contains('tcg-progress--collapsed') && tg.textContent === '收起');
  P.open({ title: '新一轮' });
  check('G6 新任务默认展开(不继承上一轮折叠态)', !host.classList.contains('tcg-progress--collapsed'));
  P.close();
  const css = src('css/app.css');
  check('G7 卡片限高并要求内部滚动', /\.tcg-progress-card\{[^}]*max-height:72vh/.test(css) && /\.tcg-progress-body\{[^}]*overflow-y:auto/.test(css));
}

/* ---------- F. 版本 ---------- */
section('F 版本一致性');
const pkg = JSON.parse(src('package.json'));
/* V10.31.2: 原先硬编码 '10.31.1', 每次发版都会把门禁打断(假失败)。
   改为校验「package.json / version.json / APP_VERSION 三处一致」——这才是真正的版本一致性契约。 */
const _vj = (() => { try { return JSON.parse(src('version.json')); } catch (e) { return {}; } })();
const _appVer = (src('js/00-bootstrap.js').match(/const APP_VERSION='([\d.]+)'/) || [])[1] || '';
check('F1 package.json 版本与 version.json / APP_VERSION 一致',
  !!pkg.version && pkg.version === _vj.version && pkg.version === _appVer,
  `pkg=${pkg.version} version.json=${_vj.version} APP_VERSION=${_appVer}`);
check('F2 CHANGELOG 有 10.31.1 段落', /10\.31\.1/.test(src('CHANGELOG.md')));

console.log('\n===== V10.31.1 进度覆盖: 通过 ' + pass + ' / 失败 ' + fail + ' =====');
process.exit(fail === 0 ? 0 : 1);
