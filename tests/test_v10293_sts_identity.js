#!/usr/bin/env node
/* ===========================================================
 * 模块: tests/test_v10293_sts_identity.js
 * 范围: cos-sts 云函数“双通道鉴权”回归测试 (V10.29.3)
 * -----------------------------------------------------------
 * 背景: 手机端组长登录后只有内存里的 linkKey, 没有共享令牌。
 *   旧云函数只认 x-tcg-token, 真机换不到临时密钥 → 资源库上传静默退回飞书,
 *   用户侧表现为“组长传不上云端资源库/COS”。
 *
 * 断言:
 *   I1 共享令牌通道仍然可用(不破坏既有 PWA/脚本调用)
 *   I2 组长 linkKey(来自 sts-service 镜像, 运行期读取不硬编码) 通过
 *   I3 错误/过短 linkKey 被拒
 *   I4 无任何凭据被拒 (fail-closed)
 *   I5 哈希表不含明文 linkKey, 且长度等于镜像中有效 linkKey 数
 *   I6 CORS 预检放行 x-link-key 头
 * =========================================================== */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const fn = require(path.join(ROOT, 'cloudfunctions', 'cos-sts', 'index.js'));
const T = fn.__test;

let pass = 0, fail = 0;
function check(name, ok, extra) {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
function section(t) { console.log('\n' + t); }

const TOKEN = 'unit-test-token';
const mirror = JSON.parse(fs.readFileSync(path.join(ROOT, 'sts-service', 'approved_users.web.json'), 'utf8'));
const activeUser = (mirror.users || []).find(u => u && u.linkKey && u.status === 'active' && u.role === 'admin')
  || (mirror.users || []).find(u => u && u.linkKey && u.status === 'active');
const adminLink = activeUser && activeUser.linkKey;

section('I1 共享令牌通道');
check('I1a 正确令牌通过并标记 token 模式',
  T.checkIdentity({ 'x-tcg-token': TOKEN }, TOKEN).mode === 'token');
check('I1b 错误令牌不通过',
  T.checkIdentity({ 'x-tcg-token': 'bad' }, TOKEN).ok === false);
check('I1c 未配置服务端令牌时一律拒绝',
  T.checkIdentity({ 'x-tcg-token': '' }, '').ok === false);

section('I2 linkKey 通道(组长)');
check('I2a 镜像中存在可用 linkKey 样本', !!adminLink);
check('I2b 组长 linkKey 通过并标记 linkkey 模式',
  T.checkIdentity({ 'X-Link-Key': adminLink }, TOKEN).mode === 'linkkey');
check('I2c header 名大小写不敏感',
  T.checkIdentity({ 'x-link-key': adminLink }, TOKEN).ok === true);

section('I3 非法 linkKey');
check('I3a 随机 64 hex 被拒',
  T.checkIdentity({ 'x-link-key': 'a'.repeat(64) }, TOKEN).ok === false);
check('I3b 过短 linkKey 被拒(少于 16 字符)',
  T.checkIdentity({ 'x-link-key': 'short' }, TOKEN).ok === false);

section('I4 fail-closed');
check('I4a 无任何凭据被拒', T.checkIdentity({}, TOKEN).ok === false);
check('I4b 空 headers 被拒', T.checkIdentity(null, TOKEN).ok === false);

section('I5 哈希表不含明文');
const table = T.approveTable();
const mirrorCount = (mirror.users || []).filter(u => u && typeof u.linkKey === 'string' && u.linkKey.length >= 16).length;
check('I5a 哈希条目数与镜像有效 linkKey 数一致', Object.keys(table).length === mirrorCount,
  Object.keys(table).length + ' vs ' + mirrorCount);
check('I5b 键均为 64 位小写 hex', Object.keys(table).every(k => /^[0-9a-f]{64}$/.test(k)));
check('I5c 表内任何值都不含 linkKey 明文',
  Object.values(table).every(v => !JSON.stringify(v).includes(adminLink)));

section('I6 CORS');
const h = T.corsHeaders('https://taicanggang.github.io', 'https://taicanggang.github.io');
check('I6a Allow-Headers 含 x-link-key', String(h['Access-Control-Allow-Headers']).includes('x-link-key'));
check('I6b 非白名单来源不给 CORS 头',
  Object.keys(T.corsHeaders('https://evil.example.com', 'https://taicanggang.github.io')).length === 0);

/* V10.29.8: 原生容器(iOS WKWebView / cordova / capacitor)的来源必须放行,
 * 否则真机取不到 STS —— 这是"手机端上传失败、网页端正常"的直接成因。 */
section('I7 原生容器来源(真机上传链路)');
const nativeList = 'https://taicanggang.github.io';
[undefined, '', 'null', 'file://', 'app://localhost', 'capacitor://localhost', 'ionic://localhost']
  .forEach((o, i) => {
    const n = (i + 1);
    const hh = T.corsHeaders(o, nativeList);
    check('I7a.' + n + ' 放行来源 ' + JSON.stringify(o) + ' 且回 *',
      hh['Access-Control-Allow-Origin'] === '*', JSON.stringify(hh));
  });
check('I7b 原生判定不误伤真实网页来源',
  T.isNativeContainer('https://evil.example.com') === false &&
  T.isNativeContainer('https://taicanggang.github.io') === false);
check('I7c 无 Origin 的普通网页来源仍不给 CORS 头',
  Object.keys(T.corsHeaders('https://evil.example.com', nativeList)).length === 0);

console.log('\n' + (fail === 0 ? 'PASS' : 'FAIL') + '  ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail === 0 ? 0 : 1);
