#!/usr/bin/env node
/**
 * tests/test_v103524_ios_hook_isolation.js
 * V10.35.24: after_prepare hook 平台隔离回归门禁。
 *
 * 现场（2026-12-20 v10.35.23 iOS run 50644614976）：
 *   "Pin Cordova platforms to iOS only" 已生效（cordova.platforms -> ["ios"]），
 *   `cordova platform add ios@7` 也成功，但紧接着的 `cordova plugin add` 仍输出
 *   `Installing "cordova-plugin-whitelist" for android`，并抛
 *   `Could not load API for android project .../tcg_app/platforms/android/cordova/Api.js`。
 *
 * 根因：config.xml 的 after_prepare hook = scripts/patch_projectbuilder.js。
 *   该脚本里 FileProvider 资源补齐是无条件 `fs.mkdirSync(platforms/android/app/src/main/res/xml, {recursive})`，
 *   iOS 构建同样会执行这个 hook ⇒ 凭空创建空 platforms/android 目录。
 *   cordova-lib 的 plugin add 用 `cordova_util.listPlatforms(projectRoot)` 扫目录判断平台，
 *   于是认为 android 存在，但该目录没有 cordova/Api.js ⇒ 插件安装必然失败。
 *
 * 本测试做两件事：
 *   1) 沙箱实测：真实执行 scripts/patch_projectbuilder.js
 *      - iOS 场景（platforms/android 不存在）不得创建 platforms/android
 *      - Android 场景（platforms/android/app/build.gradle 存在）仍必须补齐 file_paths.xml
 *   2) 结构断言：iOS workflow 在 Add iOS platform 之后、Install plugins 之前有硬断言步骤
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const yaml = require('js-yaml');

const ROOT = path.resolve(__dirname, '..');
const HOOK = path.join(ROOT, 'scripts/patch_projectbuilder.js');
const IOS_WF = path.join(ROOT, '.github/workflows/ios-release.yml');

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name + (detail ? ' :: ' + detail : '')); console.log('  [FAIL] ' + name + (detail ? ' :: ' + detail : '')); }
}

const src = fs.readFileSync(HOOK, 'utf8');

// ---------------- 静态：门禁在 mkdir 之前 ----------------
const idxRealProject = src.indexOf('const androidRealProject');
const idxMkdir = src.indexOf('fs.mkdirSync(resXmlDir');
const idxFileProviderGuard = src.indexOf('} else if (!fs.existsSync(filePathsXml))');
ok('H1-1 定义了 androidRealProject 平台门禁', idxRealProject > -1);
ok('H1-2 门禁定义在 mkdirSync 之前', idxRealProject > -1 && idxMkdir > idxRealProject);
ok('H1-3 FileProvider 补齐受门禁保护（mkdir 位于 else-if 分支内）',
  idxFileProviderGuard > -1 && idxMkdir > idxFileProviderGuard);
ok('H1-4 门禁识别 cordova/Api.js 或 app/build.gradle',
  /cordova\/Api\.js/.test(src) && /app\/build\.gradle/.test(src));
ok('H1-5 gradle 清洗同受门禁保护',
  /if \(!androidRealProject\) \{\s*\n?\s*console\.log\('\[gradle清洗\] 非 Android 平台项目, 跳过'\)/.test(src));

// ---------------- 沙箱实测 ----------------
const sandboxRoot = path.join(ROOT, 'temp', 'v103524-hook-sandbox');
function rmrf(p) {
  if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
}
function makeSandbox(name) {
  const dir = path.join(sandboxRoot, name);
  rmrf(dir);
  fs.mkdirSync(path.join(dir, 'node_modules/cordova-android/lib/builders'), { recursive: true });
  // 桩：让脚本越过 ProjectBuilder.js 不存在的最早退出分支
  fs.writeFileSync(path.join(dir, 'node_modules/cordova-android/lib/builders/ProjectBuilder.js'), '// stub\n');
  return dir;
}
function runHook(cwd) {
  try {
    const out = execFileSync(process.execPath, [HOOK], { cwd, encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

// 场景 A：iOS（只有 platforms/ios，无 android）
const iosBox = makeSandbox('ios');
fs.mkdirSync(path.join(iosBox, 'platforms/ios/cordova'), { recursive: true });
fs.writeFileSync(path.join(iosBox, 'platforms/ios/cordova/Api.js'), '// ios api\n');
const iosRun = runHook(iosBox);
ok('H2-1 iOS 场景 hook 正常退出', iosRun.code === 0, iosRun.out.trim().slice(0, 200));
ok('H2-2 iOS 场景不创建 platforms/android', !fs.existsSync(path.join(iosBox, 'platforms/android')),
  iosRun.out.trim().slice(0, 200));
ok('H2-3 iOS 场景输出明确跳过 android 处理', /非 Android 平台项目/.test(iosRun.out), iosRun.out.trim().slice(0, 200));
const iosPlatforms = fs.existsSync(path.join(iosBox, 'platforms')) ? fs.readdirSync(path.join(iosBox, 'platforms')) : [];
ok('H2-4 iOS 场景 platforms 下仅 ios（listPlatforms 不会误判 android）',
  iosPlatforms.length === 1 && iosPlatforms[0] === 'ios', JSON.stringify(iosPlatforms));

// 场景 B：真实 Android 项目（回归：必须补齐 file_paths.xml）
const andBox = makeSandbox('android');
fs.mkdirSync(path.join(andBox, 'platforms/android/app'), { recursive: true });
fs.writeFileSync(path.join(andBox, 'platforms/android/app/build.gradle'), 'dependencies {\n  compile "x:y:1"\n  jcenter()\n}\n');
fs.mkdirSync(path.join(andBox, 'platforms/android/cordova'), { recursive: true });
fs.writeFileSync(path.join(andBox, 'platforms/android/cordova/Api.js'), '// android api\n');
const andRun = runHook(andBox);
const andFilePaths = path.join(andBox, 'platforms/android/app/src/main/res/xml/file_paths.xml');
ok('H3-1 Android 场景 hook 正常退出', andRun.code === 0, andRun.out.trim().slice(0, 200));
ok('H3-2 Android 场景补齐 file_paths.xml', fs.existsSync(andFilePaths), andRun.out.trim().slice(0, 200));
ok('H3-3 file_paths.xml 含 external-path 声明',
  fs.existsSync(andFilePaths) && /external-path/.test(fs.readFileSync(andFilePaths, 'utf8')));
ok('H3-4 Android 场景仍执行 gradle 清洗（compile -> implementation）',
  /implementation "x:y:1"/.test(fs.readFileSync(path.join(andBox, 'platforms/android/app/build.gradle'), 'utf8')) &&
  !/jcenter\(\)/.test(fs.readFileSync(path.join(andBox, 'platforms/android/app/build.gradle'), 'utf8')));

rmrf(sandboxRoot);

// ---------------- 结构：iOS workflow 硬断言 ----------------
const iosDoc = yaml.load(fs.readFileSync(IOS_WF, 'utf8'));
const job = iosDoc.jobs.build || iosDoc.jobs[Object.keys(iosDoc.jobs)[0]];
const steps = job.steps || [];
const names = steps.map(s => s.name || '');
const idxPin = names.findIndex(n => /Pin Cordova platforms/i.test(n));
const idxAdd = names.findIndex(n => /Add iOS platform/i.test(n));
const idxAssert = names.findIndex(n => /Assert only iOS platform present/i.test(n));
const idxPlugins = names.findIndex(n => /Install plugins \(iOS-safe\)/i.test(n));
ok('W1-1 iOS workflow 可解析且含 build job', !!job && steps.length > 0);
ok('W1-2 存在平台硬断言步骤', idxAssert > -1);
ok('W1-3 断言在 Add iOS platform 之后', idxAssert > idxAdd && idxAdd > -1);
ok('W1-4 断言在 Install plugins 之前', idxAssert < idxPlugins && idxPlugins > -1);
const assertRun = idxAssert > -1 ? (steps[idxAssert].run || '') : '';
ok('W1-5 断言检测 platforms/android 残留并 error 退出',
  /-d platforms\/android/.test(assertRun) && /::error::/.test(assertRun) && /exit 1/.test(assertRun));
ok('W1-6 断言校验 platforms/ios 是有效 Cordova 项目', /platforms\/ios\/cordova\/Api\.js/.test(assertRun));
ok('W1-7 收敛步骤保持在 Add iOS platform 之前', idxPin > -1 && idxPin < idxAdd);

console.log('\n----------------------------------------');
console.log('结果: ' + pass + ' 通过 / ' + fail + ' 失败');
if (fail) {
  failures.forEach(f => console.log('  - ' + f));
  process.exit(1);
}
