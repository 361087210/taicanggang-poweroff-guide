/**
 * 身份校验（无外部依赖，可独立测试）
 * ------------------------------------------------------------------
 * 项目真实账号体系：本地账号 + linkKey（PBKDF2 派生自明文密码），
 * 飞书只是数据同步后端，【没有】飞书 OAuth 登录态。
 *
 * 服务端以 linkKey 作 bearer 凭据，查脱敏镜像 approved_users.web.json
 * 反查 role/status。镜像由 scripts/sync_web_data.js 字段白名单生成，
 * 只含 {id,name,linkKey,role,status,created}，无明文手机号/密码。
 *
 * 安全：linkKey 无法从公开镜像反推（熵来自密码）；uid 用 linkKey 哈希，
 * 绝不下发手机号；镜像不可用或身份不明一律 fail-closed。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_MIRROR = path.join(__dirname, 'approved_users.web.json');

/**
 * @param {string} linkKey 客户端登录瞬间派生的 linkKey（内存，不落盘）
 * @param {string} [mirrorPath] 镜像文件覆盖路径（测试/部署可注入）
 * @returns {{ok:boolean, role?:'admin'|'member', uid?:string}}
 */
function verifyIdentityByLinkKey(linkKey, mirrorPath) {
  if (!linkKey || typeof linkKey !== 'string' || linkKey.length < 16) {
    return { ok: false };
  }
  let users = [];
  try {
    const doc = JSON.parse(fs.readFileSync(mirrorPath || DEFAULT_MIRROR, 'utf8'));
    users = Array.isArray(doc.users) ? doc.users : [];
  } catch (e) {
    // fail-closed：镜像读取/解析失败，绝不降级放行
    return { ok: false };
  }
  const hit = users.find(u => u && typeof u.linkKey === 'string' && u.linkKey === linkKey);
  if (!hit) return { ok: false };
  if (hit.status && hit.status !== 'active') return { ok: false };
  const role = hit.role === 'admin' ? 'admin' : 'member';
  const uid = 'u_' + crypto.createHash('sha256').update(linkKey).digest('hex').slice(0, 16);
  return { ok: true, role, uid };
}

module.exports = { verifyIdentityByLinkKey, DEFAULT_MIRROR };
