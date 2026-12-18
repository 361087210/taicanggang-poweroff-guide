#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * scripts/check_cos_env_naming.js —— COS 环境变量命名一致性门禁
 * ============================================================
 * 背景（V10.34.1 线上事故）:
 *   SCF 控制台按 `COS_SECRET_ID / COS_SECRET_KEY / COS_REGION / COS_BUCKET`
 *   注入了变量, 而 `sts-service/index.js` 读的是带前缀的 `TCG_COS_*`,
 *   解构结果全 undefined → action=list 直接 502 missing_server_credentials,
 *   COS 页面白屏。代码与部署配置"看起来都对", 但对不上名字。
 *
 * 本脚本干什么:
 *   1) 从 `sts-service/index.js` 提取代码真正读取的环境变量名（单一真源）;
 *   2) 从 `scripts/*.py` 提取本地部署/上传脚本使用的变量名;
 *   3) 按"去掉 TCG_ 前缀"的规则建立映射表, 校验每个 `TCG_COS_*` 都有裸名回落;
 *   4) 校验本地脚本用到的裸名都被云函数接受, 反之亦然。
 *   纯静态、零依赖、不联网、不读密钥, 可安全放进 test:all / CI。
 *
 * 用法:
 *   node scripts/check_cos_env_naming.js          # 文本报告, 有漂移则退出码 1
 *   node scripts/check_cos_env_naming.js --json   # 机器可读
 *
 * 为什么不做线上校验: 线上需要 CAM 凭据, 不能进 CI; 线上核对用
 * `scripts/scf_env_probe.js`（人工执行、只读、脱敏）。
 * ============================================================
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SERVER_FILE = path.join(ROOT, 'sts-service', 'index.js');
const SCRIPTS_DIR = path.join(ROOT, 'scripts');
const ENV_PREFIX = 'TCG_';

// 只有 COS 相关变量参与命名校验；其他 TCG_* 变量（飞书、限流等）各有各的来源
const COS_NAME = /^TCG_COS_[A-Z0-9_]+$/;

function readText(p) {
  return fs.readFileSync(p, 'utf8');
}

/** 提取代码中 process.env.XXX 的所有引用 */
function collectServerEnvVars(src) {
  const out = new Set();
  const re = /process\.env\.([A-Z0-9_]+)/g;
  let m;
  while ((m = re.exec(src))) out.add(m[1]);
  return out;
}

/** 提取 python 部署脚本里 os.environ.get('X') / os.getenv('X') 的变量名 */
function collectPythonEnvVars() {
  const out = new Map(); // name -> [file...]
  if (!fs.existsSync(SCRIPTS_DIR)) return out;
  const files = fs.readdirSync(SCRIPTS_DIR).filter((f) => f.endsWith('.py'));
  const re = /os\.(?:environ\.get|getenv)\(\s*['"]([A-Z0-9_]+)['"]/g;
  for (const f of files) {
    const src = readText(path.join(SCRIPTS_DIR, f));
    let m;
    while ((m = re.exec(src))) {
      const name = m[1];
      if (!out.has(name)) out.set(name, []);
      if (out.get(name).indexOf(f) < 0) out.get(name).push(f);
    }
  }
  return out;
}

function bareName(name) {
  return name.startsWith(ENV_PREFIX) ? name.slice(ENV_PREFIX.length) : name;
}

function main() {
  const json = process.argv.indexOf('--json') >= 0;

  if (!fs.existsSync(SERVER_FILE)) {
    console.error('[cos-env] 找不到 sts-service/index.js');
    process.exit(2);
  }

  const serverSrc = readText(SERVER_FILE);
  const serverVars = Array.from(collectServerEnvVars(serverSrc)).sort();
  const pyVars = collectPythonEnvVars();

  // 1) 代码读的 COS 变量（TCG_COS_*）与裸名回落
  const prefixed = serverVars.filter((n) => COS_NAME.test(n));
  const table = prefixed.map((p) => {
    const b = bareName(p);
    const hasFallback = serverVars.indexOf(b) >= 0 ||
      new RegExp('process\\.env\\.' + b + '\\b').test(serverSrc);
    return {
      server_var: p,
      bare_var: b,
      server_fallback: hasFallback,
      used_by_scripts: (pyVars.get(b) || []).concat(pyVars.get(p) || []),
    };
  });

  const problems = [];
  for (const row of table) {
    if (!row.server_fallback) {
      problems.push(
        '服务端只读 ' + row.server_var + ', 没有裸名 ' + row.bare_var + ' 回落' +
        ' → 若 SCF 按裸名注入会再次 502（修法: process.env.' + row.server_var +
        ' || process.env.' + row.bare_var + '）'
      );
    }
  }

  // 2) 本地脚本用到的"桶/密钥类"变量必须被服务端接受。
  //    像 COS_SESSION_TOKEN（临时令牌覆盖）、COS_CREDENTIALS_FILE（本地凭据文件路径）
  //    这类是脚本自己的私有开关, 服务端本就不该读, 只做提示不判失败。
  const CORE_SUFFIX = ['SECRET_ID', 'SECRET_KEY', 'REGION', 'BUCKET', 'APPID'];
  const accepted = new Set();
  table.forEach((r) => { accepted.add(r.server_var); accepted.add(r.bare_var); });
  const localOnly = [];
  for (const [name, files] of pyVars) {
    if (!/^(?:TCG_)?COS_/.test(name)) continue;
    const suffix = name.replace(/^TCG_/, '').replace(/^COS_/, '');
    if (CORE_SUFFIX.indexOf(suffix) < 0) {
      localOnly.push(name + '（' + files.join(', ') + '）');
      continue;
    }
    if (!accepted.has(name)) {
      problems.push('本地脚本使用的变量 ' + name + '（' + files.join(', ') +
        '）服务端未读取, 部署后会静默失效');
    }
  }

  // 3) 服务端有、本地脚本从不设置 —— 仅提示, 不算失败（可能走控制台/CI Secrets）
  const notes = table
    .filter((r) => r.used_by_scripts.length === 0)
    .map((r) => r.server_var + ' 未出现在 scripts/*.py, 若走手动配置请确保控制台变量名与其一致');

  const ok = problems.length === 0;

  if (json) {
    console.log(JSON.stringify({ ok, mapping: table, problems, notes, localOnly }, null, 2));
    process.exit(ok ? 0 : 1);
  }

  console.log('=== COS 环境变量命名映射（服务端单一真源: sts-service/index.js）===');
  console.log('服务端变量'.padEnd(24) + '裸名回落'.padEnd(24) + '回落实现'.padEnd(10) + '使用方脚本');
  table.forEach((r) => {
    console.log(
      r.server_var.padEnd(24) +
      r.bare_var.padEnd(24) +
      (r.server_fallback ? 'YES' : 'NO').padEnd(10) +
      (r.used_by_scripts.length ? r.used_by_scripts.join(', ') : '-')
    );
  });

  if (notes.length || localOnly.length) {
    console.log('\n--- 提示（不阻断）---');
    notes.forEach((n) => console.log('  · ' + n));
    localOnly.forEach((n) => console.log('  · 本地脚本私有变量（服务端不读, 属预期）: ' + n));
  }

  if (!ok) {
    console.log('\n=== 发现 ' + problems.length + ' 处命名漂移 ===');
    problems.forEach((p, i) => console.log('  ' + (i + 1) + '. ' + p));
    console.log('\n结论: FAIL —— 请先修命名再打包/部署云函数。');
    process.exit(1);
  }

  console.log('\n结论: PASS —— 两套命名（TCG_COS_* / COS_*）互通, 部署不会因改名而失效。');
  process.exit(0);
}

main();
