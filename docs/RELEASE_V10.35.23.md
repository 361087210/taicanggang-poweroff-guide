# V10.35.23 发布说明 — 发版工作流修复（Android 回写 / iOS 平台收敛）

> 基线：V10.35.22（反馈诊断证据层集中化）
> 本版不含业务功能改动：只修两条 tag 发布工作流，让 `v10.35.22` 上失败的 Android / iOS 构建恢复出包能力。

## 一、问题现场

`v10.35.22` tag 触发后，两条发布工作流同时失败（run 50637098787 / 50637098789）：

| 平台 | 失败位置 | 日志特征 |
| --- | --- | --- |
| Android | `回写 version.json` 之后 | `cannot rebase: You have unstaged changes`；随后从 detached HEAD 执行 `git push HEAD:main` 三次全部 `non-fast-forward` rejected，最终 `version.json 回写推送失败` |
| iOS | `cordova plugin add cordova-plugin-whitelist@1.3.5` 阶段 | `Could not load API for android project`，构建在插件安装就中止，未进入 xcodebuild |

## 二、根因

1. **构建副产物污染工作区**：`cordova prepare` 会重写已被 git 跟踪的 `tcg_app/package.json` 与 `tcg_app/package-lock.json`。旧流程在回写前没有清理，回写提交后 `git rebase origin/main` 立刻被 unstaged changes 拦下。
2. **detached HEAD 直推 main**：rebase 失败后流程仍在 tag 的 detached HEAD 上执行 `git push origin HEAD:main`；此时 HEAD 落后远端 main，且工作区脏，三次重试必然全部被拒。
3. **iOS 平台残留**：`tcg_app/package.json` 的 `cordova.platforms` 仍含 `android`，但 tag 快照里没有 `platforms/android/cordova/Api.js`，插件安装时 Cordova 尝试加载 android API 直接抛错。

## 三、本版改动

### 1. `.github/workflows/android-release.yml`

- 把 version.json 回写逻辑抽成 `apply_version_json()` 函数（先算 `APK_SIZE`，再写 `version/versionCode/downloadUrl/apkSize`）。
- 回写前 `git checkout -- .` 丢弃 `cordova prepare` 产生的副产物，不再带着脏工作区进 git 流程。
- 改为 `git fetch origin main` + `git checkout -B main origin/main`，在**最新 main 的正常分支**上重新执行回写，再做 rebase / push；不再从 detached HEAD 直推 main。
- **版本回退保护**：切到 main 后读取 main 上 `version.json.version`，与本次 tag 的 `APP_VERSION` 做三段式比较；main 更高时输出 `main 上 version.json 已是更高版本 ... 跳过回写以避免版本回退` 并 `exit 0`。
- 保留 3 次重试，最终失败显式 `exit 1`，不再静默退出。

### 2. `.github/workflows/ios-release.yml`

- 在 `Add iOS platform` **之前**新增 `Pin Cordova platforms to iOS only`：
  - `rm -rf platforms/android`；
  - 用 `node -e` 把 `cordova.platforms` 改写为 `['ios']`，保留 `plugins` 与 `devDependencies`。
- 插件安装阶段不再尝试加载 android API，构建可以进入 xcodebuild。
- iOS 工作流继续不写 `downloadUrl`（IPA 不提供公网直装）。

## 四、验证

| 项 | 手段 | 结果 |
| --- | --- | --- |
| Android 回写函数行为 | 模拟 `version.json` 执行 `apply_version_json()` | 正确写入 `10.35.23 / 103523 / v10.35.23 APK 直链 / apkSize`，JSON 可解析；`apkSize` 缺失时能插入 |
| Android run 片段语法 | 提取 workflow `run` 片段执行 `bash -n` | rc=0 |
| 版本回退比较 | `10.35.22<10.35.23` / `10.35.24>10.35.23` / 相等 / `0.0.0` | 0 / 1 / 0 / 0，符合预期 |
| iOS 改写逻辑 | 模拟改写 `package.json` | `platforms -> ["ios"]`，plugins 17 项、devDependencies 18 项完整保留 |
| workflow 结构 | `js-yaml` 解析两条 workflow | 通过，jobs 均为 `['build']` |
| 回归门禁 | `tests/test_v103523_release_workflow.js` | 26 项断言全通过 |
| 全量测试 | `npm run -s test:all` | 132 套件 / 0 失败 |
| 版本一致性 | `npm run -s test:version` | 通过，`version=10.35.23, versionCode=103523` |

## 五、影响面

- 只影响 CI 发布链路，App 运行期行为与 V10.35.22 完全一致。
- 团队侧无感：`version.json` 的版本号、下载直链、更新提示文案格式不变。
- 后续若 main 上版本已高于待发 tag，Android 工作流会主动跳过回写并告警，不再把线上版本号改回旧值。

## 六、遗留

- iOS 构建仍需在 macOS runner 上真实验证（本版只能做结构门禁与本地逻辑模拟）。
- 飞书同名陈旧 `vehicle_sync_data.json` 触发镜像同步拒写（issue #85）仍待人工决策清理或 `--force`，登记在 `docs/codebase/CONCERNS.md`。
