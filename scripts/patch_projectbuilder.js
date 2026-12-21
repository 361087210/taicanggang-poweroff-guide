const fs = require('fs');
const path = require('path');

const target = path.resolve(process.cwd(), 'node_modules/cordova-android/lib/builders/ProjectBuilder.js');
// V10.35.24 修复(隐蔽断构建): 本文件由 config.xml 的 after_prepare hook 在同进程 require 执行。
//   早期两处用 process.exit(0) 表达"跳过打补丁", 实际会把整个 cordova 进程杀掉:
//   prepare 完成后直接退出、退出码 0、gradle 从未运行, 也没有任何 APK 产出。
//   首次构建(ProjectBuilder.js 还是原版)走 "Patch applied" 分支, 碰不到这两行;
//   但从第二次构建起必然命中 "already patched" 分支 —— 本地增量构建、CI 缓存构建都会静默空转。
//   改为纯分支控制, 只跳过打补丁本身, 后面的 gradle 清洗/资源补齐/manifest 归一化照常执行。
const targetExists = fs.existsSync(target);
const alreadyPatched = targetExists && fs.readFileSync(target, 'utf8').includes('wrapperExists');

if (!targetExists) {
  console.log('ProjectBuilder.js not found, skip patch.');
} else if (alreadyPatched) {
  console.log('ProjectBuilder.js already patched.');
} else {
  let c = fs.readFileSync(target, 'utf8');
  const old = "        return check_reqs.check_gradle()\n            .then(function () {\n                events.emit('verbose', `Using Gradle: ${config.GRADLE_VERSION}`);\n                return self.installGradleWrapper(config.GRADLE_VERSION);\n            }).then(async function () {";
  const replacement = "        const wrapperBatPath = path.join(self.root, 'tools', 'gradlew.bat');\n        const wrapperJarPath = path.join(self.root, 'tools', 'gradle', 'wrapper', 'gradle-wrapper.jar');\n        const wrapperExists = fs.existsSync(wrapperBatPath) && fs.existsSync(wrapperJarPath);\n        const gradleSetupPromise = wrapperExists\n            ? Promise.resolve()\n            : check_reqs.check_gradle()\n                .then(function () {\n                    events.emit('verbose', `Using Gradle: ${config.GRADLE_VERSION}`);\n                    return self.installGradleWrapper(config.GRADLE_VERSION);\n                });\n        return gradleSetupPromise\n            .then(async function () {";

  if (c.includes(old)) {
    c = c.replace(old, replacement);
    fs.writeFileSync(target, c, 'utf8');
    console.log('Patch applied.');
  } else {
    console.log('Patch target not found - may already be patched.');
  }
}

// ---------- V5.7.1 防御性 gradle 清洗 ----------
// 背景: 部分老插件(如qrscanner 3.0.1)的gradle使用AGP8已删除的 `compile` 配置与已关停的
// jcenter(), 一旦引入即整包构建崩溃。此步骤在构建前清洗 platforms/android 下所有gradle文件,
// 将 compile→implementation、jcenter()→mavenCentral(), 对未来任何插件地雷免疫。
const platformsDir = path.resolve(process.cwd(), 'platforms/android');
// V10.35.24: 本 hook 挂在 config.xml 的 after_prepare, iOS 构建同样会执行一次。
//   早期实现无条件 `mkdirSync(platforms/android/app/src/main/res/xml)` 会凭空造出一个
//   空的 platforms/android 目录, 随后 `cordova plugin add` 的 listPlatforms() 扫目录
//   就认为存在 android 平台, 但该目录没有 cordova/Api.js, 于是每个插件安装都抛
//   "Could not load API for android project", 整条 iOS 构建失败(2026-12-20 v10.35.23 实测)。
//   因此所有 android 专属处理必须先确认平台目录是真实 Cordova android 项目。
const androidRealProject = fs.existsSync(path.join(platformsDir, 'cordova/Api.js')) ||
  fs.existsSync(path.join(platformsDir, 'app/build.gradle')) ||
  fs.existsSync(path.join(platformsDir, 'cordova/version'));
let sanitized = 0;
function walk(dir) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) { walk(full); continue; }
    if (!name.endsWith('.gradle')) continue;
    let g = fs.readFileSync(full, 'utf8');
    const before = g;
    g = g.replace(/^(\s*)compile(\s+)/gm, '$1implementation$2');
    g = g.replace(/^(\s*)testCompile(\s+)/gm, '$1testImplementation$2');
    g = g.replace(/jcenter\(\)/g, 'mavenCentral()');
    if (g !== before) {
      fs.writeFileSync(full, g, 'utf8');
      sanitized++;
      console.log('[gradle清洗] ' + full.replace(process.cwd() + '/', ''));
    }
  }
}
if (!androidRealProject) {
  console.log('[gradle清洗] 非 Android 平台项目, 跳过');
} else {
  walk(platformsDir);
  console.log(sanitized > 0 ? `gradle清洗完成: ${sanitized} 个文件` : 'gradle清洗完成: 无需清洗');
}

// ---------- V5.7.1 补齐 FileProvider 资源 ----------
// 背景: config.xml 在 <manifest/application> 声明了 androidx FileProvider 并引用
// @xml/file_paths, 但历史构建中该资源由某旧版插件提供, 现插件组合无人提供,
// AAPT 资源链接报 "resource xml/file_paths not found"。此处构建前确保资源存在,
// 覆盖外部存储/缓存/应用文件三类共享路径(导出文档与照片分享所需)。
const resXmlDir = path.join(platformsDir, 'app/src/main/res/xml');
const filePathsXml = path.join(resXmlDir, 'file_paths.xml');
if (!androidRealProject) {
  // 关键: 这里必须直接返回, 不能 mkdirSync。否则 iOS 构建会被凭空创建 platforms/android。
  console.log('[资源补齐] 非 Android 平台项目, 跳过 FileProvider 资源补齐');
} else if (!fs.existsSync(filePathsXml)) {
  fs.mkdirSync(resXmlDir, { recursive: true });
  fs.writeFileSync(filePathsXml, [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<paths xmlns:android="http://schemas.android.com/apk/res/android">',
    '    <external-path name="external_files" path="." />',
    '    <external-files-path name="external_app_files" path="." />',
    '    <external-cache-path name="external_cache" path="." />',
    '    <cache-path name="internal_cache" path="." />',
    '    <files-path name="internal_files" path="." />',
    '</paths>'
  ].join('\n'));
  console.log('[资源补齐] 已生成 res/xml/file_paths.xml (FileProvider共享路径)');
} else {
  console.log('[资源补齐] res/xml/file_paths.xml 已存在');
}

// ---------- V5.7.1 AndroidManifest 归一化与去重 ----------
// 背景: 多插件对同一权限/特性重复声明且属性不同(如 camera/media-capture 声明
// WRITE_EXTERNAL_STORAGE 带 maxSdkVersion=32, 而 socialsharing/file-opener2 声明不带;
// config.xml 与 geolocation 双重声明 location.gps required 不一致), AGP8 Manifest
// merger 对属性冲突直接报错。此步骤构建前归一化+去重:
//   1) 存储 READ/WRITE_EXTERNAL_STORAGE 无 maxSdkVersion 的补齐 maxSdkVersion="32"
//      (与AndroidX库及targetSdk33+惯例对齐, 重复项属性一致即可干净合并)
//   2) 按 android:name 去重: uses-permission 保留首个; uses-feature 优先 required="false"
const manifestPath = path.join(platformsDir, 'app/src/main/AndroidManifest.xml');
if (fs.existsSync(manifestPath)) {
  let m = fs.readFileSync(manifestPath, 'utf8');
  const STORAGE_RE = /^<uses-permission ((?:(?!maxSdkVersion)[^>])*android:name="android.permission.(READ|WRITE)_EXTERNAL_STORAGE"[^>]*)\/>$/;
  m = m.replace(/<uses-permission [^>]*\/>/g, (tag) => {
    if (/EXTERNAL_STORAGE/.test(tag) && !/maxSdkVersion=/.test(tag) && /uses-permission /.test(tag)) {
      return tag.replace(/\/>$/, ' android:maxSdkVersion="32" />');
    }
    return tag;
  });
  const seenPerm = new Set();
  m = m.replace(/<uses-permission [^>]*\/>/g, (tag) => {
    const n = (tag.match(/android:name="([^"]+)"/) || [])[1];
    if (!n) return tag;
    if (seenPerm.has(n)) { console.log('[manifest去重] 移除重复 uses-permission: ' + n); return ''; }
    seenPerm.add(n); return tag;
  });
  const featMap = new Map();
  m = m.replace(/<uses-feature [^>]*\/>/g, (tag) => {
    const n = (tag.match(/android:name="([^"]+)"/) || [])[1];
    if (!n) return tag;
    if (featMap.has(n)) {
      console.log('[manifest去重] 移除重复 uses-feature: ' + n);
      return '';
    }
    featMap.set(n, tag); return tag;
  });
  fs.writeFileSync(manifestPath, m, 'utf8');
  console.log('AndroidManifest 归一化完成: ' + seenPerm.size + ' 个权限, ' + featMap.size + ' 个特性声明');
} else {
  console.log('AndroidManifest.xml 不存在, 跳过归一化');
}

// ---------- V10.35.24 Android SDK 版本自适应 ----------
// 现场问题: cordova prepare 每次都会重写 platforms/android/cdv-gradle-config.json,
//   把 MIN_BUILD_TOOLS_VERSION 抬到 36.0.0。本机 SDK 只装到 35.0.0 时,
//   CordovaLib/cordova.gradle 直接抛
//   "No usable Android build tools found. Highest 36.x installed version is 35.0.0"。
//   结果就是: 每次 prepare 之后都得手工改 json 才能构建, 换台机器/换个人就构建不出来。
//   这里在 after_prepare 末尾按本机实际 SDK 收口: 只向下兼容到"本机装了的最高版本",
//   本机版本足够(如 CI 已装 36)时完全不改动, 不影响正式产线。
(function adaptAndroidSdkVersions() {
  if (!androidRealProject) return;
  const cfgPath = path.join(platformsDir, 'cdv-gradle-config.json');
  if (!fs.existsSync(cfgPath)) return;

  const sdkRoot = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME ||
    path.join(process.env.HOME || '', 'Android/Sdk');
  const btDir = path.join(sdkRoot, 'build-tools');
  const platDir = path.join(sdkRoot, 'platforms');
  if (!fs.existsSync(btDir)) { console.log('[SDK自适应] 本机 SDK 无 build-tools, 跳过'); return; }

  const cmp = (a, b) => {
    const pa = String(a).split(/[.\-]/).map(n => parseInt(n, 10) || 0);
    const pb = String(b).split(/[.\-]/).map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d;
    }
    return 0;
  };

  const btList = fs.readdirSync(btDir).filter(n => /^\d+\.\d+\.\d+$/.test(n)).sort(cmp);
  const platList = fs.readdirSync(platDir).filter(n => /^android-\d+$/.test(n))
    .map(n => parseInt(n.replace('android-', ''), 10)).sort((a, b) => a - b);
  if (!btList.length) { console.log('[SDK自适应] 未找到可用 build-tools 版本, 跳过'); return; }
  const maxBt = btList[btList.length - 1];
  const maxPlat = platList.length ? platList[platList.length - 1] : 0;

  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) {
    console.log('[SDK自适应] cdv-gradle-config.json 解析失败, 跳过: ' + e.message);
    return;
  }
  const changes = [];

  const wantBt = String(cfg.MIN_BUILD_TOOLS_VERSION || '0');
  // 只有"本机最高 < 要求"时才降级; 要求本身比本机低则保持原样
  if (cmp(maxBt, wantBt) < 0) {
    cfg.MIN_BUILD_TOOLS_VERSION = maxBt;
    changes.push('MIN_BUILD_TOOLS_VERSION ' + wantBt + ' -> ' + maxBt);
  } else if (cmp(wantBt, maxBt) <= 0) {
    // 要求版本本机有, 但可能不是最高版; 保持 cordova 原值, 不动
  }

  // compileSdk / targetSdk 不得超过本机已装 platform, 否则 aapt2 找不到 android.jar
  ['COMPILE_SDK_VERSION', 'SDK_VERSION'].forEach(k => {
    const v = parseInt(cfg[k], 10);
    if (maxPlat && v && v > maxPlat) {
      cfg[k] = maxPlat;
      changes.push(k + ' ' + v + ' -> ' + maxPlat);
    }
  });

  if (!changes.length) { console.log('[SDK自适应] 版本要求与本机 SDK 匹配, 无需调整'); return; }
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
  console.log('[SDK自适应] 已按本机 SDK 调整: ' + changes.join('; '));
})();
