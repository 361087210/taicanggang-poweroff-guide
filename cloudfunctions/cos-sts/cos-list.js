/**
 * COS 对象列举（服务端专用，零新增依赖）
 * ------------------------------------------------------------------
 * 为什么放服务端：客户端 STS 只下发 GetObject/HeadObject/PutObject 等最小权限，
 * 刻意不给 GetBucket(ListBucket)，避免任何拿到临时密钥的人遍历整个桶。
 * 但用户需要「看到 COS 里到底有哪些文件」，于是：
 *   客户端 → 本云函数 action=list（校验 linkKey 身份）→ 服务端用永久密钥签名列举
 *   → 只回传 key / size / 修改时间，不回传任何密钥。
 *
 * 签名说明：COS 使用自研 q-sign-algorithm=sha1 签名（非标准 AWS V4），
 * 这里用 Node 内置 crypto 手写，避免为一次列举拉入整个 cos-nodejs-sdk。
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

/**
 * 列举对象（V1 接口：prefix + marker + max-keys，返回 NextMarker 便于翻页）
 * @param {object} o
 * @param {string} o.secretId  永久 SecretId（仅服务端环境变量）
 * @param {string} o.secretKey 永久 SecretKey
 * @param {string} o.region    ap-shanghai
 * @param {string} o.bucket    tcg-poweroff-guide-1539213542
 * @param {string} [o.prefix]  只列某个前缀（'' 表示全桶）
 * @param {string} [o.marker]  上一页返回的 nextMarker
 * @param {number} [o.maxKeys] 单页数量（服务端硬上限 500）
 * @returns {Promise<{ok:boolean, items:Array, nextMarker:string, truncated:boolean, count:number}>}
 */
function listObjects(o) {
  const secretId = o.secretId;
  const secretKey = o.secretKey;
  if (!secretId || !secretKey) return Promise.reject(new Error('missing_server_credentials'));

  const region = o.region || 'ap-shanghai';
  const bucket = o.bucket;
  const maxKeys = Math.min(Math.max(Number(o.maxKeys) || 100, 1), 500);
  const host = bucket + '.cos.' + region + '.myqcloud.com';

  const params = { 'max-keys': String(maxKeys) };
  if (o.prefix) params.prefix = String(o.prefix);
  if (o.marker) params.marker = String(o.marker);

  const paramKeys = Object.keys(params).sort();
  const paramList = paramKeys.map(k => enc(k) + '=' + enc(params[k])).join('&');
  const headerList = 'host';
  const httpHeaders = 'host=' + enc(host);
  const httpString = 'get\n/\n' + paramList + '\n' + httpHeaders + '\n';

  const now = Math.floor(Date.now() / 1000);
  const keyTime = (now - 60) + ';' + (now + 900);
  const signKey = hmacSha1(secretKey, keyTime);
  const stringToSign = 'sha1\n' + keyTime + '\n' + sha1(httpString) + '\n';
  const signature = hmacSha1(signKey, stringToSign);
  const authorization = 'q-sign-algorithm=sha1&q-ak=' + secretId +
    '&q-sign-time=' + keyTime + '&q-key-time=' + keyTime +
    '&q-header-list=' + headerList + '&q-url-param-list=' + paramKeys.join(';') +
    '&q-signature=' + signature;

  const path = '/?' + paramList;
  return new Promise((resolve, reject) => {
    const req = https.request({
      method: 'GET',
      host,
      path,
      timeout: 12000,
      headers: { Host: host, Authorization: authorization },
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', d => { raw += d; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error('cos_list_http_' + res.statusCode + ':' + raw.slice(0, 180)));
        }
        resolve(parseListXml(raw));
      });
    });
    req.on('timeout', () => req.destroy(new Error('cos_list_timeout')));
    req.on('error', reject);
    req.end();
  });
}

/** 解析 ListBucketResult（只取展示需要的四个字段，避免引入 XML 依赖） */
function parseListXml(xml) {
  const items = [];
  const blocks = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) || [];
  blocks.forEach(b => {
    const key = pick(b, 'Key');
    if (!key) return;
    items.push({
      key,
      size: Number(pick(b, 'Size')) || 0,
      lastModified: pick(b, 'LastModified') || '',
      etag: (pick(b, 'ETag') || '').replace(/&quot;/g, '').replace(/"/g, ''),
    });
  });
  return {
    ok: true,
    items,
    count: items.length,
    truncated: /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml),
    nextMarker: pick(xml, 'NextMarker') || (items.length ? items[items.length - 1].key : ''),
  };
}

function pick(xml, tag) {
  const m = xml.match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>'));
  if (!m) return '';
  return m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
}

module.exports = { listObjects, parseListXml };
