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
const { verifyIdentityByLinkKey } = require('./identity');

const StsClient = tencentcloud.sts.v20180813.Client;

// ---------- 环境变量（SCF 配置中注入，零明文落库）----------
const {
  TCG_COS_SECRET_ID,      // 永久 SecretId（仅服务端）
  TCG_COS_SECRET_KEY,     // 永久 SecretKey（仅服务端）
  TCG_COS_REGION = 'ap-shanghai',
  TCG_COS_BUCKET = 'tcg-poweroff-guide-1539213542',
  TCG_COS_APPID = '1539213542',
  TCG_USERS_MIRROR_PATH,  // 可选：approved_users.web.json 路径；默认读函数目录下同名文件
  TCG_STS_DURATION = '900',
  TCG_ALLOWED_ORIGIN = '*',   // 生产收紧为具体域名
} = process.env;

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
    ip: event.requestContext && event.requestContext.sourceIp,
  }));
}

function safeParse(s) { try { return JSON.parse(s || '{}'); } catch (_) { return {}; } }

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

// ---------- 主入口 ----------
exports.main_handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return json(200, { ok: true });

  try {
    const body = safeParse(event.body);
    const headers = event.headers || {};
    const linkKey = headers['X-Link-Key'] || headers['x-link-key'] || body.linkKey;
    const intent = body.intent === 'ro' ? 'ro' : 'rw'; // rw | ro
    const identity = await verifyFeishuIdentity(linkKey);
    if (!identity.ok) return json(401, { error: 'unauthorized' });

    event.__role = identity.role;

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

    return json(200, {
      credentials: {
        tmpSecretId: res.TmpSecretId,
        tmpSecretKey: res.TmpSecretKey,
        securityToken: res.Token,
        startTime: res.StartTime || nowSec() - 30,  // 时钟回拨保护
        expiredTime: res.ExpiredTime,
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
