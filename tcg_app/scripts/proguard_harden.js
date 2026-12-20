#!/usr/bin/env node
/**
 * V11.3 构建期 ProGuard/R8 混淆加固(过渡)
 * 对应 plan §建议3: Google Play 官方要求至少 ProGuard 混淆 + appSecret 字符串加密。
 * 字符串加密由 inject_build_secrets.js(before_build) 承担; 本脚本负责 R8 混淆工程配置。
 *
 * 触发时机: after_prepare —— 因为 platforms/android/ 由 `cordova prepare` 生成,
 *           build.gradle 在 prepare 之后才存在; before_build 时 gradle 尚未生成, 会白跑。
 *           (plan 里写的是 before_build 加固 hook, 经反方审查此处更正为 after_prepare,
 *            与已有 patch_projectbuilder.js 同为 prepare 后处理。)
 *
 * 行为(全部防御式, 幂等):
 *   1) platforms/android/app/build.gradle 的 release{} 开启 minifyEnabled + shrinkResources
 *   2) 确保 groovy 引用 app/proguard-rules.pro (proguardFiles)
 *   3) 生成/覆写 proguard-rules.pro —— 关键: 必须保留 Cordova JS Bridge 反射用的插件类,
 *      否则 R8 剥离后 APP 的 JS 调原生插件全挂(白屏/黑屏/无响应)。
 *
 * 环境变量:
 *   TCG_PROGUARD=0     跳过 R8 加固(仅本地 debug 调试用, 生产禁止)
 *
 * 反方审查(已知边界): 
 *   - R8 只混淆 Java/Dex 层, 不影响 assets/www/ 下 JS 源码;
 *     但 JS 里的 appSecret 密文已由 inject_build_secrets.js 处理, 双管齐下。
 *   - R8 混淆非绝对防护, 根治 = 秘钥下沉服务端(Phase1 Supabase/Bitable) + V11.4 M2 商用加固。
 */
'use strict';
const fs = require('fs');
const path = require('path');

if (process.env.TCG_PROGUARD === '0') {
  console.log('[proguard_harden] TCG_PROGUARD=0, 跳过 R8 加固(仅调试用)。');
  process.exit(0);
}

const PROJ = path.resolve(process.cwd());
const gradlePath = path.join(PROJ, 'platforms', 'android', 'app', 'build.gradle');
const proguardPath = path.join(PROJ, 'platforms', 'android', 'app', 'proguard-rules.pro');

if (!fs.existsSync(gradlePath)) {
  console.log('[proguard_harden] platforms/android/app/build.gradle 不存在, 跳过(非android构建或未prepare)。');
  process.exit(0);
}

// ---------- 1. Cordova 专用 keep 规则 ----------
// 核心: Cordova 经 JS Bridge 反射调用 Java 插件类(Class.forName 按插件名实例化),
//       若 R8 剥离/混淆这些类, 运行时"Plugin not found"白屏。必须 keep。
const PROGUARD_RULES = [
  '# V11.3 Cordova/R8 混淆 keep 规则(proguard_harden.js 生成)',
  '',
  '# Cordova JS Bridge 反射入口: 保留所有 Cordova 核心类与其结构',
  '-keep class org.apache.cordova.** { *; }',
  '-dontwarn org.apache.cordova.**',
  '',
  '# 所有 Cordova 插件类(JS 通过类名反射实例化, 不能剥/不能混淆名)',
  '-keep public class * extends org.apache.cordova.CordovaPlugin { *; }',
  '-keep public class * extends org.apache.cordova.CordovaPlugin',
  '',
  '# 插件入口 Activity/WebView 相关反射',
  '-keep public class * extends org.apache.cordova.engine.* { *; }',
  '-keep public class * extends android.app.Activity',
  '',
  '# @JavascriptInterface: 原生暴露给 JS 的桥方法不能被混淆/R8 移除',
  '-keepclassmembers @android.webkit.JavascriptInterface class * {',
  '    *** *;',
  '}',
  '-keepattributes *Annotation*, JavascriptInterface',
  '',
  '# 本项目应用入口(com.taicanggang.poweroff 相关)',
  '-keep class com.taicanggang.** { *; }',
  '',
  '# Files/FileTransfer 等插件用到的反射类型',
  '-keep class org.apache.cordova.file.** { *; }',
  '-keep class org.apache.cordova.camera.** { *; }',
  '',
  '# 通用: 保留枚举名与默认序列化方法(部分插件依赖)',
  '-keepclassmembers enum * {',
  '    public static **[] values();',
  '    public static ** valueOf(java.lang.String);',
  '}',
].join('\n');

// ---------- 2. build.gradle 注入 ----------
let g = fs.readFileSync(gradlePath, 'utf8');
const original = g;

// V10.35.18 修复: 旧实现用 /([ \t]*)release\s*\{/ 取"第一个 release{", 而 cordova-android 13
// 模板里第一个 release 块是 signingConfigs.release —— 导致 minifyEnabled/shrinkResources/
// proguardFiles 被写进签名配置(签名配置不认这些参数), R8 实际从未开启:
// 构建产物无 mapping.txt、类名未混淆, 脚本却打印"✓ R8 加固配置完成"。
// 现改为向 buildTypes.release 注入显式配置块(AGP 支持多个 android{} 块合并)。
const HARDEN_BEGIN = '// [TCG-R8-HARDEN:BEGIN]';
const HARDEN_END = '// [TCG-R8-HARDEN:END]';

// 2a. 清理旧实现误写进 signingConfigs 的无效行(幂等, 只处理 signingConfigs 块内)
function stripSigningConfigHarden(text) {
  const i = text.indexOf('signingConfigs {');
  if (i < 0) return text;
  let depth = 0, end = -1;
  for (let j = i; j < text.length; j++) {
    if (text[j] === '{') depth++;
    else if (text[j] === '}') { depth--; if (depth === 0) { end = j; break; } }
  }
  if (end < 0) return text;
  const head = text.slice(0, i), body = text.slice(i, end + 1), tail = text.slice(end + 1);
  const cleaned = body.split('\n').filter((l) =>
    !/^\s*(minifyEnabled|shrinkResources)\s+true\s*$/.test(l) &&
    !/^\s*proguardFiles\s+getDefaultProguardFile/.test(l)).join('\n');
  return head + cleaned + tail;
}
g = stripSigningConfigHarden(g);

// 2a-2. 同时把 buildTypes.release 里原有的 minifyEnabled false / shrinkResources false 翻成 true。
// 虽然追加的 android{} 块会覆盖同名属性(AGP 合并), 但依赖"后写覆盖"太隐晦:
// 一旦模板顺序变化就会静默失效, 所以直接把原始开关改对, 让文件本身自证。
function findBlock(text, keyword) {
  const re = new RegExp(keyword + '\\s*\\{');
  const m = re.exec(text);
  if (!m) return null;
  const open = text.indexOf('{', m.index);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') { depth--; if (depth === 0) return { bodyStart: open + 1, bodyEnd: i }; }
  }
  return null;
}
function patchBuildTypesRelease(text) {
  const bt = findBlock(text, 'buildTypes');
  if (!bt) return text;
  const inner = text.slice(bt.bodyStart, bt.bodyEnd);
  const rel = findBlock(inner, 'release');
  if (!rel) return text;
  const relBody = inner.slice(rel.bodyStart, rel.bodyEnd);
  let patched = relBody
    .replace(/minifyEnabled\s+false/g, 'minifyEnabled true')
    .replace(/shrinkResources\s+false/g, 'shrinkResources true');
  // 模板里可能整项缺失(cordova-android 版本间有差异), 缺什么补什么 ——
  // 不能只靠追加的 android{} 块兜底: 第一个 buildTypes.release 若为空配置,
  // 人和工具都会被误导成"没加固"。
  const missing = [];
  if (!/minifyEnabled/.test(patched)) missing.push('minifyEnabled true');
  if (!/shrinkResources/.test(patched)) missing.push('shrinkResources true');
  if (!/proguardFiles/.test(patched)) missing.push("proguardFiles getDefaultProguardFile('proguard-android-optimize.txt'), 'proguard-rules.pro'");
  if (missing.length) {
    patched = patched.replace(/\s*$/, '\n') + missing.map((l) => '            ' + l).join('\n') + '\n        ';
  }
  if (patched === relBody) return text;
  return text.slice(0, bt.bodyStart + rel.bodyStart) + patched + text.slice(bt.bodyStart + rel.bodyEnd);
}
g = patchBuildTypesRelease(g);

// 2b. 幂等注入 buildTypes.release
const hardenBlock = [
  HARDEN_BEGIN + ' 由 scripts/proguard_harden.js 生成, 请勿手改',
  'android {',
  '    buildTypes {',
  '        release {',
  '            minifyEnabled true',
  '            shrinkResources true',
  "            proguardFiles getDefaultProguardFile('proguard-android-optimize.txt'), 'proguard-rules.pro'",
  '        }',
  '    }',
  '}',
  HARDEN_END,
].join('\n');

const beginIdx = g.indexOf(HARDEN_BEGIN);
if (beginIdx >= 0) {
  const endIdx = g.indexOf(HARDEN_END, beginIdx);
  if (endIdx > 0) {
    g = g.slice(0, beginIdx) + hardenBlock + g.slice(endIdx + HARDEN_END.length);
  } else {
    g = g.slice(0, beginIdx) + hardenBlock + '\n';
  }
} else {
  g = g.replace(/\s*$/, '\n\n') + hardenBlock + '\n';
}

// 2c. 自检: 注入块必须真的落在 buildTypes.release, 且不残留在 signingConfigs
// 注意: 不能用 /signingConfigs\{[\s\S]{0,600}?minifyEnabled true/ 这类前瞻正则 ——
// 模板里 signingConfigs 紧邻 buildTypes(中间不足 600 字符)时会跨块误判,
// 把正确结果判成失败(本项目 V10.35.18 真实踩到)。改为按花括号配平取块内容。
const btBlock = findBlock(g, 'buildTypes');
const btRelease = btBlock ? findBlock(g.slice(btBlock.bodyStart, btBlock.bodyEnd), 'release') : null;
const btReleaseBody = btRelease && btBlock
  ? g.slice(btBlock.bodyStart, btBlock.bodyEnd).slice(btRelease.bodyStart, btRelease.bodyEnd) : '';
const signingBlock = findBlock(g, 'signingConfigs');
const signingBody = signingBlock ? g.slice(signingBlock.bodyStart, signingBlock.bodyEnd) : '';
const hardenOk =
  /minifyEnabled\s+true/.test(btReleaseBody) &&
  /shrinkResources\s+true/.test(btReleaseBody) &&
  /proguardFiles[^\n]*proguard-rules\.pro/.test(btReleaseBody) &&
  !/(minifyEnabled|shrinkResources|proguardFiles)/.test(signingBody);
if (!hardenOk) {
  console.error('[proguard_harden] ✗ 注入失败: buildTypes.release 未正确开启 minifyEnabled');
  process.exit(1);
}

if (g !== original) {
  fs.writeFileSync(gradlePath, g, 'utf8');
  console.log('[proguard_harden] build.gradle 已注入 buildTypes.release R8 配置(minifyEnabled + shrinkResources + proguardFiles)');
} else {
  console.log('[proguard_harden] build.gradle 的 buildTypes.release R8 配置已是最新, 跳过');
}

// ---------- 3. 写入 proguard-rules.pro ----------
fs.writeFileSync(proguardPath, PROGUARD_RULES, 'utf8');
console.log('[proguard_harden] 已写入/更新 proguard-rules.pro (' + PROGUARD_RULES.split('\n').length + ' 行)');

// ---------- 4. gradle.properties 开启 R8(防御性, AGP8 默认已用 R8) ----------
const gradlePropsPath = path.join(PROJ, 'platforms', 'android', 'gradle.properties');
if (fs.existsSync(gradlePropsPath)) {
  let p = fs.readFileSync(gradlePropsPath, 'utf8');
  // V10.35.18: AGP8+ 已内置 R8, android.enableR8 属性被弃用(构建告警); 清掉历史残留且不再写入
  const cleaned = p.split('\n').filter((l) => !/^\s*android\.enableR8\s*=/.test(l) && !/V11\.3 强制 R8/.test(l)).join('\n');
  if (cleaned !== p) {
    fs.writeFileSync(gradlePropsPath, cleaned, 'utf8');
    console.log('[proguard_harden] gradle.properties 已清理弃用的 android.enableR8');
  }
}

console.log('[proguard_harden] ✓ R8 加固配置完成');
