/**
 * V10.35.24 需求6: 反馈「AI 智能化集中度 / 成熟度」测试
 *
 * 背景(现场问题, 不是猜的):
 *   1) 用户仍要自己在 40 个细分板块里猜该选哪个, 选错 → AI 归类错;
 *   2) "复现步骤"长期为空(现场记不住), AI 只能靠描述猜;
 *   3) 诊断文本只能看, 没法一段贴进飞书。
 *
 * 本测试守住三件事:
 *   A. 建议板块的判定优先级与人话理由(证据不足时必须返回 null, 严禁瞎猜);
 *   B. 复现步骤由现场证据生成, 且不编造没发生过的动作;
 *   C. 前端采用/复制交互不覆盖用户已写内容, 无建议时整条隐藏。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_FB = fs.readFileSync(path.join(ROOT, 'js/10-feedback.js'), 'utf8');
const SRC_ML = fs.readFileSync(path.join(ROOT, 'js/13-media-library.js'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ok   ' + msg); }
  else { fail++; console.log('  FAIL ' + msg); }
}
function sliceFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('未找到函数 ' + name);
  let depth = 0, i = src.indexOf('{', start);
  const from = i;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error('函数未闭合 ' + name);
}

const sandbox = { console, Date, window: {} };
sandbox.window = sandbox;
vm.createContext(sandbox);
['_fbScreenLabel', '_fbReasonLabel', '_fbSuggestCategory', '_fbReproSteps', '_fbBuildPackage'].forEach(function (n) {
  vm.runInContext(sliceFn(SRC_FB, n), sandbox);
});
const { _fbScreenLabel, _fbSuggestCategory, _fbReproSteps, _fbBuildPackage } = sandbox;
/* V10.35.26: 复现步骤经 _fbReasonLabel 做事件名→人话映射, 抽取时必须一并注入 */

console.log('\n[1] 页面名映射');
ok(_fbScreenLabel('screen-media-library') === '资源库', '资源库页面 → 资源库');
ok(_fbScreenLabel('screen-vehicle-detail') === '车辆详情页', '详情页映射');
ok(_fbScreenLabel('screen-unknown-x') === 'screen-unknown-x', '未知 id 原样返回(不编造)');
ok(_fbScreenLabel('') === '未知页面', '空 id → 未知页面');
ok(_fbScreenLabel(null) === '未知页面', 'null → 未知页面');

console.log('\n[2] 建议板块: 优先级与理由');
const base = { qErr: 0, qPend: 0, regRows: 10, trashMediaN: 0, trashVehicleN: 0, cosReady: true, screenId: 'screen-vehicles' };
let r = _fbSuggestCategory(Object.assign({}, base, { qErr: 2, trashMediaN: 3 }));
ok(r && r.category === '云同步与COS / 云端删除未生效', '队列失败优先于回收站(云端残留最要紧)');
ok(/清理失败/.test(r.why) && /2 项/.test(r.why), '理由里带失败项数与后果');

r = _fbSuggestCategory(Object.assign({}, base, { trashMediaN: 2, trashVehicleN: 1 }));
ok(r && r.category === '媒体与资源库 / 媒体删除与回收站', '回收站非空 → 删除与回收站');
ok(/3 项/.test(r.why), '理由里带回收站合计(2 媒体 + 1 车型)');

r = _fbSuggestCategory(Object.assign({}, base, { regRows: 0, trashMediaN: 1 }));
ok(r && r.category === '媒体与资源库 / 资源库台账', '台账 0 行的优先级高于回收站计数');
ok(/未加载/.test(r.why), '理由点出"未加载"而不是"为空"');

r = _fbSuggestCategory(Object.assign({}, base, { regRows: 0, cosReady: false }));
ok(r && r.category === '媒体与资源库 / 资源库台账', '台账 0 行优先于 COS 未就绪');

r = _fbSuggestCategory(Object.assign({}, base, { cosReady: false }));
ok(r && r.category === '云同步与COS / COS页面浏览', 'COS 未就绪 → COS 页面浏览');

r = _fbSuggestCategory(Object.assign({}, base, { qPend: 3, screenId: 'screen-cos' }));
ok(r && r.category === '媒体与资源库 / 媒体删除与回收站', '待清理排队 → 删除与回收站');
ok(/正常排队并非故障/.test(r.why), '理由明确"排队不是故障", 避免误导用户当成 bug');

r = _fbSuggestCategory(Object.assign({}, base, { screenId: 'screen-media-library' }));
ok(r && r.category === '媒体与资源库 / 资源库台账', '资源库页面 → 台账');
r = _fbSuggestCategory(Object.assign({}, base, { screenId: 'screen-cos' }));
ok(r && r.category === '云同步与COS / COS页面浏览', 'COS 页面 → COS 浏览');
r = _fbSuggestCategory(Object.assign({}, base, { screenId: 'screen-vehicle-detail' }));
ok(r && r.category === '车辆数据 / 车型详情页', '详情页 → 车型详情页');

r = _fbSuggestCategory(Object.assign({}, base, { lastChange: { reason: 'replace photo' } }));
ok(r && r.category === '媒体与资源库 / 媒体上传或替换', '最近动作=替换 → 上传或替换');
r = _fbSuggestCategory(Object.assign({}, base, { lastChange: { reason: 'purge media' } }));
ok(r && r.category === '媒体与资源库 / 媒体删除与回收站', '最近动作=彻底删除 → 删除与回收站');

console.log('\n[3] 建议板块: 证据不足必须不猜');
ok(_fbSuggestCategory({}) === null, '空证据 → null');
ok(_fbSuggestCategory(null) === null, 'null 入参不崩');
ok(_fbSuggestCategory({ qErr: 0, qPend: 0, regRows: 5, cosReady: true, screenId: 'screen-my' }) === null,
  '只有"我的"页面且无异常证据 → null(不给错板块)');
ok(_fbSuggestCategory({ qErr: 'abc', qPend: -1, regRows: 1, cosReady: true, screenId: '' }) === null,
  '脏入参(非数字/负数)不产生错误建议');

console.log('\n[4] 复现步骤: 由证据生成, 不编造');
let steps = _fbReproSteps({ screenId: 'screen-media-library', role: '组长' });
ok(Array.isArray(steps) && steps.length >= 2, '至少给出登录+页面两步');
ok(/组长/.test(steps[0]) && /资源库/.test(steps[0]), '第一步带角色与页面');
ok(/对比三端/.test(steps[steps.length - 1]), '最后一步固定要求对比三端');

steps = _fbReproSteps({ screenId: 'screen-cos', role: '组员', lastChange: { reason: 'delete media' },
  trace: [{ reason: 'a' }, { reason: 'b' }, { reason: 'c' }, { reason: 'd' }] });
const joined = steps.join(' | ');
/* V10.35.26: 事件名统一翻成人话(delete media → 删除或彻底删除了媒体),
 * 原始事件名不再出现在"复现步骤"里 —— 现场要能直接念给开发听。 */
ok(/删除|彻底删除/.test(joined), '含最近一次媒体动作(已翻成人话)');
ok(/执行了「c」/.test(joined) && /执行了「d」/.test(joined), '轨迹取最近几条');
ok(!/「a」/.test(joined), '轨迹过老(第 1 条)不被塞进来');
ok(!/delete media/.test(joined), '步骤里不再出现原始事件名');

steps = _fbReproSteps({ qErr: 2 });
ok(/2 项失败/.test(steps.join(' | ')), '队列失败写进步骤');
steps = _fbReproSteps({ qPend: 3 });
ok(/3 项在排队/.test(steps.join(' | ')) && !/失败/.test(steps.join(' | ')), '排队与失败措辞区分');
steps = _fbReproSteps({ trashMediaN: 1, trashVehicleN: 2 });
ok(/当前 3 项/.test(steps.join(' | ')), '回收站合计写进步骤');
steps = _fbReproSteps({});
ok(steps.length === 2, '无任何证据时只有最基础两步(不虚构动作)');

console.log('\n[5] 诊断包拼装');
const pkg = _fbBuildPackage({ category: 'C', why: 'W', steps: ['s1', 's2'], diag: 'D' });
ok(/【建议板块】C/.test(pkg), '含建议板块');
ok(/【判断依据】W/.test(pkg), '含判断依据');
ok(/1\. s1/.test(pkg) && /2\. s2/.test(pkg), '步骤带序号');
ok(/【现场诊断】\nD/.test(pkg), '含现场诊断正文');
ok(_fbBuildPackage({}) === '【建议板块】未给出建议', '空包不崩, 明确"未给出建议"');

console.log('\n[6] 采集输出接入(源码级)');
const collectStart = SRC_FB.indexOf('function collectFeedbackDiagnostics(');
const collectEnd = SRC_FB.indexOf('window.TCGFeedbackDiag = {');
const collectBody = SRC_FB.slice(collectStart, collectEnd);
ok(/put\('建议板块'/.test(collectBody), '诊断文本里输出建议板块');
ok(/复现步骤\(可编辑\)/.test(collectBody), '诊断文本里输出复现步骤并标注可编辑');
ok(/TCG_MEDIA_TRACE/.test(collectBody), '采集会读最近媒体动作轨迹');
ok(collectBody.indexOf("put('建议板块'") > collectBody.indexOf("put('诊断结论'"), '建议板块排在诊断结论之后');

console.log('\n[7] 表单建议条(源码级)');
ok(/id="fb-ai-suggest"/.test(SRC_FB), '表单含建议条容器');
ok(/refreshFeedbackSuggestion\(\)/.test(SRC_FB), '渲染后刷新建议');
const refreshBody = SRC_FB.slice(SRC_FB.indexOf('window.refreshFeedbackSuggestion = function()'),
  SRC_FB.indexOf('window.applyFeedbackSuggestion = function'));
ok(/box\.classList\.add\('hidden'\)/.test(refreshBody), '无建议时隐藏整条(不显示空建议)');
ok(/__fbSuggestion = null/.test(refreshBody), '无建议时清掉缓存, 防止沿用上一次建议');
const applyBody = SRC_FB.slice(SRC_FB.indexOf('window.applyFeedbackSuggestion = function'),
  SRC_FB.indexOf('window.copyFeedbackPackage = function'));
ok(/trim\(\)/.test(applyBody), '填入步骤前检查描述是否已有内容');
ok(/未覆盖/.test(applyBody), '已有内容时明确提示"未覆盖"');
const copyBody = SRC_FB.slice(SRC_FB.indexOf('window.copyFeedbackPackage = function'));
ok(/buildPackage/.test(copyBody), '复制走诊断包拼装');
ok(/execCommand\('copy'\)/.test(copyBody), '无 clipboard API 时降级 execCommand');
ok(/document\.getElementById\('fb-ai-suggest'\)/.test(SRC_FB) || /getElementById\('fb-ai-suggest'\)/.test(SRC_FB), '建议条有稳定 id 供刷新定位');

console.log('\n[8] 导出与轨迹缓冲');
ok(/buildPackage: _fbBuildPackage/.test(SRC_FB), '导出 buildPackage');
ok(/suggest: function\(\)/.test(SRC_FB), '导出 suggest');
const mlBody = SRC_ML.slice(SRC_ML.indexOf('window.TCG_LAST_MEDIA_CHANGE'), SRC_ML.indexOf('window.TCG_LAST_MEDIA_CHANGE') + 900);
ok(/TCG_MEDIA_TRACE/.test(mlBody), '媒体库写轨迹');
ok(/_tr\.length > 8/.test(mlBody), '轨迹上限 8 条(不无限增长)');
ok(/slice\(_tr\.length - 8\)/.test(mlBody), '超出时保留最近 8 条');

console.log('\n[9] 回归: 原有诊断结论未被破坏');
ok(/诊断结论/.test(collectBody), '诊断结论仍在');
ok(/媒体台账/.test(collectBody) && /删除队列/.test(collectBody) && /回收站/.test(collectBody), '原有证据行仍在');

console.log('\n[10] 来源页: 进反馈页后仍能定位现场');
const SRC_STATE = fs.readFileSync(path.join(ROOT, 'js/01-state.js'), 'utf8');
ok(/__fbEntryScreen/.test(SRC_STATE), 'showScreen 记录反馈来源页');
const sh = SRC_STATE.slice(SRC_STATE.indexOf('function showScreen('), SRC_STATE.indexOf('function showScreen(') + 2000);
ok(sh.indexOf('__fbEntryScreen') < sh.indexOf('_activateScreen(id)'), '记录发生在切页之前(否则 state.screen 已被覆盖)');
ok(/state\.screen!=='screen-feedback'/.test(sh), '连续进反馈页不会把来源记成自己');
ok(/_fbScreenLabel/.test(SRC_FB), '来源页经 _fbScreenLabel 转人话');
ok(/window\.__fbEntryScreen/.test(SRC_FB), '采集/suggest 读取来源页');
ok(/来源: /.test(SRC_FB), '诊断文本标注来源页');
const sugBody = SRC_FB.slice(SRC_FB.indexOf('suggest: function()'), SRC_FB.indexOf('buildPackage: _fbBuildPackage'));
ok(/screen-feedback/.test(sugBody) && /__fbEntryScreen/.test(sugBody), 'suggest 也换用来源页');

console.log('\n[11] 建议条跟随来源页刷新');
ok(/refreshFeedbackSuggestion/.test(SRC_STATE), 'showScreen 后刷新建议条');
const sh2 = SRC_STATE.slice(SRC_STATE.indexOf('function showScreen('), SRC_STATE.indexOf('function showScreen(') + 2500);
ok(sh2.indexOf('_activateScreen(id)') < sh2.indexOf('refreshFeedbackSuggestion'), '先激活(active 变了)再刷新');
ok(/id==='screen-feedback'/.test(sh2), '只在反馈页刷新, 不干扰其它页');

console.log('\nv10.35.24 feedback-ai: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
