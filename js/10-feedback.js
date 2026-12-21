/* ===========================================================
 * 模块: 10-feedback.js  问题反馈功能 V1.0 (V10.15.0 新增)
 * ===========================================================
 * 功能:
 *   1. 问题反馈表单(板块选择/描述/截图/联系方式)
 *   2. 提交到飞书多维表格,失败则本地缓存待同步
 *   3. 反馈列表查看(组长看全部,组员看自己)
 *   4. 反馈详情查看(含AI分析摘要/技术文档链接)
 * =========================================================== */
(function(){
'use strict';

// V10.15.4 反馈6: 问题板块选项细化(原8项扩大为15项)
// V10.33.2 反馈7: 15项仍是扁平一列、组员难找自己遇到的问题 —— 改为「板块 → 细分项」两级,
//   并补齐 10.3x 新增场景(资源库/COS/媒体删除/云端删除/共享媒体/权限)。落库值用
//   "板块 / 细分项", 这样飞书侧既能按板块聚合, 又不丢细项。
const CATEGORY_GROUPS = [
  { group: '车辆数据', items: [
    '车型列表显示', '新增或编辑车型', '删除车型', '品牌车系配置', '搜索与筛选',
    '车型详情页', '照片与视频展示', '步骤与钥匙标记', '单辆车导出'
  ] },
  { group: '媒体与资源库', items: [
    '照片加载失败', '视频播放或首帧', '缩略图与预览', '媒体上传或替换',
    '媒体删除与回收站', '共享媒体多车引用', '资源库台账'
  ] },
  { group: '云同步与COS', items: [
    '更新包下载', '版本升级', '云端上传失败', '云端删除未生效',
    'COS页面浏览', 'COS上传与签名', '多设备数据不一致'
  ] },
  { group: '账号与权限', items: [
    '登录', '注册与审核', '找回密码', '组员管理', '组长与组员权限', '注销账号'
  ] },
  { group: '界面与性能', items: [
    '页面卡顿或白屏', '按钮与布局', '户外与深色模式', '离线缓存', '启动速度'
  ] },
  { group: '其他', items: [
    '反馈提交本身', '其他问题'
  ] }
];
/** 全部细分项(AI 侧只看这一份就能准确归类, 无需猜"车载/同步"指什么) */
function feedbackCategoryLeaves(){
  return CATEGORY_GROUPS.map(function(g){ return g.items.map(function(it){ return g.group + ' / ' + it; }); })
    .reduce(function(a,b){ return a.concat(b); }, []);
}
/* 扁平全量板块值: 供校验与旧数据兼容(顺序稳定, 勿随手改顺序) */
const CATEGORIES = feedbackCategoryLeaves();

let _draftScreenshots = []; // [{blob, dataUrl, name}]
let _feedbackList = [];
let _currentFilter = 'all';

/* ===========================================================
 * F0-b 反馈状态枚举对齐 (§1.2 / §1.3 / §1.4)
 *   内部 5 态 + 用户可见 3 桶; 状态值与字段名**单一真源集中定义**(勿散落字面量)。
 *   ⚠️ 本区块内的常量/纯函数由 tests/test_feedback_status_enum.js 按名提取(vm)测试,
 *      改动时请保持各自**独立可提取**(一个声明一个名字)。
 *   ⚠️ **不得单独发布**: 必须与 F0-c 一起、且等飞书「状态」补选项后才激活(见 PENDING_ISSUES §8)。
 * =========================================================== */
/* 内部 5 态(§1.2) —— 唯一真源 */
const FEEDBACK_STATUS = Object.freeze({
  PENDING: '待处理',
  ANALYZING: '分析中',
  FIXING: '修复中',
  FIXED: '已修复',
  FAILED: '修复失败',
});
/* 5 态全集(顺序即飞书「状态」选项顺序) */
const FEEDBACK_STATUS_OPTIONS = [
  FEEDBACK_STATUS.PENDING, FEEDBACK_STATUS.ANALYZING,
  FEEDBACK_STATUS.FIXING, FEEDBACK_STATUS.FIXED, FEEDBACK_STATUS.FAILED,
];
/* §1.4 历史/别名 → 内部终态 归一表: 旧的两个终态值 '已解决'(脚本写) 与 '已处理'(组长写) 统一为 '已修复' */
const LEGACY_STATUS_MAP = { '已解决': FEEDBACK_STATUS.FIXED, '已处理': FEEDBACK_STATUS.FIXED };
/* §1.3 B0: AI 承载字段(与 F0-b 同批建表); 回写前须校验存在 */
const FEEDBACK_AI_FIELDS = [ 'AI定位报告', '修复PR链接', '门禁结果', '尝试次数' ];

/* V10.16.7 反馈修复: Bitable 单选字段在不同API版本/客户端可能返回数组
 * (如 状态:["待处理"]),统一展平为字符串,两端(安卓直连/网页镜像)通吃 */
function _flat(v){ return Array.isArray(v) ? v.join('') : v; }

/* F0-b 状态归一(§1.2): 历史/别名 → 内部 5 态。
 * 与旧实现的区别: **不再**把 '分析中' 降级为 '待处理'(分析中是一个真实、用户可见的态)。 */
function _normStatus(s){
  s = _flat(s);
  if (LEGACY_STATUS_MAP[s]) return LEGACY_STATUS_MAP[s];   /* 已解决/已处理 → 已修复 */
  if (FEEDBACK_STATUS_OPTIONS.indexOf(s) >= 0) return s;   /* 已是内部 5 态(含 分析中/修复中/修复失败) */
  return s || FEEDBACK_STATUS.PENDING;                     /* 空/未知 → 待处理(兜底) */
}

/* F0-b 内部态 → 用户可见 3 桶(§1.2): 返回 {label,color}。
 *   待处理(含 分析中) / 修复中 / 已处理(含 已修复)
 *   '修复失败' 字样**仅组长可见**; 组员折入 '已处理' 桶(避免组员追问且无自助能力)。 */
function _uiBucket(status, isLeader){
  const st = _normStatus(status);
  if (st === FEEDBACK_STATUS.FIXED)  return { label: '已处理', color: 'status-done' };
  if (st === FEEDBACK_STATUS.FIXING) return { label: '修复中', color: 'bg-blue-50 text-blue-600' };
  if (st === FEEDBACK_STATUS.FAILED) {
    return isLeader
      ? { label: '修复失败', color: 'bg-red-50 text-red-600' }
      : { label: '已处理', color: 'status-done' };
  }
  return { label: '待处理', color: 'bg-amber-50 text-amber-600' }; /* 待处理 + 分析中 */
}

/* §1.3 回写前字段存在性校验(纯函数): 目标字段缺失即**点名**。
 * 动机: 防"写到不存在的字段被静默丢弃"(F5 失败降级最需可观测的点)。 */
function checkFeedbackFields(actualFieldNames, required){
  const actual = Array.isArray(actualFieldNames) ? actualFieldNames : [];
  const need = Array.isArray(required) ? required : [];
  const missing = need.filter(function(n){ return actual.indexOf(n) < 0; });
  return { ok: missing.length === 0, missing: missing };
}
/* §1.3 断言版: 缺字段即**抛错**(带 .code), 绝不静默写入不存在的字段。
 * 由 F1/F2/F3/F5 的回写路径调用(本批只提供机制, 不接入运行期写入)。 */
function assertFeedbackFields(actualFieldNames, required){
  const r = checkFeedbackFields(actualFieldNames, required);
  if (!r.ok) {
    const e = new Error('反馈表缺少字段: ' + r.missing.map(function(m){ return '`' + m + '`'; }).join('、') +
      ' —— 请先在多维表格补齐上述字段后再回写(避免写入不存在的字段被静默丢弃)');
    e.code = 'FEEDBACK_FIELD_MISSING';
    throw e;
  }
  return true;
}

/** 初始化反馈页面 */
window.initFeedbackPage = function() {
  renderFeedbackForm();
  // 加载本地缓存的反馈
  loadLocalFeedback();
  // 尝试同步待上传的
  syncPendingFeedback().catch(()=>{});
};

/** 渲染反馈表单 */
function renderFeedbackForm() {
  /* V10.33.2 反馈7: 分组渲染 —— 每组一个小标题, 项内只显示细分项,
   * 点选后写回完整值「板块 / 细分项」(飞书侧可聚合、可细分)。 */
  const catOptions = CATEGORY_GROUPS.map(g =>
    `<div class="px-4 pt-3 pb-1 text-[11px] font-bold text-gray-400 bg-gray-50">${g.group}</div>` +
    g.items.map(it => {
      const full = g.group + ' / ' + it;
      return `<div class="bs-item" onclick="selectFeedbackCategory('${full}')"><span class="text-sm text-gray-800">${it}</span></div>`;
    }).join('')
  ).join('');
  const html = `
    <div class="sticky top-0 z-30 bg-white shadow-sm">
      <div class="pt-12 px-4 pb-3 flex items-center gap-3">
        <button onclick="showScreen('screen-my')" class="w-8 h-8 flex items-center justify-center">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-5 h-5"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <h2 class="text-base font-bold">问题反馈</h2>
      </div>
    </div>
    <div class="flex-1 scroll-y px-4 pb-24 pt-4 space-y-4">
      <!-- 类型切换 -->
      <div class="flex gap-2 bg-gray-100 rounded-xl p-1">
        <button id="fb-tab-form" class="flex-1 py-2 rounded-lg text-sm font-medium bg-white text-blue-600 shadow-sm" onclick="switchFeedbackTab('form')">提交反馈</button>
        <button id="fb-tab-list" class="flex-1 py-2 rounded-lg text-sm font-medium text-gray-500" onclick="switchFeedbackTab('list')">我的反馈</button>
      </div>

      <!-- 表单视图 -->
      <div id="fb-form-view" class="space-y-4">
        <!-- 问题板块 -->
        <div class="bg-white rounded-2xl p-4 shadow-sm">
          <label class="text-sm font-bold text-gray-700 mb-2 block">问题板块 <span class="text-red-500">*</span></label>
          <div id="fb-category-btn" class="w-full px-4 py-3 bg-gray-50 rounded-xl border border-gray-200 text-sm text-gray-400 flex items-center justify-between cursor-pointer" onclick="openFeedbackCategoryPicker()">
            <span id="fb-category-text">请选择问题所属板块</span>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4 text-gray-400"><path d="M6 9l6 6 6-6"/></svg>
          </div>
        </div>

        <!-- 问题描述 -->
        <div class="bg-white rounded-2xl p-4 shadow-sm">
          <label class="text-sm font-bold text-gray-700 mb-2 block">问题描述 <span class="text-red-500">*</span></label>
          <textarea id="fb-description" class="key-textarea" rows="5" placeholder="请详细描述遇到的问题，包括：操作步骤、现象、期望结果..." maxlength="500" oninput="updateDescCounter()"></textarea>
          <div class="text-right text-xs text-gray-400 mt-1"><span id="fb-desc-count">0</span>/500</div>
        </div>

        <!-- 截图 -->
        <div class="bg-white rounded-2xl p-4 shadow-sm">
          <label class="text-sm font-bold text-gray-700 mb-3 block">问题截图 <span class="text-gray-400 text-xs font-normal">(最多3张)</span></label>
          <div class="grid grid-cols-4 gap-2" id="fb-screenshot-grid">
            <div class="aspect-square bg-gray-50 rounded-xl border-2 border-dashed border-gray-200 flex items-center justify-center cursor-pointer" onclick="triggerFeedbackScreenshot()">
              <svg viewBox="0 0 24 24" fill="none" stroke="#9ca3af" stroke-width="2" class="w-6 h-6"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>
            </div>
          </div>
          <input type="file" id="fb-screenshot-input" accept="image/*" multiple class="hidden" onchange="handleFeedbackScreenshots(this)">
        </div>

        <!-- V10.35.20 需求6: 现场诊断自动采集(让用户看见 AI 到底拿到了什么) -->
        <div class="bg-white rounded-2xl p-4 shadow-sm">
          <div class="flex items-center justify-between">
            <label class="text-sm font-bold text-gray-700">现场诊断 <span class="text-gray-400 text-xs font-normal">(自动附带, 无需填写)</span></label>
            <button id="fb-diag-toggle" onclick="toggleFeedbackDiag()" class="text-xs text-blue-600 px-2 py-1">查看</button>
          </div>
          <div id="fb-diag-hint" class="mt-2 text-xs text-gray-500 leading-relaxed">提交时会自动采集：当前页面 · 版本/角色 · 媒体台账分布 · 删除队列状态 · 回收站数量 · 最近错误。AI 依据这些证据定位，不用你复述环境。</div>
          <pre id="fb-diag-full" class="hidden mt-2 text-[11px] text-gray-600 bg-gray-50 rounded-lg p-2 max-h-48 overflow-auto whitespace-pre-wrap"></pre>
          <!-- V10.35.24 需求6: 不让用户在 40 个板块里猜 —— 用当前现场证据给建议, 点一下就能采用 -->
          <div id="fb-ai-suggest" class="hidden mt-3 rounded-xl bg-blue-50 p-3">
            <div class="text-xs font-bold text-blue-700">AI 参考建议 <span class="font-normal text-blue-500">(可忽略, 以你的判断为准)</span></div>
            <div id="fb-ai-cat" class="mt-1 text-sm text-gray-800"></div>
            <div id="fb-ai-why" class="mt-0.5 text-[11px] text-gray-500 leading-relaxed"></div>
            <div class="mt-2 flex gap-2">
              <button onclick="applyFeedbackSuggestion('cat')" class="px-3 py-1.5 bg-blue-600 text-white rounded-lg text-xs">采用这个板块</button>
              <button onclick="applyFeedbackSuggestion('steps')" class="px-3 py-1.5 bg-white border border-blue-300 text-blue-700 rounded-lg text-xs">填入复现步骤</button>
              <button onclick="copyFeedbackPackage()" class="px-3 py-1.5 bg-white border border-gray-300 text-gray-600 rounded-lg text-xs">复制诊断包</button>
            </div>
          </div>
        </div>

        <!-- 联系方式 -->
        <div class="bg-white rounded-2xl p-4 shadow-sm">
          <label class="text-sm font-bold text-gray-700 mb-2 block">联系方式 <span class="text-gray-400 text-xs font-normal">(选填，方便回复)</span></label>
          <input id="fb-contact" type="text" placeholder="QQ / 手机号 / 其他联系方式" class="w-full px-4 py-3 bg-gray-50 rounded-xl border border-gray-200 focus:border-blue-500 focus:bg-white outline-none text-sm">
        </div>

        <!-- 提交按钮 -->
        <button id="fb-submit-btn" onclick="submitFeedback()" class="w-full py-3.5 bg-gradient-to-r from-blue-600 to-blue-500 text-white rounded-xl font-medium text-sm shadow-lg shadow-blue-500/30 active:scale-[0.98] transition-transform">提交反馈</button>
      </div>

      <!-- 列表视图 -->
      <div id="fb-list-view" class="space-y-3 hidden">
        <div class="flex gap-2 scroll-x pb-1">
          <button class="fb-filter-btn px-3 py-1.5 rounded-full text-xs bg-blue-500 text-white whitespace-nowrap" data-filter="all" onclick="filterFeedback('all')">全部</button>
          <button class="fb-filter-btn px-3 py-1.5 rounded-full text-xs bg-gray-100 text-gray-600 whitespace-nowrap" data-filter="待处理" onclick="filterFeedback('待处理')">待处理</button>
          <button class="fb-filter-btn px-3 py-1.5 rounded-full text-xs bg-gray-100 text-gray-600 whitespace-nowrap" data-filter="修复中" onclick="filterFeedback('修复中')">修复中</button>
          <button class="fb-filter-btn px-3 py-1.5 rounded-full text-xs bg-gray-100 text-gray-600 whitespace-nowrap" data-filter="已处理" onclick="filterFeedback('已处理')">已处理</button>
        </div>
        <div id="fb-list-container" class="space-y-3">
          <div class="text-center text-gray-400 text-sm py-8">暂无反馈记录</div>
        </div>
      </div>
    </div>

    <!-- 板块选择弹层 -->
    <div class="modal-overlay" id="modal-fb-category" onclick="closeModal('modal-fb-category')">
      <div class="modal-sheet" onclick="event.stopPropagation()">
        <div class="px-4 py-3 border-b border-gray-100 text-center text-sm font-bold text-gray-700">选择问题板块</div>
        <div style="max-height:62vh;overflow-y:auto;-webkit-overflow-scrolling:touch;">${catOptions}</div>
      </div>
    </div>

    <!-- 反馈详情弹层 -->
    <div class="modal-overlay" id="modal-fb-detail" onclick="closeModal('modal-fb-detail')">
      <div class="modal-sheet" onclick="event.stopPropagation()" style="max-height:85vh;">
        <div class="px-4 py-3 border-b border-gray-100 flex items-center justify-between">
          <span class="text-sm font-bold text-gray-700">反馈详情</span>
          <button onclick="closeModal('modal-fb-detail')" class="text-gray-400">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-5 h-5"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </button>
        </div>
        <div id="fb-detail-content" class="p-4 space-y-4"></div>
      </div>
    </div>
  `;
  document.getElementById('screen-feedback').innerHTML = html;
  /* V10.35.24: 渲染完再懒刷新建议(采集会读队列/台账, 不能放进模板字符串) */
  try{ refreshFeedbackSuggestion(); }catch(e){}
}

/* ---------------- V10.35.24 需求6: 建议条交互 ---------------- */
window.refreshFeedbackSuggestion = function(){
  const box = document.getElementById('fb-ai-suggest');
  if(!box) return;
  let sug = null;
  try{ sug = (window.TCGFeedbackDiag && TCGFeedbackDiag.suggest) ? TCGFeedbackDiag.suggest() : null; }catch(e){ sug = null; }
  const catEl = document.getElementById('fb-ai-cat');
  const whyEl = document.getElementById('fb-ai-why');
  if(!sug || !sug.category){
    /* 没有把握就不猜: 隐藏建议条, 而不是给一个错板块把 AI 归类带偏 */
    box.classList.add('hidden');
    if(catEl) catEl.textContent = '';
    if(whyEl) whyEl.textContent = '';
    window.__fbSuggestion = null;
    return;
  }
  box.classList.remove('hidden');
  if(catEl) catEl.textContent = sug.category;
  if(whyEl) whyEl.textContent = '依据: ' + sug.why;
  window.__fbSuggestion = sug;
};

window.applyFeedbackSuggestion = function(kind){
  const sug = window.__fbSuggestion;
  if(!sug) return;
  if(kind === 'cat'){
    if(!sug.category) return;
    if(typeof selectFeedbackCategory === 'function') selectFeedbackCategory(sug.category);
    try{ toast('已采用建议板块，可随时改动'); }catch(e){}
    return;
  }
  if(kind === 'steps'){
    const ta = document.getElementById('fb-description');
    if(!ta) return;
    /* 只在描述为空时填入: 用户已经自己写过的内容绝不覆盖 */
    if(String(ta.value || '').trim()){
      try{ toast('描述已填写，未覆盖；可手动参考诊断里的步骤'); }catch(e){}
      return;
    }
    const steps = Array.isArray(sug.steps) ? sug.steps : [];
    ta.value = steps.map(function(x, i){ return (i + 1) + '. ' + x; }).join('\n');
    /* updateDescCounter 定义在 window 上, 不是函数声明 —— 直接判 window 上的引用, 避免 ReferenceError */
    if(typeof window.updateDescCounter === 'function') window.updateDescCounter();
    try{ toast('已填入复现步骤，可直接编辑'); }catch(e){}
  }
};

window.copyFeedbackPackage = function(){
  const sug = window.__fbSuggestion || {};
  let diag = '';
  try{ diag = (window.TCGFeedbackDiag && TCGFeedbackDiag.collect) ? TCGFeedbackDiag.collect() : ''; }catch(e){ diag = ''; }
  let text = '';
  try{
    text = (window.TCGFeedbackDiag && TCGFeedbackDiag.buildPackage)
      ? TCGFeedbackDiag.buildPackage({ category: sug.category, why: sug.why, steps: sug.steps, diag: diag })
      : diag;
  }catch(e){ text = diag; }
  const done = function(){ try{ toast('诊断包已复制，可直接粘贴给组长/飞书'); }catch(e){} };
  try{
    if(navigator.clipboard && navigator.clipboard.writeText){ navigator.clipboard.writeText(text).then(done, done); return; }
  }catch(e){}
  try{
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta); done();
  }catch(e){ try{ toast('复制失败，请展开「现场诊断」手动复制'); }catch(_){} }
};

window.updateDescCounter = function() {
  const v = document.getElementById('fb-description').value.length;
  document.getElementById('fb-desc-count').textContent = v;
};

window.openFeedbackCategoryPicker = function() {
  openModal('modal-fb-category');
};

window.selectFeedbackCategory = function(cat) {
  document.getElementById('fb-category-text').textContent = cat;
  document.getElementById('fb-category-text').classList.remove('text-gray-400');
  document.getElementById('fb-category-text').classList.add('text-gray-800');
  closeModal('modal-fb-category');
};

window.switchFeedbackTab = function(tab) {
  const formBtn = document.getElementById('fb-tab-form');
  const listBtn = document.getElementById('fb-tab-list');
  const formView = document.getElementById('fb-form-view');
  const listView = document.getElementById('fb-list-view');
  if (tab === 'form') {
    formBtn.className = 'flex-1 py-2 rounded-lg text-sm font-medium bg-white text-blue-600 shadow-sm';
    listBtn.className = 'flex-1 py-2 rounded-lg text-sm font-medium text-gray-500';
    formView.classList.remove('hidden');
    listView.classList.add('hidden');
  } else {
    listBtn.className = 'flex-1 py-2 rounded-lg text-sm font-medium bg-white text-blue-600 shadow-sm';
    formBtn.className = 'flex-1 py-2 rounded-lg text-sm font-medium text-gray-500';
    listView.classList.remove('hidden');
    formView.classList.add('hidden');
    loadAndRenderFeedbackList();
  }
};

window.triggerFeedbackScreenshot = function() {
  if (_draftScreenshots.length >= 3) { showToast('最多上传3张截图'); return; }
  document.getElementById('fb-screenshot-input').click();
};

window.handleFeedbackScreenshots = function(input) {
  const files = input.files;
  const remaining = 3 - _draftScreenshots.length;
  const toAdd = Math.min(files.length, remaining);
  let processed = 0;
  for (let i = 0; i < toAdd; i++) {
    const file = files[i];
    const reader = new FileReader();
    reader.onload = function(e) {
      // 压缩图片
      const img = new Image();
      img.onload = function() {
        const canvas = document.createElement('canvas');
        const maxW = 1280, maxH = 1280;
        let w = img.width, h = img.height;
        if (w > maxW) { h = h * maxW / w; w = maxW; }
        if (h > maxH) { w = w * maxH / h; h = maxH; }
        canvas.width = w; canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        canvas.toBlob(function(blob) {
          const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
          _draftScreenshots.push({ blob, dataUrl, name: 'screenshot_' + Date.now() + '_' + processed + '.jpg' });
          processed++;
          if (processed === toAdd) {
            renderScreenshotGrid();
            input.value = '';
          }
        }, 'image/jpeg', 0.8);
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  }
};

function renderScreenshotGrid() {
  const grid = document.getElementById('fb-screenshot-grid');
  let html = '';
  _draftScreenshots.forEach((s, i) => {
    html += `<div class="aspect-square relative rounded-xl overflow-hidden">
      <img loading="lazy" decoding="async" src="${s.dataUrl}" class="w-full h-full object-cover" alt="反馈截图">
      <button onclick="removeFeedbackScreenshot(${i})" class="absolute top-1 right-1 w-5 h-5 bg-black/60 rounded-full flex items-center justify-center">
        <svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" class="w-3 h-3"><path d="M18 6L6 18M6 6l12 12"/></svg>
      </button>
    </div>`;
  });
  if (_draftScreenshots.length < 3) {
    html += `<div class="aspect-square bg-gray-50 rounded-xl border-2 border-dashed border-gray-200 flex items-center justify-center cursor-pointer" onclick="triggerFeedbackScreenshot()">
      <svg viewBox="0 0 24 24" fill="none" stroke="#9ca3af" stroke-width="2" class="w-6 h-6"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>
    </div>`;
  }
  grid.innerHTML = html;
}

window.removeFeedbackScreenshot = function(idx) {
  _draftScreenshots.splice(idx, 1);
  renderScreenshotGrid();
};

/** 提交反馈 */
window.submitFeedback = async function() {
  const category = document.getElementById('fb-category-text').textContent;
  const description = document.getElementById('fb-description').value.trim();
  const contact = document.getElementById('fb-contact').value.trim();

  if (!category || category === '请选择问题所属板块') { showToast('请选择问题板块'); return; }
  if (description.length < 5) { showToast('问题描述至少5个字'); return; }

  const btn = document.getElementById('fb-submit-btn');
  btn.disabled = true;
  btn.textContent = '提交中...';

  /* V10.31.1 需求13.3: 反馈提交属数据变动, 统一进度弹窗 + 成败通知 */
  const P = window.TCGProgress || null;
  /* V10.32.2: 反馈截图上传走网络, 大图多图时放宽看门狗 */
  if (P) P.open({ title: '提交反馈', subtitle: category, timeoutMs: 300000, stages: ['上传截图', '本地入库', '写入云端'] });

  try{
    if (P) { P.stage('上传截图', 'active'); P.set(10, '正在准备反馈内容…'); }
    const user = state && state.currentUser;
    const deviceInfo = getDeviceInfoStr();
    const id = 'fb_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);

    // 收集截图file_tokens
    let screenshotTokens = [];
    if (_draftScreenshots.length > 0 && window.FeedbackBase && window.FeedbackBase.isAvailable()) {
      try {
        if (P) P.set(20, '正在上传 ' + _draftScreenshots.length + ' 张截图…');
        for (const s of _draftScreenshots) {
          const result = await window.FeedbackBase.uploadScreenshot(s.blob, s.name);
          screenshotTokens.push(result);
        }
      } catch (e) {
        console.warn('截图上传失败,先存本地:', e);
      }
    }
    if (P) { P.stage('上传截图', 'done'); P.stage('本地入库', 'active'); P.set(45, '正在写入本地记录…'); }

    /* V10.35.20 需求6: 提交前采集一次诊断上下文 —— 只读, 失败不影响提交 */
    let diagText = '';
    try { diagText = collectFeedbackDiagnostics(); } catch(e){ diagText = ''; }

    const feedback = {
      id,
      category,
      diagnostics: diagText,
      description,
      screenshotTokens,
      contact,
      reporterName: user ? user.name : '匿名',
      reporterPhone: user ? user.phone : '',
      reporterRole: user ? (user.role || 'user') : 'user',
      platform: (window.cordova && window.cordova.platformId) ? 'Android' : '网页',
      appVersion: APP_VERSION || 'unknown',
      deviceInfo,
      status: '待处理',
      createdAt: new Date().toISOString(),
      synced: false,
    };

    // 保存本地
    saveFeedbackLocal(feedback);
    if (P) { P.stage('本地入库', 'done'); P.stage('写入云端', 'active'); P.set(60, '正在写入飞书云端…'); }

    // 尝试上传到多维表格
    if (window.FeedbackBase && window.FeedbackBase.isAvailable()) {
      try {        // 构建Bitable字段对象
        const fields = {
          '反馈ID': id,
          '问题板块': category,
          '问题描述': description,
          '提交人': user ? user.name : '匿名',
          '角色': user ? (user.role === 'admin' ? '组长' : '组员') : '用户',
          '平台': (window.cordova && window.cordova.platformId) ? 'Android' : '网页',
          'APP版本': 'V' + (APP_VERSION || 'unknown'),
          '设备信息': deviceInfo,
          '联系方式': contact || '',
          '状态': '待处理',
        };
        /* V10.35.20 需求6: 把诊断上下文拼进问题描述尾部(固定块标记, 云端 AI 据此分层)。
         * 不新增飞书字段: 表结构缺列时飞书会静默丢弃, 拼进描述才是稳定通道。*/
        const _descWithDiag = diagText
          ? (description + '\n\n[诊断上下文]\n' + diagText)
          : description;
        // 截图附件: 写入问题描述末尾
        if (screenshotTokens.length > 0) {
          fields['问题描述'] = _descWithDiag + '\n\n[截图' + screenshotTokens.length + '张,已上传云盘]';
        } else {
          fields['问题描述'] = _descWithDiag;
        }
        /* V10.33.2 反馈7: 板块值变细后, 若飞书「问题板块」是单选且选项集没同步扩展,
         * 写入会整条被拒 → 反馈丢失。这里做一次降级重提: 板块记「其他问题」,
         * 原板块并进问题描述(内容不丢, 组长仍能按原文判断)。 */
        let rec = null;
        try {
          rec = await window.FeedbackBase.addFeedbackRecord(fields);
        } catch (eCat) {
          console.warn('[反馈] 板块选项不被云端接受, 降级为其他问题重试:', eCat && eCat.message);
          fields['问题描述'] = '【板块】' + category + '\n' + fields['问题描述'];
          fields['问题板块'] = '其他问题';
          rec = await window.FeedbackBase.addFeedbackRecord(fields);
        }
        // V10.15.11: 保存云端record_id,供组长后续审核状态
        updateFeedbackLocal(id, { synced: true, screenshotTokens, recordId: (rec && rec.record_id) || '' });
        feedback.synced = true;
        showToast('反馈提交成功，飞书端AI分析中...');
        if (P) { P.stage('写入云端', 'done'); P.success('提交成功', '反馈已提交，飞书端AI分析中'); }
        resetFeedbackForm();
      } catch (e) {
        console.warn('写入飞书失败,本地缓存待同步:', e);
        // V10.15.11: 网页镜像端无上行通道,给出准确引导(而非"网络恢复后自动同步"的误导)
        showToast(window.__TCG_WEB_MIRROR__
          ? '已保存在本浏览器；网页版暂无法上报云端，请通过安卓APP提交以便组长审核'
          : '云端提交失败，反馈已存本机待同步，请检查网络或稍后重进本页自动重试');
        if (P) P.fail('云端提交失败，反馈已存本机待同步', e);
        resetFeedbackForm();
      }
    } else {
      // V10.16.7 反馈修复: 未配置飞书凭据时给出准确提示——原"网络恢复后自动同步"
      // 是误导(实为配置缺失非网络问题),组员误以为已提交,组长端永远看不到
      showToast(window.__TCG_WEB_MIRROR__
        ? '已保存在本浏览器；网页版暂无法上报云端，请通过安卓APP提交以便组长审核'
        : '未连接飞书云端，反馈已存本机；请更新至官方安装包或联系组长配置后再提交');
      if (P) P.fail('未连接飞书云端，反馈已存本机');
      resetFeedbackForm();
    }
  } catch (e) {
    console.error('提交反馈失败:', e);
    showToast('提交失败，请重试');
    if (P) P.fail('提交失败，请重试', e);
  } finally {
    btn.disabled = false;
    btn.textContent = '提交反馈';
  }
};

function resetFeedbackForm() {
  document.getElementById('fb-category-text').textContent = '请选择问题所属板块';
  document.getElementById('fb-category-text').classList.add('text-gray-400');
  document.getElementById('fb-category-text').classList.remove('text-gray-800');
  document.getElementById('fb-description').value = '';
  document.getElementById('fb-desc-count').textContent = '0';
  document.getElementById('fb-contact').value = '';
  _draftScreenshots = [];
  renderScreenshotGrid();
}

function getDeviceInfoStr() {
  const parts = [];
  const s = document.getElementById('dev-screen');
  if (s && s.textContent) parts.push('屏幕:' + s.textContent);
  const d = document.getElementById('dev-dpr');
  if (d && d.textContent) parts.push('DPR:' + d.textContent);
  const p = document.getElementById('dev-platform');
  if (p && p.textContent) parts.push('平台:' + p.textContent);
  const m = document.getElementById('dev-model');
  if (m && m.textContent) parts.push('型号:' + m.textContent);
  return parts.join(' | ');
}

/* ============================================================
 * V10.35.20 需求6【问题反馈 AI 智能化: 提交侧自动聚合诊断上下文】
 *
 * 旧版反馈只带「板块 + 一段人话 + 设备信息」, 云端 AI 拿不到任何现场证据,
 * 只能按关键词套模板 —— 这就是"AI 分析不够集中成熟"的根因: 不是模型不够强,
 * 是输入太薄。现在提交时自动附带一份「诊断上下文」:
 *   当前页面 / 版本平台角色 / 车辆台数 / 媒体台账分布 / 删除队列真实状态 /
 *   回收站数量 / COS 通道 / 最近错误日志尾部。
 * 云端 process_feedback.js 会把它当证据层, 让 AI 先给证据再给结论。
 *
 * 约束:
 *   1) 只读、不触发网络请求(绝不在提交反馈时再打 COS/飞书接口);
 *   2) 任何模块缺失都跳过, 不因诊断采集失败而阻断反馈提交;
 *   3) 文本硬上限, 避免飞书长文本字段被截断/拒写。
 * ============================================================ */
const DIAG_BUF_MAX = 40;
const DIAG_CONTEXT_MAX = 1800;

/* 错误环形缓冲: 现场崩了什么, 比用户描述有用得多 */
(function installDiagCapture(){
  if (window.__TCG_DIAG_BUF__) return;
  const buf = window.__TCG_DIAG_BUF__ = [];
  function push(level, args){
    try{
      const msg = Array.prototype.slice.call(args || []).map(function(x){
        if (x instanceof Error) return (x.message || String(x));
        if (x && typeof x === 'object'){ try { return JSON.stringify(x).slice(0, 180); } catch(e){ return String(x); } }
        return String(x);
      }).join(' ').replace(/\s+/g, ' ').slice(0, 240);
      if (!msg) return;
      buf.push({ at: Date.now(), level: level, msg: msg });
      while (buf.length > DIAG_BUF_MAX) buf.shift();
    }catch(e){}
  }
  try{
    const _err = console.error.bind(console);
    console.error = function(){ push('error', arguments); try{ _err.apply(console, arguments); }catch(e){} };
    const _warn = console.warn.bind(console);
    console.warn = function(){ push('warn', arguments); try{ _warn.apply(console, arguments); }catch(e){} };
  }catch(e){}
  try{
    window.addEventListener('error', function(e){ push('window', [e && (e.message || (e.error && e.error.message))]); });
    window.addEventListener('unhandledrejection', function(e){
      const r = e && e.reason;
      push('promise', [r && (r.message || String(r))]);
    });
  }catch(e){}
})();

/** 把诊断上下文压成固定格式文本(AI 侧按行解析, 别改键名不加说明) */

/* ===========================================================
 * V10.35.24 需求6: 反馈「AI 智能化集中度 / 成熟度」增强
 *   现场问题不是"诊断字段太少", 而是:
 *     1) 用户仍要自己在 40 个细分板块里猜该选哪个 —— 选错, AI 归类就错;
 *     2) 用户被要求写"操作步骤", 但现场记不住, 于是复现步骤长期为空;
 *     3) 诊断文本只能"看", 没法一段贴进飞书。
 *   这里补三件事(纯函数, 便于单测):
 *     _fbSuggestCategory(ev) 证据 -> 建议板块 + 理由
 *     _fbReproSteps(ev)      证据 -> 复现步骤(可编辑, 不强制)
 *     _fbBuildPackage(...)   合成"一句话可粘贴"的诊断包
 * =========================================================== */

/** 页面 id -> 人话(复现步骤里用, 用户看得懂) */
function _fbScreenLabel(screenId){
  const M = {
    'screen-vehicles': '车型列表',
    'screen-vehicle-detail': '车辆详情页',
    'screen-media-library': '资源库',
    'screen-cos': 'COS 页面',
    'screen-my': '我的',
    'screen-login': '登录页',
    'screen-feedback': '问题反馈'
  };
  return M[String(screenId || '')] || (screenId ? String(screenId) : '未知页面');
}

/** 证据 -> { category, why } ; 拿不准就返回 null(不猜板块, 让用户自己选) */
function _fbSuggestCategory(ev){
  ev = ev || {};
  const qErr = Number(ev.qErr || 0);
  const qPend = Number(ev.qPend || 0);
  /* ⚠️ regRows 未传(undefined) ≠ 台账 0 行: 前者是"没采到", 后者才是异常证据。
   * 旧写法 Number(ev.regRows || 0) 会把空证据当成"台账为空", 于是任何调用都给出建议 —— 等于瞎猜。 */
  const regKnown = (ev.regRows !== undefined && ev.regRows !== null);
  const regRows = regKnown ? Number(ev.regRows || 0) : null;
  const trashN = Number(ev.trashMediaN || 0) + Number(ev.trashVehicleN || 0);
  const cosReady = ev.cosReady !== false;
  const screen = String(ev.screenId || '');
  const reason = String((ev.lastChange && ev.lastChange.reason) || '');

  if(qErr > 0) return { category: '云同步与COS / 云端删除未生效', why: '删除队列有 ' + qErr + ' 项清理失败, 云端可能仍有残留文件' };
  /* 台账 0 行排在回收站之前: 回收站有条目通常是用户自己删的(正常), 台账整体 0 行才是"本地数据不完整"的强异常 */
  if(regKnown && regRows === 0) return { category: '媒体与资源库 / 资源库台账', why: '本地媒体台账 0 行(未加载), 归属与状态只能靠车辆引用推断' };
  if(trashN > 0) return { category: '媒体与资源库 / 媒体删除与回收站', why: '回收站当前有 ' + trashN + ' 项, 问题很可能与删除/恢复路径有关' };
  if(!cosReady) return { category: '云同步与COS / COS页面浏览', why: 'COS 通道未就绪, 云端读写能力本次不可用' };
  if(qPend > 0) return { category: '媒体与资源库 / 媒体删除与回收站', why: '删除队列有 ' + qPend + ' 项待后台清理(正常排队并非故障, 但会让列表看起来不同步)' };
  if(screen === 'screen-media-library') return { category: '媒体与资源库 / 资源库台账',
    why: '问题发生在资源库页面' + (regKnown ? '（当前台账 ' + regRows + ' 行' +
      (qPend ? '，删除队列 ' + qPend + ' 项在排队' : '') + '）' : '') };
  if(screen === 'screen-cos') return { category: '云同步与COS / COS页面浏览', why: '问题发生在 COS 页面' };
  if(screen === 'screen-vehicle-detail') return { category: '车辆数据 / 车型详情页', why: '问题发生在车辆详情页' };
  if(/upload|replace/i.test(reason)) return { category: '媒体与资源库 / 媒体上传或替换', why: '最近一次媒体动作是上传/替换' };
  if(/delete|purge|trash/i.test(reason)) return { category: '媒体与资源库 / 媒体删除与回收站', why: '最近一次媒体动作是删除/彻底删除' };
  return null;
}

/* V10.35.26 需求6: 媒体事件名(registry-written / vehicle-refs-changed)对现场没有意义,
 * 直接塞进"复现步骤"等于让组长交一份自己看不懂的东西。这里做一次人话映射。 */
function _fbReasonLabel(reason){
  const r = String(reason || '');
  if(!r) return '';
  if(/registry-written|registry/i.test(r)) return '读写了媒体登记表';
  if(/vehicle-refs-changed|refs/i.test(r)) return '调整了车型的媒体引用';
  if(/reassign|owner/i.test(r)) return '改了媒体归属车型';
  if(/restore/i.test(r)) return '从回收站恢复过媒体';
  if(/upload|replace|save/i.test(r)) return '上传或替换了媒体文件';
  if(/delete|purge|trash|hard/i.test(r)) return '删除或彻底删除了媒体';
  if(/rename/i.test(r)) return '给媒体文件改过名';
  if(/login|logout/i.test(r)) return '切换过登录账号';
  return '执行了「' + r + '」';
}

/** 证据 -> 复现步骤数组(用户可改; 目的: 别让"复现步骤"这一栏永远空着) */
function _fbReproSteps(ev){
  ev = ev || {};
  const steps = [];
  const screen = _fbScreenLabel(ev.screenId);
  const role = ev.role || '';
  const last = ev.lastChange && ev.lastChange.reason ? ev.lastChange.reason : '';
  const seen = {};
  const addStep = function(t){
    const k = String(t || '').trim();
    if(!k || seen[k]) return;
    seen[k] = 1;
    steps.push(k);
  };
  addStep('以' + (role || '当前账号') + '身份登录后进入「' + screen + '」');
  addStep(_fbReasonLabel(last));
  if(Array.isArray(ev.trace) && ev.trace.length){
    /* 去重 + 只留最近两次: 旧版同一事件重复三遍("此前还执行过: registry-written"x3),
     * 现场看着像机器日志, 也说不清到底做了什么。 */
    ev.trace.slice(-3).forEach(function(t){ if(t && t.reason) addStep(_fbReasonLabel(t.reason)); });
  }
  const qErr = Number(ev.qErr || 0);
  const qPend = Number(ev.qPend || 0);
  if(qErr) steps.push('观察云端: 删除队列仍有 ' + qErr + ' 项失败, 云端对应文件可能还在');
  else if(qPend) steps.push('观察云端: 删除队列还有 ' + qPend + ' 项在排队, 稍后才消失');
  const trashN = Number(ev.trashMediaN || 0) + Number(ev.trashVehicleN || 0);
  if(trashN) steps.push('检查「我的 → 回收站」: 当前 ' + trashN + ' 项');
  steps.push('对比三端(车辆详情 / 资源库 / COS)是否一致, 记录不一致的那一端');
  return steps;
}

/** 合成一段可直接贴进飞书的诊断包 */
function _fbBuildPackage(pack){
  pack = pack || {};
  const L = [];
  L.push('【建议板块】' + (pack.category || '未给出建议'));
  if(pack.why) L.push('【判断依据】' + pack.why);
  if(Array.isArray(pack.steps) && pack.steps.length){
    L.push('【复现步骤】');
    pack.steps.forEach(function(s, i){ L.push(' ' + (i + 1) + '. ' + s); });
  }
  if(pack.diag) L.push('【现场诊断】\n' + pack.diag);
  return L.join('\n');
}

function collectFeedbackDiagnostics(){
  const lines = [];
  const put = function(k, v){
    if (v === undefined || v === null || String(v) === '' || String(v) === 'NaN') return;
    lines.push(k + ': ' + String(v));
  };
  const safe = function(fn, dft){
    try { const r = fn(); return (r === undefined || r === null) ? dft : r; } catch(e){ return dft; }
  };

  /* ⓪ V10.35.22 需求6: 证据一次性采集 + 结论前置。
   * 旧版各行分别现采, 同一份队列/台账被读多次, 略有时间差就会自相矛盾;
   * 而且 AI 要读完 20 行才拼出结论 —— "不够集中"。现在先算结论放在第一行,
   * 下面各行只作证据核对。 */
  const _qAll = safe(function(){ return (window.MediaLibrary && MediaLibrary.deleteQueueItems) ? MediaLibrary.deleteQueueItems() : []; }, []);
  const qAll = Array.isArray(_qAll) ? _qAll : [];
  const qPend = qAll.filter(function(it){ return it && it.status !== 'done'; });
  const qErr = qPend.filter(function(it){ return it && it.status === 'error'; });
  const rowsRaw = safe(function(){ return (window.MediaLibrary && MediaLibrary.registryRows) ? MediaLibrary.registryRows() : []; }, []);
  const regRows = Array.isArray(rowsRaw) ? rowsRaw
    : (rowsRaw && typeof rowsRaw === 'object' ? Object.keys(rowsRaw).map(function(k){ return rowsRaw[k]; }).filter(Boolean) : []);
  const trashMediaN = safe(function(){ return (window.MediaLibrary && MediaLibrary.trashEntries) ? MediaLibrary.trashEntries().length : 0; }, 0);
  const trashVehicleN = safe(function(){ return (typeof window.vehicleTrashCount === 'function') ? window.vehicleTrashCount() : 0; }, 0);
  {
    const verdict = [];
    if (qErr.length) verdict.push('删除队列有 ' + qErr.length + ' 项清理失败(COS 侧未确认删除, 相关媒体可能在云端残留)');
    if (qPend.length > qErr.length) verdict.push('删除队列有 ' + (qPend.length - qErr.length) + ' 项排队中(正常后台回收, 非故障)');
    if (!regRows.length) verdict.push('本地媒体台账未加载(0 行, 归属只能按车辆引用推断)');
    if (trashMediaN || trashVehicleN) verdict.push('回收站有 ' + (trashMediaN + trashVehicleN) + ' 项(媒体 ' + trashMediaN + ' / 车型 ' + trashVehicleN + ')');
    put('诊断结论', verdict.length ? verdict.join('; ') : '环境各项无异常, 更像功能/交互类问题, 请看下面的页面与最近错误');
  }

  /* ① 现场位置: 用户在哪个页面踩到的 */
  const screenId = safe(function(){
    const act = document.querySelector('.screen.active');
    return act ? act.id : '';
  }, '');
  /* V10.35.24 需求6: 诊断里报"当前页面=问题反馈"对定位毫无用处 ——
   * 真正有价值的是"从哪一页点进来反馈的", 所以显示来源页。 */
  const evScreenId = safe(function(){
    if (screenId === 'screen-feedback' && window.__fbEntryScreen) return window.__fbEntryScreen;
    return screenId;
  }, screenId);
  put('当前页面', screenId
    ? (screenId + (evScreenId && evScreenId !== screenId ? '（来源: ' + evScreenId + '）' : ''))
    : '未知');

  /* ② 环境 */
  let role = '未知';
  try{
    /* V10.35.21 需求6: 登录态在 state.currentUser (见 js/02-auth.js),
     * 旧口径查 State.user / window.currentUser 永远是空 → 诊断里角色写"未知",
     * AI 少了"谁在什么权限下遇到问题"这一条关键证据。这里补齐取值链。 */
    /* V10.35.24: state 是 01-state.js 里的顶层 let, 不挂在 window 上 ——
     * 只查 window.state 在真机/WebView 里永远拿不到, 角色只能写"未知"。
     * 直接引用词法作用域的 state 才是可靠口径(跨 script 可见)。 */
    const u = (typeof state !== 'undefined' && state && state.currentUser) ||
              (window.State && State.currentUser) || (window.state && window.state.currentUser) ||
              (window.State && State.user) || window.currentUser || null;
    if (u && u.role) role = (u.role === 'admin' ? '组长' : '组员');
  }catch(e){}
  put('版本/平台/角色', 'V' + (APP_VERSION || 'unknown') + ' / ' +
    ((window.cordova && window.cordova.platformId) ? 'Android' : '网页') + ' / ' + role);

    /* V10.35.24 需求6: 同一份证据直接产出建议板块与复现步骤 ——
     * 用户不用在 40 个板块里猜, 也不用凭空回忆操作顺序。 */
    var _sugEv = {
      qErr: qErr.length, qPend: qPend.length, regRows: regRows.length,
      trashMediaN: trashMediaN, trashVehicleN: trashVehicleN,
      cosReady: !!window.TCG_COS, screenId: evScreenId, role: role,
      lastChange: safe(function(){ return window.TCG_LAST_MEDIA_CHANGE || null; }, null),
      trace: safe(function(){ return window.TCG_MEDIA_TRACE || []; }, [])
    };
    var _sug = safe(function(){ return _fbSuggestCategory(_sugEv); }, null);
    if (_sug) put('建议板块', _sug.category + '（依据: ' + _sug.why + '）');
    var _steps = safe(function(){ return _fbReproSteps(_sugEv); }, []);
    if (_steps && _steps.length){
      lines.push('复现步骤(可编辑):');
      _steps.forEach(function(x, i){ lines.push(' ' + (i + 1) + '. ' + x); });
    }

  /* ③ 数据规模 */
  put('车辆台数', safe(function(){ return (window.VEHICLES && VEHICLES.length) || 0; }, 0));

  /* ④ 媒体台账分布: 哪一类状态占比异常, 一眼能看出来
   * V10.35.22 需求6 修复: MediaLibrary.registryRows() 返回的是 {key:row} 对象,
   * 旧代码按数组用 rows.length/forEach —— 对象没有 length, 整块被跳过,
   * 结果是 AI 诊断里"媒体台账"这一行永远不出现(证据层缺一整块)。 */
  {
    const cnt = {};
    let tomb = 0;
    regRows.forEach(function(r){
      if (!r) return;
      /* V10.35.22: 登记表墓碑的真实字段是 deletedAt/purgedAt(见 13-media-library
       * _regMarkDeleted/_regPurge), 旧代码只认 deleted/purged —— 登记表里这两个
       * 字段根本不会出现, 导致"墓碑"恒为 0、已删行还被算成有效行。此处两套字段
       * 都认, 保证 AI 证据层的台账口径与媒体库 _regDead() 一致。 */
      if (r.deletedAt || r.purgedAt || r.deleted || r.purged) { tomb++; return; }
      const st = r.status || 'ok';
      cnt[st] = (cnt[st] || 0) + 1;
    });
    const dist = Object.keys(cnt).map(function(k){ return k + '=' + cnt[k]; }).join(', ');
    /* 0 行本身是证据: 台账未加载/被清空, 云端合并前媒体归属只能靠车辆 refs 推断 */
    put('媒体台账', regRows.length ? ('有效 ' + (regRows.length - tomb) + ' 行' + (dist ? ' (' + dist + ')' : '') + ' | 墓碑 ' + tomb)
                                   : '未加载(0 行, 本地台账为空)');
  }

  /* ⑤ 删除队列: 需求1 同口径 —— 排队不等于失败, error/滞留才是 */
  {
    let oldest = null;
    /* V10.35.22: 与 _diagDeleteQueueVerdict() 同口径取时间(processedAt||at),
     * 旧代码只认 at, 判重试后的项会退化成 0 被误当成"最老" */
    qPend.forEach(function(it){ const t = (it && (it.processedAt || it.at)) || 0; if (!oldest || t < ((oldest.processedAt || oldest.at) || 0)) oldest = it; });
    let qline = '队列 ' + qAll.length + ' 条 | 待清理 ' + qPend.length + ' | 错误 ' + qErr.length;
    if (oldest){
      qline += ' | 最老: ' + (oldest.path || '?') + ' (' + (oldest.status || 'pending') +
        (oldest.attempts ? ', 重试' + oldest.attempts : '') + ')';
    }
    put('删除队列', qline);
    const firstErr = qErr[0];
    if (firstErr) put('首个队列错误', String((firstErr.result || firstErr.reason || '')).slice(0, 200));
  }

  /* ⑥ 回收站 */
  put('回收站', '媒体 ' + trashMediaN + ' | 车型 ' + trashVehicleN);

  /* ⑦ COS 通道可用性(只看句柄在不在, 不发请求) */
  put('COS 通道', window.TCG_COS ? '已加载' : '未就绪');

  /* ⑧ 最近媒体变更动作: 复现路径的关键线索 */
  const lastChange = safe(function(){ return window.TCG_LAST_MEDIA_CHANGE || null; }, null);
  if (lastChange && lastChange.at){
    put('最近媒体变更', lastChange.reason + ' @ ' +
      new Date(lastChange.at).toLocaleString('zh-CN', { hour12: false }));
  }

  /* ⑨ 错误尾部: 只带近 30 分钟, 避免陈年噪音 */
  const buf = safe(function(){ return window.__TCG_DIAG_BUF__ || []; }, []);
  const recent = buf.filter(function(b){ return b && (Date.now() - (b.at || 0)) < 30 * 60 * 1000; }).slice(-8);
  if (recent.length){
    put('最近错误(' + recent.length + ')', '');
    recent.forEach(function(b){
      const t = new Date(b.at || Date.now());
      const hh = String(t.getHours()).padStart(2, '0');
      const mm = String(t.getMinutes()).padStart(2, '0');
      lines.push(' - ' + hh + ':' + mm + ' [' + b.level + '] ' + b.msg);
    });
  }

  let text = lines.join('\n');
  if (text.length > DIAG_CONTEXT_MAX) text = text.slice(0, DIAG_CONTEXT_MAX) + '\n…(已截断)';
  return text;
}
window.TCGFeedbackDiag = {
  collect: collectFeedbackDiagnostics,
  /* V10.35.24: 表单渲染时用这两项把"建议板块/复现步骤"直接填给用户 */
  suggest: function(){
    var ms = window.MediaLibrary || {};
    var _q = [];
    try{ _q = (ms.deleteQueueItems && ms.deleteQueueItems()) || []; }catch(e){ _q = []; }
    var _rows = [];
    try{ _rows = (ms.registryRows && ms.registryRows()) || []; }catch(e){ _rows = []; }
    var ev = {
      qErr: _q.filter(function(i){ return i && i.status === 'error'; }).length,
      qPend: _q.filter(function(i){ return i && i.status !== 'done'; }).length,
      regRows: Array.isArray(_rows) ? _rows.length : Object.keys(_rows || {}).length,
      trashMediaN: (function(){ try{ return (ms.trashEntries && ms.trashEntries().length) || 0; }catch(e){ return 0; } })(),
      trashVehicleN: (function(){ try{ return (typeof window.vehicleTrashCount === 'function') ? (window.vehicleTrashCount() || 0) : 0; }catch(e){ return 0; } })(),
      cosReady: !!window.TCG_COS,
      screenId: (function(){
        var a = document.querySelector('.screen.active');
        var cur = a ? a.id : '';
        if (cur === 'screen-feedback' && window.__fbEntryScreen) return window.__fbEntryScreen;
        return cur;
      })(),
      role: (function(){
        var u = (typeof state !== 'undefined' && state && state.currentUser) ||
                (window.State && State.currentUser) || (window.state && window.state.currentUser) || null;
        return u && u.role ? (u.role === 'admin' ? '组长' : '组员') : '';
      })(),
      lastChange: window.TCG_LAST_MEDIA_CHANGE || null,
      trace: window.TCG_MEDIA_TRACE || []
    };
    var sug = _fbSuggestCategory(ev) || null;
    return { category: sug ? sug.category : '', why: sug ? sug.why : '', steps: _fbReproSteps(ev) };
  },
  buildPackage: _fbBuildPackage
};

/* V10.35.20 需求6: 反馈表单里「现场诊断」的查看开关。
 * 懒采集: 首次展开才采集, 避免打开表单就做一次全量统计。
 * 只读展示, 用户不改内容 —— 提交时以提交瞬间的采集结果为准。 */
let _fbDiagExpanded = false;
function toggleFeedbackDiag() {
  const box = document.getElementById('fb-diag-full');
  const btn = document.getElementById('fb-diag-toggle');
  if (!box) return;
  _fbDiagExpanded = !_fbDiagExpanded;
  if (_fbDiagExpanded) {
    let txt = '';
    try { txt = collectFeedbackDiagnostics(); } catch (e) { txt = '(采集失败: ' + (e && e.message) + ')'; }
    box.textContent = txt || '(暂无可用诊断信息)';
    box.classList.remove('hidden');
    if (btn) btn.textContent = '收起';
  } else {
    box.classList.add('hidden');
    if (btn) btn.textContent = '查看';
  }
}
/* V10.35.22 需求6 修复: 表单里的按钮是内联 onclick="toggleFeedbackDiag()",
 * 而函数定义在本文件 IIFE 作用域内 —— 不挂 window 时点击直接 ReferenceError,
 * 用户永远看不到"AI 到底拿到了什么", 诊断采集等于白做。 */
window.toggleFeedbackDiag = toggleFeedbackDiag;

/* ---- 本地存储 ---- */

function loadLocalFeedback() {
  try {
    const data = localStorage.getItem('tcg_feedback_list');
    _feedbackList = data ? JSON.parse(data) : [];
  } catch (e) { _feedbackList = []; }
}

function saveFeedbackLocal(feedback) {
  _feedbackList.unshift(feedback);
  localStorage.setItem('tcg_feedback_list', JSON.stringify(_feedbackList));
}

function updateFeedbackLocal(id, updates) {
  const idx = _feedbackList.findIndex(f => f.id === id);
  if (idx >= 0) {
    Object.assign(_feedbackList[idx], updates);
    localStorage.setItem('tcg_feedback_list', JSON.stringify(_feedbackList));
  }
}

/* ---- 同步待上传的反馈 ---- */

async function syncPendingFeedback() {
  const pending = _feedbackList.filter(f => !f.synced);
  if (!pending.length) return;
  // V10.15.11: 网页镜像端无上行通道,跳过重试(每次进页面无效请求)
  if (window.__TCG_WEB_MIRROR__) return;
  if (!window.FeedbackBase || !window.FeedbackBase.isAvailable()) return;

  for (const fb of pending) {
    try {
      const fields = {
        '反馈ID': fb.id,
        '问题板块': fb.category,
        '问题描述': fb.description,
        '提交人': fb.reporterName || '匿名',
        '角色': fb.reporterRole === 'admin' ? '组长' : (fb.reporterRole === 'user' ? '组员' : '用户'),
        '平台': fb.platform || '',
        'APP版本': fb.appVersion || '',
        '设备信息': fb.deviceInfo || '',
        '联系方式': fb.contact || '',
        '状态': '待处理',
      };
      if (fb.screenshotTokens && fb.screenshotTokens.length > 0) {
        fields['问题描述'] = fb.description + '\n\n[截图' + fb.screenshotTokens.length + '张,已上传云盘]';
      }
      /* V10.35.20 需求6: 本地缓存重提时同样带上提交当时的诊断上下文(不是重提时的新现场) */
      if (fb.diagnostics) {
        fields['问题描述'] = (fields['问题描述'] || fb.description) + '\n\n[诊断上下文]\n' + fb.diagnostics;
      }
      const rec = await window.FeedbackBase.addFeedbackRecord(fields);
      // V10.15.11: 补存record_id,组长拉取后可直接审核该记录
      updateFeedbackLocal(fb.id, { synced: true, recordId: (rec && rec.record_id) || '' });
    } catch (e) {
      console.warn('同步反馈失败:', fb.id, e);
    }
  }
}
window.syncPendingFeedback = syncPendingFeedback;

/* ---- 反馈列表 ---- */

async function loadAndRenderFeedbackList() {
  // 先显示本地的
  renderFeedbackList();
  // 尝试从云端拉取最新状态
  if (window.FeedbackBase && window.FeedbackBase.isAvailable()) {
    try {
      const items = await window.FeedbackBase.listFeedbackRecords({ pageSize: 50 });
      // 合并云端状态到本地(按反馈ID匹配)
      const user = state && state.currentUser;
      // V10.16.7: 组长判定双保险(state.currentUser.role + 全局isLeader()),
      // 防时序异常下组长被误判为组员导致云端反馈被静默丢弃
      const leaderByState = !!(user && user.role === 'admin');
      const leaderByFn = (typeof window.isLeader === 'function') ? !!window.isLeader() : false;
      const isLeader = leaderByState || leaderByFn;
      const cloudItems = items || [];
      cloudItems.forEach(item => {
        const f = item.fields;
        const fbId = _flat(f['反馈ID']);
        if (!fbId) return;
        const reporterName = _flat(f['提交人']);
        const local = _feedbackList.find(x => x.id === fbId);
        if (local) {
          local.status = _normStatus(f['状态'] || local.status);
          local.analysisSummary = _flat(f['AI分析摘要']) || local.analysisSummary;
          local.techDocUrl = _flat(f['技术文档链接']) || local.techDocUrl;
          /* V10.33.0 需求2: 云端 AI 方案 / 组长审批 / 发版结果 */
          local.aiSolution = _flat(f['AI修复方案']) || local.aiSolution || '';
          local.aiReport = _flat(f['AI定位报告']) || local.aiReport || '';
          local.approval = _flat(f['审批决定']) || local.approval || '';
          local.approver = _flat(f['审批人']) || local.approver || '';
          local.fixPr = _flat(f['修复PR链接']) || local.fixPr || '';
          local.gateResult = _flat(f['门禁结果']) || local.gateResult || '';
          local.releaseTag = _flat(f['发版Tag']) || local.releaseTag || '';
          // V10.15.11: 记录云端record_id,支撑组长审核状态更新
          if (item.record_id) local.recordId = item.record_id;
        } else if (isLeader) {
          // 组长能看到所有反馈
          _feedbackList.push({
            id: fbId,
            recordId: item.record_id || '',
            category: _flat(f['问题板块']) || '',
            description: _flat(f['问题描述']) || '',
            reporterName: reporterName,
            reporterRole: _flat(f['角色']) || '',
            platform: _flat(f['平台']) || '',
            appVersion: _flat(f['APP版本']) || '',
            deviceInfo: _flat(f['设备信息']) || '',
            status: _normStatus(f['状态']),
            analysisSummary: _flat(f['AI分析摘要']) || '',
            techDocUrl: _flat(f['技术文档链接']) || '',
            aiSolution: _flat(f['AI修复方案']) || '',
            aiReport: _flat(f['AI定位报告']) || '',
            approval: _flat(f['审批决定']) || '',
            approver: _flat(f['审批人']) || '',
            fixPr: _flat(f['修复PR链接']) || '',
            gateResult: _flat(f['门禁结果']) || '',
            releaseTag: _flat(f['发版Tag']) || '',
            createdAt: f['创建时间'] ? new Date(f['创建时间']).toISOString() : '',
            synced: true,
            _fromCloud: true,
          });
        } else if (user && user.name && reporterName === user.name) {
          // V10.15.11: 组员跨设备同步——云端按提交人姓名拉回自己的反馈,
          // 修复"换设备/重装后我的反馈列表为空"(组内重名概率极低,姓名匹配可接受)
          _feedbackList.push({
            id: fbId,
            recordId: item.record_id || '',
            category: _flat(f['问题板块']) || '',
            description: _flat(f['问题描述']) || '',
            reporterName: reporterName,
            reporterRole: _flat(f['角色']) || '',
            platform: _flat(f['平台']) || '',
            appVersion: _flat(f['APP版本']) || '',
            deviceInfo: _flat(f['设备信息']) || '',
            status: _normStatus(f['状态']),
            analysisSummary: _flat(f['AI分析摘要']) || '',
            techDocUrl: _flat(f['技术文档链接']) || '',
            aiSolution: _flat(f['AI修复方案']) || '',
            aiReport: _flat(f['AI定位报告']) || '',
            approval: _flat(f['审批决定']) || '',
            approver: _flat(f['审批人']) || '',
            fixPr: _flat(f['修复PR链接']) || '',
            gateResult: _flat(f['门禁结果']) || '',
            releaseTag: _flat(f['发版Tag']) || '',
            createdAt: f['创建时间'] ? new Date(f['创建时间']).toISOString() : '',
            synced: true,
            _fromCloud: true,
            _isMine: true,
          });
        }
      });
      localStorage.setItem('tcg_feedback_list', JSON.stringify(_feedbackList));
      renderFeedbackList();
      /* V10.33.0 需求2: 云端 AI 出结果 / 状态推进 → 弹窗通知到 App */
      try { notifyFeedbackUpdates(); } catch (e) { console.warn('反馈通知失败:', e); }
    } catch (e) {
      console.warn('拉取云端反馈失败:', e);
    }
  }
}

/* ===========================================================
 * V10.33.0 需求2: 云端 AI 分析结果 → 弹窗通知 App
 *   云端 ai-feedback.yml 把「AI分析摘要 / AI修复方案」写回多维表格,
 *   App 每次拉取反馈列表时对比上次已通知签名, 有新结论就弹窗,
 *   不用用户自己去翻列表。签名含状态/摘要长度/审批/PR/Tag, 任一变化都算新消息。
 * =========================================================== */
const NOTICE_SEEN_KEY = 'tcg_feedback_notified_v2';

function _noticeSeen(){
  try { return JSON.parse(localStorage.getItem(NOTICE_SEEN_KEY) || '{}') || {}; }
  catch (e) { return {}; }
}
function _noticeSave(m){
  try { localStorage.setItem(NOTICE_SEEN_KEY, JSON.stringify(m)); } catch (e) {}
}
function _feedbackSignature(fb){
  return [fb.status || '', (fb.analysisSummary || '').length, fb.approval || '',
    fb.fixPr || '', fb.releaseTag || '', fb.gateResult || ''].join('|');
}
function _shouldNotify(fb){
  if (!fb || !fb.id) return false;
  var st = fb.status || '';
  if (fb.analysisSummary || fb.aiSolution) return true;
  return st === '分析中' || st === '修复中' || st === '已修复' || st === '修复失败';
}

/** 扫描本地+云端合并后的反馈, 有新 AI 结论就弹窗(最多同时展示 3 条, 其余进详情看) */
function notifyFeedbackUpdates(){
  var seen = _noticeSeen(), changed = [];
  _feedbackList.forEach(function(fb){
    if (!_shouldNotify(fb)) return;
    var sig = _feedbackSignature(fb);
    if (seen[fb.id] === sig) return;
    seen[fb.id] = sig;
    changed.push(fb);
  });
  if (!changed.length) return;
  _noticeSave(seen);
  _showFeedbackAiNotice(changed.slice(0, 3));
}

function _showFeedbackAiNotice(items){
  var old = document.getElementById('fb-ai-notice');
  if (old) old.remove();
  /* V10.33.0 需求4: 通知弹窗必须可见可关, 先收起其它已打开的弹窗与进度弹窗 */
  try{ if(typeof closeAllModals==='function') closeAllModals(); }catch(e){}
  var rows = items.map(function(fb){
    var title = fb.releaseTag ? ('已发版 ' + fb.releaseTag)
      : (fb.status === '已修复' ? '已修复'
      : (fb.status === '修复失败' ? '修复失败'
      : (fb.approval ? ('审批：' + fb.approval) : 'AI 已给出方案')));
    var body = fb.aiSolution || fb.analysisSummary || '';
    if (body.length > 360) body = body.slice(0, 360) + '…';
    return '<div class="fb-ai-item">' +
      '<div class="fb-ai-item-head">' +
        '<span class="fb-ai-cat">' + escapeHtml(fb.category || '问题反馈') + '</span>' +
        '<span class="fb-ai-state">' + escapeHtml(title) + '</span>' +
      '</div>' +
      '<div class="fb-ai-body">' + escapeHtml(body || '云端已收到反馈，正在分析。') + '</div>' +
      (fb.fixPr ? '<div class="fb-ai-link">修复PR：' + escapeHtml(fb.fixPr) + '</div>' : '') +
      (fb.releaseTag ? '<div class="fb-ai-link">发版Tag：' + escapeHtml(fb.releaseTag) + '</div>' : '') +
      '<div class="fb-ai-acts"><button data-fb-detail="' + escapeHtml(fb.id) + '" class="is-primary">查看详情</button></div>' +
    '</div>';
  }).join('');
  var box = document.createElement('div');
  box.id = 'fb-ai-notice';
  box.className = 'fb-ai-notice';
  box.innerHTML = '<div class="fb-ai-panel">' +
      '<div class="fb-ai-head"><b>AI 已分析你的反馈</b>' +
        '<button id="fb-ai-close" class="fb-ai-close" aria-label="关闭">×</button></div>' +
      '<div class="fb-ai-list">' + rows + '</div>' +
      '<div class="fb-ai-foot"><button id="fb-ai-ok">知道了</button></div>' +
    '</div>';
  document.body.appendChild(box);
  function close(){ if (box.parentNode) box.remove(); }
  window.__tcgCloseAllNotices = close;
  box.addEventListener('click', function(e){
    if (e.target === box) { close(); return; }
    var b = e.target && e.target.closest ? e.target.closest('[data-fb-detail]') : null;
    if (b) { close(); window.showFeedbackDetail(b.getAttribute('data-fb-detail')); }
  });
  var ok = document.getElementById('fb-ai-ok'); if (ok) ok.onclick = close;
  var x = document.getElementById('fb-ai-close'); if (x) x.onclick = close;
}
window.notifyFeedbackUpdates = notifyFeedbackUpdates;

function renderFeedbackList() {
  const container = document.getElementById('fb-list-container');
  if (!container) return;

  const user = state && state.currentUser;
  const isLeader = user && user.role === 'admin';

  let list = _feedbackList;
  // 非组长只看自己的
  if (!isLeader) {
    const myPhone = user && user.phone;
    list = list.filter(f => f.reporterPhone === myPhone || f._isMine);
  }
  // 筛选(F0-b: 用用户可见 3 桶匹配; 桶由 _uiBucket 内部归一后得出)
  if (_currentFilter !== 'all') {
    list = list.filter(f => _uiBucket(f.status, isLeader).label === _currentFilter);
  }

  if (!list.length) {
    container.innerHTML = '<div class="text-center text-gray-400 text-sm py-8">暂无反馈记录</div>';
    return;
  }

  container.innerHTML = list.map(f => {
    const bucket = _uiBucket(f.status, isLeader);
    return `<div class="bg-white rounded-xl p-3 shadow-sm cursor-pointer active:bg-gray-50" onclick="showFeedbackDetail('${f.id}')">
      <div class="flex items-center justify-between mb-2">
        <span class="text-xs px-2 py-0.5 rounded-full bg-blue-50 text-blue-600">${f.category || '未分类'}</span>
        <span class="text-xs px-2 py-0.5 rounded-full ${bucket.color}">${bucket.label}</span>
      </div>
      <div class="text-sm text-gray-800 line-clamp-2 mb-2">${escapeHtml(f.description || '')}</div>
      <div class="flex items-center justify-between text-xs text-gray-400">
        <span>${f.reporterName || '匿名'}</span>
        <span>${formatTime(f.createdAt)}</span>
      </div>
    </div>`;
  }).join('');
}

window.filterFeedback = function(status) {
  _currentFilter = status;
  document.querySelectorAll('.fb-filter-btn').forEach(btn => {
    if (btn.dataset.filter === status) {
      btn.className = 'fb-filter-btn px-3 py-1.5 rounded-full text-xs bg-blue-500 text-white whitespace-nowrap';
    } else {
      btn.className = 'fb-filter-btn px-3 py-1.5 rounded-full text-xs bg-gray-100 text-gray-600 whitespace-nowrap';
    }
  });
  renderFeedbackList();
};

window.showFeedbackDetail = function(id) {
  const fb = _feedbackList.find(f => f.id === id);
  if (!fb) return;
  const _me = state && state.currentUser;
  const isLeaderView = !!(_me && _me.role === 'admin');
  const bucket = _uiBucket(fb.status, isLeaderView);   // F0-b: 用户 3 桶(组长可见"修复失败"字样)

  let html = `
    <div class="flex items-center gap-2 mb-3">
      <span class="text-xs px-2 py-0.5 rounded-full bg-blue-50 text-blue-600">${fb.category || '未分类'}</span>
      <span class="text-xs px-2 py-0.5 rounded-full ${bucket.color}">${bucket.label}</span>
    </div>
    <div class="text-sm text-gray-800 leading-relaxed mb-4">${escapeHtml(fb.description || '')}</div>
  `;

  if (fb.analysisSummary) {
    html += `<div class="bg-amber-50 rounded-xl p-3 mb-4">
      <div class="text-xs font-bold text-amber-700 mb-1">🤖 AI分析摘要</div>
      <div class="text-xs text-amber-600 leading-relaxed">${escapeHtml(fb.analysisSummary)}</div>
    </div>`;
  }

  /* V10.33.0 需求2: 云端 AI 修复方案(不是摘要, 是可直接执行的步骤) */
  if (fb.aiSolution) {
    html += `<div class="bg-green-50 rounded-xl p-3 mb-4">
      <div class="text-xs font-bold text-green-700 mb-1">🛠 AI修复方案</div>
      <div class="text-xs text-green-700 leading-relaxed">${escapeHtml(fb.aiSolution)}</div>
    </div>`;
  }

  /* V10.33.0 需求2: 审批结论 */
  if (fb.approval) {
    html += `<div class="bg-gray-50 rounded-xl p-3 mb-4">
      <div class="text-xs font-bold text-gray-700 mb-1">组长审批</div>
      <div class="text-xs text-gray-600">${escapeHtml(fb.approval)}${fb.approver ? '（' + escapeHtml(fb.approver) + '）' : ''}</div>
    </div>`;
  }

  /* V10.33.0 需求2: 开发流程/发版结果回执 */
  if (fb.fixPr || fb.gateResult || fb.releaseTag) {
    html += `<div class="bg-blue-50 rounded-xl p-3 mb-4">
      <div class="text-xs font-bold text-blue-700 mb-1">修复进度</div>
      ${fb.fixPr ? `<div class="text-xs text-blue-600">PR：${escapeHtml(fb.fixPr)}</div>` : ''}
      ${fb.gateResult ? `<div class="text-xs text-blue-600">门禁：${escapeHtml(fb.gateResult)}</div>` : ''}
      ${fb.releaseTag ? `<div class="text-xs text-blue-600">发版：${escapeHtml(fb.releaseTag)}</div>` : ''}
    </div>`;
  }

  if (fb.techDocUrl) {
    html += `<div class="bg-blue-50 rounded-xl p-3 mb-4 cursor-pointer" onclick="window.open('${fb.techDocUrl}')">
      <div class="text-xs font-bold text-blue-700 mb-1">📄 技术文档</div>
      <div class="text-xs text-blue-600">点击查看详细分析报告 →</div>
    </div>`;
  }

  html += `<div class="border-t border-gray-100 pt-3 space-y-2 text-xs text-gray-500">
    <div class="flex justify-between"><span>提交人</span><span class="text-gray-700">${fb.reporterName || '匿名'}</span></div>
    <div class="flex justify-between"><span>平台</span><span class="text-gray-700">${fb.platform || '-'}</span></div>
    <div class="flex justify-between"><span>版本</span><span class="text-gray-700">${fb.appVersion || '-'}</span></div>
    <div class="flex justify-between"><span>设备</span><span class="text-gray-700 text-right max-w-[60%]">${fb.deviceInfo || '-'}</span></div>
    <div class="flex justify-between"><span>提交时间</span><span class="text-gray-700">${formatTime(fb.createdAt)}</span></div>
  </div>`;

  // V10.15.11→F0-b: 组长状态审核(对云端已同步的反馈)。按钮判定用用户桶, 写入值用**内部终态 '已修复'**。
  // (网页镜像端无上行通道,审核按钮隐藏并提示走安卓端)
  // V10.15.11: 组长角色为admin(isLeader()==='admin'),此前误用'leader'致按钮永不渲染
  const user4btn = _me; /* F0-b: 复用上方已取的当前用户 */
  if (user4btn && user4btn.role === 'admin' && fb.recordId && window.FeedbackBase && window.FeedbackBase.isAvailable()) {
    if (window.__TCG_WEB_MIRROR__) {
      html += `<div class="mt-4 pt-3 border-t border-gray-100">
        <div class="text-xs text-gray-400 leading-relaxed">状态审核请通过安卓APP操作(网页版为只读镜像)</div>
      </div>`;
    } else {
      // F0-b(§3.2): 判定改用用户桶(bucket.label); 写入值改内部终态 '已修复'(显示仍由 _uiBucket 折叠)
      const canResolve = bucket.label !== '已处理';
      const canReopen = bucket.label === '已处理';
      /* V10.33.0 需求2: AI 给出方案后, 组长决定是否按方案执行(云端据此进入开发流程) */
      const canApprove = !fb.approval && !!(fb.analysisSummary || fb.aiSolution);
      html += `<div class="mt-4 pt-3 border-t border-gray-100">
        <div class="text-xs font-bold text-gray-600 mb-2">组长审核</div>
        <div class="flex gap-2">
          ${canResolve ? `<button onclick="setFeedbackStatus('${fb.id}','已修复')" class="flex-1 py-2.5 rounded-xl text-sm font-medium bg-green-600 text-white active:scale-[0.98] transition-transform">✓ 标记已处理</button>` : ''}
          ${canReopen ? `<button onclick="setFeedbackStatus('${fb.id}','待处理')" class="flex-1 py-2.5 rounded-xl text-sm font-medium bg-amber-500 text-white active:scale-[0.98] transition-transform">↩ 重新打开(待处理)</button>` : ''}
        </div>
        ${canApprove ? `<div class="text-xs font-bold text-gray-600 mt-3 mb-2">AI 方案是否执行</div>
        <div class="flex gap-2">
          <button onclick="approveFeedbackFix('${fb.id}','同意执行')" class="flex-1 py-2.5 rounded-xl text-sm font-medium bg-blue-600 text-white active:scale-[0.98] transition-transform">✓ 同意执行</button>
          <button onclick="approveFeedbackFix('${fb.id}','拒绝执行')" class="flex-1 py-2.5 rounded-xl text-sm font-medium bg-gray-200 text-gray-700 active:scale-[0.98] transition-transform">✕ 拒绝执行</button>
        </div>
        <div class="text-[11px] text-gray-400 mt-2 leading-relaxed">同意后云端自动建分支→改代码→跑全量测试→开PR→合并→打 tag 发版，全过程回写到这里。</div>` : ''}
      </div>`;
    }
  }

  document.getElementById('fb-detail-content').innerHTML = html;
  openModal('modal-fb-detail');
};

/** V10.15.11→F0-b: 组长更新反馈状态(本地+云端Bitable)
 *  写入值用**内部 5 态**(组长"标记已处理"实际写 '已修复'); 显示由 _uiBucket 折叠为用户桶 */
window.setFeedbackStatus = async function(id, status) {
  // 函数层角色守卫: 组长角色为admin,防止绕过UI直接调用(网页镜像端无上行也会被FeedbackBase封堵)
  const me = state && state.currentUser;
  if (!me || me.role !== 'admin') { showToast('仅组长可审核反馈状态'); return; }
  const fb = _feedbackList.find(f => f.id === id);
  if (!fb || !fb.recordId) { showToast('该反馈未同步云端,无法审核'); return; }
  try {
    await window.FeedbackBase.updateFeedbackStatus(fb.recordId, status);
    updateFeedbackLocal(id, { status });
    showToast('已标记为「' + status + '」');
    closeModal('modal-fb-detail');
    renderFeedbackList();
  } catch (e) {
    console.warn('状态更新失败:', e);
    showToast('状态更新失败,请检查网络后重试');
  }
};

/** V10.33.0 需求2: 组长审批 AI 方案(写回飞书, 云端流程读取) */
window.approveFeedbackFix = async function(id, decision){
  const me = state && state.currentUser;
  if (!me || me.role !== 'admin') { showToast('仅组长可审批 AI 方案'); return; }
  const fb = _feedbackList.find(f => f.id === id);
  if (!fb || !fb.recordId) { showToast('该反馈未同步云端,无法审批'); return; }
  if (fb.approval) { showToast('已审批过：' + fb.approval); return; }
  if (decision !== '同意执行' && decision !== '拒绝执行') { showToast('审批值不合法'); return; }
  if (decision === '同意执行' && !window.confirm('同意后云端会自动改代码、跑测试、开 PR 并发版。确认执行？')) return;
  try {
    if (!window.FeedbackBase || !window.FeedbackBase.approveFeedbackFix) throw new Error('云端写入通道不可用');
    await window.FeedbackBase.approveFeedbackFix(fb.recordId, decision, me.name || me.phone || '组长');
    updateFeedbackLocal(id, { approval: decision, approver: me.name || '' });
    showToast('已提交审批：' + decision);
    closeModal('modal-fb-detail');
    renderFeedbackList();
  } catch (e) {
    console.warn('审批失败:', e);
    showToast('审批失败,请检查网络后重试');
  }
};

function escapeHtml(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\n/g,'<br>');
}

function formatTime(iso) {
  if (!iso) return '-';
  try {
    const d = new Date(iso);
    const now = new Date();
    const diff = (now - d) / 1000;
    if (diff < 60) return '刚刚';
    if (diff < 3600) return Math.floor(diff/60) + '分钟前';
    if (diff < 86400) return Math.floor(diff/3600) + '小时前';
    if (diff < 86400 * 7) return Math.floor(diff/86400) + '天前';
    return d.toLocaleDateString();
  } catch (e) { return '-'; }
}

/* V10.15.0: 页面初始化(defer加载,DOM已就绪) */
if (document.getElementById('screen-feedback')) {
  window.initFeedbackPage();
}

})();
