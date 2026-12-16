/* ===========================================================
 * 模块: 12-bitable.js  飞书多维表格操作封装 V1.0 (V10.15.0)
 * ===========================================================
 * 依赖: feishu-api.js → window.FeishuAPI
 * 用途: 问题反馈数据写入/查询、截图上传
 * =========================================================== */
(function(){
'use strict';

const BASE_APP_TOKEN = (window.TCG_CONFIG&&window.TCG_CONFIG.BASE_APP_TOKEN)||'Rv29b7CMAaKXj3sH2RBcRS5rnWb';
const FEEDBACK_TABLE_ID = (window.TCG_CONFIG&&window.TCG_CONFIG.FEEDBACK_TABLE_ID)||'tblxq32PwxKuUXOg';
const SCREENSHOT_FOLDER = '问题反馈截图';

let _screenshotFolderToken = null;

/**
 * 判断飞书API是否可用(安卓端可用,网页端镜像模式不可用)
 */
function isAvailable() {
  if (!window.FeishuAPI) return false;
  try {
    return window.FeishuAPI.isConfigReady();
  } catch (e) { return false; }
}

/**
 * 写入一条反馈记录到多维表格
 * @param {Object} fields 反馈字段对象
 * @returns {Promise<Object>} record对象
 */
async function addFeedbackRecord(fields) {
  if (!window.FeishuAPI) throw new Error('飞书API不可用');
  return await window.FeishuAPI.bitableCreateRecord(BASE_APP_TOKEN, FEEDBACK_TABLE_ID, fields);
}

/**
 * 查询反馈列表
 * @param {Object} opts { pageSize, pageToken }
 * @returns {Promise<Array>} items数组,每项含 record_id 与 fields
 */
async function listFeedbackRecords(opts) {
  if (!window.FeishuAPI) throw new Error('飞书API不可用');
  opts = opts || {};
  return await window.FeishuAPI.bitableListRecords(
    BASE_APP_TOKEN, FEEDBACK_TABLE_ID, { pageSize: opts.pageSize || 50 }
  );
}

/**
 * 组长更新反馈状态 - V10.15.11 / V10.16.7 状态流转对齐
 * @param {string} recordId 云端记录id(listFeedbackRecords返回项的record_id)
 * @param {string} status 新状态: 待处理(AI分析后)/已处理(组长确认处理好)
 * @returns {Promise<Object>} 更新后的record
 */
async function updateFeedbackStatus(recordId, status) {
  if (!window.FeishuAPI) throw new Error('飞书API不可用');
  return await window.FeishuAPI.bitableUpdateRecord(
    BASE_APP_TOKEN, FEEDBACK_TABLE_ID, recordId, { '状态': status }
  );
}

/**
 * V10.33.0 需求2: 通用字段更新(组长审批等)
 * 只传需要改的字段,避免整行覆盖丢数据;调用方负责字段名与飞书表结构一致。
 * @param {string} recordId
 * @param {Object} fields 如 { '审批决定':'同意执行', '审批人':'张三' }
 */
async function updateFeedbackFields(recordId, fields) {
  if (!window.FeishuAPI) throw new Error('飞书API不可用');
  if (!recordId) throw new Error('缺少 recordId');
  if (!fields || !Object.keys(fields).length) throw new Error('没有要更新的字段');
  return await window.FeishuAPI.bitableUpdateRecord(
    BASE_APP_TOKEN, FEEDBACK_TABLE_ID, recordId, fields
  );
}

/**
 * V10.33.0 需求2: 组长审批 AI 方案
 * 审批决定写入飞书「审批决定」单选/文本字段 + 「审批人」「审批时间」,
 * 云端 .github/workflows/ai-feedback-execute.yml 轮询读取后进入开发流程。
 * @param {string} recordId
 * @param {'同意执行'|'拒绝执行'} decision
 * @param {string} approver 审批人显示名
 */
async function approveFeedbackFix(recordId, decision, approver) {
  var d = String(decision || '');
  if (d !== '同意执行' && d !== '拒绝执行') throw new Error('审批决定只能是「同意执行」或「拒绝执行」');
  return await updateFeedbackFields(recordId, {
    '审批决定': d,
    '审批人': String(approver || ''),
    '审批时间': new Date().toISOString(),
  });
}

/**
 * 获取/创建截图存放目录token
 */
async function getScreenshotFolderToken() {
  if (_screenshotFolderToken) return _screenshotFolderToken;
  if (!window.FeishuAPI) throw new Error('飞书API不可用');

  // 获取APP数据备份目录
  const dataFolder = await window.FeishuAPI.getDataFolderToken();
  // 在其下创建/获取问题反馈截图目录
  // 先尝试查找
  const list = await window.FeishuAPI.driveListFiles(dataFolder);
  let folder = list.find(f => f.name === SCREENSHOT_FOLDER && f.type === 'folder');
  if (!folder) {
    // 创建目录(用drive v1 folders API)
    const token = await window.FeishuAPI.getTenantToken();
    const resp = await fetch('https://open.feishu.cn/open-apis/drive/v1/files/create_folder', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token,
      },
      body: JSON.stringify({
        name: SCREENSHOT_FOLDER,
        folder_token: dataFolder,
      }),
    });
    const d = await resp.json();
    if (d.code !== 0) throw new Error('创建截图目录失败: ' + d.msg);
    _screenshotFolderToken = d.data.token;
  } else {
    _screenshotFolderToken = folder.token;
  }
  return _screenshotFolderToken;
}

/**
 * 上传反馈截图到飞书云盘
 * @param {Blob} blob
 * @param {string} fileName
 * @returns {Promise<string>} file_token
 */
async function uploadScreenshot(blob, fileName) {
  if (!window.FeishuAPI) throw new Error('飞书API不可用');
  const folderToken = await getScreenshotFolderToken();
  const result = await window.FeishuAPI.driveUploadFile(folderToken, fileName, blob);
  return result.file_token || result.token;
}

// 暴露到全局
window.FeedbackBase = {
  BASE_APP_TOKEN,
  FEEDBACK_TABLE_ID,
  isAvailable,
  addFeedbackRecord,
  listFeedbackRecords,
  updateFeedbackStatus,
  updateFeedbackFields,
  approveFeedbackFix,
  uploadScreenshot,
};

})();
