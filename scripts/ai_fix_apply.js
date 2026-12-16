#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * AI 修复补丁生成与应用 V1.0 (V10.33.0 需求2)
 * ============================================================
 * 定位: 由 .github/workflows/ai-fix-runner.yml 在工作区调用。输入一条已审批的
 *      反馈(问题描述 + AI修复方案), 让 LLM 产出**精确字符串替换补丁**并落地,
 *      再交给工作流跑全量测试/开 PR/合并/打 tag。
 *
 * 为什么用「精确替换」而不是 unified diff:
 *   - 不引入第三方 patch 库, 不依赖 git apply 的上下文匹配;
 *   - old 片段必须在目标文件中**唯一出现**, 天然防止改错位置;
 *   - 任一替换失败 → 全量回滚, 不留下半成品代码。
 *
 * 硬性安全边界(需求: 不能把仓库改坏/泄密):
 *   - 只允许 js/ css/ tests/ scripts/ demo.html 内的文本文件;
 *   - 禁止 .github/(工作流自改 = 提权)、config.xml、version.json、package.json
 *     (版本号由 scripts/bump_version.js 统一管理)、任何 .env/密钥/证书;
 *   - 单次最多 MAX_CHANGES(默认 6) 处替换、单处 new 不超过 8000 字符;
 *   - 应用后对每个 .js 执行 node --check, 语法错即回滚。
 *
 * 退出码: 0 = 有改动且自检通过; 2 = LLM 认为无需改代码(附说明); 1 = 失败(已回滚)。
 * 结果: 写 --out 指定的 JSON(供工作流回写飞书), 同时打印人类可读摘要。
 * ============================================================
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = process.cwd();
const API_KEY = process.env.DEEPSEEK_API_KEY || '';
const MAX_CHANGES = parseInt(process.env.AI_FIX_MAX_CHANGES || '6', 10);
const ALLOW_EXT = ['.js', '.css', '.html', '.json'];
const ALLOW_DIRS = ['js/', 'css/', 'tests/', 'scripts/'];
const ALLOW_FILES = ['demo.html'];
const DENY_SUBSTR = ['.github/', 'node_modules/', 'platforms/', '.env', '.pem', '.keystore',
  '.jks', 'secret', 'credential', 'approved_users', 'config.xml', 'version.json', 'package.json'];

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

function die(msg, out, payload) {
  console.error('[ai_fix] ❌ ' + msg);
  writeOut(out, Object.assign({ ok: false, reason: msg, changed: 0, files: [] }, payload || {}));
  process.exit(1);
}

function writeOut(outPath, obj) {
  if (!outPath || outPath === true) return;
  try { fs.writeFileSync(outPath, JSON.stringify(obj, null, 2)); }
  catch (e) { console.error('[ai_fix] 结果写入失败: ' + e.message); }
}

function httpPostJson(urlStr, headers, body) {
  const https = require('https');
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const data = JSON.stringify(body);
    const r = https.request({
      hostname: u.hostname, port: 443, path: u.pathname + u.search, method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers),
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('响应解析失败: ' + d.slice(0, 200))); }
      });
    });
    r.on('error', reject);
    r.write(data);
    r.end();
  });
}

function safeRel(p) {
  const rel = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!rel || rel.startsWith('/') || rel.indexOf('..') >= 0) return null;
  const low = rel.toLowerCase();
  if (DENY_SUBSTR.some((d) => low.indexOf(d) >= 0)) return null;
  const okDir = ALLOW_DIRS.some((d) => rel.startsWith(d));
  if (!okDir && ALLOW_FILES.indexOf(rel) < 0) return null;
  if (rel.endsWith('.md.json')) return null;
  const ext = path.extname(rel);
  if (ALLOW_EXT.indexOf(ext) < 0 && ALLOW_FILES.indexOf(rel) < 0) return null;
  return rel;
}

const SYSTEM_PROMPT = [
  '你是太仓港断电指导APP(纯前端 Cordova + js 模块化)的修复工程师。',
  '给你一条已审批的问题反馈和 AI 修复方案, 请输出**严格 JSON**(不要 Markdown 代码块, 不要解释):',
  '{"changes":[{"file":"js/xx.js","old":"文件中唯一出现的原始片段(含换行)","new":"替换后的片段","reason":"一句话"}],',
  ' "note":"整体说明; 若无需改代码则写原因并让 changes 为空数组"}',
  '硬性要求:',
  '1) old 必须是目标文件中**唯一出现**的原文, 至少 40 字符, 必须包含足够上下文; 严禁写省略号或伪代码;',
  '2) file 只能是 js/ css/ tests/ scripts/ 下的文件或 demo.html; 禁止 .github/、config.xml、version.json、package.json;',
  '3) 改动要最小化, 不重排无关代码, 不删除既有测试断言(可新增); 每处改动必须对应反馈中的问题;',
  '4) 若修复需要新增测试, 单独写一条 changes 追加到对应 tests/*.js 或新建 tests 文件(新建时 old 传空字符串 "");',
  '5) 拿不准就减少改动并在 note 里说明需要人工复核的点。禁止编造未读过的文件内容。',
].join('\n');

async function askModel(ctx) {
  const user = [
    '【问题板块】' + ctx.category,
    '【平台/版本】' + ctx.platform + ' / ' + ctx.version,
    '【问题描述】' + ctx.description,
    '【已审批的修复方案】' + ctx.solution,
    '【可用文件清单(节选)】' + ctx.files.slice(0, 220).join(' '),
    '【当前版本】' + ctx.versionNow,
    '请给出最小改动补丁。',
  ].join('\n');
  const d = await httpPostJson('https://api.deepseek.com/chat/completions', {
    Authorization: 'Bearer ' + API_KEY,
  }, {
    model: 'deepseek-chat',
    messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: user }],
    max_tokens: 4000, temperature: 0.1,
  });
  if (!d.choices || !d.choices[0]) throw new Error('DeepSeek 响应异常: ' + JSON.stringify(d).slice(0, 300));
  const raw = String(d.choices[0].message.content || '').trim();
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('模型未返回 JSON: ' + raw.slice(0, 200));
  return JSON.parse(m[0]);
}

function collectFiles() {
  const out = [];
  const walk = (dir) => {
    let ents = [];
    try { ents = fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const rel = dir ? dir + '/' + e.name : e.name;
      const low = rel.toLowerCase();
      if (DENY_SUBSTR.some((d) => low.indexOf(d) >= 0)) continue;
      if (e.isDirectory()) { if (rel.split('/').length < 3) walk(rel); continue; }
      if (ALLOW_EXT.indexOf(path.extname(rel)) >= 0) out.push(rel);
    }
  };
  ALLOW_DIRS.forEach((d) => walk(d.replace(/\/$/, '')));
  ALLOW_FILES.forEach((f) => { if (fs.existsSync(path.join(ROOT, f))) out.push(f); });
  return out.sort();
}

function rollback(applied) {
  for (let i = applied.length - 1; i >= 0; i--) {
    try { fs.writeFileSync(path.join(ROOT, applied[i].file), applied[i].before); }
    catch (e) { console.error('[ai_fix] 回滚失败 ' + applied[i].file + ': ' + e.message); }
  }
}

function syntaxCheck(files) {
  const bad = [];
  for (const f of files) {
    if (path.extname(f) !== '.js') continue;
    const r = spawnSync(process.execPath, ['--check', f], { cwd: ROOT, encoding: 'utf8' });
    if (r.status !== 0) bad.push(f + ': ' + String(r.stderr || '').split('\n').slice(0, 3).join(' '));
  }
  return bad;
}

async function main() {
  const out = arg('out', '');
  // 长文本走文件: 反馈正文含引号/换行时, 命令行传参会破坏 shell, 文件最稳
  const readArg = (inline, file) => {
    const f = arg(file, '');
    if (f && f !== true) {
      try { return fs.readFileSync(String(f), 'utf8'); }
      catch (e) { die('读取 ' + f + ' 失败: ' + e.message, out); }
    }
    const v = arg(inline, '');
    return v === true ? '' : String(v || '');
  };
  const ctx = {
    recordId: arg('record-id', ''),
    category: readArg('category', 'category-file') || '其他问题',
    platform: readArg('platform', 'platform-file') || '未知',
    version: readArg('version', 'version-file') || '未知',
    description: readArg('description', 'description-file').trim(),
    solution: readArg('solution', 'solution-file'),
    versionNow: '',
  };
  if (!ctx.description) die('缺少 --description(问题描述), 拒绝盲改', out);
  if (!API_KEY) die('缺少 DEEPSEEK_API_KEY, 无法生成修复补丁', out);

  try {
    ctx.versionNow = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '';
  } catch (e) { ctx.versionNow = '未知'; }
  ctx.files = collectFiles();

  let plan;
  try { plan = await askModel(ctx); }
  catch (e) { die('模型调用/解析失败: ' + e.message, out); }

  const changes = Array.isArray(plan.changes) ? plan.changes : [];
  const note = String(plan.note || '').slice(0, 2000);
  if (!changes.length) {
    writeOut(out, { ok: true, changed: 0, files: [], note: note || '模型判断无需改动代码' });
    console.log('[ai_fix] 无需改代码: ' + (note || '(无说明)'));
    process.exit(2);
  }
  if (changes.length > MAX_CHANGES) die('补丁条目 ' + changes.length + ' 超过上限 ' + MAX_CHANGES, out);

  const applied = [];
  const touched = new Set();
  for (const c of changes) {
    const rel = safeRel(c && c.file);
    if (!rel) die('拒绝非法目标文件: ' + (c && c.file), out);
    const abs = path.join(ROOT, rel);
    const oldStr = typeof c.old === 'string' ? c.old : '';
    const newStr = typeof c.new === 'string' ? c.new : '';
    if (newStr.length > 8000) die('单处替换过长: ' + rel, out);

    if (oldStr === '') {
      if (fs.existsSync(abs)) die('新建文件已存在, 拒绝覆盖: ' + rel, out);
      applied.push({ file: rel, before: null });
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, newStr);
      touched.add(rel);
      continue;
    }

    if (!fs.existsSync(abs)) die('目标文件不存在: ' + rel, out);
    const before = fs.readFileSync(abs, 'utf8');
    const first = before.indexOf(oldStr);
    if (first < 0) die('old 片段未在文件中出现: ' + rel, out);
    if (before.indexOf(oldStr, first + 1) >= 0) die('old 片段在该文件出现多次(必须唯一): ' + rel, out);
    applied.push({ file: rel, before });
    fs.writeFileSync(abs, before.slice(0, first) + newStr + before.slice(first + oldStr.length));
    touched.add(rel);
  }

  const bad = syntaxCheck(Array.from(touched));
  if (bad.length) {
    rollback(applied);
    die('语法自检失败, 已回滚: ' + bad.join(' | '), out);
  }

  writeOut(out, {
    ok: true, changed: 1, files: Array.from(touched), note, changes: changes.length,
    recordId: ctx.recordId,
  });
  console.log('[ai_fix] ✅ 已应用 ' + changes.length + ' 处改动, 涉及文件: ' + Array.from(touched).join(', '));
}

main().catch((e) => { die('未捕获异常: ' + e.message, arg('out', '')); });
