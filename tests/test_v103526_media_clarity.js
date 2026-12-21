/**
 * V10.35.26 回归：媒体状态可读性 / 改归属登记透明化 / 反馈复现步骤人话化
 *
 * 本轮真机复核（AVD dsh_pixel, V10.35.25）发现三处真实缺口：
 *  1. 资源库 329 项里有 70 项红色「缺失」，但行内没有任何 title 解释，
 *     组长看不出是"文件丢了"还是"登记对不上"；只有「待入库」挂了 title。
 *  2. 点过图例「知道了」后，_legendDismissed 整个会话不再复位，
 *     之后哪怕又冒出新的缺失也再看不到口径说明，只能重启 App。
 *  3. 资源库同时渲染两段图例（统计卡下方四段式 + 列表上方 _statusLegendHtml），
 *     首次进入自相重复。
 *  4. 改归属对台账里没有的对象会静默建档（source=manual_fix），传错已删 key 会留幽灵行。
 *  5. 反馈「复现步骤」直接贴内部事件名（registry-written ×3），现场看不懂。
 *
 * 本测试锁定上述 5 点的实现口径，防止回退。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const LIB_SRC = fs.readFileSync(path.join(ROOT, 'js', '13-media-library.js'), 'utf8');
const COS_SRC = fs.readFileSync(path.join(ROOT, 'js', '16-cos-browser.js'), 'utf8');
const FB_SRC = fs.readFileSync(path.join(ROOT, 'js', '10-feedback.js'), 'utf8');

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

/** 从源码里按起止标记截一段（找不到返回空串，由调用方断言） */
function sliceBetween(src, startMark, endMark) {
  const i = src.indexOf(startMark);
  if (i < 0) return '';
  const j = endMark ? src.indexOf(endMark, i + startMark.length) : -1;
  if (j < 0) return src.slice(i);
  return src.slice(i, j);
}

/* ================= 1. STATUS_META 每个标签都要有人话 hint ================= */
function makeRowSandbox() {
  const meta = sliceBetween(LIB_SRC, 'const STATUS_META = {', '\n/* V10.32.2');
  const row = sliceBetween(LIB_SRC, 'function rowHtml(a){', '\nfunction ');
  /* 缩略图实现依赖 _assetUrl 等一串内部函数, 与本轮口径无关 —— 直接替身, 只验证标签/标题 */
  const html = 'function thumbHtml(){ return "<thumb/>"; }';
  check('S1 抽到 STATUS_META', meta.length > 100, String(meta.length));
  check('S1 抽到 rowHtml', row.length > 200, String(row.length));
  const ctx = {
    _focusPath: '',
    esc: function (v) { return String(v == null ? '' : v).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    }); },
    console
  };
  vm.createContext(ctx);
  vm.runInContext(meta + '\n' + (html || 'function thumbHtml(){return "";}') + '\n' + row +
    '\nthis._meta = STATUS_META; this._row = rowHtml;', ctx);
  return ctx;
}

section('1. 状态标签人话提示');
const rowCtx = makeRowSandbox();
const META_KEYS = ['missing', 'shared', 'unfiled', 'remote', 'ok', 'new', 'orphan', 'unowned', 'renamed', 'nomedia'];
META_KEYS.forEach(function (k) {
  check('T1-' + k + ' 有 hint', !!(rowCtx._meta[k] && typeof rowCtx._meta[k].hint === 'string' && rowCtx._meta[k].hint.length >= 8),
    JSON.stringify(rowCtx._meta[k] || null));
});
check('T1-missing hint 说明"不等于文件丢了"', /不等于文件丢了/.test((rowCtx._meta.missing || {}).hint || ''));
check('T1-nomedia hint 说明"没有任何素材"', /没有任何素材/.test((rowCtx._meta.nomedia || {}).hint || ''));
/* rowHtml 对异常状态必须把 hint 落到 title 上 */
const rowMissing = rowCtx._row({ path: 'vehicle_images/x/a.jpg', status: 'missing', cloudState: 'absent', title: 'a.jpg' });
check('T2 缺失行 title 带解释', rowMissing.indexOf('title="' + rowCtx._meta.missing.hint.replace(/"/g, '&quot;')) >= 0 || /title="[^"]*不等于文件丢了/.test(rowMissing), rowMissing.slice(0, 240));
check('T2 缺失行标签文案仍是「缺失」', rowMissing.indexOf('缺失') >= 0);
check('T2 云端✗ 带 title', /title="[^"]*云端已无原件/.test(rowMissing), rowMissing.slice(0, 300));
const rowNew = rowCtx._row({ path: 'vehicle_videos/x/a.mp4', status: 'new', cloudState: 'absent', title: 'a.mp4' });
check('T2 待入库行 title 保持原口径', /title="只在这台手机/.test(rowNew), rowNew.slice(0, 240));
const rowOk = rowCtx._row({ path: 'vehicle_images/x/b.jpg', status: 'ok', cloudState: 'present', title: 'b.jpg' });
check('T2 正常行不挂异常标签 title', rowOk.indexOf('ml-tag') < 0, rowOk.slice(0, 200));
check('T2 正常行仍显示 云端✓ 且带解释', /title="云端有原件/.test(rowOk));

/* ================= 2. 图例只在列表上方渲染一处 + dismiss 指纹 ================= */
section('2. 图例单一来源与「知道了」失效指纹');
const bodyHtmlSrc = sliceBetween(LIB_SRC, 'function bodyHtml(){', '\nfunction ');
check('T3 bodyHtml 不再拼四段式 legendHtml', bodyHtmlSrc.indexOf('const legendHtml') < 0);
check('T3 bodyHtml 不再重复出现 ml-legend', bodyHtmlSrc.indexOf('ml-legend') < 0);

function makeLegendSandbox(listProvider) {
  const src = sliceBetween(LIB_SRC, 'let _legendDismissed', '\nfunction listBlockHtml(){');
  const ctx = {
    _trashMode: false,
    renders: 0,
    filteredAssets: listProvider || function () { return []; },
    render: function () { ctx.renders++; },
    console
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\nthis._legend = _statusLegendHtml; this._dismiss = dismissLegend; this._key = _legendKeyOf;', ctx);
  return ctx;
}

let currentList = [{ status: 'missing' }, { status: 'missing' }, { status: 'new' }];
const legendCtx = makeLegendSandbox(function () { return currentList; });
const legend1 = legendCtx._legend(currentList);
check('T4 有缺失时出图例', legend1.indexOf('缺失') >= 0);
check('T4 图例解释 云端✓', legend1.indexOf('云端✓') >= 0);
check('T4 图例解释 待入库"还没上传"', /还没上传/.test(legend1));
check('T4 图例含"同一段视频只算一条"', /同一段视频只算一条/.test(legend1));
check('T4 图例只有一个"知道了"按钮', (legend1.match(/知道了/g) || []).length === 1);
check('T4 指纹反映当前缺口数量', legendCtx._key(currentList) === '2:1', legendCtx._key(currentList));

legendCtx._dismiss();
check('T5 点「知道了」后当即隐藏', legendCtx._legend(currentList) === '');
check('T5 缺口数量没变就不打扰', legendCtx._legend(currentList.slice()) === '');
currentList = [{ status: 'missing' }, { status: 'missing' }, { status: 'missing' }, { status: 'missing' }];
check('T6 缺口数量变化后重新提示', legendCtx._legend(currentList).indexOf('缺失') >= 0);
legendCtx._dismiss();
check('T6 再次 dismiss 后又隐藏', legendCtx._legend(currentList) === '');
check('T6 无缺口时不渲染图例', legendCtx._legend([{ status: 'ok' }, { status: 'ok' }]) === '');
const trashCtx = makeLegendSandbox(function () { return []; });
trashCtx._trashMode = true;
check('T6 回收站模式不出图例', trashCtx._legend([{ status: 'missing' }]) === '');
const absentOnly = makeLegendSandbox(function () { return []; });
const absentHtml = absentOnly._legend([{ status: 'ok', cloudState: 'absent' }]);
check('T6 只有云端✗ 也出图例', absentHtml.indexOf('云端✗') >= 0, absentHtml);

/* ================= 3. 改归属：新建登记必须可识别 ================= */
section('3. 改归属登记透明化');
const reassignSrc = sliceBetween(LIB_SRC, 'function onCosObjectReassigned(key, vehicleId){', '\n/* ');
check('T7 抽到 onCosObjectReassigned', reassignSrc.length > 800, String(reassignSrc.length));
check('T7 区分新建登记', /var _isNewRow = !rows\[key\];/.test(reassignSrc));
check('T7 新行 source=cos_register', /source: _isNewRow \? 'cos_register' : 'manual_fix'/.test(reassignSrc));
check('T7 返回 registeredNew', /registeredNew: _isNewRow/.test(reassignSrc));
check('T7 返回可读 detail', /此前没有登记记录/.test(reassignSrc));
const libReassign = sliceBetween(LIB_SRC, 'function doReassign(){', '\nfunction ');
check('T8 资源库端提示新建登记', /registeredNew/.test(libReassign), libReassign.slice(0, 200));
check('T8 资源库端仍走同一条链路', /onCosObjectReassigned\(a\.path, vid\)/.test(libReassign));

section('4. COS 端改归属前置校验');
check('T9 COS 端改归属先 head 校验', /TCG_COS\.head/.test(COS_SRC) && /headF\(key\)/.test(COS_SRC));
check('T9 只有 404 才拦', /Number\(h\.status\) === 404/.test(COS_SRC));
check('T9 head 异常时放行', /\.catch\(function \(\) \{[\s\S]{0,120}write\(\);/.test(COS_SRC));
check('T9 COS 端区分新建登记提示', /r\.registeredNew/.test(COS_SRC));

/* ================= 5. 反馈复现步骤人话化 ================= */
section('5. 反馈复现步骤');
const fbSrc = sliceBetween(FB_SRC, 'function _fbScreenLabel(screenId){', '\n/** 合成一段可直接贴进飞书的诊断包 */');
check('T10 抽到反馈步骤实现', fbSrc.length > 800, String(fbSrc.length));
const fbCtx = { console };
vm.createContext(fbCtx);
vm.runInContext(fbSrc + '\nthis._cat = _fbSuggestCategory; this._steps = _fbReproSteps; this._label = _fbReasonLabel;', fbCtx);

check('T11 registry-written 翻成人话', fbCtx._label('registry-written') === '读写了媒体登记表', fbCtx._label('registry-written'));
check('T11 refs 事件翻成人话', /媒体引用/.test(fbCtx._label('vehicle-refs-changed')));
check('T11 未知事件保留原文并加动作词', /执行了/.test(fbCtx._label('weird_event')));

const ev = {
  screenId: 'screen-media-library',
  role: '组长',
  lastChange: { reason: 'registry-written' },
  trace: [{ reason: 'registry-written' }, { reason: 'vehicle-refs-changed' }, { reason: 'registry-written' }],
  qErr: 0, qPend: 0, regRows: 329, trashMediaN: 0, trashVehicleN: 0, cosReady: true
};
const steps = fbCtx._steps(ev);
check('T12 步骤不含内部事件名', !steps.some(function (s) { return /registry-written|vehicle-refs-changed/.test(s); }), JSON.stringify(steps));
check('T12 步骤无重复', new Set(steps).size === steps.length, JSON.stringify(steps));
check('T12 步骤数收敛(≤5)', steps.length <= 5, String(steps.length));
check('T12 首步说明入口页面', /资源库/.test(steps[0]), steps[0]);
check('T12 保留"对比三端"提示', steps.some(function (s) { return /对比三端/.test(s); }));
const sug = fbCtx._cat(ev);
check('T13 资源库页给出板块建议', sug && sug.category === '媒体与资源库 / 资源库台账', JSON.stringify(sug));
check('T13 建议依据带台账行数', sug && /329/.test(sug.why), sug && sug.why);
const sugErr = fbCtx._cat({ qErr: 2, qPend: 0, regRows: 329, cosReady: true, screenId: 'screen-media-library' });
check('T13 删除失败优先于页面建议', sugErr && /云端删除未生效/.test(sugErr.category), JSON.stringify(sugErr));
const sugNone = fbCtx._cat({ regRows: undefined, screenId: '', lastChange: null, trace: [] });
check('T13 拿不准时不猜板块', sugNone === null, JSON.stringify(sugNone));

/* ================= 汇总 ================= */
console.log('\n============================================');
console.log('V10.35.26 媒体可读性/改归属/反馈步骤: 通过 ' + pass + ' / 失败 ' + fail);
if (fail) {
  console.log('失败项:');
  failures.forEach(function (f) { console.log(' - ' + f); });
  process.exit(1);
}
console.log('全部通过');
