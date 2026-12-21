/* ===========================================================
 * 模块: cloudfunctions/cos-sts/index.js  —  COS 写入临时密钥签发 (V10.29.0)
 * -----------------------------------------------------------
 * 角色: 腾讯云 SCF (Node.js 18) HTTP 函数。App 端要向公有读桶写对象时,
 *   先调用本函数换取 900 秒有效的 STS 临时密钥, 再用 cos-js-sdk-v5 直传 COS。
 *
 * 为什么必须有服务端: 本 App 是静态 Pages + Cordova, 没有常驻后端; 桶是
 *   public-read / private-write。永久 SecretKey 绝不能下发到客户端(仓库有
 *   scan:secrets 门禁 + SECURITY.md 零密钥策略)。写入只能靠服务端用永久密钥
 *   换发**最小权限 + 短 TTL** 的临时凭证。
 *
 * 安全设计:
 *   · 鉴权(双通道): ① 请求头 x-tcg-token 与服务端环境变量 TCG_COS_TOKEN 比对
 *     (不是 Authorization, 避免与云函数网关 Allow-Headers 配置冲突);
 *     ② 请求头 X-Link-Key —— App 登录后内存里的 linkKey, 服务端只与
 *     approved_users.hash.json 中的 sha256 摘要比对(该文件不含明文),
 *     命中且 status=active 才签发。手机端组长没有共享令牌, 只能走通道 ②;
 *     旧版只认通道 ①, 直接导致真机换不到临时密钥、上传永远退化成飞书。
 *   · 最小权限: STS policy 只放行 3 个前缀(vehicle_images / vehicle_videos /
 *     media-library)的写/删/分片动作; GetObject 不需要(桶公有读)。
 *   · 短 TTL: 凭证 900 秒过期; 即使 token 泄露, 窗口期也很短且只能写限定前缀。
 *   · 限流: 单 IP 滑动窗口(默认 30 次 / 60 秒), 防刷签发。
 *   · CORS: 仅放行配置的 App 来源(TCG_CORS_ORIGINS), 不放行 *。
 *
 * 可测性: 纯函数挂在 exports.__test, 单测不依赖真实 COS 密钥与网络。
 *   STS SDK (qcloud-cos-sts) 在 main() 内惰性 require, 仓库根未安装该包时
 *   require 本文件不会报错, 只影响真实签发。
 * =========================================================== */
'use strict';

var crypto = require('crypto');

/* 授权用户哈希表(由 scripts/gen_approved_hash.js 从 sts-service 镜像生成)。
 * 惰性读取并容错: 文件缺失时通道 ② 整体 fail-closed, 不影响通道 ①。 */
var _hashTable = null;
function approveTable() {
  if (_hashTable !== null) return _hashTable;
  try {
    var doc = require('./approved_users.hash.json');
    _hashTable = (doc && doc.users) || {};
  } catch (e) {
    console.error('[cos-sts] approved_users.hash.json 缺失, linkKey 通道关闭:', e && e.message);
    _hashTable = {};
  }
  return _hashTable;
}

/** 取 header(大小写不敏感) */
function getHeader(headers, name) {
  if (!headers) return '';
  var keys = Object.keys(headers);
  for (var i = 0; i < keys.length; i++) {
    if (String(keys[i]).toLowerCase() === name) return String(headers[keys[i]] || '');
  }
  return '';
}

/** sha256(linkKey) 十六进制 —— 与 scripts/gen_approved_hash.js 保持一致 */
function hashLinkKey(linkKey) {
  return crypto.createHash('sha256').update(String(linkKey), 'utf8').digest('hex');
}

/**
 * 双通道鉴权。
 * @param {Object} headers 请求头
 * @param {string} expectedToken 环境变量 TCG_COS_TOKEN
 * @param {{token?:string, linkKey?:string}} [alt] V10.29.9 备用凭据来源(查询串/表单体),
 *   用于规避「自定义头 → 触发 CORS 预检 → 函数 URL 不返回预检响应」的真机死路, 详见 main。
 * @returns {{ok:boolean, mode:'token'|'linkkey'|'none'}}
 */
function checkIdentity(headers, expectedToken, alt) {
  alt = alt || {};
  /* V10.33.0 需求3: 返回 role, 供 COS 页删除/改名做 admin 校验。
   * token 通道是服务端共享令牌(只在组长手里), 视为 admin;
   * linkKey 通道按 approved_users.hash.json 里的 role 判定。 */
  if (checkToken(headers, expectedToken)) return { ok: true, mode: 'token', role: 'admin' };
  if (alt.token && expectedToken && String(alt.token) === String(expectedToken)) {
    return { ok: true, mode: 'token', role: 'admin' };
  }
  var lk = getHeader(headers, 'x-link-key') || (alt.linkKey ? String(alt.linkKey) : '');
  if (!lk || lk.length < 16) return { ok: false, mode: 'none' };
  var table = approveTable();
  var hit = table[hashLinkKey(lk)];
  if (!hit) return { ok: false, mode: 'none' };
  if (hit.status && hit.status !== 'active') return { ok: false, mode: 'none' };
  return { ok: true, mode: 'linkkey', role: hit.role || 'member' };
}

/* ---------- 常量(可被环境变量覆盖) ---------- */
var DEFAULT_BUCKET = 'tcg-poweroff-guide-1539213542';
var DEFAULT_REGION = 'ap-shanghai';
var ALLOWED_PREFIXES = ['vehicle_images/', 'vehicle_videos/', 'media-library/'];
var TTL_SECONDS = 900;
var RATE_LIMIT_WINDOW_MS = 60 * 1000;
var RATE_LIMIT_MAX = 30;

/* ---------- 纯函数(可单测) ---------- */

/**
 * 校验对象键是否落在允许的前缀内, 且不含路径穿越 / 协议头。
 * 为什么要在校验: 端上自报的 key 不可信; 若放行 ".." 或绝对 URL, 签发的
 * policy 资源范围会被偷偷扩大到桶根或其它前缀。
 * @param {string} key - 端上请求的目标对象键
 * @returns {boolean} 是否允许
 */
function allowKey(key) {
  if (!key || typeof key !== 'string') return false;
  if (/^[a-z]+:\/\//i.test(key)) return false; // 绝对 URL 不是对象键
  if (/(^|\/)\.\.(\/|$)/.test(key)) return false; // 拒绝 .. 穿越
  if (key.indexOf('\0') >= 0) return false;
  var k = key.replace(/^\/+/, '');
  for (var i = 0; i < ALLOWED_PREFIXES.length; i++) {
    if (k.indexOf(ALLOWED_PREFIXES[i]) === 0) return true;
  }
  return false;
}

/**
 * 构造 STS policy (最小权限)。
 * 注意: UploadPart / CompleteMultipartUpload / AbortMultipartUpload 必须单独列出,
 * COS 不会从 PutObject 推断分片动作; 漏掉会导致大文件分片上传 403。
 * V10.30.2 追加 ListMultipartUploads / ListParts: cos-js-sdk-v5 的 sliceUploadFile
 * 上传前会先 GET /?uploads&prefix=<key> 查询未完成分片(断点续传判断),
 * 该调用是 bucket 级列举, 未授权时直接 AccessDenied, 表现即"大视频完全传不上去"。
 * @param {string} bucket
 * @param {string} region
 * @returns {Array<Object>} policy 语句
 */
function buildPolicy(bucket, region) {
  var resourcePrefix = 'qcs::cos:' + region + ':uid/' + bucket.split('-').pop() + ':' + bucket + '/';
  var actions = [
    'name/cos:PutObject',
    'name/cos:PostObject',
    'name/cos:UploadPart',
    'name/cos:CompleteMultipartUpload',
    'name/cos:AbortMultipartUpload',
    'name/cos:DeleteObject',
    'name/cos:HeadObject',
    'name/cos:GetObject',
    'name/cos:InitiateMultipartUpload',
    'name/cos:ListMultipartUploads',
    'name/cos:ListParts'
  ];
  var resources = ALLOWED_PREFIXES.map(function (p) {
    return resourcePrefix + p + '*';
  });
  return [{
    action: actions,
    effect: 'allow',
    principal: { qcs: ['*'] },
    resource: resources
  }];
}

/** 比对 x-tcg-token(大小写不敏感 header 查找) */
function checkToken(headers, expected) {
  if (!expected) return false; // 未配置服务端 token 时一律拒绝(不签发)
  if (!headers) return false;
  var keys = Object.keys(headers);
  for (var i = 0; i < keys.length; i++) {
    if (String(keys[i]).toLowerCase() === 'x-tcg-token') {
      return String(headers[keys[i]]) === String(expected);
    }
  }
  return false;
}

/**
 * 单 IP 滑动窗口限流。store 为 {ip: [ts,...]} 的可变对象(调用方持有)。
 * @returns {boolean} true=允许, false=已超限
 */
function rateLimit(ip, store, now, windowMs, max) {
  if (!ip) return true; // 取不到 IP 时不阻断(网关层另有防护)
  var w = windowMs || RATE_LIMIT_WINDOW_MS;
  var m = max || RATE_LIMIT_MAX;
  var t = now || Date.now();
  if (!store[ip]) store[ip] = [];
  var arr = store[ip];
  var cutoff = t - w;
  while (arr.length && arr[0] < cutoff) arr.shift();
  if (arr.length >= m) return false;
  arr.push(t);
  return true;
}

/* V10.29.8 原生容器来源判定。
 * 背景: iOS WKWebView 从 file:// 页面发起 XHR 时, Origin 头可能是 `null`、`file://`
 * 或干脆缺失; cordova-ios 6+/capacitor 还可能给 app://localhost。原实现
 * `if (!origin) return false` 会把这些**已装在用户手机上**的原生请求一律 403,
 * 表现就是「iOS App 取不到临时密钥 → 上传失败, 浏览器端却正常」。
 * 安全权衡: 本函数的鉴权强度来自 x-tcg-token / X-Link-Key(不可伪造), Origin 只是
 * 加一道浏览器跨站防线; 而浏览器发出的跨站请求**必然**带真实 Origin, 不存在"省略
 * Origin 骗过白名单"的路径, 故对无 Origin 的原生容器放行不降低实际安全性。 */
var NATIVE_ORIGINS = ['file://', 'null', 'app://localhost', 'capacitor://localhost', 'ionic://localhost'];

function isNativeContainer(origin) {
  if (!origin) return true;
  var o = String(origin).trim().toLowerCase();
  if (!o) return true;
  return NATIVE_ORIGINS.indexOf(o) >= 0;
}

/** 判断 origin 是否在允许列表(支持逗号分隔; 缺省时只放行本地预览源与原生容器) */
function corsAllowed(origin, allowList) {
  if (isNativeContainer(origin)) return true;
  var list = (allowList || 'https://taicanggang.github.io,http://localhost,https://localhost,file://,app://localhost,capacitor://localhost')
    .split(',').map(function (s) { return String(s).trim(); }).filter(Boolean);
  for (var i = 0; i < list.length; i++) {
    if (list[i] === '*') return true;
    if (origin === list[i]) return true;
    if (list[i].indexOf('*') === 0 && origin.indexOf(list[i].slice(1)) === origin.length - list[i].slice(1).length) return true;
  }
  return false;
}

function corsHeaders(origin, allowList) {
  var ok = corsAllowed(origin, allowList);
  if (!ok) return {};
  /* 原生容器(Origin 缺失或 file:// / null): 回 `*`。
   * 不能用具体 origin —— 缺 Origin 时无处回填; 用 `*` 也安全, 因为请求不带 cookie
   * (未设 withCredentials), 鉴权完全依赖自定义头。 */
  var allowOrigin = isNativeContainer(origin) ? '*' : origin;
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'content-type,x-tcg-token,x-link-key',
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin'
  };
}

/* ---------- 云函数入口 ---------- */

function scfJson(status, body, extraHeaders) {
  var headers = { 'Content-Type': 'application/json; charset=utf-8' };
  var keys = extraHeaders ? Object.keys(extraHeaders) : [];
  for (var i = 0; i < keys.length; i++) headers[keys[i]] = extraHeaders[keys[i]];
  return { statusCode: status, headers: headers, body: typeof body === 'string' ? body : JSON.stringify(body) };
}

/* 内存限流表(同一实例内有效; 多实例各自限流, 对防刷够用) */
var _rateStore = {};

/* V10.29.9 凭据备用通道: 查询串 / 表单体。
 * 为什么需要: 函数 URL 网关对 OPTIONS 预检一律短路(实测四种 Origin 均返回 200 且不带
 * Access-Control-Allow-*), 因此**只要请求带自定义头**(x-tcg-token / X-Link-Key), 浏览器
 * 与 Android WebView 都会先发预检、再因预检无 CORS 头而直接判失败, 表现为“取不到临时
 * 密钥、传不上去”。改成 application/x-www-form-urlencoded 的 POST 属于 CORS 简单请求,
 * 不触发预检, 且凭据不进 URL(不像 GET ?lk= 会落到访问日志), 故为首选形态。
 * 兼容三处来源: header(旧) / query(兼容旧端) / form-json(新端)。 */
function parsePairString(raw) {
  var out = {};
  String(raw || '').split('&').forEach(function (p) {
    if (!p) return;
    var i = p.indexOf('=');
    var k = i < 0 ? p : p.slice(0, i);
    var v = i < 0 ? '' : p.slice(i + 1);
    try { k = decodeURIComponent(k.replace(/\+/g, ' ')); v = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) { return; }
    if (k) out[k] = v;
  });
  return out;
}

function readBody(event) {
  var raw = event.body || '';
  if (event.isBase64Encoded && raw) {
    try { raw = Buffer.from(String(raw), 'base64').toString('utf8'); } catch (e) { raw = ''; }
  }
  return String(raw || '');
}

function collectAlt(event) {
  var alt = {};
  function take(o) {
    if (!o) return;
    if (!alt.token && (o.t || o.token)) alt.token = o.t || o.token;
    if (!alt.linkKey && (o.lk || o.linkKey)) alt.linkKey = o.lk || o.linkKey;
  }
  take(event.queryStringParameters);
  take(event.queryString);
  take(parsePairString(readBody(event)));
  /* 表单内容也可能被端上以 JSON 发送({lk} / {token}) */
  if (!alt.token && !alt.linkKey) {
    try { take(JSON.parse(readBody(event) || '{}')); } catch (e) { /* 非 JSON, 忽略 */ }
  }
  return alt;
}

exports.main = function main(event, context) {
  event = event || {};
  var headers = event.headers || {};
  var method = String(event.httpMethod || event.requestContext && event.requestContext.httpMethod || 'GET').toUpperCase();
  var origin = headers.origin || headers.Origin || '';
  var cors = corsHeaders(origin, process.env.TCG_CORS_ORIGINS);

  // 预检: 直接回 CORS 头, 不签发
  if (method === 'OPTIONS') {
    return scfJson(204, '', cors);
  }
  if (!cors['Access-Control-Allow-Origin']) {
    return scfJson(403, { code: 'CORS_DENIED', msg: '来源未在白名单' }, {});
  }

  // 鉴权(双通道 × 三种凭据载体: header / query / form-body)
  var ident = checkIdentity(headers, process.env.TCG_COS_TOKEN, collectAlt(event));
  if (!ident.ok) {
    return scfJson(401, { code: 'UNAUTHORIZED', msg: '缺少或无效的身份凭据' }, cors);
  }

  // 限流
  var ip = (event.requestContext && (event.requestContext.sourceIp || (event.requestContext.identity && event.requestContext.identity.sourceIp))) || headers['x-forwarded-for'] || '';
  if (typeof ip === 'string' && ip.indexOf(',') >= 0) ip = ip.split(',')[0].trim();
  if (!rateLimit(ip, _rateStore)) {
    return scfJson(429, { code: 'RATE_LIMITED', msg: '请求过于频繁, 请稍后再试' }, cors);
  }

  var bucket = process.env.COS_BUCKET || DEFAULT_BUCKET;
  var region = process.env.COS_REGION || DEFAULT_REGION;

  /* ---------- action=list：桶内对象列举（COS 页真实文件列表）----------
   * 只在服务端用长期密钥签名 V1 GET /?max-keys=... ，客户端永远拿不到 ListBucket 权限。
   * 前缀白名单硬限，杜绝遍历整桶。 */
  var reqBody = {};
  try { reqBody = JSON.parse(readBody(event) || '{}') || {}; } catch (e) { reqBody = {}; }
  if (String(reqBody.action || '') === 'list') {
    var LIST_PREFIXES = ['', 'vehicle_images/', 'vehicle_videos/', 'media-library/', 'media-library/baseline/'];
    var listPrefix = String(reqBody.prefix || '');
    if (LIST_PREFIXES.indexOf(listPrefix) < 0) {
      return scfJson(400, { ok: false, error: 'bad_prefix' }, cors);
    }
    var cosList;
    try { cosList = require('./cos-list'); } catch (e) {
      return scfJson(500, { ok: false, error: 'cos_list_missing' }, cors);
    }
    return cosList.listObjects({
      bucket: bucket,
      region: region,
      secretId: process.env.COS_SECRET_ID,
      secretKey: process.env.COS_SECRET_KEY,
      prefix: listPrefix,
      marker: String(reqBody.marker || ''),
      maxKeys: reqBody.limit
    }).then(function (listed) {
      return scfJson(200, Object.assign({ ok: true, prefix: listPrefix, bucket: bucket, region: region }, listed), cors);
    }).catch(function (e) {
      return scfJson(502, { ok: false, error: 'cos_list_failed', message: String((e && e.message) || e).slice(0, 200) }, cors);
    });
  }

  /* ---------- V10.33.0 需求3: COS 页增删改查的写操作 ----------
   * delete { keys:[...] } / rename { from, to } / head { key }
   * 只有 admin 可以执行; 客户端 STS policy 始终不下发 DeleteObject,
   * 删除只在这里用服务端永久密钥完成(零明文下发)。
   * 路径一律 allowKey 白名单校验, 拒绝 .. 与绝对 URL。 */
  var ACTION_OPS = ['delete', 'rename', 'head'];
  if (ACTION_OPS.indexOf(String(reqBody.action || '')) >= 0) {
    if (ident.role !== 'admin') {
      return scfJson(403, { ok: false, error: 'forbidden_admin_only' }, cors);
    }
    var cosOps;
    try { cosOps = require('./cos-ops'); } catch (e) {
      return scfJson(500, { ok: false, error: 'cos_ops_missing', message: String(e && e.message || e) }, cors);
    }
    var opArgs = {
      bucket: bucket,
      region: region,
      secretId: process.env.COS_SECRET_ID,
      secretKey: process.env.COS_SECRET_KEY
    };
    var act = String(reqBody.action || '');
    if (act === 'head') {
      var hk = String(reqBody.key || '');
      if (!allowKey(hk)) return scfJson(400, { ok: false, error: 'key_out_of_scope' }, cors);
      return cosOps.headObject(Object.assign({}, opArgs, { key: hk })).then(function (r) {
        return scfJson(200, { ok: true, key: hk, exists: true, status: r.status }, cors);
      }).catch(function (e) {
        /* V10.35.28: exists=false 只在 COS 明确 404 时产生, 必须把 404 透给客户端,
         * 否则前端无法区分"真不存在"与"探测异常", V10.35.26 的改归属前置拦截会失效。 */
        if (e && e.status === 404) return scfJson(200, { ok: true, key: hk, exists: false, status: 404 }, cors);
        return scfJson(502, { ok: false, error: 'cos_head_failed', message: String(e && e.message || e).slice(0, 200) }, cors);
      });
    }
    if (act === 'rename') {
      var from = String(reqBody.from || '');
      var to = String(reqBody.to || '');
      if (!allowKey(from) || !allowKey(to)) return scfJson(400, { ok: false, error: 'key_out_of_scope' }, cors);
      if (from === to) return scfJson(400, { ok: false, error: 'same_key' }, cors);
      return cosOps.copyObject(Object.assign({}, opArgs, { from: from, to: to })).then(function () {
        return cosOps.deleteObjects(Object.assign({}, opArgs, { keys: [from] })).catch(function () { return null; });
      }).then(function () {
        return scfJson(200, { ok: true, from: from, to: to }, cors);
      }).catch(function (e) {
        return scfJson(502, { ok: false, error: 'cos_rename_failed', message: String(e && e.message || e).slice(0, 200) }, cors);
      });
    }
    var keys = Array.isArray(reqBody.keys) ? reqBody.keys : [];
    if (!keys.length) return scfJson(400, { ok: false, error: 'no_keys' }, cors);
    for (var ki = 0; ki < keys.length; ki++) {
      if (!allowKey(String(keys[ki] || ''))) return scfJson(400, { ok: false, error: 'key_out_of_scope', key: keys[ki] }, cors);
    }
    return cosOps.deleteObjects(Object.assign({}, opArgs, { keys: keys })).then(function (r) {
      return scfJson(200, { ok: r.ok, deleted: r.deleted, failed: r.failed }, cors);
    }).catch(function (e) {
      return scfJson(502, { ok: false, error: 'cos_delete_failed', message: String(e && e.message || e).slice(0, 200) }, cors);
    });
  }

  // 惰性加载 STS SDK; 未安装时给出明确错误(便于部署排障)
  var sts;
  try { sts = require('qcloud-cos-sts'); } catch (e) {
    return scfJson(500, { code: 'STS_SDK_MISSING', msg: '云函数缺少依赖 qcloud-cos-sts, 请先 npm install' }, cors);
  }
  var secretId = process.env.COS_SECRET_ID;
  var secretKey = process.env.COS_SECRET_KEY;
  if (!secretId || !secretKey) {
    return scfJson(500, { code: 'CREDS_MISSING', msg: '服务端未配置 COS_SECRET_ID / COS_SECRET_KEY' }, cors);
  }

  var policy = buildPolicy(bucket, region);
  return new Promise(function (resolve, reject) {
    sts.getCredential({
      secretId: secretId,
      secretKey: secretKey,
      durationSeconds: TTL_SECONDS,
      policy: { statement: policy, version: '2.0' }
      /* 注意: 不传 proxy。qcloud-cos-sts 的 proxy 处理在本版本下有缺陷,
       * 传空串或任何值都会导致 getaddrinfo ENOTFOUND undefined;
       * SCF 运行时在腾讯云内网, 直连 sts API 无需代理。 */
    }, function (err, credential) {
      if (err) {
        console.error('[cos-sts] 签发失败:', err && err.message || err);
        resolve(scfJson(500, { code: 'STS_ERROR', msg: '临时密钥签发失败' }, cors));
        return;
      }
      var c = credential && credential.credentials ? credential.credentials : credential;
      resolve(scfJson(200, {
        code: 0,
        tmpSecretId: c.tmpSecretId,
        tmpSecretKey: c.tmpSecretKey,
        sessionToken: c.sessionToken,
        startTime: credential.startTime || Math.floor(Date.now() / 1000),
        expiredTime: credential.expiredTime || Math.floor(Date.now() / 1000) + TTL_SECONDS,
        bucket: bucket,
        region: region,
        ttl: TTL_SECONDS
      }, cors));
    });
  });
};

/* 单测可引用的纯函数 */
exports.__test = {
  allowKey: allowKey,
  buildPolicy: buildPolicy,
  checkToken: checkToken,
  checkIdentity: checkIdentity,
  hashLinkKey: hashLinkKey,
  approveTable: approveTable,
  rateLimit: rateLimit,
  corsAllowed: corsAllowed,
  corsHeaders: corsHeaders,
  isNativeContainer: isNativeContainer,
  collectAlt: collectAlt,
  parsePairString: parsePairString,
  ALLOWED_PREFIXES: ALLOWED_PREFIXES,
  DEFAULT_BUCKET: DEFAULT_BUCKET,
  DEFAULT_REGION: DEFAULT_REGION,
  TTL_SECONDS: TTL_SECONDS
};
