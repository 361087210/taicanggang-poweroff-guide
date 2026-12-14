# V10.29.4 测试版

> 一句话：功能代码与 V10.29.3 完全等价的**测试构建**，应用内版本展示统一追加「测试版」后缀，便于测试期辨识构建来源；仅推送独立分支与 tag，不合并 `main`。

## 范围

- 发版分支：`release/v10.29.4-test`
- Tag：`v10.29.4-test`（不可移动）
- 版本：10.29.4（versionCode 102904），展示标识 `10.29.4 测试版`
- 合并策略：**不合并 `main`**，是否进入主线由项目负责人决定
- 功能约束：不含业务行为变更，保留既有 DOM id、事件绑定、数据结构、角色权限与导航流程

## 为什么版本号基线上调，后缀单独承载

需求是“版本号加测试版后缀”，但直接把中文拼进各处版本号会破坏发版链：

| 约束 | 后果 |
| --- | --- |
| iOS `CFBundleShortVersionString` 只接受三段整数 | 带中文的 `config.xml@version` 无法出 iOS 包 |
| npm 包版本不接受非 ASCII | `package.json.version` 若为 `10.29.4 测试版` 会直接非法 |
| 发版门禁按三段数字推导 `versionCode`，并强校验 `sw.js` 缓存名与 `demo.html` 展示位 | 拼进版本号会让 `test:version` 永久失败 |
| Service Worker 缓存名绑定版本号 | 沿用 10.29.3 会导致老客户端继续命中旧缓存，测试版改了也看不到 |

因此采用**双层版本**：

- 机器版本：`APP_VERSION=10.29.4`，进入 `config.xml`、`version.json.version`、`versionCode`、`sw.js` 缓存名、发版门禁。
- 展示版本：`APP_VERSION_STAGE='测试版'` + `appVersionLabel()`，只用于界面展示，输出 `10.29.4 测试版`。

正式发版时把 `APP_VERSION_STAGE` 置为空字符串，展示自动回落为纯三段版本号，无需改动其它位置。

## 变更清单

| 类别 | 文件 | 说明 |
| --- | --- | --- |
| 版本机制 | `js/00-bootstrap.js` | 新增 `APP_VERSION_STAGE` 与 `appVersionLabel()`；`APP_VERSION` → 10.29.4 |
| 展示接线 | `js/01-state.js`、`js/08-main.js`、`js/07-cache.js`、`js/11-about.js` | 数据同步页“本地版本”、我的“当前版本”、检查更新文案、关于页版本头部统一改用 `appVersionLabel()` |
| 展示边界 | `js/07-cache.js` | `versionNewer(info.version, APP_VERSION)`、`r.version===APP_VERSION` 等比较逻辑**保持纯数字**，后缀不参与比较 |
| 版本历史 | `js/11-about.js` | `VERSION_HISTORY` 新增 V10.29.4 条目；关于页兜底字面量同步为 10.29.4 |
| 版本源 | `config.xml`、`version.json`、`sw.js`、`demo.html`、`package.json`、`package-lock.json` | 统一 10.29.4 / 102904；`version.json` 新增 `stage` 字段；缓存名 `tcg-poweroff-v10.29.4` |
| 门禁 | `scripts/check_version_consistency.js` | 新增测试版标识一致性校验（`version.json.stage` 必须等于 `APP_VERSION_STAGE`） |
| 测试 | `tests/test_v103_fixes.js` | 断言改为校验 `appVersionLabel()` 接线与带后缀的实际展示值 |

## 已知边界

- 本测试版**未产出安装包**，`version.json.downloadUrl` 仍按既有命名规则指向 `v10.29.4` APK 直链，正式发版由 CI 回写真实资产。
- 未执行 APK/IPA 构建与真机安全区验证；本次改动仅涉及版本展示与版本源同步。
- `releases_index.json` 是 GitHub Releases 的生成物，本测试版未创建 Release，故清单未新增条目。

## 验证

| 检查 | 结果 |
| --- | --- |
| `test:version` | 通过：version=10.29.4，versionCode=102904，标识=测试版 |
| `test:all` | 90/90 子套件通过（详见提交记录） |
| `scan:secrets` | 无密钥泄露 |
