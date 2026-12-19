/**
 * COS 服务端写操作（删除 / 复制 / 重命名 / HEAD）—— 零新增依赖
 * ------------------------------------------------------------------
 * 背景（V10.33.0 需求3，用户原话）：
 *   「COS 页的文件除了能浏览, 还要能让我进行增删改查, 便于组长人为干预
 *     出现车型和媒体匹配错误的问题。」
 *
 * 为什么必须走服务端：
 *   policy.js 刻意不向任何客户端角色下发 cos:DeleteObject（防止临时密钥
 *   被拿去清空桶）。因此「组长在 COS 页删文件」只能由云函数用永久密钥
 *   （仅存在 SCF 环境变量）执行，并在执行前校验：admin 身份 + 路径前缀白名单。
 *
 * 签名方式与 cos-list.js 一致（q-sign-algorithm=sha1 手写签名），避免为
 * 几个请求引入整个 cos-nodejs-sdk。
 */

const crypto = require('crypto');
const https = require('https');

function enc(s) {
  return encodeURIComponent(String(s))
    .replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
function hmacSha1(key, data) {
  return crypto.createHmac('sha1', key).update(data, 'utf8').digest('hex');
}
function sha1(data) {
  return crypto.createHash('sha1').update(data, 'utf8').digest('hex');
}
function encodeKeyPath(key) {
  return String(key).split('/').map(enc).join('/');
}

/**
 * 通用 COS 请求（服务端永久密钥）
 * @param {object} o secretId/secretKey/region/bucket/method/key/query/headers/body
 */
function cosRequest(o) {
  const { secretId, secretKey } = o;
  if (!secretId || !secretKey) return Promise.reject(new Error('missing_server_credentials'));
  const region = o.region || 'ap-shanghai';
  const bucket = o.bucket;
  const host = bucket + '.cos.' + region + '.myqcloud.com';
  const method = (o.method || 'GET').toLowerCase();
  const key = String(o.key || '');
  const query = o.query || {};
  const extraHeaders = o.headers || {};

  const paramKeys = Object.keys(query).sort();
  const paramList = paramKeys.map(k => enc(k) + '=' + enc(query[k])).join('&');

  const headers = Object.assign({}, extraHeaders);
  const headerKeys = Object.keys(headers).map(h => h.toLowerCase()).sort();
  const headerList = ['host'].concat(headerKeys).join(';');
  const httpHeaders = ['host=' + enc(host)].concat(
    headerKeys.map(h => h + '=' + enc(headers[h]))
  ).join('&');

  /* 规范的签名为 URL 编码路径。历史上发现：含中文/空格等需要 %XX 转义的 key
   * 在写操作(如 DELETE)上会被 COS 判 403，而纯 ASCII key 正常 —— 说明服务端
   * 校签时按"解码后的路径"取 canonical path。因此这里先按编码路径签名，
   * 若被 403/400 拒绝再按原始路径重签一次，两种口径都在请求侧发编码路径。 */
  const encodedPath = key ? '/' + encodeKeyPath(key) : '/';
  const rawPath = key ? '/' + String(key) : '/';

  function send(signRaw) {
    const pathForSign = signRaw ? rawPath : encodedPath;
    const httpString = method + '\n' + pathForSign + '\n' + paramList + '\n' + httpHeaders + '\n';

    const now = Math.floor(Date.now() / 1000);
    const keyTime = (now - 60) + ';' + (now + 900);
    const signKey = hmacSha1(secretKey, keyTime);
    const signature = hmacSha1(signKey, 'sha1\n' + keyTime + '\n' + sha1(httpString) + '\n');
    const authorization = 'q-sign-algorithm=sha1&q-ak=' + secretId +
      '&q-sign-time=' + keyTime + '&q-key-time=' + keyTime +
      '&q-header-list=' + headerList + '&q-url-param-list=' + paramKeys.join(';') +
      '&q-signature=' + signature;

    const reqHeaders = Object.assign({ Host: host, Authorization: authorization }, headers);
    const reqPath = encodedPath + (paramList ? '?' + paramList : '');

    return new Promise((resolve, reject) => {
      const req = https.request({
        method: method.toUpperCase(),
        host,
        path: reqPath,
        timeout: 15000,
        headers: reqHeaders,
      }, res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', c => { raw += c; });
        res.on('end', () => {
          const status = res.statusCode || 0;
          if (status >= 200 && status < 300) return resolve({ status, body: raw });
          const err = new Error('cos_http_' + status);
          err.status = status;
          err.body = String(raw).slice(0, 400);
          reject(err);
        });
      });
      req.on('timeout', () => { req.destroy(new Error('cos_timeout')); });
      req.on('error', reject);
      if (o.body) req.write(o.body);
      req.end();
    });
  }

  return send(!!o.signRawPath).catch(err => {
    const st = err && err.status;
    const escaped = encodedPath !== rawPath;
    if (escaped && (st === 403 || st === 400)) return send(!o.signRawPath);
    throw err;
  });
}

const PREFIX_WHITELIST = ['vehicle_images/', 'media-library/', 'inbox/'];

function assertAllowedKey(key) {
  const k = String(key || '');
  if (!k || k.length > 512) throw new Error('bad_key');
  if (k.charAt(0) === '/' || k.indexOf('..') >= 0) throw new Error('bad_key');
  for (const p of PREFIX_WHITELIST) {
    if (k.indexOf(p) === 0) return k;
  }
  throw new Error('key_out_of_scope');
}

async function deleteObject(o) {
  const key = assertAllowedKey(o.key);
  return cosRequest(Object.assign({}, o, { method: 'DELETE', key }));
}

async function headObject(o) {
  const key = assertAllowedKey(o.key);
  return cosRequest(Object.assign({}, o, { method: 'HEAD', key }));
}

async function copyObject(o) {
  const from = assertAllowedKey(o.from);
  const to = assertAllowedKey(o.to);
  const region = o.region || 'ap-shanghai';
  const bucketWithAppid = o.bucket + '.cos.' + region + '.myqcloud.com';
  /* x-cos-copy-source 的官方格式是 `<bucket>.cos.<region>.myqcloud.com/<URL编码的对象键>`，
   * 带 `https://` 前缀会被 COS 判为 InvalidCopySource 并返回 400 —— 这是 V10.35.15
   * 上「COS 页改名必失败(cos_http_400)」的根因。对象键必须逐段 URL encode。 */
  const src = bucketWithAppid + '/' + encodeKeyPath(from);
  return cosRequest(Object.assign({}, o, {
    method: 'PUT',
    key: to,
    headers: Object.assign({}, o.headers || {}, { 'x-cos-copy-source': src }),
  }));
}

/**
 * 批量删除（单次最多 20 个，失败逐条返回，不做"部分成功当整体成功"）
 * @returns {Promise<{ok:boolean, deleted:Array, failed:Array}>}
 */
async function deleteObjects(o) {
  const keys = Array.isArray(o.keys) ? o.keys.slice(0, 20) : [];
  const deleted = [];
  const failed = [];
  for (const k of keys) {
    try {
      await deleteObject(Object.assign({}, o, { key: k }));
      deleted.push(k);
    } catch (e) {
      failed.push({ key: k, error: (e && e.message) || String(e), status: e && e.status });
    }
  }
  return { ok: failed.length === 0, deleted, failed };
}

module.exports = {
  cosRequest,
  deleteObject,
  deleteObjects,
  copyObject,
  headObject,
  assertAllowedKey,
  PREFIX_WHITELIST,
};
