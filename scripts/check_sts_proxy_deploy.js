#!/usr/bin/env node
'use strict';
/**
 * scripts/check_sts_proxy_deploy.js — 飞书代理部署自检（只读，无副作用）
 *
 * 灰度前必跑：确认 SCF 上跑的是带 feishu 代理的版本、且 app 凭据已注入。
 * 只发 feishu_ping，不触碰飞书任何写接口。
 *
 * 用法：
 *   node scripts/check_sts_proxy_deploy.js --link-key <登录用户的 linkKey>
 *   node scripts/check_sts_proxy_deploy.js --endpoint https://xxx.ap-shanghai.tencentscf.com --link-key xxx
 *
 * 退出码：0 = 已部署且已配置；2 = 已部署但缺凭据；3 = 未部署旧版；1 = 其他错误
 */
const path = require('path');
const fs = require('fs');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

function readCfgEndpoint() {
  try {
    const src = fs.readFileSync(path.join(__dirname, '..', 'js', '00-config.js'), 'utf8');
    const m = /COS_STS_ENDPOINT\s*:\s*['"]([^'"]+)['"]/.exec(src);
    return m ? m[1] : '';
  } catch (e) { return ''; }
}

(async function main() {
  const endpoint = arg('endpoint', readCfgEndpoint());
  const linkKey = arg('link-key', process.env.TCG_LINK_KEY || '');

  if (!endpoint) { console.error('[check] 缺少 --endpoint，且 00-config.js 里没读到 COS_STS_ENDPOINT'); process.exit(1); }
  if (!linkKey) { console.error('[check] 缺少 --link-key（管理员账号登录后的 linkKey，勿写入文件/日志）'); process.exit(1); }

  console.log('[check] 端点: ' + endpoint);
  const t0 = Date.now();
  let res, body;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'feishu_ping', intent: 'rw', linkKey: linkKey }),
    });
    body = await res.json().catch(() => ({}));
  } catch (e) {
    console.error('[check] 请求失败: ' + (e && e.message));
    process.exit(1);
  }
  const ms = Date.now() - t0;

  if (body && (body.tenant_access_token || body.credentials)) {
    console.log('[check] 结果: 未部署飞书代理（返回的是 STS 凭据结构）');
    console.log('[check] 处理: 上传 sts-service 代码包到 SCF 后重试');
    return process.exit(3);
  }
  if (body && body.service === 'feishu-proxy') {
    console.log('[check] 结果: 已部署 ' + body.version + '（' + res.status + ', ' + ms + 'ms）');
    if (body.configured) {
      console.log('[check] 凭据: 已注入 ✓ 可以开始灰度，localStorage["tcg_feishu_proxy_enabled"]="1"');
      return process.exit(0);
    }
    console.log('[check] 凭据: 未注入 ✗ 需在 SCF 函数配置里加 TCG_FEISHU_APP_ID / TCG_FEISHU_APP_SECRET');
    return process.exit(2);
  }
  if (body && body.error) {
    console.log('[check] 服务端拒绝: ' + body.error + '（' + res.status + '）');
    if (body.error === 'forbidden_admin_only') console.log('[check] 说明: 该 linkKey 不是管理员，自检与代理都只允许 admin');
    return process.exit(1);
  }
  console.log('[check] 未识别的响应: ' + JSON.stringify(body).slice(0, 200));
  process.exit(1);
})();
