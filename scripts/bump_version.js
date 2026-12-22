#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * 版本号统一升级脚本 V1.0 (V10.33.0 需求2 云端发版闭环)
 * ============================================================
 * 为什么需要它:
 *   scripts/check_version_consistency.js 把版本号锁在 6 个来源上, 任一处漂移 CI 立刻红:
 *     1) config.xml  widget@version + widget@android-versionCode
 *     2) version.json version + versionCode
 *     3) js/00-bootstrap.js APP_VERSION
 *     4) sw.js CACHE_NAME (缓存名不换 = 用户永远拿旧资源)
 *     5) demo.html #sync-local-ver 展示位
 *     6) js/11-about.js VERSION_HISTORY 最新条目 + js 兜底字面量 `APP_VERSION || 'x.y.z'`
 *   人工改 6 处极易漏, AI 修复流水线更不可能靠模型去记 —— 所以集中到一个脚本。
 *
 * 用法:
 *   node scripts/bump_version.js                      # patch +1, 自动生成说明
 *   node scripts/bump_version.js --version 10.33.0
 *   node scripts/bump_version.js --note "修复反馈闭环" --highlight "AI 修复流水线"
 *   node scripts/bump_version.js --print              # 只打印当前版本
 *
 * 幂等: 目标版本已存在时直接报错退出(防重复打 tag)。
 * 输出: 最后一行 `bumped_version=x.y.z` 供工作流 grep。
 * ============================================================
 */

const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function write(rel, text) { fs.writeFileSync(path.join(ROOT, rel), text); }
function must(cond, msg) { if (!cond) { console.error('[bump] ❌ ' + msg); process.exit(1); } }

function versionToCode(v) {
  const p = String(v).split('.');
  must(p.length === 3 && p.every((x) => /^[0-9]+$/.test(x)), '版本号必须是 x.y.z 三段纯数字: ' + v);
  return p.map((x) => x.padStart(2, '0')).join('');
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function main() {
  const cur = JSON.parse(read('version.json'));
  const curVer = String(cur.version);
  if (arg('print', false)) { console.log(curVer); return; }

  let next = arg('version', '');
  if (!next) {
    const p = curVer.split('.').map(Number);
    must(p.length === 3 && p.every((n) => !isNaN(n)), '当前版本无法自增: ' + curVer);
    next = p[0] + '.' + p[1] + '.' + (p[2] + 1);
  }
  next = String(next).replace(/^v/i, '');
  must(versionToCode(next) !== versionToCode(curVer), '目标版本必须大于当前版本 ' + curVer);
  const nextCode = Number(versionToCode(next)); /* versionToCode 返回字符串, version.json 必须存数字, 否则 6+ 个测试的 Number.isInteger 断言全红 */
  const note = String(arg('note', 'AI 修复流水线自动发版'));
  const highlight = String(arg('highlight', note)).slice(0, 200);
  /* V10.35.31: 关于页第二行说明原来写死"由云端 AI 修复流水线自动生成", 人工收敛的发布
     也这么写会让版本历史失真。允许用 --desc 传真实说明, 不传则保持历史文案。 */
  const desc = String(arg('desc', '说明: 本版本由云端 AI 修复流水线按组长审批的反馈方案自动生成, 经全量测试门禁与 PR 合并后发版')).replace(/'/g, "\\'").slice(0, 220);

  // 1) config.xml
  let xml = read('config.xml');
  const xmlRe = /(<widget[^>]*\bversion=")([^"]+)("[^>]*\bandroid-versionCode=")([0-9]+)(")/;
  must(xmlRe.test(xml), 'config.xml 未找到 version / android-versionCode');
  xml = xml.replace(xmlRe, (m, a, b, c, d, e) => a + next + c + nextCode + e);
  write('config.xml', xml);

  // 2) version.json (只改版本字段; 下载链接/体积由发版流程覆盖)
  const vj = JSON.parse(read('version.json'));
  vj.version = next;
  vj.versionCode = nextCode;
  /* 下载链接必须指向新 tag, 否则 App 内更新会拿旧包(历史 bug: 版本号升了链接还停在上一版) */
  if (typeof vj.downloadUrl === 'string') {
    vj.downloadUrl = vj.downloadUrl.replace(/\/download\/v[0-9.]+\/tcg_poweroff_v[0-9.]+\.apk/, '/download/v' + next + '/tcg_poweroff_v' + next + '.apk');
  }
  /* 发布说明: 新条目插到最前, 历史保留(App「关于-更新日志」依赖完整历史) */
  const notes = Array.isArray(vj.releaseNotes) ? vj.releaseNotes : [];
  const fresh = ['【V' + next + '】' + note, '【V' + next + '】' + highlight]
    .filter((x, i, a) => x && a.indexOf(x) === i);
  vj.releaseNotes = fresh.concat(notes.filter((n) => String(n).indexOf('【V' + next + '】') !== 0));
  write('version.json', JSON.stringify(vj, null, 2) + '\n');

  // 3) js/00-bootstrap.js APP_VERSION
  let boot = read('js/00-bootstrap.js');
  must(/const APP_VERSION\s*=\s*'[^']+'/.test(boot), '00-bootstrap.js 未找到 APP_VERSION');
  /* 输出格式必须与仓库历史写法完全一致(无空格): 全仓 20+ 个测试与
   check_version_consistency 都用 `APP_VERSION='x'` 这个字面形态做断言,
   带空格会被当成"版本没同步"而 CI 全红。 */
  boot = boot.replace(/const APP_VERSION\s*=\s*'[^']+'/, "const APP_VERSION='" + next + "'");
  write('js/00-bootstrap.js', boot);

  // 4) sw.js CACHE_NAME
  let sw = read('sw.js');
  must(/CACHE_NAME\s*=\s*['"][^'"]+['"]/.test(sw), 'sw.js 未找到 CACHE_NAME');
  sw = sw.replace(/const\s+CACHE_NAME\s*=\s*['"][^'"]*?['"]/, "const CACHE_NAME='tcg-poweroff-v" + next + "'");
  write('sw.js', sw);

  // 5) demo.html 展示位
  let demo = read('demo.html');
  must(/id="sync-local-ver"/.test(demo), 'demo.html 未找到 #sync-local-ver');
  demo = demo.replace(/(id="sync-local-ver"[^>]*>)\s*v?[0-9]+\.[0-9]+\.[0-9]+\s*(<)/, '$1v' + next + '$2');
  write('demo.html', demo);

  // 6) js 兜底字面量 + 关于页版本历史
  const jsDir = path.join(ROOT, 'js');
  let touchedFallback = 0;
  for (const f of fs.readdirSync(jsDir).filter((n) => n.endsWith('.js'))) {
    const rel = 'js/' + f;
    let t = read(rel);
    const re = /APP_VERSION\s*\|\|\s*'[0-9]+\.[0-9]+\.[0-9]+'/g;
    if (re.test(t)) {
      t = t.replace(re, "APP_VERSION || '" + next + "'");
      write(rel, t);
      touchedFallback++;
    }
  }

  let about = read('js/11-about.js');
  must(/const\s+VERSION_HISTORY\s*=\s*\[/.test(about), '11-about.js 未找到 VERSION_HISTORY');
  must(about.indexOf("version: 'V" + next + "'") < 0, '关于页已存在版本 ' + next + ', 拒绝重复追加');
  const entry = [
    '  {',
    "    version: 'V" + next + "',",
    "    date: '" + today() + "',",
    "    highlight: '" + highlight.replace(/'/g, "\\'") + "',",
    '    features: [',
    "      '" + String(note).replace(/'/g, "\\'").slice(0, 180) + "',",
    "      '" + desc + "',",
    '    ]',
    '  },',
  ].join('\n');
  about = about.replace(/const\s+VERSION_HISTORY\s*=\s*\[/, 'const VERSION_HISTORY = [\n' + entry);
  write('js/11-about.js', about);

  // 7) package.json version (非门禁来源, 但保持可读一致)
  try {
    const pkg = JSON.parse(read('package.json'));
    pkg.version = next;
    write('package.json', JSON.stringify(pkg, null, 2) + '\n');
  } catch (e) { console.error('[bump] package.json 更新跳过: ' + e.message); }

  console.log('[bump] ' + curVer + ' → ' + next + ' (versionCode ' + nextCode + ', 兜底字面量 ' + touchedFallback + ' 处)');
  console.log('bumped_version=' + next);
}

main();
