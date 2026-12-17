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
}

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

    const feedback = {
      id,
      category,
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
        // 截图附件: 写入问题描述末尾
        if (screenshotTokens.length > 0) {
          fields['问题描述'] = description + '\n\n[截图' + screenshotTokens.length + '张,已上传云盘]';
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
