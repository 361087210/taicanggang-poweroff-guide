#!/usr/bin/env node
/* ===========================================================
 * 模块: scripts/gen_approved_hash.js — 生成“无明文”的授权用户哈希表
 * -----------------------------------------------------------
 * 背景
 *   sts-service/approved_users.web.json 是给 web 端反查身份用的脱敏镜像,
 *   但它为了能“按 linkKey 精确匹配”, 仍然存放着 linkKey 明文(64 hex)。
 *   该文件被 git 跟踪, 等于把所有人可用的写入凭据发布到了公开仓库。
 *
 *   云函数 cos-sts 需要支持“用登录身份换 COS 临时密钥”, 但不能把明文
 *   linkKey 再复制一份到函数包。因此这里只导出 sha256(linkKey) 的十六进制
 *   摘要: 服务端可用它做等值比对, 但没有明文就无法拿去冒用身份
 *   (linkKey 熵来自 PBKDF2 派生密码, 不可反推、不可暴力枚举)。
 *
 * 产物
 *   cloudfunctions/cos-sts/approved_users.hash.json
 *   { algo:'sha256', generatedAt, users: { "<sha256hex>": { role, status } } }
 *   —— 刻意不含 id / name / 手机号 / 明文 linkKey。
 *
 * 用法
 *   node scripts/gen_approved_hash.js           # 生成/更新
 *   node scripts/gen_approved_hash.js --check   # 仅校验是否与源镜像一致(CI 门禁)
 * =========================================================== */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'sts-service', 'approved_users.web.json');
const OUT = path.join(ROOT, 'cloudfunctions', 'cos-sts', 'approved_users.hash.json');

function sha256(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function build() {
  const doc = JSON.parse(fs.readFileSync(SRC, 'utf8'));
  const users = Array.isArray(doc.users) ? doc.users : [];
  const out = { algo: 'sha256', users: {} };
  let n = 0;
  for (const u of users) {
    if (!u || typeof u.linkKey !== 'string' || u.linkKey.length < 16) continue;
    out.users[sha256(u.linkKey)] = {
      role: u.role === 'admin' ? 'admin' : 'member',
      status: u.status || 'active'
    };
    n++;
  }
  return { doc: out, count: n, total: users.length };
}

const { doc, count, total } = build();
const body = JSON.stringify(doc, null, 2) + '\n';

if (process.argv.includes('--check')) {
  let cur = '';
  try { cur = fs.readFileSync(OUT, 'utf8'); } catch (e) { cur = ''; }
  const curObj = cur ? JSON.parse(cur) : null;
  const same = curObj && JSON.stringify(curObj.users) === JSON.stringify(doc.users);
  if (!same) {
    console.error('[approved-hash] 与 sts-service 源镜像不一致, 请运行 node scripts/gen_approved_hash.js');
    process.exit(1);
  }
  console.log('[approved-hash] OK, ' + count + ' 条授权用户哈希(共 ' + total + ' 条记录)');
  process.exit(0);
}

fs.writeFileSync(OUT, body, 'utf8');
try { fs.chmodSync(OUT, 0o644); } catch (e) {}
console.log('[approved-hash] 已写入 ' + path.relative(ROOT, OUT) + ': ' + count + '/' + total + ' 条有效 linkKey 转 sha256');
