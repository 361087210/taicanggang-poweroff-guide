#!/usr/bin/env node
'use strict';
/**
 * scripts/verify_cos_ops_v103516.js — 线上 cos-sts 中文/空格 key 签名与删除自检（只读为主，无残留）
 *
 * 背景：旧版云函数对中文/空格 key 的 copy-source 与 delete 签名失败，表现为
 * rename 400、delete 403，客户端只能排队等 CI。V10.35.16 修了编码与重签重试。
 *
 * 手法：不依赖 COS SDK（本地未装），直接用线上代理探测：
 *   P1 delete 不存在的含中文/空格 key -> COS delete 幂等 -> 200 ok:true
 *      （若签名/编码仍错，会得到 400 cos_op_failed + Signature/403 字样）
 *   P2 head 不存在的含中文 key -> 200 exists:false（同样要求签名通过）
 *   P3 rename 源不存在 -> 400 但 status=404（NoSuchKey 说明已过签名关；
 *      旧版是 status=400 SignatureDoesNotMatch/cos_http_400）
 *
 * 用法: node scripts/verify_cos_ops_v103516.js --link-key <admin linkKey>
 * 退出码: 0 全通 / 1 有失败
 */
const path = require('path');
const fs = require('fs');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
function readEndpoint() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'js', '00-config.js'), 'utf8');
  const m = /COS_STS_ENDPOINT\s*:\s*['"]([^'"]+)['"]/.exec(src);
  return m ? m[1] : '';
}

const endpoint = arg('endpoint', readEndpoint());
const linkKey = arg('link-key', process.env.TCG_LINK_KEY || '');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}

(async function main() {
  if (!endpoint || !linkKey) { console.error('缺少 --endpoint 或 --link-key'); process.exit(1); }
  async function call(body) {
    const r = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Link-Key': linkKey },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch (e) {}
    return { status: r.status, json: j, text: text.slice(0, 240) };
  }

  console.log('[verify] 端点: ' + endpoint);
  const sts = await call({ action: 'sts' });
  check('P0 STS 200 且下发临时密钥', sts.status === 200 && !!(sts.json && sts.json.credentials), sts.status);

  const stamp = Date.now();
  const cnKey = 'vehicle_images/_verify/' + stamp + ' 改名 后.jpg';

  const del = await call({ action: 'delete', keys: [cnKey] });
  const delOk = del.status === 200 && del.json && del.json.ok;
  check('P1 delete 中文+空格 key 返回 ok(幂等删除)', delOk, del.status + ' ' + del.text);

  const hd = await call({ action: 'head', key: cnKey });
  check('P2 head 中文 key 返回 exists:false', hd.status === 200 && hd.json && hd.json.exists === false, hd.status + ' ' + hd.text);

  const rn = await call({ action: 'rename', from: cnKey, to: cnKey + '.bak' });
  const msg = JSON.stringify(rn.json || {});
  const sigOk = rn.status === 400 && /NoSuchKey|404/.test((rn.json && String(rn.json.status)) + msg) && !/Signature|403/.test(msg);
  check('P3 rename 中文 key 通过签名关卡(仅报源不存在)', sigOk, rn.status + ' ' + rn.text);

  console.log('\n通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
