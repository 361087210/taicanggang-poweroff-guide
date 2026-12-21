/**
 * ============================================================
 * test_v103525_legend_entry.js — V10.35.25 展示可读性 + 三端进页面重算
 * ============================================================
 * 本版只解决三件现场看得见的事:
 *
 *   L【「云端✓ / 待入库」没人看得懂】
 *     V10.35.20/21 已把同一段视频合并成一行, 但"待入库""云端✗"这些记号
 *     仍然只有开发者懂。本版:
 *       ① 列表顶部补一条图例, 且只在真的存在待入库/云端缺件时出现;
 *       ② 行内的"待入库""云端✓""云端✗"挂 title, 点开即知含义;
 *       ③ 图例不解释不存在的状态(全是 ok 的正常页不渲染)。
 *
 *   R【COS / 车型详情改完，回资源库还是老样子】
 *     资源库是合并台账(静态索引 + 车型实时引用 + 登记表)。showScreen 进
 *     screen-media-library 时用现有索引重算一次(refresh(false)), 不重新拉云端。
 *
 * 覆盖:
 *   L1 图例触发器: 有待入库 / 有云端缺件 / 两者都有 / 都没有
 *   L2 图例文案与含义
 *   L3 行内 title 提示(待入库 / 云端✓ / 云端✗)
 *   R1 showScreen 进资源库重算, 且是 refresh(false) 不带强制拉云端
 *   R2 重算发生在页面激活之后, 不覆盖 openForVehicle/openTrash 的状态
 *
 * 运行: node tests/test_v103525_legend_entry.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  → ' + extra : '')); }
}

const ml = fs.readFileSync(path.join(ROOT, 'js/13-media-library.js'), 'utf8');
const st = fs.readFileSync(path.join(ROOT, 'js/01-state.js'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'css/app.css'), 'utf8');

/* ------------------------------------------------------------
 * L1/L2 图例: 抽出 bodyHtml 里的触发条件与文案, 用等价函数复算
 * ---------------------------------------------------------- */
console.log('\n[L1] 图例只在需要时出现');
function legendOf(list) {
  const _legendAll = list || [];
  const _hasNew = _legendAll.some(function (x) { return x && x.status === 'new'; });
  const _hasAbsent = _legendAll.some(function (x) { return x && x.cloudState === 'absent'; });
  /* V10.35.26: 缺失(missing)也进入图例触发条件 —— 现场 70 项红色缺失此前完全没有任何解释 */
  const _hasMissing = _legendAll.some(function (x) { return x && x.status === 'missing'; });
  return {
    show: _hasNew || _hasAbsent || _hasMissing,
    hasNew: _hasNew,
    hasAbsent: _hasAbsent,
    hasMissing: _hasMissing
  };
}
check('存在待入库行 → 显示图例', legendOf([{ status: 'new' }]).show === true);
check('存在云端缺件行 → 显示图例', legendOf([{ status: 'ok', cloudState: 'absent' }]).show === true);
check('两者都有 → 显示图例', legendOf([{ status: 'new' }, { status: 'ok', cloudState: 'absent' }]).show === true);
check('全是正常行 → 不显示图例(不占地方)', legendOf([{ status: 'ok', cloudState: 'present' }]).show === false);
check('空列表 → 不显示图例', legendOf([]).show === false);
check('脏数据(null/undefined)不抛错', legendOf([null, undefined, { status: 'ok' }]).show === false);

/* 源码侧（V10.35.26 口径变更）:
 * V10.35.25 在统计卡下方(_legendAll/legendHtml)与列表上方(_statusLegendHtml)各渲染一套图例,
 * 首次进资源库会出现两段互相重复的说明。V10.35.26 把所有记号说明统一收进 _statusLegendHtml,
 * bodyHtml 不再拼 legendHtml —— 因此这里的断言改为"唯一实现 + 四类文案 + 条件渲染"。 */
const bodyIdx = ml.indexOf('function bodyHtml(){');
check('bodyHtml 仍存在(定位锚点)', bodyIdx > -1);
const bodyBlock = ml.slice(bodyIdx, ml.indexOf('function ', bodyIdx + 10));
check('bodyHtml 不再拼第二套图例(消除重复渲染)', bodyBlock.indexOf('legendHtml') < 0, bodyBlock.slice(0, 120));
check('图例实现唯一: _statusLegendHtml', ml.indexOf('function _statusLegendHtml(list){') > -1);
const legendSrc = ml.slice(ml.indexOf('function _statusLegendHtml(list){'), ml.indexOf('function dismissLegend(){'));
check('图例由 缺失/待入库/云端✗ 三类驱动',
  /hasMissing = arr\.some/.test(legendSrc) && /hasNew = arr\.some/.test(legendSrc) && /hasAbsent = arr\.some/.test(legendSrc));
check('图例文案包含"换台设备也能看"', legendSrc.indexOf('换台设备也能看') > -1);
check('图例的待入库文案说明"只在这台手机有引用"、"云端台账还没登记"',
  legendSrc.indexOf('只在这台手机有引用') > -1 && legendSrc.indexOf('云端台账还没登记') > -1);
check('图例的云端✗文案说明"云端已无原件"', legendSrc.indexOf('云端已无原件') > -1);
check('图例带"同一段视频只算一条"的合并说明', legendSrc.indexOf('同一段视频只算一条') > -1);
check('待入库图例只在有待入库行时渲染', /if\(hasNew\) parts\.push/.test(legendSrc));
check('云端✗图例只在有缺件行时渲染', /if\(hasAbsent\) parts\.push/.test(legendSrc));
check('缺失图例只在有缺失行时渲染', /if\(hasMissing\) parts\.push/.test(legendSrc));

console.log('\n[L2] 图例样式存在且不抢占布局');
check('css 定义 .ml-legend', /\.ml-legend\{[^}]*display:flex/.test(css));
check('.ml-legend 字号 11px(与行内副信息同级)', /\.ml-legend\{[^}]*font-size:11px/.test(css));
check('css 定义 .ml-legend b 强调', /\.ml-legend b\{[^}]*font-weight:600/.test(css));

/* ------------------------------------------------------------
 * L3 行内 title
 * ---------------------------------------------------------- */
console.log('\n[L3] 行内记号挂 title');
check('待入库标签挂 title',
  ml.indexOf('title="只在这台手机, 还没上传到云端; 上传后换设备也能看"') > -1);
check('云端✓ 挂 title',
  /title="云端有原件[^"]*"[\s\S]{0,200}explainTag\([^)]*cloud-present/.test(ml));
check('云端✗ 挂 title',
  /title="本机登记过, 但云端已无原件"[\s\S]{0,200}explainTag\([^)]*cloud-absent/.test(ml));
check('云端✓/✗ 仍保留原记号(不改符号, 只补解释)',
  ml.indexOf('>云端✓</span>') > -1 && ml.indexOf('>云端✗</span>') > -1);

/* ------------------------------------------------------------
 * R1/R2 进资源库重算
 * ---------------------------------------------------------- */
console.log('\n[R1] 进资源库用现有索引重算');
check('showScreen 内对 screen-media-library 调 refresh',
  /if\(id==='screen-media-library'&&window\.MediaLibrary&&typeof MediaLibrary\.refresh==='function'\)/.test(st));
check('用的是 refresh(false) —— 不强制重拉云端', st.indexOf('MediaLibrary.refresh(false);') > -1);
check('refresh 包在 try/catch 里, 台账异常不影响导航', /try\{ MediaLibrary\.refresh\(false\); \}catch\(e\)\{\}/.test(st));

const navIdx = st.indexOf("if(id==='screen-media-library'&&window.MediaLibrary");
const vehIdx = st.indexOf("if(id==='screen-vehicles')renderVehicleList();");
check('重算块在 _activateScreen 之后(此时页面状态已就绪)',
  navIdx > st.indexOf('document.getElementById(\'bottom-nav\')') || navIdx > vehIdx);
const showFnIdx = st.indexOf('function _activateScreen');
check('重算块位于 _activateScreen 函数体内',
  navIdx > showFnIdx && navIdx < st.indexOf('function showScreen'));

console.log('\n[R2] 重算不破坏进入前的视图状态');
check('openForVehicle 先设 _vehicleFocus 再 showScreen',
  ml.indexOf('function openForVehicle') > -1 &&
  ml.indexOf("_vehicleFocus = { id: id, display: (v && v.display) || ('#' + id) };") <
  ml.indexOf("if(typeof showScreen === 'function') showScreen('screen-media-library');\n  refresh(false);\n}"));
check('openTrash 走 showScreen 前已置 _trashMode = true',
  /function openTrash\(\)[\s\S]{0,400}_trashMode = true[\s\S]{0,400}showScreen\('screen-media-library'\)/.test(ml));
check('refresh(false) 在 _data 已存在时只 render, 不重复拉索引',
  /function refresh\(force\)\{[\s\S]{0,400}if\(_data && !force\)\{ render\(\); return; \}/.test(ml));

/* ------------------------------------------------------------
 * 版本与回归护栏
 * ---------------------------------------------------------- */
console.log('\n[G] 版本占位与不改动既有口径');
check('资源库标题仍是"照片 · 视频 · 缺失与共享台账"', ml.indexOf('照片 · 视频 · 缺失与共享台账') > -1);
const trashBranchIdx = ml.indexOf('if(_trashMode) return (typeof vehicleTrashHtml');
const trashBlock = ml.slice(trashBranchIdx, trashBranchIdx + 1200);
check('回收站视图不渲染图例(回收站走独立分支)',
  trashBranchIdx > bodyIdx && trashBlock.indexOf('statusLegend') < 0);
check('回收站模式下图例函数直接返回空(双保险)',
  /function _statusLegendHtml\(list\)\{[\s\S]{0,400}if\(_trashMode \|\| _legendDismissed\) return '';/.test(ml));

console.log('\n================ 汇总 ================');
console.log('通过 ' + pass + ' / 失败 ' + fail + ' / 共 ' + (pass + fail));
process.exit(fail ? 1 : 0);
