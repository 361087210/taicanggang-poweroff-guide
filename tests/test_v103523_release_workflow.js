#!/usr/bin/env node
/**
 * tests/test_v103523_release_workflow.js
 * V10.35.23: 发版工作流（Android/iOS）发布期缺陷回归门禁。
 *
 * 背景（2026-12-20 实测 v10.35.22）：
 *  1) Android CI 的 "Update version.json download URL" 步骤在 tag 构建后回写 version.json，
 *     旧写法直接 `git rebase origin/main` + `git push origin HEAD:main`：
 *       - cordova prepare 会改写 tracked 的 tcg_app/package*.json ⇒ "cannot rebase: You have unstaged changes"
 *       - HEAD 处于 detached tag ⇒ push 必然 non-fast-forward
 *     结果 3 次重试全部失败，workflow 退出码 1，发版红灯。
 *  2) iOS CI 在 macOS runner 上跑 `cordova plugin add`，但 tcg_app/package.json 的
 *     cordova.platforms 仍是 ["android"]，cordova 尝试恢复 android 平台后缺 cordova/Api.js，
 *     报 "Could not load API for android project" ⇒ iOS 构建在插件安装阶段即失败。
 *
 * 本测试用 js-yaml 解析工作流结构做静态断言，防止上述两种回归复发。
 * 说明：这是结构门禁，不替代真实 CI 运行；真实失败形态已在发布说明中记录。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const ROOT = path.resolve(__dirname, '..');
const ANDROID_WF = path.join(ROOT, '.github/workflows/android-release.yml');
const IOS_WF = path.join(ROOT, '.github/workflows/ios-release.yml');

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name + (detail ? ' :: ' + detail : '')); console.log('  [FAIL] ' + name + (detail ? ' :: ' + detail : '')); }
}

function loadYaml(p) {
  return yaml.load(fs.readFileSync(p, 'utf8'));
}
function stepsOf(doc, job) {
  const j = (doc.jobs || {})[job];
  if (!j) return [];
  return (j.steps || []).map(s => ({ name: s.name || '', run: s.run || '', raw: s }));
}
function findStep(steps, needle) {
  return steps.findIndex(s => s.name.indexOf(needle) !== -1);
}
function stepRun(steps, needle) {
  const i = findStep(steps, needle);
  return i === -1 ? '' : steps[i].run;
}

// ---------------- 文件存在 ----------------
ok('W0-1 android-release.yml 存在', fs.existsSync(ANDROID_WF));
ok('W0-2 ios-release.yml 存在', fs.existsSync(IOS_WF));

const androidDoc = loadYaml(ANDROID_WF);
const iosDoc = loadYaml(IOS_WF);
ok('W0-3 android-release.yml 可解析', !!androidDoc && !!androidDoc.jobs);
ok('W0-4 ios-release.yml 可解析', !!iosDoc && !!iosDoc.jobs);

const aSteps = stepsOf(androidDoc, 'build');
const iSteps = stepsOf(iosDoc, 'build');

// ---------------- Android：version.json 回写 ----------------
const vjRun = stepRun(aSteps, 'Update version.json download URL');
ok('W1-1 存在 version.json 回写步骤', vjRun.length > 0);
ok('W1-2 回写步骤仅在 tag 触发', /startsWith\(github\.ref,\s*'refs\/tags\/v'\)/.test(
  JSON.stringify((aSteps[findStep(aSteps, 'Update version.json download URL')] || {}).raw || {})));
ok('W1-3 回写逻辑抽成 apply_version_json 函数', /apply_version_json\(\)\s*\{/.test(vjRun));
ok('W1-4 函数被调用两次（tag 快照 + 最新 main）',
  (vjRun.match(/^\s*apply_version_json\s*$/gm) || []).length === 2,
  '实际调用次数=' + (vjRun.match(/^\s*apply_version_json\s*$/gm) || []).length);
ok('W1-5 切分支前丢弃构建副产物改动', /git checkout -- \.\s*2>\/dev\/null\s*\|\|\s*true/.test(vjRun));
ok('W1-6 以 origin\/main 重建本地 main', /git checkout -B main origin\/main/.test(vjRun));
ok('W1-7 不再以 detached HEAD 直接推 main', /git push origin HEAD:main/.test(vjRun) &&
  vjRun.indexOf('git checkout -B main origin/main') < vjRun.indexOf('git push origin HEAD:main'));
ok('W1-8 downloadUrl 替换使用转义双引号（避免 shell 截断）',
  /\\"downloadUrl\\": \\"\.\*\\"/.test(vjRun));
ok('W1-9 apkSize 有值时才回写', /if \[ -n "\$APK_SIZE" \]/.test(vjRun));
ok('W1-10 apkSize 缺失时插入字段分支仍在', /grep -q '"apkSize"' version.json/.test(vjRun));
ok('W1-11 推送失败仍显式报错（不静默吞错）', /::error::version\.json 回写推送失败/.test(vjRun));
ok('W1-12 保留重试循环 3 次', /for i in 1 2 3; do/.test(vjRun));
ok('W1-13 有版本回退保护（main 已更高版本时跳过回写）',
  /HIGHER=\$\(node -e/.test(vjRun) && /跳过回写以避免版本回退/.test(vjRun));

// ---------------- iOS：平台收敛 ----------------
const pinIdx = findStep(iSteps, 'Pin Cordova platforms to iOS only');
const addIosIdx = findStep(iSteps, 'Add iOS platform');
ok('W2-1 存在平台收敛步骤', pinIdx !== -1);
ok('W2-2 平台收敛在 Add iOS platform 之前', pinIdx !== -1 && addIosIdx !== -1 && pinIdx < addIosIdx,
  'pin=' + pinIdx + ' addIos=' + addIosIdx);
const pinRun = stepRun(iSteps, 'Pin Cordova platforms to iOS only');
ok('W2-3 收敛步骤清理 android 平台目录', /rm -rf platforms\/android/.test(pinRun));
ok('W2-4 收敛步骤把 cordova.platforms 改为 ios 单元素',
  /p\.cordova\.platforms=\['ios'\]/.test(pinRun) || /cordova\.platforms\s*=\s*\['ios'\]/.test(pinRun));
ok('W2-5 收敛步骤保留 plugins/devDependencies（不整份重写）',
  /JSON\.parse\(fs\.readFileSync\('package\.json'/.test(pinRun));
ok('W2-6 iOS 不做 version.json 回写（避免与 Android 双写冲突）',
  !/downloadUrl/.test(JSON.stringify(iosDoc)));
ok('W2-7 iOS 插件安装步骤存在（失败点已被前置保护）',
  findStep(iSteps, 'Install plugins (iOS-safe)') > pinIdx);

// ---------------- 触发条件 ----------------
ok('W3-1 Android 发版由 tag 触发',
  JSON.stringify(androidDoc.on || androidDoc.true || {}) .indexOf('refs/tags/v') !== -1 ||
  /refs\/tags\/v/.test(fs.readFileSync(ANDROID_WF, 'utf8')));
ok('W3-2 iOS 发版由 tag 触发', /refs\/tags\/v/.test(fs.readFileSync(IOS_WF, 'utf8')));

console.log('\n----------------------------------------');
console.log('结果: ' + pass + ' 通过 / ' + fail + ' 失败');
if (fail) {
  failures.forEach(f => console.log('  - ' + f));
  process.exit(1);
}
