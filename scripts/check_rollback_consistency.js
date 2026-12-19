#!/usr/bin/env node
/**
 * check_rollback_consistency.js — 发版/回滚一致性门禁（V10.35.13）
 *
 * 目的：版本管理器回滚后，功能与表现必须与目标原版本一致。
 * 回滚链路能否成立，取决于"发版产物 + 清单 + 版本号 + 随包资源"四件事同时对齐：
 *
 *  1. 六处版本源一致（复用 check_version_consistency.js）
 *  2. versionCode 编码与 version 匹配（x.y.z -> x*10000+y*100+z）
 *  3. sw.js 预缓存清单 / demo.html 本地脚本引用都真实存在（缺一个就白屏）
 *  4. 版本清单 releases_index.json 里的回滚目标自洽：
 *       rollbackable=true 的条目必须有安装包与该安装包 SHA256，否则回滚装的是半截包
 *  5. 当前版本在本机清单中的可见性（缺失只告警：清单由 gen_release_index.js 从 Releases 重建）
 *
 * 退出码：0 通过（可有告警）；1 有硬错误。
 * 运行：node scripts/check_rollback_consistency.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const P = (p) => path.join(ROOT, p);
const read = (p) => fs.readFileSync(P(p), 'utf8');

const errors = [];
const warns = [];
const ok = (msg) => console.log('  [OK]   ' + msg);
const bad = (msg) => { errors.push(msg); console.log('  [ERR]  ' + msg); };
const warn = (msg) => { warns.push(msg); console.log('  [WARN] ' + msg); };

function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3] };
}
function compareVer(a, b) {
  const pa = String(a || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}
const codeOf = (v) => { const p = parseVersion(v); return p ? p.major * 10000 + p.minor * 100 + p.patch : null; };

/* ---------- 1. 版本源一致性 ---------- */
console.log('\n[1/5] 版本源一致性');
{
  const r = spawnSync(process.execPath, [P('scripts/check_version_consistency.js')], { encoding: 'utf8' });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  if (r.status === 0) ok('check_version_consistency.js 通过');
  else bad('check_version_consistency.js 失败：' + out.trim().split('\n').slice(-3).join(' | '));
}

/* ---------- 2. 版本与 versionCode 编码 ---------- */
console.log('\n[2/5] versionCode 编码');
let version = null, versionCode = null;
{
  const vjson = JSON.parse(read('version.json'));
  const cfg = read('config.xml');
  version = vjson.version;
  const codeM = /android-versionCode="(\d+)"/.exec(cfg);
  versionCode = codeM ? Number(codeM[1]) : null;
  const expect = codeOf(version);
  if (!parseVersion(version)) bad('version.json 版本号格式非法：' + version);
  else ok('版本号 ' + version);
  if (versionCode === expect) ok('config.xml versionCode=' + versionCode + ' 与版本号编码一致');
  else bad('versionCode 漂移：config.xml=' + versionCode + '，按 ' + version + ' 应为 ' + expect);
  if (Number(vjson.versionCode) === expect) ok('version.json versionCode 一致');
  else bad('version.json versionCode=' + vjson.versionCode + '，应为 ' + expect);

  const boot = read('js/00-bootstrap.js');
  const av = /const APP_VERSION='([^']+)'/.exec(boot);
  if (av && av[1] === version) ok('APP_VERSION=' + av[1]);
  else bad('APP_VERSION 与 version.json 不一致：' + (av ? av[1] : '未找到'));

  const sw = read('sw.js');
  if (sw.indexOf(`CACHE_NAME='tcg-poweroff-v${version}'`) >= 0) ok('sw.js CACHE_NAME 跟随版本');
  else bad('sw.js CACHE_NAME 未跟随版本 ' + version);
}

// Cordova.js 由构建时注入(见 config.xml / CI prepare 步骤), 仓库内本就不存在
const RUNTIME_INJECTED = ['cordova.js'];

/* ---------- 3. 随包资源完整性 ---------- */
console.log('\n[3/5] 随包资源引用');
{
  const demo = read('demo.html');
  const refs = [];
  const re = /<script[^>]+src="([^"]+)"|<link[^>]+href="([^"]+\.css)"/g;
  let m;
  while ((m = re.exec(demo))) {
    const u = m[1] || m[2];
    if (!u || /^https?:|^data:|^\/\//.test(u)) continue;
    refs.push(u.replace(/^\.\//, ''));
  }
  const missing = refs.filter((u) => !fs.existsSync(P(u))).filter((u) => RUNTIME_INJECTED.indexOf(u) < 0);
  if (!refs.length) bad('demo.html 未解析到本地资源引用');
  else if (missing.length) bad('demo.html 引用了不存在的文件：' + missing.join(', '));
  else ok('demo.html 本地资源 ' + refs.length + ' 项全部存在');

  // SW 预缓存清单：允许 ./ 前缀，逐项检查存在性
  const sw = read('sw.js');
  const shellM = /const APP_SHELL\s*=\s*\[([\s\S]*?)\];/.exec(sw);
  if (!shellM) bad('sw.js 未找到 APP_SHELL');
  else {
    const items = [];
    const ire = /'([^']+)'/g;
    let im;
    while ((im = ire.exec(shellM[1]))) items.push(im[1]);
    const shellMissing = items
      .filter((u) => !/^https?:/.test(u))
      .map((u) => u.replace(/^\.\//, ''))
      .filter((u) => u !== '' && u !== './' && !fs.existsSync(P(u)));
    if (shellMissing.length) bad('sw.js APP_SHELL 引用了不存在的文件：' + shellMissing.join(', '));
    else ok('sw.js APP_SHELL ' + items.length + ' 项全部存在');
    // 关键模块必须进预缓存，否则回滚/离线时功能缺失
    ['js/18-trash.js', 'js/13-media-library.js', 'js/00-bootstrap.js', 'js/07-cache.js'].forEach((f) => {
      if (items.some((u) => u.replace(/^\.\//, '') === f)) ok('APP_SHELL 含 ' + f);
      else bad('APP_SHELL 缺 ' + f + '（离线/回滚后会功能缺失）');
    });
  }
}

/* ---------- 4. 回滚目标自洽 ---------- */
console.log('\n[4/5] 回滚目标清单');
{
  const idx = JSON.parse(read('releases_index.json'));
  const list = Array.isArray(idx.releases) ? idx.releases : [];
  if (!list.length) bad('releases_index.json 无版本条目');
  const withPkg = list.filter((r) => r && (r.apk || r.ipa));
  const badTargets = withPkg.filter((r) => r.rollbackable === true && (!r.apkSha256 && r.apk));
  // 历史条目(早期没有 sha256 字段)既成事实, 只对新发版本硬判: 顺序按 versionCode 取最新 5 个
  const sorted = withPkg.slice().sort((a, b) => compareVer(b.version, a.version));
  const recent = sorted.slice(0, 5).map((r) => r.version);
  const recentBad = badTargets.filter((r) => recent.indexOf(r.version) >= 0);
  const legacyBad = badTargets.filter((r) => recent.indexOf(r.version) < 0);
  if (recentBad.length) bad('最近版本标记可回滚但缺 SHA256（回滚可能装半截包）：' + recentBad.map((r) => r.version).join(', '));
  else ok('最近 ' + recent.length + ' 个带包版本的可回滚条目均带 SHA256');
  if (legacyBad.length) warn('历史条目缺 SHA256（旧数据，运行时不作为回滚首选）：' + legacyBad.length + ' 个');

  const rolled = list.filter((r) => r && r.rollbackable === true && !r.apk && !r.ipa);
  if (rolled.length) bad('标记可回滚却没有安装包：' + rolled.map((r) => r.version).join(', '));
  else ok('不存在"可回滚但无安装包"的条目');

  const noTag = withPkg.filter((r) => !r.tag);
  if (noTag.length) bad('带包版本缺 tag，回滚无法定位下载地址：' + noTag.map((r) => r.version).join(', '));
  else ok('带包版本均有 tag');

  const self = list.find((r) => r && r.version === version);
  if (!self) warn(`本机清单(${idx.generatedAt || '未知时间'})不含当前版本 ${version}；发 tag 后需跑 scripts/gen_release_index.js 重建，否则用户回滚列表看不到本版`);
  else if (self.status !== 'complete') warn(`当前版本 ${version} 在清单中状态为 ${self.status}，回滚到本版会被门禁拦下`);
  else ok('当前版本在清单中且状态 complete');
}

/* ---------- 5. 回滚后表现一致性（代码约束） ---------- */
console.log('\n[5/5] 回滚后一致性约束');
{
  const cache = read('js/07-cache.js');
  const boot = read('js/00-bootstrap.js');
  const checks = [
    ['回滚前先备份提示', /备份当前数据/.test(cache)],
    ['回滚前留数据快照', /TCGVersionGuard\.snapshot\(APP_VERSION\)/.test(cache)],
    ['回滚标记 tcg_pending_rollback', /tcg_pending_rollback/.test(cache)],
    ['首次启动认领回滚标记', /_handlePendingRollback/.test(boot)],
    ['版本切换清旧缓存', /_clearVersionCaches/.test(boot)],
    ['版本切换注销旧 SW', /getRegistrations/.test(boot)],
    ['不可回滚版本有阻断原因', /rollbackBlockReason/.test(cache)]
  ];
  checks.forEach(([name, cond]) => (cond ? ok(name) : bad('缺失：' + name)));
}

/* ---------- 汇总 ---------- */
console.log('\n========== 回滚一致性校验 ==========');
console.log(`  版本 ${version} (${versionCode})  错误 ${errors.length}  告警 ${warns.length}`);
if (warns.length) warns.forEach((w) => console.log('  [WARN] ' + w));
if (errors.length) {
  errors.forEach((e) => console.log('  [ERR]  ' + e));
  process.exit(1);
}
console.log('  通过');
