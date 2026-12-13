/**
 * 腾讯云 SCF：COS 临时密钥（STS）签发服务（目标仓库适配版）。
 *
 * 为什么需要它：前端是纯静态应用（GitHub Pages + Cordova），没有可用的服务端，
 * 但 COS 写入又必须带签名。永久 SecretId/SecretKey 一旦进客户端就等同于公开，
 * 所以这里只签发分钟级 STS 临时密钥，客户端拿到的是"只能动三个前缀"的临时身份。
 *
 * 桶与路径契约（与 js/00-config.js 的 MEDIA_COS_BASE、
 * docs/dev/20-媒体资源与COS播放源交接.md 20.8 逐字对应）：
 *   tcg-poweroff-guide-1539213542 / ap-shanghai，公有读私有写
 *   vehicle_images/   照片
 *   vehicle_videos/   视频
 *   media-library/    媒体库（含 baseline/）
 *
 * 安全约定：
 *   - 只授权对象级动作：Get/Put/Delete/Head + 分片上传 + 服务端拷贝；
 *     不给任何桶级动作（GetBucket/PutBucketACL/DeleteBucket...），
 *     否则临时密钥可被用来改桶策略或清空整桶。
 *   - resource 按前缀逐条写死，永不接受端上自报的任意前缀（越权即整桶失守）。
 *   - 永久密钥只从环境变量读，不硬编码、不打印、不进日志、不进错误响应。
 *   - 校验请求头 x-tcg-token 与 TCG_COS_STS_TOKEN 一致才签发；
 *     该令牌由构建/运维分发，只防"随手调用"，真正的边界仍是 STS 的最小权限。
 *   - 按来源 IP 内存限流（默认 30 次/分钟），避免被当成免费签名机刷爆。
 *
 * 环境变量（部署前必须在 SCF 控制台或 serverless.yml variables 里配好）：
 *   TCG_COS_SECRET_ID     腾讯云永久 SecretId（子账号，仅授权本桶三个前缀）
 *   TCG_COS_SECRET_KEY    腾讯云永久 SecretKey
 *   TCG_COS_STS_TOKEN     调用方凭据（随机长串，与端上/构建注入的值一致）
 *   STS_ALLOWED_ORIGINS   CORS 白名单，逗号分隔（如 https://361087210.github.io）
 *   TCG_COS_APPID         桶所属 APPID，可留空（留空时从桶名最后一段解析）
 *   STS_RATE_LIMIT        可选，覆盖默认每分钟限流次数
 *
 * 接口契约（POST /cos-sts）：
 *   请求头：content-type: application/json、x-tcg-token: <TCG_COS_STS_TOKEN>
 *   请求体：可选 { "prefix": "media-library/", "durationSeconds": 900 }
 *   成功：200 { credentials:{tmpSecretId,tmpSecretKey,sessionToken},
 *              startTime, expiredTime, bucket, region, prefixes }
 *   失败：{ code, message }（不含堆栈、不含任何密钥）
 *
 * 部署：见同目录 serverless.yml 顶部注释。
 */
'use strict';

const crypto = require('crypto');

const BUCKET = 'tcg-poweroff-guide-1539213542';
const REGION = 'ap-shanghai';

/* 三个前缀是"契约常量"而非配置项：允许端上传入前缀就等于放弃了前缀隔离，
 * 因此这里只做白名单归一化，任何白名单之外的值直接丢弃。 */
const PREFIXES = ['vehicle_images/', 'vehicle_videos/', 'media-library/'];

/* 分片上传是一条独立链路：PutObject 只管简单上传，
 * UploadPart/CompleteMultipartUpload 必须单独授权，否则 >5MB 视频会 403；
 * 服务端拷贝（覆盖前备份旧版）要 PutObjectCopy。
 * 这些动作合起来等价于"能读写这三个前缀下的对象"，不多给一条。 */
const ALLOWED_ACTIONS = [
  'name/cos:GetObject',
  'name/cos:PutObject',
  'name/cos:DeleteObject',
  'name/cos:HeadObject',
  'name/cos:InitiateMultipartUpload',
  'name/cos:ListMultipartUploads',
  'name/cos:UploadPart',
  'name/cos:ListParts',
  'name/cos:CompleteMultipartUpload',
  'name/cos:AbortMultipartUpload',
  'name/cos:PutObjectCopy',
];

const DEFAULT_DURATION_SECONDS = 900;
const MAX_DURATION_SECONDS = 1800;
const DEFAULT_RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60 * 1000;

/* 限流状态放模块级 Map：SCF 实例复用时才有效，属于"防误用"而非"防攻击"，
 * 真正的抗刷靠 API 网关限流 + token 校验。实例回收后归零是可接受的行为。 */
const rateBuckets = new Map();

/** 从桶名尾段解析 APPID（tcg-poweroff-guide-1539213542 → 1539213542）。 */
function parseAppId(bucket) {
  const name = String(bucket == null ? '' : bucket);
  const idx = name.lastIndexOf('-');
  if (idx < 0) return '';
  const appId = name.slice(idx + 1);
  return /^\d+$/.test(appId) ? appId : '';
}

/** 归一化前缀：补尾斜杠、去重、并强制落在白名单内。 */
function normalizePrefixes(input) {
  const raw = input == null ? PREFIXES : Array.isArray(input) ? input : [input];
  const out = [];
  for (const item of raw) {
    let prefix = String(item == null ? '' : item).trim();
    if (!prefix) continue;
    if (!prefix.endsWith('/')) prefix += '/';
    if (PREFIXES.indexOf(prefix) >= 0 && out.indexOf(prefix) < 0) out.push(prefix);
  }
  return out;
}

/**
 * 构造 STS policy。resource 逐前缀一条：qcs::cos:<region>:uid/<APPID>:<bucket>/<prefix>*
 * 用 `/*` 通配的是"该前缀下任意对象键"，不会连带授权兄弟前缀（COS 资源串不做前缀包含推断）。
 */
function buildPolicy(appId, prefixes) {
  const uid = String(appId == null ? '' : appId).trim();
  if (!uid) throw new Error('APPID 缺失，无法构造 policy');
  const list = normalizePrefixes(prefixes);
  if (!list.length) throw new Error('没有可授权的对象前缀');
  return {
    version: '2.0',
    statement: [
      {
        action: ALLOWED_ACTIONS.slice(),
        effect: 'allow',
        resource: list.map(
          (prefix) => `qcs::cos:${REGION}:uid/${uid}:${BUCKET}/${prefix}*`
        ),
      },
    ],
  };
}

/**
 * CORS 头。为什么按 Origin 精确回显而不是一律 `*`：
 * 签发接口会返回临时密钥，`*` 等于允许任意站点借用户浏览器取密钥；
 * 只有在显式未配置或配置为 `*` 时才退化成通配（本地调试场景）。
 * 始终带 Vary: Origin，避免 CDN/浏览器把某个 Origin 的响应复用给别的 Origin。
 */
function corsHeaders(origin, allowedRaw) {
  const allowed = String(allowedRaw == null ? '' : allowedRaw)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const requestOrigin = String(origin == null ? '' : origin).trim();

  let allowOrigin = '';
  if (!allowed.length || allowed.indexOf('*') >= 0) {
    allowOrigin = '*';
  } else if (requestOrigin && allowed.indexOf(requestOrigin) >= 0) {
    allowOrigin = requestOrigin;
  }

  const headers = {
    'Access-Control-Allow-Methods': 'POST,OPTIONS',
    'Access-Control-Allow-Headers': 'content-type,x-tcg-token',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
  /* 不在白名单时故意不输出该头：浏览器会拦下响应，这正是想要的结果。 */
  if (allowOrigin) headers['Access-Control-Allow-Origin'] = allowOrigin;
  return headers;
}

/** 统一成字符串；null/undefined 视为空，空值一律判为无效。 */
function toToken(value) {
  if (value == null) return '';
  return typeof value === 'string' ? value.trim() : String(value).trim();
}

/**
 * 令牌比较：先长度再 timingSafeEqual，避免用比较耗时反推令牌内容。
 * 不用 `===`：字符串比较会提前返回，理论上可被逐字节暴力试探。
 */
function verifyToken(provided, expected) {
  const a = toToken(provided);
  const b = toToken(expected);
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * 固定窗口限流（按 IP）。返回 retryAfter 是为了让端上能直接展示"X 秒后重试"，
 * 而不是让用户盲目重试把窗口继续撑满。
 */
function checkRateLimit(ip, options) {
  const opts = options || {};
  const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : DEFAULT_RATE_LIMIT;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const key = String(ip == null || ip === '' ? 'unknown' : ip);

  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.start >= RATE_WINDOW_MS) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(key, bucket);
  }
  bucket.count += 1;

  /* 防止长期运行实例里 Map 无上限增长（自然过期的键主动清掉）。 */
  if (rateBuckets.size > 5000) {
    for (const [otherKey, other] of rateBuckets) {
      if (now - other.start >= RATE_WINDOW_MS) rateBuckets.delete(otherKey);
    }
  }

  const retryAfter = Math.max(1, Math.ceil((bucket.start + RATE_WINDOW_MS - now) / 1000));
  return {
    allowed: bucket.count <= limit,
    limit,
    count: bucket.count,
    remaining: Math.max(0, limit - bucket.count),
    retryAfter,
  };
}

/** 大小写不敏感地取请求头（API 网关会改写头名大小写）。 */
function getHeader(event, name) {
  const headers = (event && event.headers) || {};
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === target) return headers[key];
  }
  return '';
}

/** 客户端 IP：优先 x-forwarded-for 第一段，退回 requestContext 各代际字段。 */
function getClientIp(event) {
  const forwarded = String(getHeader(event, 'x-forwarded-for') || '');
  if (forwarded) {
    const first = forwarded.split(',')[0].trim();
    if (first) return first;
  }
  const ctx = (event && event.requestContext) || {};
  const httpCtx = ctx.http || {};
  const identity = ctx.identity || {};
  return String(ctx.sourceIp || httpCtx.sourceIp || identity.sourceIp || 'unknown');
}

/**
 * 解析请求体：event.body 可能是字符串、对象，也可能被网关 base64 过。
 * 返回 null 表示"有 body 但不是合法 JSON 对象"，交给调用方回 400。
 */
function parseBody(event) {
  let raw = event && event.body;
  if (raw == null || raw === '') return {};
  if (event.isBase64Encoded) {
    try {
      raw = Buffer.from(String(raw), 'base64').toString('utf8');
    } catch (err) {
      return null;
    }
  }
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    return null;
  }
}

function normalizeDuration(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_DURATION_SECONDS;
  /* 上限必须钳制：临时密钥有效期越长，泄露后的可用窗口越大。 */
  return Math.min(MAX_DURATION_SECONDS, Math.floor(num));
}

let stsModule = null;

/**
 * 延迟加载 qcloud-cos-sts：这样做单元测试可以直接 require 本文件跑纯函数，
 * 不必先 npm install；真正签发时才要求依赖存在。
 */
function loadSts() {
  if (!stsModule) stsModule = require('qcloud-cos-sts');
  return stsModule;
}

function getCredential(options) {
  const sts = loadSts();
  return new Promise((resolve, reject) => {
    sts.getCredential(options, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

function buildResponse(cors, statusCode, payload, extraHeaders) {
  const headers = Object.assign({}, cors, extraHeaders || {}, {
    'Content-Type': 'application/json; charset=utf-8',
    /* 响应里带临时密钥，禁止任何中间层缓存。 */
    'Cache-Control': 'no-store',
  });
  return {
    statusCode,
    headers,
    body: payload === undefined ? '' : JSON.stringify(payload),
    isBase64Encoded: false,
  };
}

async function handle(event, cors) {
  const method = String(
    event.httpMethod ||
      (event.requestContext &&
        ((event.requestContext.http && event.requestContext.http.method) ||
          event.requestContext.httpMethod)) ||
      'GET'
  ).toUpperCase();

  if (method === 'OPTIONS') {
    /* 预检阶段浏览器不会带自定义头，此时校验 token 会让正式请求永远发不出去。 */
    return { statusCode: 204, headers: Object.assign({}, cors), body: '', isBase64Encoded: false };
  }
  if (method !== 'POST') {
    return buildResponse(cors, 405, { code: 'METHOD_NOT_ALLOWED', message: '只接受 POST 请求' }, {
      Allow: 'POST,OPTIONS',
    });
  }

  const secretId = process.env.TCG_COS_SECRET_ID || '';
  const secretKey = process.env.TCG_COS_SECRET_KEY || '';
  const expectedToken = process.env.TCG_COS_STS_TOKEN || '';
  if (!secretId || !secretKey || !expectedToken) {
    /* 只说明缺配置，不打印具体是哪个值、更不打印值本身。 */
    console.error('[cos-sts] 环境变量未配置完整，拒绝签发');
    return buildResponse(cors, 500, { code: 'STS_NOT_CONFIGURED', message: '签名服务未完成配置' });
  }

  /* 限流放在鉴权之前：否则暴力猜 token 的请求不受任何约束。 */
  const rateLimit = checkRateLimit(getClientIp(event), {
    limit: Number(process.env.STS_RATE_LIMIT) > 0 ? Number(process.env.STS_RATE_LIMIT) : DEFAULT_RATE_LIMIT,
  });
  if (!rateLimit.allowed) {
    return buildResponse(
      cors,
      429,
      {
        code: 'RATE_LIMITED',
        message: `请求过于频繁，请 ${rateLimit.retryAfter} 秒后重试`,
        retryAfter: rateLimit.retryAfter,
      },
      { 'Retry-After': String(rateLimit.retryAfter) }
    );
  }

  if (!verifyToken(getHeader(event, 'x-tcg-token'), expectedToken)) {
    return buildResponse(cors, 401, { code: 'UNAUTHORIZED', message: '调用令牌无效' });
  }

  const body = parseBody(event);
  if (!body) {
    return buildResponse(cors, 400, { code: 'INVALID_BODY', message: '请求体必须是 JSON 对象' });
  }

  /* 端上可以缩小授权范围（例如本次只传视频），但不能超出白名单。 */
  const prefixes = normalizePrefixes(body.prefix == null ? null : [body.prefix]);
  if (!prefixes.length) {
    return buildResponse(cors, 400, { code: 'PREFIX_DENIED', message: 'prefix 不在允许的前缀范围内' });
  }

  const appId = String(process.env.TCG_COS_APPID || '').trim() || parseAppId(BUCKET);
  if (!appId) {
    console.error('[cos-sts] 无法确定桶所属 APPID');
    return buildResponse(cors, 500, { code: 'STS_NOT_CONFIGURED', message: '签名服务未完成配置' });
  }

  const durationSeconds = normalizeDuration(body.durationSeconds);
  const policy = buildPolicy(appId, prefixes);

  let result;
  try {
    result = await getCredential({ secretId, secretKey, durationSeconds, policy });
  } catch (err) {
    /* 只记错误码：SDK 错误对象里可能带签名上下文，不入日志也不回给客户端。 */
    console.error('[cos-sts] 签发失败', (err && err.code) || 'UNKNOWN');
    return buildResponse(cors, 502, { code: 'STS_SIGN_FAILED', message: '临时密钥签发失败，请稍后重试' });
  }

  const credentials = (result && result.credentials) || {};
  if (!credentials.tmpSecretId || !credentials.tmpSecretKey || !credentials.sessionToken) {
    console.error('[cos-sts] 签发返回缺少凭据字段');
    return buildResponse(cors, 502, { code: 'STS_SIGN_FAILED', message: '临时密钥签发失败，请稍后重试' });
  }

  return buildResponse(cors, 200, {
    credentials: {
      tmpSecretId: credentials.tmpSecretId,
      tmpSecretKey: credentials.tmpSecretKey,
      sessionToken: credentials.sessionToken,
    },
    startTime: result.startTime,
    expiredTime: result.expiredTime,
    bucket: BUCKET,
    region: REGION,
    prefixes,
  });
}

/** SCF 入口：任何异常都收敛成 500，绝不让堆栈或密钥泄漏到响应里。 */
async function main(event) {
  const safeEvent = event || {};
  const cors = corsHeaders(getHeader(safeEvent, 'origin'), process.env.STS_ALLOWED_ORIGINS);
  try {
    return await handle(safeEvent, cors);
  } catch (err) {
    console.error('[cos-sts] 未预期错误', (err && err.name) || 'Error');
    return buildResponse(cors, 500, { code: 'INTERNAL_ERROR', message: '服务内部错误' });
  }
}

module.exports = {
  main,
  /* 纯函数导出只服务单测，不参与运行时逻辑。 */
  __test: { buildPolicy, parseAppId, corsHeaders, verifyToken, checkRateLimit },
};
