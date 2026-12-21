/**
 * V10.35.27 回归：资源库状态说明在手机端真的能看到
 *
 * V10.35.26 把 10 种状态的人话解释挂到了 title 属性上，桌面/浏览器悬停能看到，
 * 但真机（AVD dsh_pixel, V10.35.26）复核发现：WebView 长按标签不弹 title，
 * 点「知道了」收起图例后也没有任何入口再看一次 —— 现场等于看不到解释。
 *
 * 本测试锁定：
 *  1. 行内状态标签 / 待入库 / 云端✓ / 云端✗ 都带 explainTag 点击说明，且阻断整行预览；
 *  2. tagHint 对 10 种状态与 2 种云端记号都返回人话，未知 key 返回空；
 *  3. explainTag 用长时长 toast 展示，不抛异常、不乱猜；
 *  4. 「更多」里有「状态说明」入口，showLegend 能把关掉的图例重新展开。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const LIB_SRC = fs.readFileSync(path.join(ROOT, 'js', '13-media-library.js'), 'utf8');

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

function sliceBetween(src, startMark, endMark) {
  const i = src.indexOf(startMark);
  if (i < 0) return '';
  const j = endMark ? src.indexOf(endMark, i + startMark.length) : -1;
  if (j < 0) return src.slice(i);
  return src.slice(i, j);
}

/* ================= 1. 行内标签可点出说明 ================= */
section('1. 手机端点标签出说明');

const meta = sliceBetween(LIB_SRC, 'const STATUS_META = {', '\n/* V10.32.2');
const row = sliceBetween(LIB_SRC, 'function rowHtml(a){', '\nfunction ');
check('S1 抽到 STATUS_META', meta.length > 100, String(meta.length));
check('S1 抽到 rowHtml', row.length > 200, String(row.length));

const rowCtx = {
  _focusPath: '',
  esc: function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  }); },
  console: console
};
vm.createContext(rowCtx);
vm.runInContext(meta + '\nfunction thumbHtml(){ return "<thumb/>"; }\n' + row +
  '\nthis._meta = STATUS_META; this._row = rowHtml;', rowCtx);

const rowMissing = rowCtx._row({ path: 'v/a.jpg', status: 'missing', cloudState: 'absent', title: 'a.jpg' });
check('T1 缺失标签可点出说明', rowMissing.indexOf("MediaLibrary.explainTag('missing')") >= 0, rowMissing.slice(0, 320));
check('T1 点标签不误触整行预览', /onclick="event\.stopPropagation\(\);MediaLibrary\.explainTag\('missing'\)"/.test(rowMissing));
check('T1 缺失标签仍保留 title 给桌面端', /title="[^"]*不等于文件丢了/.test(rowMissing));
check('T1 云端✗ 可点出说明', rowMissing.indexOf("explainTag('cloud-absent')") >= 0);
check('T1 云端✗ 点击也阻断预览', /onclick="event\.stopPropagation\(\);MediaLibrary\.explainTag\('cloud-absent'\)"/.test(rowMissing));

const rowNew = rowCtx._row({ path: 'v/a.mp4', status: 'new', cloudState: 'absent', title: 'a.mp4' });
check('T1 待入库可点出说明', rowNew.indexOf("explainTag('new')") >= 0, rowNew.slice(0, 320));
check('T1 待入库文案不变', rowNew.indexOf('待入库') >= 0);

const rowOk = rowCtx._row({ path: 'v/b.jpg', status: 'ok', cloudState: 'present', title: 'b.jpg' });
check('T1 正常行不出异常标签', rowOk.indexOf('ml-tag') < 0, rowOk.slice(0, 200));
check('T1 正常行云端✓ 可点出说明', rowOk.indexOf("explainTag('cloud-present')") >= 0);
check('T1 正常行云端✓ 点击阻断预览', /onclick="event\.stopPropagation\(\);MediaLibrary\.explainTag\('cloud-present'\)"/.test(rowOk));

const rowUnowned = rowCtx._row({ path: 'v/c.jpg', status: 'unowned', title: 'c.jpg' });
check('T1 无主目录可点出说明', rowUnowned.indexOf("explainTag('unowned')") >= 0, rowUnowned.slice(0, 280));

const rowLow = rowCtx._row({ path: 'v/d.jpg', status: 'ok', cloudState: 'present', lowRes: true, resText: '640x360', title: 'd.jpg' });
check('T1 低清标签可点出说明', rowLow.indexOf("explainTag('lowRes')") >= 0, rowLow.slice(0, 320));
check('T1 低清点击阻断预览', /onclick="event\.stopPropagation\(\);MediaLibrary\.explainTag\('lowRes'\)"/.test(rowLow));
check('T1 低清仍展示分辨率', /640x360/.test(rowLow));

/* ================= 2. tagHint / explainTag ================= */
section('2. tagHint 与 explainTag');

const hintSrc = sliceBetween(LIB_SRC, 'let _legendDismissed', '\nfunction listBlockHtml(){');
check('S2 抽到 CLOUD_HINTS/tagHint/explainTag/showLegend', hintSrc.length > 400, String(hintSrc.length));

const toasts = [];
const hintCtx = {
  _trashMode: false,
  _legendDismissed: true,
  _legendDismissedKey: '2:1',
  _legendLastKey: '2:1',
  renders: 0,
  showToast: function (msg, opts) { toasts.push({ msg: msg, opts: opts || {} }); },
  render: function () { hintCtx.renders++; },
  console: console
};
vm.createContext(hintCtx);
vm.runInContext(meta + '\n' + hintSrc +
  '\nthis._tagHint = tagHint; this._explainTag = explainTag; this._showLegend = showLegend;' +
  '\nthis._legend = _statusLegendHtml; this._isDismissed = function(){ return _legendDismissed; };', hintCtx);

const META_KEYS = ['missing', 'shared', 'unfiled', 'remote', 'ok', 'new', 'orphan', 'unowned', 'renamed', 'nomedia'];
META_KEYS.forEach(function (k) {
  const h = hintCtx._tagHint(k);
  check('T2-' + k + ' 有人话说明', typeof h === 'string' && h.length >= 8, JSON.stringify(h));
});
check('T2 云端✓ 有说明', /换台设备/.test(hintCtx._tagHint('cloud-present')));
check('T2 云端✓ 说明不夸大备份', /不代表已经备份完成/.test(hintCtx._tagHint('cloud-present')));
check('T2 云端✗ 有说明', /云端已经找不到原件/.test(hintCtx._tagHint('cloud-absent')));
check('T2 低清有说明(不是 STATUS_META 也要有)', /分辨率偏低/.test(hintCtx._tagHint('lowRes')));
check('T2 低清说明建议重拍或换原件', /重拍|换原件/.test(hintCtx._tagHint('lowRes')));
check('T2 未知 key 返回空串', hintCtx._tagHint('whatever') === '');
check('T2 空 key 不崩', hintCtx._tagHint(null) === '');

hintCtx._explainTag('missing');
check('T3 explainTag 弹出提示', toasts.length === 1, JSON.stringify(toasts));
check('T3 提示内容是缺失口径', /不等于文件丢了/.test((toasts[0] || {}).msg || ''));
check('T3 提示时长够读', (toasts[0] || {}).opts && (toasts[0].opts.duration || 0) >= 4000, JSON.stringify((toasts[0] || {}).opts));
hintCtx._explainTag('unknown-key');
check('T3 未知 key 不弹空提示', toasts.length === 1);
hintCtx._explainTag('cloud-absent');
check('T3 云端✗ 提示走云端口径', /云端/.test((toasts[1] || {}).msg || ''));

/* ================= 3. 图例关掉后能重看 ================= */
section('3. 「更多 → 状态说明」重新展开图例');

check('T4 showLegend 复位关闭态', (hintCtx._showLegend(), hintCtx._isDismissed() === false));
check('T4 showLegend 触发重渲染', hintCtx.renders >= 1, String(hintCtx.renders));
const legendAfter = hintCtx._legend([{ status: 'missing' }]);
check('T4 重开后图例真的回来', legendAfter.indexOf('缺失') >= 0, legendAfter.slice(0, 120));
check('T4 重开后仍只有一个「知道了」', (legendAfter.match(/知道了/g) || []).length === 1);

const bodySrc = sliceBetween(LIB_SRC, 'function bodyHtml(){', '\nfunction ');
check('T5 「更多」区有状态说明入口', bodySrc.indexOf('MediaLibrary.showLegend()') >= 0, bodySrc.slice(0, 200));
check('T5 入口文案人话', /状态说明/.test(bodySrc));
check('T5 入口只在展开更多时出现', /_moreFilters[\s\S]{0,400}showLegend/.test(bodySrc));

/* ================= 4. 导出面 ================= */
section('4. 新 API 已导出');
const exportSrc = sliceBetween(LIB_SRC, 'window.MediaLibrary = {', '\n}');
['explainTag: explainTag', 'tagHint: tagHint', 'showLegend: showLegend'].forEach(function (k) {
  check('T6 已导出 ' + k.split(':')[0], LIB_SRC.indexOf(k) >= 0, k);
});

/* ================= 汇总 ================= */
console.log('\n========================================');
console.log(`V10.35.27 状态说明可点可重看: 通过 ${pass} / 失败 ${fail}`);
if (fail) {
  console.log('\n失败明细:');
  failures.forEach(function (f) { console.log('  ✗ ' + f); });
}
console.log('========================================');
process.exit(fail ? 1 : 0);
