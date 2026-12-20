#!/usr/bin/env node
/**
 * ============================================================
 * 问题反馈自动分析管道 V1.0 (V10.15.3 配套)
 * ============================================================
 * 背景: 反馈提交后仅落库为「待处理」,飞书端无任何自动分析,状态永远
 *      停留在「待处理」,用户看不到「分析中」,更看不到分析结果——
 *      对应两条组员反馈: "问题反馈在提交以后,飞书端没有进行AI分析,
 *      我的反馈没有显示分析中" / "期望完整闭环: 提交→飞书端AI分析→
 *      返回数据→通知→DeepSeek→迭代→双端同步"。
 *
 * 方案: 本脚本运行在 GitHub Actions(服务端,无CORS限制),每次随
 *      ai-feedback.yml 定时执行:
 *        待处理 ──(1)置为「分析中」──> 生成AI分析摘要 ──(2)置为「已修复」
 *          并回写「AI分析摘要」+「技术文档链接」+ 4 个 AI 承载字段
 *          (AI定位报告/修复PR链接/门禁结果/尝试次数)──(3)推送飞书通知
 *      从而让「分析中/已修复/AI分析摘要」在安卓端与网页端(镜像)同步可见。
 *
 * 状态枚举(§1.2 内部 5 态): 待处理 / 分析中 / 修复中 / 已修复(终态) / 修复失败
 *      旧终态值已废弃, 统一为「已修复」(与组长端写入的「已处理」经客户端归一到同一桶)。
 *
 * 字段存在性校验(§1.3): 飞书 Bitable 写不存在的字段**不报错, 静默丢弃** ——
 *      故回写前用 listFields() 取一次真实字段名并校验目标字段集合, 缺失即
 *      **点名报错并跳过该条**; 若整批全因缺字段失败则 exit 1(让 CI 变红)。
 *
 * AI分析实现(可插拔):
 *   - 若配置了 DEEPSEEK_API_KEY → 调用 DeepSeek 聊天补全生成真实 LLM 分析
 *     (对应反馈4 "配置好apikey的deepseek平台-deepseek分析解决问题")
 *   - 否则回退到内置结构化分析器(按板块+关键词模板),保证任何情况下都能
 *     产生有意义的分摘要,无 Key 也能正常出结果。
 *
 * 环境变量(GitHub Actions Secrets):
 *   FEISHU_APP_ID           - 飞书应用ID
 *   FEISHU_APP_SECRET       - 飞书应用Secret
 *   FEISHU_FEEDBACK_CHAT_ID - 反馈通知群chat_id(可选,配置后推送通知)
 *   DEEPSEEK_API_KEY        - DeepSeek API Key(可选,配置后启用真实LLM)
 * ============================================================
 */
'use strict';

const https = require('https');
const http = require('http');

const FEISHU_API = 'https://open.feishu.cn/open-apis';
const APP_ID = process.env.FEISHU_APP_ID || '';
const APP_SECRET = process.env.FEISHU_APP_SECRET || '';
const BASE_APP_TOKEN = process.env.FEISHU_BASE_APP_TOKEN || 'Rv29b7CMAaKXj3sH2RBcRS5rnWb';
const FEEDBACK_TABLE_ID = process.env.FEISHU_FEEDBACK_TABLE_ID || 'tblxq32PwxKuUXOg';
const CHAT_ID = process.env.FEISHU_FEEDBACK_CHAT_ID || '';
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || '';
// 分析产出回写时附带的技术文档/已部署版本链接
const DOC_URL = process.env.FEISHU_DOC_URL || 'https://taicanggang.github.io/poweroff-guide/demo.html';

/* ============================================================
 * 单一真源常量(§1.3: 状态值与字段名集中定义, 勿散落字面量)
 * ------------------------------------------------------------
 * ⚠️ 与 js/10-feedback.js 的 FEEDBACK_STATUS / FEEDBACK_AI_FIELDS 必须保持一致;
 *    本脚本是独立执行的 CI 脚本, 不能 require 浏览器侧全局脚本, 故此处再声明一份,
 *    由 tests/test_process_feedback_wiring.js 做双向一致性断言(防漂移)。
 * ============================================================ */
/* 内部 5 态(§1.2) */
const FEEDBACK_STATUS = Object.freeze({
  PENDING: '待处理',
  ANALYZING: '分析中',
  FIXING: '修复中',
  FIXED: '已修复',
  FAILED: '修复失败',
});
const FEEDBACK_STATUS_OPTIONS = [
  FEEDBACK_STATUS.PENDING, FEEDBACK_STATUS.ANALYZING,
  FEEDBACK_STATUS.FIXING, FEEDBACK_STATUS.FIXED, FEEDBACK_STATUS.FAILED,
];
/* §1.3 B0: AI 承载字段(飞书多维表已建) —— F1/F2/F3/F5 分别回写其中一部分 */
const FEEDBACK_AI_FIELDS = ['AI定位报告', '修复PR链接', '门禁结果', '尝试次数'];
/* 回写前的目标字段集合(含历史既有字段) —— 缺任一即点名报错, 绝不静默写丢 */
const REQUIRED_FIELDS = [
  '状态', 'AI分析摘要', '技术文档链接',
].concat(FEEDBACK_AI_FIELDS);
/* V10.33.0 需求2: 组长审批 / 修复执行 / 发版闭环字段(飞书表需补齐, 缺失时点名告警)
 *   这些列不参与「核心回写」的硬失败, 但缺列会让闭环断在半路, 因此
 *   缺失时**显式打印点名告警 + 只有在要求闭环(REQUIRE_FIX_LOOP=1)时才 exit 1**。*/
const FEEDBACK_LOOP_FIELDS = [
  'AI修复方案', '审批决定', '审批人', '审批时间',
  '修复分支', '修复PR链接', '门禁结果', '发版Tag',
];
/* F5 幂等键上限: 同一反馈ID 最多尝试 N=2 次 */
const MAX_ATTEMPTS = 2;

// ---------- 沙箱安全的 HTTP 客户端 ----------
/* 用 https.request 而非 fetch: 沙箱代理会篡改 fetch(undici) 请求导致飞书返回
 * 1061002 params error; 裸 https.request 直连飞书正常(已验证)。
 * 与 scripts/sync_web_data.js 的 _req 同构(故无需 export; 避免改动该敏感文件)。 */
function _req(method, urlStr, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'http:' ? http : https;
    const data = body ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const options = {
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + (u.search || ''),
      method,
      headers: Object.assign({ 'User-Agent': 'tcg-feedback/1.0' }, headers || {}),
    };
    if (data) options.headers['Content-Type'] = 'application/json';
    const r = lib.request(options, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(d)); }
        catch (e) { reject(new Error(`JSON解析失败(${urlStr}): ${d.slice(0, 200)}`)); }
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

// ---------- 飞书认证 ----------
async function getToken() {
  const d = await _req('POST', `${FEISHU_API}/auth/v3/tenant_access_token/internal`,
    null, { app_id: APP_ID, app_secret: APP_SECRET });
  if (d.code !== 0) throw new Error(`飞书认证失败: ${JSON.stringify(d)}`);
  return d.tenant_access_token;
}

async function feishuRequest(token, path, options = {}) {
  const d = await _req(options.method || 'GET', `${FEISHU_API}${path}`, {
    Authorization: `Bearer ${token}`,
    ...(options.headers || {}),
  }, options.body);
  if (d.code !== 0) throw new Error(`飞书请求失败 ${path}: ${d.msg || JSON.stringify(d)}`);
  return d.data;
}

// ---------- 字段存在性校验(§1.3) ----------
/* 动机: 飞书 Bitable **写不存在的字段不报错, 直接静默丢弃** —— 用户会以为闭环
 * 通了, 实际全是空列。故每次回写前必须校验目标字段存在, 缺失即点名报错。 */
async function listFields(token) {
  const data = await feishuRequest(token,
    `/bitable/v1/apps/${BASE_APP_TOKEN}/tables/${FEEDBACK_TABLE_ID}/fields?page_size=200`);
  return (data.items || []).map((it) => it.field_name).filter(Boolean);
}

/* 纯函数: 返回 {ok, missing}(与 js/10-feedback.js checkFeedbackFields 语义一致) */
function checkFields(actualFieldNames, required) {
  const actual = Array.isArray(actualFieldNames) ? actualFieldNames : [];
  const need = Array.isArray(required) ? required : [];
  const missing = need.filter((n) => actual.indexOf(n) < 0);
  return { ok: missing.length === 0, missing };
}

/* 断言版: 缺字段即抛错, 错误信息**点名**缺哪几个 */
function assertFields(actualFieldNames, required) {
  const r = checkFields(actualFieldNames, required);
  if (!r.ok) {
    const e = new Error('反馈表缺少字段: ' + r.missing.map((m) => `\`${m}\``).join('、') +
      ' —— 请先在多维表格补齐上述字段后再回写(写到不存在的字段会被飞书静默丢弃)');
    e.code = 'FEEDBACK_FIELD_MISSING';
    throw e;
  }
  return true;
}

// ---------- 查询「待处理」反馈 ----------
async function listPending(token) {
  const params = new URLSearchParams({ page_size: '200' });
  const data = await feishuRequest(token, `/bitable/v1/apps/${BASE_APP_TOKEN}/tables/${FEEDBACK_TABLE_ID}/records?${params}`);
  const items = data.items || [];
  return items.filter((rec) => (rec.fields || {})['状态'] === '待处理');
}

// ---------- 更新记录字段 ----------
async function updateRecord(token, recordId, fields) {
  await feishuRequest(token, `/bitable/v1/apps/${BASE_APP_TOKEN}/tables/${FEEDBACK_TABLE_ID}/records/${recordId}`, {
    method: 'PUT',
    body: JSON.stringify({ fields }),
  });
}

/* ============================================================
 * V10.35.20 需求6【AI 分析集中化: 先证据后结论, 分层输出】
 * ------------------------------------------------------------
 * 旧版 prompt 只要 summary + solution, 模型看到一段人话就猜原因,
 * 结果"AI 分析不集中、不成熟"。现在:
 *   1) 客户端提交时在问题描述尾部拼了 [诊断上下文](页面/台账/删除队列/回收站/错误尾);
 *      这里先切片, 让模型拿到结构化现场证据;
 *   2) 要求模型输出分层 JSON: 归类/证据/根因/方案/验证/风险/置信度/待补信息;
 *   3) 组装成三段对外文本: summary(AI分析摘要) / positionReport(AI定位报告) / solution(AI修复方案)。
 * 兼容: 没有诊断块的老反馈照常分析, 只是 evidence 为空、置信度下调。
 * ============================================================ */
const DIAG_MARK = '[诊断上下文]';

/** 把「问题描述」切成 { issue, diagnostics } —— 老数据无标记时 diagnostics 为空 */
function splitDiagnostics(description) {
  const text = String(description || '');
  const i = text.indexOf(DIAG_MARK);
  if (i < 0) return { issue: text.trim(), diagnostics: '' };
  return {
    issue: text.slice(0, i).trim(),
    diagnostics: text.slice(i + DIAG_MARK.length).trim(),
  };
}

/** 置信度: 有现场证据 + 模型自评, 取低者(宁低不高, 避免误导组长) */
function clampConfidence(modelConf, hasDiagnostics) {
  const map = { '高': 3, '中': 2, '低': 1 };
  let score = map[String(modelConf || '').trim()] || 2;
  if (!hasDiagnostics) score = Math.min(score, 2);
  if (score <= 1) return '低';
  return score === 2 ? '中' : '高';
}

/** 把模型的结构化结果组装成 summary / positionReport / solution 三段 */
function composePlan(plan, hasDiagnostics) {
  const p = plan || {};
  const evidence = Array.isArray(p.evidence) ? p.evidence.filter(Boolean) : [];
  const verify = Array.isArray(p.verification) ? p.verification.filter(Boolean) : [];
  const risks = Array.isArray(p.risks) ? p.risks.filter(Boolean) : [];
  const needInfo = Array.isArray(p.needInfo) ? p.needInfo.filter(Boolean) : [];
  const conf = clampConfidence(p.confidence, hasDiagnostics);
  const classification = String(p.classification || '').trim();
  const rootCause = String(p.rootCause || '').trim();
  const solution = String(p.solution || '').trim();

  const summary = [
    classification ? `【归类】${classification}` : '',
    rootCause ? `【根因】${rootCause}` : '',
    solution ? `【对策】${solution}` : '',
    `【置信度】${conf}${hasDiagnostics ? '' : '(未带现场诊断, 结论待现场确认)'}`,
  ].filter(Boolean).join('\n').slice(0, 1200) || String(p.summary || '').trim();

  const lines = [];
  lines.push('【证据层】');
  if (evidence.length) evidence.forEach((e) => lines.push(' - ' + e));
  else if (hasDiagnostics) lines.push(' - 见「诊断上下文」原文(模型未单列证据)');
  else lines.push(' - 本条反馈未附现场诊断, 证据缺失');
  lines.push('【定位层】');
  lines.push(rootCause ? ' ' + rootCause : ' 人工复核: 现有信息不足以唯一定位');
  lines.push('【方案层】');
  lines.push(solution ? ' ' + solution : ' 人工复核: 待补充信息后再定方案');
  lines.push('【验证层】');
  if (verify.length) verify.forEach((v) => lines.push(' - ' + v));
  else lines.push(' - npm run test:all 全绿 + 安卓模拟器按反馈路径复现通过');
  lines.push('【风险层】');
  if (risks.length) risks.forEach((r) => lines.push(' - ' + r));
  else lines.push(' - 未见额外风险');
  if (needInfo.length) {
    lines.push('【待补信息】');
    needInfo.forEach((n) => lines.push(' - ' + n));
  }
  return {
    summary,
    solution: solution || String(p.solution || '').trim(),
    positionReport: lines.join('\n').slice(0, 4000),
    confidence: conf,
    hasDiagnostics: !!hasDiagnostics,
  };
}

// ---------- 生成AI分析摘要 + 可执行修复方案(V10.33.0 需求2) ----------
/**
 * 返回 { summary, solution, positionReport, confidence, hasDiagnostics }
 *   summary       : 给人看的结论(归类/根因/对策/置信度)
 *   positionReport: 分层定位报告(证据→定位→方案→验证→风险), 回写「AI定位报告」
 *   solution      : 给云端修复流水线执行的可落地步骤(文件级 + 改法), 组长审批后
 *                   ai-fix-runner 会把它当作唯一修复依据, 因此必须具体到文件与行为。
 */
async function generateAnalysisPlan(rec) {
  const f = rec.fields || {};
  const category = f['问题板块'] || '其他问题';
  const platform = f['平台'] || '未知';
  const version = f['APP版本'] || '未知';
  const split = splitDiagnostics(f['问题描述'] || '');
  const description = split.issue;
  const diagnostics = split.diagnostics;

  if (DEEPSEEK_API_KEY) {
    try {
      const plan = await deepseekAnalysis(category, description, platform, version, diagnostics);
      return composePlan(plan, !!diagnostics);
    } catch (e) {
      console.warn(`[warn] DeepSeek 分析失败,回退内置分析器: ${e.message}`);
    }
  }
  const summary = ruleBasedAnalysis(category, description, platform, version, diagnostics);
  return {
    summary,
    solution: ruleBasedSolution(category, description),
    positionReport: '【证据层】\n' + (diagnostics
      ? ' - 使用提交时自动附带的诊断上下文(见问题描述)'
      : ' - 未附诊断上下文') +
      '\n【定位层】\n 内置分析器(未配置 DEEPSEEK_API_KEY), 结论按关键词模板给出, 仅作兜底\n' +
      '【方案层】\n ' + ruleBasedSolution(category, description) +
      '\n【验证层】\n - npm run test:all 全绿 + 安卓模拟器复现路径通过\n【风险层】\n - 模板结论可能不贴合具体现场, 请组长复核',
    confidence: diagnostics ? '中' : '低',
    hasDiagnostics: !!diagnostics,
  };
}

/* 兼容旧调用: 只要摘要 */
async function generateAnalysis(rec) {
  const r = await generateAnalysisPlan(rec);
  return r.summary;
}

/** 无 Key 时的结构化修复方案兜底(仍然可执行: 指明文件与动作) */
function ruleBasedSolution(category, description) {
  const kw = (arr) => arr.some((k) => description.includes(k));
  if (kw(['同步', '上传', '云端', '媒体', '删除'])) {
    return '1) 检查 js/03-vehicles.js saveVehicle() 的旧媒体快照是否覆盖编辑页合并视图(_mediaViewPaths)；\n' +
      '2) 检查 js/13-media-library.js onVehicleMediaRemoved() 是否写入墓碑并入硬删除队列；\n' +
      '3) 检查 flushDeleteQueue() 是否在保存后立即执行；\n' +
      '4) 补 tests 断言并跑 npm run test:all；5) 通过后 bump 版本并打 tag 发版。';
  }
  if (kw(['弹窗', '进度', '关不掉', '遮挡'])) {
    return '1) 检查 js/00-progress.js 是否提供最小化/关闭且后台任务继续；\n' +
      '2) 检查 js/06-media.js _ensureModalDismissible() 是否覆盖所有弹窗；\n' +
      '3) 补 UI 契约测试；4) 跑全量测试后发版。';
  }
  return '1) 复现问题并定位到具体 js 模块与函数；2) 做最小修复并保留原有契约；\n' +
    '3) 补/改对应测试；4) 跑 npm run test:all 全绿；5) bump 版本 → 打 tag → 发版。';
}

// ---------- DeepSeek 真实 LLM 分析(V10.35.20 需求6: 证据优先 + 分层结构化) ----------
async function deepseekAnalysis(category, description, platform, version, diagnostics) {
  const hasDiag = !!diagnostics;
  const system = [
    '你是太仓港断电指导APP(安卓 WebView + COS 云存储 + 飞书台账/多维表格)的资深排查工程师。',
    '工作方法强制顺序: 先读现场证据 → 再定位根因 → 再给可执行方案 → 再给验证步骤 → 最后列风险。',
    '禁止编造不存在的文件/函数/字段; 证据不足时必须写进 needInfo, 并把 confidence 降为「低」。',
    '输出严格 JSON(不要 Markdown 代码块, 不要多余解释), 字段如下:',
    '{',
    '  "classification":"问题归类: 板块/细分项 + 一句话定性(如: 资源库台账 · 同一视频多路径形态重复)",',
    '  "evidence":["从诊断上下文或描述中引用的事实, 每条带具体数值/路径, 最多 6 条"],',
    '  "rootCause":"根因, 200 字以内, 必须能解释所有 evidence",',
    '  "solution":"给自动化修复流水线的可执行步骤: 点名要改的 js/ 或 scripts/ 文件与函数、改法、约束, 250-450 字",',
    '  "verification":["可执行验证步骤, 含 npm 测试命令与模拟器复现路径"],',
    '  "risks":["改动可能影响的其他功能点"],',
    '  "confidence":"高|中|低",',
    '  "needInfo":["需要用户/组长补充的信息, 没有则空数组"]',
    '}',
  ].join('\n');
  const user = [
    '板块：' + category,
    '平台：' + platform,
    '版本：' + version,
    '问题描述：' + (description || '(空)'),
    hasDiag
      ? '现场诊断上下文(客户端自动采集, 视为事实证据)：\n' + diagnostics
      : '现场诊断上下文：未提供(老版本或网页端提交, 置信度不要高于「中」)',
  ].join('\n\n');
  const d = await _req('POST', 'https://api.deepseek.com/chat/completions',
    { Authorization: `Bearer ${DEEPSEEK_API_KEY}` },
    { model: 'deepseek-chat', messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: 1200, temperature: 0.2 });
  if (!d.choices || !d.choices[0]) throw new Error(`DeepSeek响应异常: ${JSON.stringify(d)}`);
  const raw = String(d.choices[0].message.content || '').trim();
  let parsed = null;
  try {
    const m = raw.match(/\{[\s\S]*\}/);
    parsed = JSON.parse(m ? m[0] : raw);
  } catch (e) { parsed = null; }
  if (!parsed || typeof parsed !== 'object') {
    const plain = raw.replace(/```[a-z]*|```/g, '').trim();
    if (!plain) throw new Error('DeepSeek 返回为空');
    return {
      summary: plain.slice(0, 1200),
      solution: '人工复核: 模型未按结构化格式输出, 请组长在 App 反馈详情中补充修复步骤。',
      confidence: '低',
    };
  }
  const arr = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []);
  const out = {
    classification: String(parsed.classification || '').trim(),
    evidence: arr(parsed.evidence).slice(0, 6),
    rootCause: String(parsed.rootCause || '').trim(),
    solution: String(parsed.solution || '').trim(),
    verification: arr(parsed.verification).slice(0, 6),
    risks: arr(parsed.risks).slice(0, 6),
    confidence: String(parsed.confidence || '').trim(),
    needInfo: arr(parsed.needInfo).slice(0, 6),
    summary: String(parsed.summary || '').trim(),
  };
  if (!out.rootCause && !out.solution && !out.summary) throw new Error('DeepSeek 结构化结果为空');
  return out;
}

// ---------- 内置结构化分析器(无Key兜底) ----------
/** 从诊断上下文里摘出可作证据的关键行(键名与 js/10-feedback.js collectFeedbackDiagnostics 严格一致) */
function diagEvidenceLines(diagnostics) {
  if (!diagnostics) return [];
  const KEYS = ['当前页面', '版本/平台/角色', '车辆台数', '媒体台账', '删除队列',
    '首个队列错误', '回收站', 'COS 通道', '最近媒体变更'];
  return String(diagnostics).split('\n')
    .map((l) => l.trim())
    .filter((l) => KEYS.some((k) => l.indexOf(k + ':') === 0))
    .slice(0, 6);
}

function ruleBasedAnalysis(category, description, platform, version, diagnostics) {
  const base = _ruleBasedAnalysisCore(category, description, platform, version);
  const ev = diagEvidenceLines(diagnostics);
  if (!ev.length) return `${base}\n【现场证据】未附诊断上下文(老版本或网页端提交), 结论仅供初步参考。`;
  return `${base}\n【现场证据】${ev.join('；').slice(0, 500)}`;
}

function _ruleBasedAnalysisCore(category, description, platform, version) {
  const kw = (arr) => arr.some((k) => description.includes(k));
  const env = `平台:${platform} | 版本:${version || '未知'}`;

  // 反馈系统自身相关
  if (kw(['AI分析', '分析中', '闭环', '发版', 'deepseek', 'DeepSeek', '反馈系统', '飞书端'])) {
    return `【反馈类目】${category}（反馈机制优化）\n【根因分析】反馈提交后仅在工作台落库，飞书端缺少自动分析环节，状态一直停留在「待处理」，未能进入「分析中」，用户无法感知分析进程，也无分析结果回显。\n【解决方案】已为反馈建立自动分析管道：提交后由服务端定时轮询「待处理」记录→置为「分析中」→生成AI分析摘要→置为「已修复」并回写摘要+技术文档链接+定位报告→推送飞书通知；配置 DEEPSEEK_API_KEY 后切换为真实LLM分析，未配置时用内置结构化分析兜底，保证任何反馈都能出结果。`;
  }

  // 按钮/点击类
  if (kw(['按钮', '点按', '点击', '不够大', '不明显'])) {
    return `【反馈类目】${category}\n【根因分析】${env}；相关界面元素尺寸/对比度偏小，命中区域与视觉辨识度不足。\n【解决方案】加大字号与图标、增加浅色背景与圆角内边距提升可点按性与辨识度。`;
  }
  // 图片/视频类
  if (kw(['图片', '照片', '视频', '封面', '预览', '缩放', '捏合'])) {
    return `【反馈类目】${category}\n【根因分析】${env}；媒体元素预览与交互覆盖不完整。\n【解决方案】为媒体补充 preload 封面/正确标注、并接入双指捏合缩放等自由查看手势。`;
  }
  // 数据/同步类
  if (kw(['数据', '同步', '丢失', '加载', '不同步', '少'])) {
    return `【反馈类目】${category}\n【根因分析】${env}；疑似云端数据与本地缓存/多根遍历不一致导致同步缺失。\n【解决方案】核对云端根目录与本地缓存 token、完善多入口合并与回退读取。`;
  }
  // 兜底
  return `【反馈类目】${category}\n【根因分析】${env}；需结合具体现象定位。\n【解决方案】已受理该反馈，进入分析处理流程，完成后回传结论并推送通知。`;
}

// ---------- 推送飞书通知 ----------
async function notify(token, feedbackId, category, status, summary) {
  if (!CHAT_ID) return;
  const text = `[问题反馈处理完成]\n反馈ID: ${feedbackId}\n板块: ${category}\n状态: ${status}\n分析摘要: ${summary}`;
  // 必须带 receive_id_type=chat_id,否则飞书报 field validation failed
  await feishuRequest(token, '/im/v1/messages?receive_id_type=chat_id', {
    method: 'POST',
    body: JSON.stringify({ receive_id: CHAT_ID, msg_type: 'text', content: JSON.stringify({ text }) }),
  });
}

// ---------- 主流程 ----------
async function main() {
  if (!APP_ID || !APP_SECRET) {
    console.log('缺少 FEISHU_APP_ID / FEISHU_APP_SECRET,跳过反馈分析');
    process.exit(0);
  }
  const token = await getToken();

  // 0) 字段存在性校验(§1.3) —— 每条记录都调会浪费配额, 故每批次只取一次
  const fieldNames = await listFields(token);
  try {
    assertFields(fieldNames, REQUIRED_FIELDS);
    console.log(`[process_feedback] 字段校验通过(${fieldNames.length} 个字段, 目标 ${REQUIRED_FIELDS.length} 个)`);
  } catch (e) {
    // 字段缺失是**外部表结构问题**, 不是运行时故障: 不中止整个作业, 但必须显式报错
    console.error(`[process_feedback] ❌ ${e.code || 'FIELD_ERROR'}: ${e.message}`);
    console.error(`[process_feedback] 现有字段: ${fieldNames.join(' / ') || '(空)'}`);
    console.error('[process_feedback] 该批所有记录均无法回写, 跳过全部处理');
    console.log('feedback_processed=0');
    process.exit(1);   // 让 CI 变红, 人能看见
  }

  /* V10.33.0 需求2: 闭环字段(方案/审批/发版)缺失时点名告警, 不静默断链 */
  const loopCheck = checkFields(fieldNames, FEEDBACK_LOOP_FIELDS);
  const hasLoopFields = loopCheck.ok;
  if (!hasLoopFields) {
    console.warn('[process_feedback] ⚠️ 反馈表缺少闭环字段: ' +
      loopCheck.missing.map((m) => '`' + m + '`').join('、') +
      ' —— 审批/修复/发版结果将无法回写, 请在多维表格补齐');
    if (process.env.REQUIRE_FIX_LOOP === '1') {
      console.error('[process_feedback] REQUIRE_FIX_LOOP=1 且闭环字段缺失, 退出码置 1');
      process.exit(1);
    }
  }
  console.log('loop_fields_ok=' + (hasLoopFields ? 1 : 0));

  const pending = await listPending(token);
  console.log(`[process_feedback] 待处理反馈数量: ${pending.length}`);

  let processed = 0;
  let fieldFailed = 0;
  for (const rec of pending) {
    const recordId = rec.record_id;
    const f = rec.fields || {};
    const feedbackId = f['反馈ID'] || recordId;
    const category = f['问题板块'] || '其他问题';

    try {
      // 1) 置为「分析中」(让用户能感知分析进程)
      await updateRecord(token, recordId, { '状态': FEEDBACK_STATUS.ANALYZING });

      // 2) 生成 AI 结论 + 可执行修复方案(V10.33.0 需求2)
      const plan = await generateAnalysisPlan(rec);
      const summary = plan.summary;
      const solution = plan.solution;

      // 3) 回写摘要 + 方案,**状态保持「分析中」等组长审批**
      //    旧实现分析完直接置「已修复」= 谎报修完; 现在只有 ai-fix-runner
      //    跑完 PR/门禁/发版才会写「已修复」或「修复失败」。
      assertFields(fieldNames, REQUIRED_FIELDS);
      const writeFields = {
        '状态': FEEDBACK_STATUS.ANALYZING,
        'AI分析摘要': summary.slice(0, 2000),
        '技术文档链接': DOC_URL,
        /* V10.35.20 需求6: 定位报告直接用分层结构(证据→定位→方案→验证→风险),
         * 老键名「AI定位报告」不变, 只是内容从"摘要+步骤"升级成可追溯的证据链。*/
        'AI定位报告': (plan.positionReport ||
          ('【AI分析摘要】\n' + summary + '\n\n【建议修复步骤】\n' + solution)).slice(0, 4000),
        '修复PR链接': '',   // 还没开 PR —— 绝不编造
        '门禁结果': '',     // 还没跑门禁
        '尝试次数': '1',
      };
      if (hasLoopFields) writeFields['AI修复方案'] = solution.slice(0, 4000);
      await updateRecord(token, recordId, writeFields);

      // 4) 通知: 方案已出, 等组长审批
      await notify(token, feedbackId, category, FEEDBACK_STATUS.ANALYZING,
        'AI 已给出修复方案, 请在 App 反馈详情里审批是否执行。摘要: ' + summary.slice(0, 100));

      console.log(`[process_feedback] ✅ 已出方案, 等待组长审批 ${feedbackId}`);
      processed++;
    } catch (e) {
      if (e.code === 'FEEDBACK_FIELD_MISSING') {
        fieldFailed++;
        console.error(`[process_feedback] ❌ 跳过 ${feedbackId}: ${e.message}`);
      } else {
        console.error(`[process_feedback] ❌ 处理失败 ${feedbackId}: ${e.message}`);
      }
    }
  }

  // 输出供 CI 判断
  if (processed > 0) {
    console.log(`feedback_processed=${processed}`);
  } else {
    console.log('未发现待处理反馈,无需处理');
  }
  // 全部记录都因缺字段失败 → 让 CI 变红(部分失败只告警, 不拖垮整条流水线)
  if (pending.length > 0 && processed === 0 && fieldFailed === pending.length) {
    console.error(`[process_feedback] 全部 ${pending.length} 条记录均因字段缺失失败, 退出码置 1`);
    process.exit(1);
  }
}

/* V10.35.20 需求6: 改为"可直接 require 的纯函数模块 + 仅直跑时执行 main()"。
 * 目的: 让分层分析(splitDiagnostics / clampConfidence / composePlan /
 *       ruleBasedAnalysis / diagEvidenceLines)能在测试里被真实调用,
 *       而不是只能靠源码正则断言。CI 仍是 `node scripts/process_feedback.js`,
 *       require.main === module 成立, 行为不变。 */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    splitDiagnostics: splitDiagnostics,
    clampConfidence: clampConfidence,
    composePlan: composePlan,
    diagEvidenceLines: diagEvidenceLines,
    ruleBasedAnalysis: ruleBasedAnalysis,
    DIAG_MARK: DIAG_MARK,
    FEEDBACK_STATUS: FEEDBACK_STATUS,
  };
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`[process_feedback] 执行失败: ${e.message}`);
    process.exit(1);
  });
}
