/**
 * V10.35.24 需求4/5 回归：状态口径说明 + 资源库端改归属
 *
 * 现场问题（组长原话）：
 *  - 「车辆详情页 → 资源库看视频，一个在云端，一个待入库，看不懂」
 *  - 「COS 里选中媒体改归属车型失败」
 *  - 「详情 / 资源库 / COS 三个入口增删改查要互通统一」
 *
 * 本测试锁定三件事：
 *  1. 资源库列表必须把 status 标签翻译成人话（缺失 / 待入库 各是什么意思），可关闭且回收站不显示
 *  2. 资源库端改归属必须复用 onCosObjectReassigned（与 COS 端同一条链路），不允许另起一套写表逻辑
 *  3. 资源库车型下拉必须与台账同一数据源（vehiclesList），并与 COS 端共享
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const LIB_SRC = fs.readFileSync(path.join(ROOT, 'js', '13-media-library.js'), 'utf8');
const COS_SRC = fs.readFileSync(path.join(ROOT, 'js', '16-cos-browser.js'), 'utf8');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) { pass++; return; }
  fail++;
  failures.push(name + (detail ? ' :: ' + detail : ''));
}

function section(title) {
  console.log('\n--- ' + title + ' ---');
}

/** 按标记截取一段源码（含起止行，避免手抄实现） */
function slice(startMark, endMark) {
  const i = LIB_SRC.indexOf(startMark);
  const j = LIB_SRC.indexOf(endMark, i + startMark.length);
  if (i < 0 || j < 0) return '';
  return LIB_SRC.slice(i, j);
}

/* ---------------- 沙箱：状态说明条 ---------------- */
function makeLegendSandbox() {
  const src = slice('/** V10.35.24 需求4: 状态口径说明', 'function listBlockHtml(){');
  check('T1 能抽取到状态说明函数块', src.length > 100, String(src.length));
  const ctx = {
    _trashMode: false,
    renders: 0,
    render: function () { ctx.renders++; },
    console
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\nthis._legend = _statusLegendHtml; this._dismiss = dismissLegend;', ctx);
  return ctx;
}

section('T1 状态口径说明（需求4：看不懂 → 说人话）');
const L = makeLegendSandbox();

const htmlMissing = L._legend([{ status: 'missing' }, { status: 'ok' }]);
check('T1.1 含缺失行时给解释', htmlMissing.indexOf('缺失') >= 0);
check('T1.2 解释里明确"不等于文件丢了"', htmlMissing.indexOf('不等于文件丢了') >= 0);
check('T1.3 解释里给出下一步动作（核对云端）', htmlMissing.indexOf('核对云端') >= 0);
check('T1.4 不含待入库解释（列表里没有 new）', htmlMissing.indexOf('待入库') < 0);

const htmlNew = L._legend([{ status: 'new' }]);
check('T1.5 含待入库行时给解释', htmlNew.indexOf('待入库') >= 0);
check('T1.6 待入库解释点明是"本机有引用、云端没登记"', htmlNew.indexOf('云端台账还没登记') >= 0);

const htmlBoth = L._legend([{ status: 'missing' }, { status: 'new' }]);
check('T1.7 两种状态同时存在时两段都给', htmlBoth.indexOf('缺失') >= 0 && htmlBoth.indexOf('待入库') >= 0);
check('T1.8 说明条带关闭按钮', htmlBoth.indexOf('dismissLegend') >= 0);

check('T1.9 全正常时不出说明条（不占屏）', L._legend([{ status: 'ok' }, { status: 'shared' }]) === '');
check('T1.10 空列表/脏入参不抛错', L._legend(null) === '' && L._legend([null, undefined]) === '');

L._trashMode = true;
check('T1.11 回收站视图内不显示状态说明', L._legend([{ status: 'missing' }]) === '');
L._trashMode = false;

const before = L.renders;
L._dismiss();
/* V10.35.26: 语义收紧 —— "知道了"只对当时的缺口数量有效。
 * 旧口径会整个会话永久关闭, 导致后续再冒出缺失时组长再也看不到口径说明(只能重启 App),
 * 这是本轮修复的真实缺陷, 因此这里改为"数量未变不打扰 + 数量变化重新提示"。 */
check('T1.12 点"知道了"后同一批缺口不再显示', L._legend([{ status: 'missing' }]) === '');
check('T1.12b 缺口变多后重新提示(不再永久静默)',
  L._legend([{ status: 'missing' }, { status: 'missing' }]).indexOf('缺失') >= 0);
check('T1.13 关闭动作会重绘页面', L.renders === before + 1);

/* ---------------- 沙箱：资源库端改归属 ---------------- */
function makeReassignSandbox(opt) {
  const o = opt || {};
  const src = slice('/** V10.35.24 需求5: 资源库端改归属', 'function closePreview(){');
  check('T2 能抽取到改归属函数块', src.length > 300, String(src.length));
  const calls = { reassign: [], toast: [], sync: 0, render: 0, closed: 0 };
  const box = { innerHTML: '' };
  const select = { value: o.selValue === undefined ? '2' : o.selValue };
  const ctx = {
    _current: o.current === undefined ? { path: 'vehicle_images/_共享/a.jpeg', vehicles: [{ id: 1, display: 'A' }] } : o.current,
    /* 只注入模块内部真实存在的 _vehicles()。
     * 曾经这里注入的是 vehiclesList —— 而模块内部根本没有这个函数（只有导出对象上的同名方法），
     * mock 把 ReferenceError 掩盖了，直到真机点「改归属车型」才炸出来。
     * 现在沙箱只给真实存在的依赖，源码写错名字会直接抛错被测试捕获。 */
    _vehicles: function () {
      return [
        { id: 1, display: '比亚迪海豚DOLPHIN(低配)' },
        { id: 2, display: '比亚迪海豚EV' }
      ];
    },
    document: {
      getElementById: function (id) {
        if (id === 'ml-reassign') return box;
        if (id === 'ml-reassign-sel') return select;
        return null;
      }
    },
    esc: function (s) { return String(s == null ? '' : s); },
    _toast: function (m) { calls.toast.push(m); },
    closePreview: function () { calls.closed++; },
    _scheduleRegistrySync: function () { calls.sync++; },
    render: function () { calls.render++; },
    onCosObjectReassigned: function (p, vid) {
      calls.reassign.push({ path: p, vid: vid });
      return o.result === undefined ? { ok: true, display: '比亚迪海豚EV' } : o.result;
    },
    console
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\nthis._open = openReassign; this._do = doReassign;', ctx);
  return { ctx, box, select, calls };
}

section('T2 资源库端改归属（需求3/5：与 COS 同一条链路）');
const R = makeReassignSandbox();
R.ctx._open();
check('T2.1 面板渲染出车型下拉', R.box.innerHTML.indexOf('ml-reassign-sel') >= 0);
check('T2.2 下拉列出全部车型（不是写死/截断）', R.box.innerHTML.indexOf('比亚迪海豚EV') >= 0);
check('T2.3 当前归属车型默认选中', R.box.innerHTML.indexOf('selected') >= 0);
check('T2.4 面板说明"不改文件本身"（避免误解为搬文件）', R.box.innerHTML.indexOf('不动文件本身') >= 0);

const R2 = makeReassignSandbox();
R2.ctx._do();
check('T2.5 确认后调用 onCosObjectReassigned（复用单一实现）',
  R2.calls.reassign.length === 1 && R2.calls.reassign[0].vid === 2);
check('T2.6 成功后给出成功提示', R2.calls.toast.some(function (m) { return m.indexOf('已改归属') >= 0; }));
check('T2.7 成功后关闭预览并触发登记同步 + 重绘',
  R2.calls.closed === 1 && R2.calls.sync === 1 && R2.calls.render === 1);

const R3 = makeReassignSandbox({ current: { path: 'x', vehicles: [{ id: 2 }] }, selValue: '2' });
R3.ctx._do();
check('T2.8 选同一台车时不写表，只提示', R3.calls.reassign.length === 0 &&
  R3.calls.toast.some(function (m) { return m.indexOf('已经挂在这台车上了') >= 0; }));

const R4 = makeReassignSandbox({ selValue: '' });
R4.ctx._do();
check('T2.9 未选车型时不写表', R4.calls.reassign.length === 0);

const R5 = makeReassignSandbox({ result: { ok: false, error: 'vehicle_not_found', detail: '找不到车型' } });
R5.ctx._do();
check('T2.10 失败时把真实原因透出给现场（不再只说"失败"）',
  R5.calls.toast.some(function (m) { return m.indexOf('找不到车型') >= 0; }));
check('T2.11 失败时不关预览、不重绘（便于原地重试）', R5.calls.closed === 0 && R5.calls.render === 0);

const R6 = makeReassignSandbox({ current: null });
R6.ctx._do();
check('T2.12 无当前资产时安全返回', R6.calls.reassign.length === 0);

/* ---------------- 源码级：单一实现与导出 ---------------- */
section('T3 三端统一（需求5）');
check('T3.1 资源库不再自己写 photoPaths（改归属只走 onCosObjectReassigned）',
  !/photoPaths\s*\.\s*(push|unshift|splice)/.test(slice('function doReassign(){', 'function closePreview(){')));
check('T3.2 COS 端车型下拉仍走 MediaLibrary.vehiclesList', COS_SRC.indexOf('MediaLibrary.vehiclesList') >= 0);
check('T3.3 COS 端确认仍调用 MediaLibrary.onCosObjectReassigned', COS_SRC.indexOf('onCosObjectReassigned') >= 0);
const openReassignBody = (function () {
  const a = LIB_SRC.indexOf('function openReassign(){');
  const b = LIB_SRC.indexOf('function doReassign(){', a);
  return (a >= 0 && b > a) ? LIB_SRC.slice(a, b) : '';
})();
check('T3.5 能定位 openReassign 函数体', openReassignBody.length > 200, String(openReassignBody.length));
/* 注释里出现函数名属于解释说明，不算调用；先剥注释再校验 */
const openReassignCode = openReassignBody.replace(/\/\*[\s\S]*?\*\//g, '');
check('T3.6 openReassign 用的是模块内部 _vehicles()（不是不存在的 vehiclesList）',
  openReassignCode.indexOf('_vehicles()') >= 0 &&
  !/\bvehiclesList\s*\(/.test(openReassignCode.replace(/_vehicles\s*\(/g, '')),
  openReassignCode.slice(0, 300));
check('T3.4 资源库端导出 dismissLegend / openReassign / doReassign',
  LIB_SRC.indexOf('dismissLegend: dismissLegend') >= 0 &&
  LIB_SRC.indexOf('openReassign: openReassign') >= 0 &&
  LIB_SRC.indexOf('doReassign: doReassign') >= 0);
check('T3.7 改归属按钮只在可编辑身份下出现',
  slice('(_canEdit()\n      ? \'<div class="mt-2"><button onclick="MediaLibrary.openReassign()"', "'')").length > 0);
check('T3.8 列表已接入状态说明条（挂在计数下方）', LIB_SRC.indexOf('_statusLegendHtml(shown)') >= 0);

/* ---------------- 登记 ---------------- */
section('T4 测试登记');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
check('T4.1 package.json 登记 test:v103524-ui-clarity',
  !!(pkg.scripts && pkg.scripts['test:v103524-ui-clarity']));
const runner = fs.readFileSync(path.join(ROOT, 'scripts', 'run_all_tests.js'), 'utf8');
check('T4.2 run_all_tests.js 收录 test:v103524-ui-clarity',
  runner.indexOf('test:v103524-ui-clarity') >= 0);

console.log('\n' + '='.repeat(56));
console.log('V10.35.24 UI 口径/改归属：通过 ' + pass + ' / 失败 ' + fail);
if (fail) {
  console.log('失败项：');
  failures.forEach(function (f) { console.log('  - ' + f); });
}
console.log('='.repeat(56));
process.exit(fail ? 1 : 0);
