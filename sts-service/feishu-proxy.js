'use strict';
/**
 * TCG 飞书写操作服务端代理 (V10.34.0)
 * ------------------------------------------------------------------
 * 解决的缺口：
 *   客户端 `js/05-sync.js` 用 app_id/app_secret 直连飞书。只读同步必须保留这条链，
 *   但"谁能改飞书"过去只靠前端 role 判断 —— 组员改一下内存变量就能发写请求。
 *   本模块让所有飞书写请求改为：客户端带登录身份(X-Link-Key) → 服务端校验 admin+rw
 *   → 服务端用环境变量里的 app_secret 换 tenant_access_token → 转发飞书。
 *
 * 安全红线：
 *  - app_secret 只从环境变量读，永不落代码/日志/响应体
 *  - 路径白名单：只放行多维表格记录增改删 + 云空间文件删除，其它一律 400
 *  - tenant_access_token 只在本进程缓存，绝不下发给客户端
 *  - 不做通配转发（禁止任意 host / 任意 path / `..` / 自带 query 串）
 *
 * 可测试性：fetch 与 now 均可注入；require 本文件不触发任何网络或环境依赖。
 */

const FEISHU_BASE = 'https://open.feishu.cn';
const TOKEN_REFRESH_AHEAD_MS = 5 * 60 * 1000; // 提前 5 分钟刷新，避免临界失效

/**
 * 写操作白名单。record_id / app_token / table_id 只接受安全字符集，
 * 不允许 `/`，因此无法用拼接跳出到别的接口。
 */
const WRITE_RULES = [
  // 多维表格：新增单条 / 批量新增 / 批量更新 / 批量删除
  { methods: ['POST'], re: /^\/open-apis\/bitable\/v1\/apps\/[A-Za-z0-9_-]+\/tables\/[A-Za-z0-9_-]+\/records$/ },
  { methods: ['POST'], re: /^\/open-apis\/bitable\/v1\/apps\/[A-Za-z0-9_-]+\/tables\/[A-Za-z0-9_-]+\/records\/batch_(create|update|delete)$/ },
  // 多维表格：改单条 / 删单条
  { methods: ['PUT', 'PATCH', 'DELETE'], re: /^\/open-apis\/bitable\/v1\/apps\/[A-Za-z0-9_-]+\/tables\/[A-Za-z0-9_-]+\/records\/[A-Za-z0-9_-]+$/ },
  // 云空间：删除文件（媒体被移除后清理飞书侧残留）
  { methods: ['DELETE'], re: /^\/open-apis\/drive\/v1\/files\/[A-Za-z0-9_-]+$/ },
];

/** query 只允许这几个键，值只允许字母数字 —— 防止把鉴权参数塞进 URL */
const ALLOWED_QUERY_KEYS = ['type', 'user_id_type'];

class FeishuProxyError extends Error {
  constructor(code, status, message) {
    super(message || code);
    this.name = 'FeishuProxyError';
    this.code = code;
    this.status = status || 400;
  }
}

/** 校验并规范化一次代理请求；不合规直接抛错（fail-closed） */
function assertAllowedRequest(req) {
  const method = String((req && req.method) || 'POST').toUpperCase();
  const rawPath = String((req && req.path) || '');

  if (rawPath.indexOf('..') >= 0 || /[\s?#]/.test(rawPath) || rawPath.charAt(0) !== '/') {
    throw new FeishuProxyError('bad_path', 400);
  }
  if (rawPath === '/open-apis/auth/v3/tenant_access_token/internal') {
    // 换 token 是服务端内部动作，客户端不得触发，防止拿到 token 后绕开代理
    throw new FeishuProxyError('forbidden_path', 403);
  }
  const hit = WRITE_RULES.some(function (rule) {
    return rule.methods.indexOf(method) >= 0 && rule.re.test(rawPath);
  });
  if (!hit) throw new FeishuProxyError('path_not_allowed', 403);

  return { path: rawPath, method: method };
}

/** 构造查询串（白名单键 + 安全字符） */
function buildQuery(query) {
  if (!query) return '';
  const parts = [];
  ALLOWED_QUERY_KEYS.forEach(function (k) {
    const v = query[k];
    if (v === undefined || v === null || v === '') return;
    if (!/^[A-Za-z0-9_-]+$/.test(String(v))) throw new FeishuProxyError('bad_query', 400);
    parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
  });
  return parts.length ? '?' + parts.join('&') : '';
}

/**
 * SCF 运行时可能低于 Node 18（无全局 fetch），用 https 模块兜底。
 * 返回形状与 fetch 的最小交集一致：{ status, text() }，够本模块用。
 */
function nodeHttpsFetch(url, init) {
  const https = require('https');
  const u = new URL(url);
  const body = init && init.body;
  const headers = Object.assign({}, (init && init.headers) || {});
  if (body && headers['Content-Length'] === undefined) {
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  return new Promise(function (resolve, reject) {
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: (init && init.method) || 'GET',
      headers: headers,
      timeout: 15000,
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, text: async function () { return text; } });
      });
    });
    req.on('timeout', function () { req.destroy(new Error('feishu request timeout')); });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** 默认 fetch：优先全局 fetch（Node18+），否则 https 兜底 */
function defaultFetch() {
  if (typeof fetch === 'function') return fetch;
  return nodeHttpsFetch;
}

let _tokenCache = { token: '', expireAt: 0, cachedFor: '' };

function resetTokenCache() { _tokenCache = { token: '', expireAt: 0, cachedFor: '' }; }

/**
 * 取 tenant_access_token（进程内缓存，约 2 小时有效）
 * @param {{appId:string, appSecret:string, fetchImpl?:Function, now?:Function}} opts
 */
async function getTenantToken(opts) {
  const appId = opts.appId;
  const appSecret = opts.appSecret;
  const fetchImpl = opts.fetchImpl || defaultFetch();
  const now = opts.now || Date.now;

  if (!appId || !appSecret) throw new FeishuProxyError('feishu_not_configured', 503);
  if (_tokenCache.token && _tokenCache.cachedFor === appId && now() < _tokenCache.expireAt) {
    return _tokenCache.token;
  }

  const res = await fetchImpl(FEISHU_BASE + '/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text || '{}'); } catch (_) { data = {}; }
  if (!data || data.code !== 0 || !data.tenant_access_token) {
    // 只回错误码，不回飞书原始响应（可能含凭据相关提示）
    throw new FeishuProxyError('feishu_auth_failed', 502, 'feishu_auth_failed code=' + ((data && data.code) || 'unknown'));
  }
  const ttl = Number(data.expire) > 0 ? Number(data.expire) * 1000 : 7200 * 1000;
  _tokenCache = {
    token: data.tenant_access_token,
    expireAt: now() + Math.max(ttl - TOKEN_REFRESH_AHEAD_MS, 60 * 1000),
    cachedFor: appId,
  };
  return _tokenCache.token;
}

/**
 * 代理一次飞书写请求
 * @returns {Promise<{ok:boolean,status:number,data:any}>}
 */
async function proxyRequest(opts) {
  const norm = assertAllowedRequest({ path: opts.path, method: opts.method });
  const qs = buildQuery(opts.query);
  const token = await getTenantToken(opts);
  const fetchImpl = opts.fetchImpl || defaultFetch();

  const init = {
    method: norm.method,
    headers: { Authorization: 'Bearer ' + token },
  };
  if (opts.body !== undefined && opts.body !== null && norm.method !== 'DELETE') {
    init.headers['Content-Type'] = 'application/json; charset=utf-8';
    init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }

  const res = await fetchImpl(FEISHU_BASE + norm.path + qs, init);
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (_) { data = text; }
  return { ok: res.status >= 200 && res.status < 300, status: res.status, data: data };
}

module.exports = {
  FEISHU_BASE,
  WRITE_RULES,
  _internals: { defaultFetch: defaultFetch, nodeHttpsFetch: nodeHttpsFetch },
  ALLOWED_QUERY_KEYS,
  FeishuProxyError,
  assertAllowedRequest,
  buildQuery,
  getTenantToken,
  proxyRequest,
  resetTokenCache,
  _tokenCacheRef: function () { return _tokenCache; },
};
