'use strict';
/**
 * ============================================================
 * 反馈闭环共用库 V1.0 (V10.33.0 需求2)
 * ============================================================
 * 用途: 给「审批派发(process_feedback_approval.js)」与「修复执行
 *      (ai_fix_apply.js / workflow 侧回写)」提供同一套飞书读写能力,
 *      避免三份脚本各自拼 HTTP 参数导致字段名/状态值漂移。
 *
 * 设计约束:
 *   1) 只用 Node 内置 https/http(沙箱代理会篡改 fetch, 见 process_feedback.js 注释)。
 *   2) 状态值与字段名与 js/10-feedback.js、scripts/process_feedback.js 保持一致。
 *   3) 写不存在的字段飞书**静默丢弃**, 故所有写入前都做字段存在性检查并点名报错。
 * ============================================================
 */

const https = require('https');
const http = require('http');

const FEISHU_API = 'https://open.feishu.cn/open-apis';

const CFG = {
  APP_ID: process.env.FEISHU_APP_ID || '',
  APP_SECRET: process.env.FEISHU_APP_SECRET || '',
  BASE_APP_TOKEN: process.env.FEISHU_BASE_APP_TOKEN || 'Rv29b7CMAaKXj3sH2RBcRS5rnWb',
  TABLE_ID: process.env.FEISHU_FEEDBACK_TABLE_ID || 'tblxq32PwxKuUXOg',
  CHAT_ID: process.env.FEISHU_FEEDBACK_CHAT_ID || '',
  DOC_URL: process.env.FEISHU_DOC_URL || 'https://taicanggang.github.io/poweroff-guide/demo.html',
};

const STATUS = Object.freeze({
  PENDING: '待处理',
  ANALYZING: '分析中',
  FIXING: '修复中',
  FIXED: '已修复',
  FAILED: '修复失败',
});

/** 审批/修复/发版闭环字段(飞书多维表必须存在, 否则回写会被静默丢弃) */
const LOOP_FIELDS = [
  'AI修复方案', '审批决定', '审批人', '审批时间',
  '修复分支', '修复PR链接', '门禁结果', '发版Tag',
];

function req(method, urlStr, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'http:' ? http : https;
    const data = body ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const options = {
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + (u.search || ''),
      method,
      headers: Object.assign({ 'User-Agent': 'tcg-feedback-loop/1.0' }, headers || {}),
    };
    if (data) options.headers['Content-Type'] = 'application/json';
    const r = lib.request(options, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(d || '{}') }); }
        catch (e) { reject(new Error('JSON解析失败(' + urlStr + '): ' + d.slice(0, 200))); }
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

async function getToken() {
  if (!CFG.APP_ID || !CFG.APP_SECRET) {
    throw new Error('缺少 FEISHU_APP_ID / FEISHU_APP_SECRET');
  }
  const r = await req('POST', FEISHU_API + '/auth/v3/tenant_access_token/internal', null,
    { app_id: CFG.APP_ID, app_secret: CFG.APP_SECRET });
  if (!r.body || r.body.code !== 0) throw new Error('飞书认证失败: ' + JSON.stringify(r.body).slice(0, 300));
  return r.body.tenant_access_token;
}

async function feishu(token, path, options) {
  const opt = options || {};
  const r = await req(opt.method || 'GET', FEISHU_API + path, Object.assign({
    Authorization: 'Bearer ' + token,
  }, opt.headers || {}), opt.body);
  const b = r.body || {};
  if (b.code !== 0) throw new Error('飞书请求失败 ' + path + ': ' + (b.msg || JSON.stringify(b).slice(0, 300)));
  return b.data;
}

async function listFields(token) {
  const data = await feishu(token,
    '/bitable/v1/apps/' + CFG.BASE_APP_TOKEN + '/tables/' + CFG.TABLE_ID + '/fields?page_size=200');
  return (data.items || []).map((it) => it.field_name).filter(Boolean);
}

function checkFields(actual, required) {
  const a = Array.isArray(actual) ? actual : [];
  const need = Array.isArray(required) ? required : [];
  const missing = need.filter((n) => a.indexOf(n) < 0);
  return { ok: missing.length === 0, missing };
}

/** 拉全部反馈记录(自动翻页, 上限 20 页 = 4000 条, 防失控) */
async function listRecords(token, maxPages) {
  const cap = maxPages || 20;
  let pageToken = '';
  const out = [];
  for (let i = 0; i < cap; i++) {
    const qs = 'page_size=200' + (pageToken ? '&page_token=' + encodeURIComponent(pageToken) : '');
    const data = await feishu(token,
      '/bitable/v1/apps/' + CFG.BASE_APP_TOKEN + '/tables/' + CFG.TABLE_ID + '/records?' + qs);
    out.push.apply(out, data.items || []);
    if (!data.has_more || !data.page_token) break;
    pageToken = data.page_token;
  }
  return out;
}

async function updateRecord(token, recordId, fields) {
  await feishu(token,
    '/bitable/v1/apps/' + CFG.BASE_APP_TOKEN + '/tables/' + CFG.TABLE_ID + '/records/' + recordId,
    { method: 'PUT', body: JSON.stringify({ fields }) });
}

/** 飞书群通知(未配置 CHAT_ID 时静默跳过, 返回 false 供调用方判断) */
async function notifyChat(token, text) {
  if (!CFG.CHAT_ID) return false;
  await feishu(token, '/im/v1/messages?receive_id_type=chat_id', {
    method: 'POST',
    body: JSON.stringify({ receive_id: CFG.CHAT_ID, msg_type: 'text', content: JSON.stringify({ text }) }),
  });
  return true;
}

/** 拍平飞书富文本/链接字段, 取纯文本 */
function flat(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) {
    return v.map((x) => (typeof x === 'object' && x ? (x.text || x.link || '') : flat(x))).join('');
  }
  if (typeof v === 'object') return v.text || v.link || v.name || '';
  return String(v);
}

module.exports = {
  CFG, STATUS, LOOP_FIELDS,
  req, getToken, feishu, listFields, checkFields, listRecords, updateRecord, notifyChat, flat,
};
