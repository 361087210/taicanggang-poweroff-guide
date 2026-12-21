/**
 * TCG COS 临时密钥签发服务 (腾讯云 SCF Node.js 入口)
 * ------------------------------------------------------------------
 * 职责：校验 linkKey（项目本地账号体系）→ 按角色生成最小权限 Policy → STS 换发临时密钥
 *
 * 身份源说明：本项目无飞书 OAuth 登录态。客户端登录后用内存中的 linkKey
 *   （PBKDF2 派生自明文密码）作 bearer；服务端查 web-data/approved_users.web.json
 *   脱敏镜像（linkKey/role/status，无明文手机号）反查角色与状态。详见 verifyFeishuIdentity。
 *
 * 安全红线：
 *  - 永久 CAM 密钥只从环境变量读取（SCF 配置 / CI Secrets），绝不写入代码
 *  - 客户端只能拿到短时效临时密钥（默认 900s），按 scope 隔离
 *  - 删除权限默认不下发；member 只允许写 inbox/<uid>/*
 *  - 镜像不可用/身份不明一律 fail-closed 拒绝，不降级放行
 *  - 所有请求记录审计日志（不含密钥、不含手机号明文）
 *
 * 依赖：tencentcloud-sdk-nodejs-sts（云函数打包时一并上传）
 */

const tencentcloud = require('tencentcloud-sdk-nodejs-sts');
const { buildPolicy } = require('./policy');
/* V10.32.0: 服务端列举 COS 对象（客户端 STS 刻意不给 ListBucket，见 policy.js） */
const { listObjects } = require('./cos-list');
/* V10.33.0 需求3: 组长在 COS 页做增删改查 —— 删除/改名走服务端永久密钥执行,
 * 客户端永远拿不到 DeleteObject 权限, 避免临时密钥被拿去清桶。 */
const { deleteObjects, copyObject, headObject, assertAllowedKey } = require('./cos-ops');
const { verifyIdentityByLinkKey } = require('./identity');
/* V10.34.0: 飞书写操作收敛到服务端 —— 客户端只发"意图", app_secret 留在环境变量 */
const { proxyRequest: feishuProxyRequest, FeishuProxyError } = require('./feishu-proxy');

const StsClient = tencentcloud.sts.v20180813.Client;

// ---------- 环境变量（SCF 配置中注入，零明文落库）----------
/* V10.34.1 修复: 变量名双前缀兼容。
 * 事故背景: SCF 控制台按 `COS_SECRET_ID` 等裸名注入, 而本文件读 `TCG_COS_*`,
 * 解构结果全是 undefined → 列举/STS 一律 missing_server_credentials。为避免同名
 * 事故复发, 这里优先读 `TCG_COS_*`, 缺失时回落到裸名 `COS_*`(即 scripts/cos_upload_*.py
 * 用的那套命名), 两套都支持; 两者都缺时由 assertCosEnv() 明确报错, 不再静默。 */
const {
  TCG_USERS_MIRROR_PATH,  // 可选：approved_users.web.json 路径；默认读函数目录下同名文件
  TCG_STS_DURATION = '900',
  TCG_ALLOWED_ORIGIN = '*',   // 生产收紧为具体域名
  /* V10.34.0 飞书写代理: 仅在服务端存在, 与客户端 app_secret 无关；
   * 未注入时 action=feishu 直接 503, 客户端 fail-closed 不回退直连。 */
  TCG_FEISHU_APP_ID,
  TCG_FEISHU_APP_SECRET,
} = process.env;

const TCG_COS_SECRET_ID = process.env.TCG_COS_SECRET_ID || process.env.COS_SECRET_ID;
const TCG_COS_SECRET_KEY = process.env.TCG_COS_SECRET_KEY || process.env.COS_SECRET_KEY;
const TCG_COS_REGION = process.env.TCG_COS_REGION || process.env.COS_REGION || 'ap-shanghai';
const TCG_COS_BUCKET = process.env.TCG_COS_BUCKET || process.env.COS_BUCKET || 'tcg-poweroff-guide-1539213542';
const TCG_COS_APPID = process.env.TCG_COS_APPID || process.env.COS_APPID || '1539213542';

/** V10.34.1: 启动自检 —— 永久密钥缺失时在日志里点名缺哪个变量(不含值)。
 *  云端表现为 502 missing_server_credentials 时, 直接看日志即可定位是命名错还是没配。 */
const COS_ENV_REQUIRED = ['TCG_COS_SECRET_ID', 'TCG_COS_SECRET_KEY'];
function missingCosEnv() {
  return COS_ENV_REQUIRED.filter(function (n) {
    return !(process.env[n] || process.env[n.replace(/^TCG_/, '')]);
  });
}

const STS_CLIENT = new StsClient({
  credential: { secretId: TCG_COS_SECRET_ID, secretKey: TCG_COS_SECRET_KEY },
  region: TCG_COS_REGION,
  profile: { httpProfile: { endpoint: 'sts.tencentcloudapi.com' } },
});

// ---------- 工具 ----------
function nowSec() { return Math.floor(Date.now() / 1000); }

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': TCG_ALLOWED_ORIGIN,
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Link-Key',
    'Access-Control-Allow-Methods': 'POST,OPTIONS',
    'Access-Control-Max-Age': '600',
    'Content-Type': 'application/json; charset=utf-8',
  };
}

function json(statusCode, body) {
  return { statusCode, headers: corsHeaders(), body: JSON.stringify(body) };
}

function logAudit(event) {
  // 只记录非敏感字段；禁止打印 token / 手机号
  console.log(JSON.stringify({
    ts: new Date().toISOString(),
    requestId: event.requestContext && event.requestContext.requestId,
    intent: (event.body && safeParse(event.body).intent) || undefined,
    role: event.__role,
    feishu: event.__feishu,
    feishuError: event.__feishuError,
    ip: event.requestContext && event.requestContext.sourceIp,
  }));
}

function safeParse(s) { try { return JSON.parse(s || '{}'); } catch (_) { return {}; } }

/**
 * V10.35.0 请求体解析（JSON / 表单 / base64 三形态）。
 *
 * 事故背景：客户端为避免 Android WebView 的 CORS 预检（函数 URL 对 OPTIONS 直接短路、
 * 不回 Access-Control-Allow-*），linkKey 换密钥优先走「表单 POST」简单请求
 * （js/14-cos-transport.js postStsForm）。而本函数此前只做 JSON.parse，
 * 表单 body `lk=<64位>` 解析失败 → body 为空 → 取不到 linkKey → 一律 401。
 * 结果：所有走 linkKey 的端（未配 tcg token 的手机/组长端）STS 全部失败，
 * COS 上传静默回退飞书，而 COS 页仍显示"可用"。
 *
 * 这里统一解析，让表单通道与 JSON 通道等价；isBase64Encoded 也一并支持（SCF 常见形态）。
 * 只做形态归一，不做业务校验；未知字段原样保留，由各 action 自行忽略。
 */
function parseBody(event) {
  const raw0 = (event && event.body != null) ? event.body : '';
  let raw = raw0;
  if (event && event.isBase64Encoded && typeof raw0 === 'string') {
    try { raw = Buffer.from(raw0, 'base64').toString('utf8'); } catch (_) { raw = raw0; }
  }
  if (raw && typeof raw === 'object') return raw;           // 已被网关解析成对象
  if (typeof raw !== 'string' || !raw) return {};
  const headers = (event && event.headers) || {};
  const ct = headers['content-type'] || headers['Content-Type'] || '';
  const first = raw.trim().charAt(0);
  const looksJson = (first === '{' || first === '[');
  const looksForm = /application\/x-www-form-urlencoded/i.test(ct) || (!looksJson && raw.indexOf('=') >= 0);
  if (!looksForm) return safeParse(raw);
  const out = {};
  raw.split('&').forEach(function (pair) {
    if (!pair) return;
    const eq = pair.indexOf('=');
    const k = decodeURIComponent((eq < 0 ? pair : pair.slice(0, eq)).replace(/\+/g, ' '));
    const v = eq < 0 ? '' : decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, ' '));
    if (k && out[k] === undefined) out[k] = v;             // 重复键只取首个，避免被后值覆盖
  });
  return out;
}

/**
 * 校验调用者身份（薄封装，实际逻辑在 identity.js，无外部依赖可独立测试）。
 * 背景：本项目无飞书 OAuth 登录态；以 linkKey（PBKDF2 派生自明文密码）作 bearer，
 * 服务端查脱敏镜像反查 role/status。详见 sts-service/identity.js。
 * @param {string} linkKey
 * @returns {Promise<{ok:boolean, role?:'admin'|'member', uid?:string}>}
 */
async function verifyFeishuIdentity(linkKey) {
  return verifyIdentityByLinkKey(linkKey, TCG_USERS_MIRROR_PATH);
}

// 导出身份校验供测试/复用（SCF 入口仍为 main_handler）
exports.verifyFeishuIdentity = verifyFeishuIdentity;
exports.parseBody = parseBody;

// ---------- 主入口 ----------
exports.main_handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return json(200, { ok: true });

  try {
    /* V10.35.0: 用 parseBody 兼容 JSON / 表单 / base64 —— 客户端 linkKey 换密钥优先走
     * 表单简单请求(无 CORS 预检)，旧版只认 JSON 会把 body 解析成空对象并 401。 */
    const body = parseBody(event);
    const headers = event.headers || {};
    /* 表单通道把 linkKey 放在 body.lk（GET/JSON 通道仍是 body.linkKey / X-Link-Key）。 */
    const linkKey = headers['X-Link-Key'] || headers['x-link-key'] || body.linkKey || body.lk;
    const intent = body.intent === 'ro' ? 'ro' : 'rw'; // rw | ro
    const identity = await verifyFeishuIdentity(linkKey);
    if (!identity.ok) return json(401, { error: 'unauthorized' });

    event.__role = identity.role;

    /* V10.34.1: 需要永久密钥的 action 先做一次显式自检, 缺失时报出变量名。
     * 这样同样的配置事故会以 500 env_missing + 变量名暴露在日志/响应里,
     * 而不是沉到 SDK 里变成含糊的 missing_server_credentials。 */
    const COS_ACTIONS = ['list', 'sts', 'delete', 'rename', 'head'];
    const cosAction = body.action || 'sts';
    if (COS_ACTIONS.indexOf(cosAction) >= 0 && missingCosEnv().length) {
      const miss = missingCosEnv();
      console.error('[TCG_COS] 环境变量缺失:', miss.join(', '), '(TCG_ 前缀或裸名均可)');
      return json(500, { error: 'env_missing', message: 'missing env: ' + miss.join(', ') });
    }

    /* V10.32.0: 「COS 页」数据源 —— 只读列举桶内对象。
     * 权限收敛：前缀白名单 + 单页上限 500，只回传 key/size/最后修改时间；
     * 永久密钥不出服务端，客户端拿到的仍是自己的登录身份。
     * 兼容性：旧版云函数不认这个 action，会直接走下面的 STS 分支返回 credentials，
     * 客户端据此判定"服务端未升级"并回退到本地索引视图，不会白屏。 */
    if (body.action === 'list') {
      const allowedPrefixes = ['', 'vehicle_images/', 'media-library/', 'media-library/baseline/'];
      const prefix = String(body.prefix || '');
      if (allowedPrefixes.indexOf(prefix) < 0) return json(400, { error: 'bad_prefix' });
      try {
        const listed = await listObjects({
          secretId: TCG_COS_SECRET_ID,
          secretKey: TCG_COS_SECRET_KEY,
          region: TCG_COS_REGION,
          bucket: TCG_COS_BUCKET,
          prefix,
          marker: String(body.marker || ''),
          maxKeys: Number(body.limit) || 100,
        });
        logAudit(event);
        return json(200, Object.assign({ ok: true, prefix, bucket: TCG_COS_BUCKET, region: TCG_COS_REGION }, listed));
      } catch (e) {
        console.error('COS list error:', e && e.message);
        return json(502, { error: 'cos_list_failed', message: String((e && e.message) || e).slice(0, 200) });
      }
    }

    /* ---------------- V10.33.0 需求3: COS 页写操作 ----------------
     * 三个 action, 全部要求 admin + rw:
     *   delete  { keys:[...] }            删除对象(单次≤20)
     *   rename  { from, to }              复制到新 key 后删旧 key
     *   head    { key }                    探测对象是否存在(替换前确认)
     * 路径一律过 assertAllowedKey 白名单(vehicle_images/ media-library/ inbox/),
     * 拒绝 ../ 与绝对路径, 防止越权遍历/覆盖业务外对象。 */
    if (body.action === 'delete' || body.action === 'rename' || body.action === 'head') {
      if (identity.role !== 'admin') return json(403, { error: 'forbidden_admin_only' });
      if (intent !== 'rw') return json(403, { error: 'forbidden_readonly_intent' });
      const cosArgs = {
        secretId: TCG_COS_SECRET_ID,
        secretKey: TCG_COS_SECRET_KEY,
        region: TCG_COS_REGION,
        bucket: TCG_COS_BUCKET,
      };
      try {
        if (body.action === 'head') {
          const key = assertAllowedKey(String(body.key || ''));
          try {
            const r = await headObject(Object.assign({}, cosArgs, { key }));
            logAudit(event);
            return json(200, { ok: true, key, exists: true, status: r.status });
          } catch (e) {
            if (e && e.status === 404) { logAudit(event); return json(200, { ok: true, key, exists: false, status: 404 }); }
            throw e;
          }
        }
        if (body.action === 'rename') {
          const from = assertAllowedKey(String(body.from || ''));
          const to = assertAllowedKey(String(body.to || ''));
          if (from === to) return json(400, { error: 'same_key' });
          await copyObject(Object.assign({}, cosArgs, { from, to }));
          try { await deleteObjects(Object.assign({}, cosArgs, { keys: [from] })); }
          catch (e) { console.error('rename 旧对象删除失败(新对象已就位):', e && e.message); }
          logAudit(event);
          return json(200, { ok: true, from, to });
        }
        const r = await deleteObjects(Object.assign({}, cosArgs, { keys: body.keys }));
        logAudit(event);
        return json(200, { ok: r.ok, deleted: r.deleted, failed: r.failed });
      } catch (e) {
        console.error('COS ops error:', e && e.message);
        return json(400, {
          error: 'cos_op_failed',
          message: String((e && e.message) || e).slice(0, 200),
          status: e && e.status,
        });
      }
    }

    /* ---------------- V10.34.0: 飞书写操作代理 ----------------
     * 客户端 httpFetch 命中 open.feishu.cn 写方法时改发到这里:
     *   { action:'feishu', intent:'rw', path, method, body, query }
     * 权限: admin + rw 双校验; 路径/方法受 feishu-proxy.js 白名单约束。
     * 取 token 用服务端 app_secret, 客户端既不持有也不需要它。 */
    /* 部署自检探针: 只回服务名与凭据是否注入, 不碰飞书、不产生任何写操作。
     * 用途: 灰度前确认 SCF 上的版本确实是带飞书代理的这一版。 */
    if (body.action === 'feishu_ping') {
      if (identity.role !== 'admin') return json(403, { error: 'forbidden_admin_only' });
      if (intent !== 'rw') return json(403, { error: 'forbidden_readonly_intent' });
      return json(200, {
        ok: true,
        service: 'feishu-proxy',
        version: 'v10.34.1',
        configured: !!(TCG_FEISHU_APP_ID && TCG_FEISHU_APP_SECRET),
        /* V10.34.1: 自检顺带回报 COS 凭据是否就绪(只回布尔, 不回名字/值),
         * 下次再遇到 "COS 页打不开" 时, 调这一个动作就能区分是配置缺失还是别的问题。 */
        cosEnv: missingCosEnv().length === 0,
      });
    }

    if (body.action === 'feishu') {
      if (identity.role !== 'admin') return json(403, { error: 'forbidden_admin_only' });
      if (intent !== 'rw') return json(403, { error: 'forbidden_readonly_intent' });
      if (!TCG_FEISHU_APP_ID || !TCG_FEISHU_APP_SECRET) return json(503, { error: 'feishu_not_configured' });
      event.__feishu = String(body.method || 'POST') + ' ' + String(body.path || '');
      try {
        const r = await feishuProxyRequest({
          appId: TCG_FEISHU_APP_ID,
          appSecret: TCG_FEISHU_APP_SECRET,
          path: body.path,
          method: body.method,
          body: body.body,
          query: body.query,
        });
        logAudit(event);
        return json(200, { ok: r.ok, status: r.status, data: r.data });
      } catch (e) {
        event.__feishuError = e && e.code;
        logAudit(event);
        const status = (e instanceof FeishuProxyError && e.status) || 502;
        return json(status, {
          error: (e && e.code) || 'feishu_proxy_failed',
          message: String((e && e.message) || e).slice(0, 200),
        });
      }
    }

    const policy = buildPolicy({
      region: TCG_COS_REGION,
      bucket: TCG_COS_BUCKET,
      appid: TCG_COS_APPID,
      role: identity.role,
      uid: identity.uid,
      intent,
    });

    const params = {
      Name: `tcg_${identity.role}_${nowSec()}`,
      Policy: JSON.stringify(policy),
      DurationSeconds: Number(TCG_STS_DURATION) || 900,
    };

    const res = await STS_CLIENT.GetFederationToken(params);
    logAudit(event);

    /* V10.34.1 修复: SDK 返回结构为 { Credentials: { TmpSecretId, TmpSecretKey, Token }, ExpiredTime },
     * 旧代码读顶层 res.TmpSecretId 永远取不到值, 导致下发 credentials 为空,
     * 客户端抛「STS 响应无 credentials」而无法上传/改名/删除。这里同时兼容两种形态。 */
    const cred = (res && (res.Credentials || res)) || {};

    return json(200, {
      credentials: {
        tmpSecretId: cred.TmpSecretId,
        tmpSecretKey: cred.TmpSecretKey,
        securityToken: cred.Token,
        startTime: cred.StartTime || nowSec() - 30,  // 时钟回拨保护
        expiredTime: cred.ExpiredTime || res.ExpiredTime,
      },
      bucket: TCG_COS_BUCKET,
      region: TCG_COS_REGION,
      scope: policy.__scopeNote,         // 仅用于客户端提示，不构成授权
      serverTime: nowSec(),              // 客户端据此校准签名时间
    });
  } catch (err) {
    console.error('STS error:', err && err.message);
    return json(500, { error: 'sts_failed', message: String(err && err.message || err) });
  }
};

// SCF 控制台 Handler 配置为 index.main，保留兼容导出
exports.main = exports.main_handler;
