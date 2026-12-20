/**
 * ============================================================
 * test_v103518_proguard_harden.js — R8 加固注入位置回归（V10.35.18）
 * ============================================================
 * 背景（真实事故, 非假设）:
 *   scripts/proguard_harden.js 旧实现用 /([ \t]*)release\s*\{/ 取"文本里第一个 release{",
 *   而 cordova-android 13 模板中第一个 release 块是 signingConfigs.release。
 *   结果 minifyEnabled/shrinkResources/proguardFiles 被写进签名配置:
 *     - 签名配置不认这三个参数 → R8 从未开启;
 *     - 构建产物无 mapping.txt、类名未混淆、体积未下降;
 *     - 脚本仍打印 "✓ R8 加固配置完成" —— 假成功最难查。
 *
 * 防线:
 *   H1 注入必须落在 buildTypes.release（minifyEnabled/shrinkResources/proguardFiles 同块）
 *   H2 signingConfigs 块内不得残留 minifyEnabled/shrinkResources/proguardFiles
 *   H3 旧版本已污染的文件, 再次运行必须被清理
 *   H4 幂等: 连续运行只保留一组 HARDEN 标记
 *   H5 keep 规则必须覆盖 Cordova 反射入口（否则真机白屏）
 *   H6 无 build.gradle 时必须安全跳过（非 android 构建/未 prepare）
 *   H7 TCG_PROGUARD=0 时必须原样跳过（调试逃生口）
 *   H8 gradle.properties 里弃用的 android.enableR8 必须被清理且不再写入
 *
 * 运行: node tests/test_v103518_proguard_harden.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/proguard_harden.js');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name + (extra ? ' | ' + extra : '')); console.log('  [FAIL] ' + name + (extra ? ' | ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

// cordova-android 13 真实模板骨架: signingConfigs.release 在最前, 正是当年踩坑的结构
const TEMPLATE = `apply plugin: 'com.android.application'

android {
    signingConfigs {
        release {
            storeFile file("keystore.jks")
            storePassword "x"
            keyAlias "k"
            keyPassword "y"
        }
    }
    buildTypes {
        release {
            signingConfig signingConfigs.release
            minifyEnabled false
            shrinkResources false
        }
    }
}
`;

// 旧实现留下的污染形态: minifyEnabled/shrinkResources/proguardFiles 错落在 signingConfigs 内
const POLLUTED = `android {
    signingConfigs {
        release {
            storeFile file("keystore.jks")
            minifyEnabled true
            shrinkResources true
            proguardFiles getDefaultProguardFile('proguard-android-optimize.txt'), 'proguard-rules.pro'
        }
    }
    buildTypes {
        release {
            signingConfig signingConfigs.release
        }
    }
}
`;

function mkProject(gradleText, propsText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcg-r8-'));
  const appDir = path.join(dir, 'platforms', 'android', 'app');
  fs.mkdirSync(appDir, { recursive: true });
  if (gradleText !== null) fs.writeFileSync(path.join(appDir, 'build.gradle'), gradleText, 'utf8');
  if (propsText) fs.writeFileSync(path.join(dir, 'platforms', 'android', 'gradle.properties'), propsText, 'utf8');
  return { dir, gradle: path.join(appDir, 'build.gradle'), rules: path.join(appDir, 'proguard-rules.pro') };
}

function run(dir, env) {
  return spawnSync(process.execPath, [SCRIPT], {
    cwd: dir,
    env: Object.assign({}, process.env, env || {}),
    encoding: 'utf8',
  });
}

// 取某个块（按花括号配平）的正文
function blockOf(text, headerRe) {
  const m = headerRe.exec(text);
  if (!m) return null;
  const start = text.indexOf('{', m.index);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') { depth--; if (depth === 0) return text.slice(start + 1, i); }
  }
  return null;
}

// ---------- H1/H2: 正常模板 ----------
section('H1/H2 注入位置（signingConfigs.release 在前）');
{
  const p = mkProject(TEMPLATE);
  const r = run(p.dir);
  const out = (r.stdout || '') + (r.stderr || '');
  check('H1-0 脚本退出码 0', r.status === 0, 'status=' + r.status + ' ' + out.slice(0, 200));

  const g = fs.readFileSync(p.gradle, 'utf8');
  const buildTypes = blockOf(g, /buildTypes\s*\{/);
  const signing = blockOf(g, /signingConfigs\s*\{/);

  check('H1-1 buildTypes 块存在', !!buildTypes);
  const relBody = buildTypes ? blockOf(buildTypes, /release\s*\{/) : null;
  check('H1-2 buildTypes.release 内 minifyEnabled true',
    !!relBody && /minifyEnabled\s+true/.test(relBody), relBody ? '' : 'release 块不存在');
  check('H1-3 buildTypes.release 内 shrinkResources true',
    !!relBody && /shrinkResources\s+true/.test(relBody));
  check('H1-4 buildTypes.release 内 proguardFiles 引用 proguard-rules.pro',
    !!relBody && /proguardFiles[^\n]*proguard-rules\.pro/.test(relBody));
  check('H1-5 原 minifyEnabled false 已被覆盖（无 false 残留）',
    !/minifyEnabled\s+false/.test(g));

  check('H2-1 signingConfigs 结构未被破坏（storeFile 仍在）',
    !!signing && /storeFile/.test(signing));
  check('H2-2 signingConfigs 内无 minifyEnabled',
    !!signing && !/minifyEnabled/.test(signing));
  check('H2-3 signingConfigs 内无 shrinkResources',
    !!signing && !/shrinkResources/.test(signing));
  check('H2-4 signingConfigs 内无 proguardFiles',
    !!signing && !/proguardFiles/.test(signing));

  fs.rmSync(p.dir, { recursive: true, force: true });
}

// ---------- H3: 旧污染文件清理 ----------
section('H3 已污染文件修复（旧版本误写进 signingConfigs）');
{
  const p = mkProject(POLLUTED);
  const r = run(p.dir);
  check('H3-0 脚本退出码 0', r.status === 0, 'status=' + r.status);
  const g = fs.readFileSync(p.gradle, 'utf8');
  const signing = blockOf(g, /signingConfigs\s*\{/);
  check('H3-1 signingConfigs 内 minifyEnabled true 被清除',
    !!signing && !/minifyEnabled/.test(signing));
  check('H3-2 signingConfigs 内 proguardFiles 被清除',
    !!signing && !/proguardFiles/.test(signing));
  check('H3-3 修复后 buildTypes.release 拿到了 minifyEnabled true',
    /buildTypes\s*\{[\s\S]{0,200}?minifyEnabled\s+true/.test(g));
  check('H3-4 签名配置业务字段完好（storeFile 保留）',
    !!signing && /storeFile/.test(signing));
  fs.rmSync(p.dir, { recursive: true, force: true });
}

// ---------- H4: 幂等 ----------
section('H4 幂等性（重复执行不叠加）');
{
  const p = mkProject(TEMPLATE);
  run(p.dir);
  const once = fs.readFileSync(p.gradle, 'utf8');
  run(p.dir);
  const twice = fs.readFileSync(p.gradle, 'utf8');

  const countMark = (t) => (t.match(/\[TCG-R8-HARDEN:BEGIN\]/g) || []).length;
  check('H4-1 HARDEN:BEGIN 标记只有 1 组', countMark(twice) === 1, '实际 ' + countMark(twice));
  check('H4-2 二次执行后文件内容稳定', once === twice);
  check('H4-3 minifyEnabled true 数量不随执行次数增长',
    (twice.match(/minifyEnabled\s+true/g) || []).length === (once.match(/minifyEnabled\s+true/g) || []).length,
    'once=' + (once.match(/minifyEnabled\s+true/g) || []).length + ' twice=' + (twice.match(/minifyEnabled\s+true/g) || []).length);
  fs.rmSync(p.dir, { recursive: true, force: true });
}

// ---------- H5: keep 规则覆盖反射入口 ----------
section('H5 keep 规则覆盖 Cordova 反射入口');
{
  const p = mkProject(TEMPLATE);
  run(p.dir);
  const rules = fs.existsSync(p.rules) ? fs.readFileSync(p.rules, 'utf8') : '';
  check('H5-1 生成 proguard-rules.pro', rules.length > 0);
  check('H5-2 keep org.apache.cordova.**', /-keep class org\.apache\.cordova\.\*\*/.test(rules));
  check('H5-3 keep * extends CordovaPlugin', /-keep public class \* extends org\.apache\.cordova\.CordovaPlugin/.test(rules));
  check('H5-4 keep @JavascriptInterface 桥方法', /JavascriptInterface/.test(rules));
  check('H5-5 keep 本项目 com.taicanggang.**', /-keep class com\.taicanggang\.\*\*/.test(rules));
  fs.rmSync(p.dir, { recursive: true, force: true });
}

// ---------- H6: 无 build.gradle 安全跳过 ----------
section('H6 非 android 构建安全跳过');
{
  const p = mkProject(null);
  const r = run(p.dir);
  check('H6-1 退出码 0 不报错', r.status === 0, 'status=' + r.status);
  check('H6-2 未生成 proguard-rules.pro', !fs.existsSync(p.rules));
  check('H6-3 不创建 build.gradle', !fs.existsSync(p.gradle));
  fs.rmSync(p.dir, { recursive: true, force: true });
}

// ---------- H7: TCG_PROGUARD=0 逃生口 ----------
section('H7 TCG_PROGUARD=0 跳过');
{
  const p = mkProject(TEMPLATE);
  const r = run(p.dir, { TCG_PROGUARD: '0' });
  check('H7-1 退出码 0', r.status === 0);
  check('H7-2 build.gradle 未被改动',
    fs.readFileSync(p.gradle, 'utf8') === TEMPLATE);
  check('H7-3 未生成 proguard-rules.pro', !fs.existsSync(p.rules));
  fs.rmSync(p.dir, { recursive: true, force: true });
}

// ---------- H8: 弃用属性清理 ----------
section('H8 gradle.properties 弃用属性清理');
{
  const props = 'org.gradle.jvmargs=-Xmx2048m\nandroid.enableR8=true\n# V11.3 强制 R8\n';
  const p = mkProject(TEMPLATE, props);
  run(p.dir);
  const out = fs.readFileSync(path.join(p.dir, 'platforms/android/gradle.properties'), 'utf8');
  check('H8-1 android.enableR8 已被清理', !/android\.enableR8/.test(out));
  check('H8-2 其它属性保留', /org\.gradle\.jvmargs/.test(out));
  check('H8-3 不再写入 enableR8', !/enableR8/.test(out));
  fs.rmSync(p.dir, { recursive: true, force: true });
}

console.log('\n============================================');
console.log(`汇总: 通过 ${pass} / 失败 ${fail} / 总计 ${pass + fail}`);
if (fail) {
  console.log('失败项:');
  failures.forEach((f) => console.log('  - ' + f));
  process.exit(1);
}
