# V10.29.0 版本基线升级版

> 一句话：将七处版本源统一升级到 10.29.0（versionCode 102900），为后续 COS 图片/视频主源升级建立干净的版本基线。本版不含业务功能变更，App 行为与 V10.28.6 逐字节一致。

## 背景与范围

- 目标分支：`main`
- 本次变更：仅版本元信息升级，未改任何业务逻辑、界面、数据格式或接口。
- 影响端：网页版、Android WebView、iOS WebView（共用同一套 `js/**` 版本源）。

## 变更清单（七源一致）

| 文件 | 字段 | 变更 |
| --- | --- | --- |
| `config.xml` | `version` / `android-versionCode` | 10.28.6 / 102806 → 10.29.0 / 102900 |
| `version.json` | `version` / `versionCode` / `downloadUrl` | → 10.29.0 / 102900 / v10.29.0 直链 |
| `js/00-bootstrap.js` | `APP_VERSION` | → 10.29.0 |
| `sw.js` | `CACHE_NAME` | → tcg-poweroff-v10.29.0 |
| `demo.html` | `sync-local-ver` | → v10.29.0 |
| `js/11-about.js` | 兜底字面量 + V10.29.0 版本历史 | → 10.29.0 |

- versionCode 编码规则：每段补零到 2 位拼接，`10.29.0 → 10+29+00 = 102900`。

## 验证

| 检查 | 结果 |
| --- | --- |
| 版本一致性 `check_version_consistency.js` | 通过（版本集唯一 10.29.0，versionCode 102900） |
| 七源版本门禁 | 通过 |
| 与 V10.28.6 行为差异 | 无（仅版本字符串变更） |
| 端到端版本一致性 `check:two-end` | 通过（同一版本源） |

## COS 主源升级（后续版本）

- 本版仅为版本基线。COS 图片/视频主源能力（公有读直链 + STS 临时密钥只写 + 数据同步 COS 入口）仍在实施与验证阶段，未合入本版。
- 待上传功能真机验证通过后，再单独发 `v10.29.x` 合入，默认灰度关闭，可无损回退。

## 升级与兼容

- 无破坏性改动。业务逻辑、数据格式、接口、权限模型均未变化。
- 网页版受 Service Worker 缓存影响，`CACHE_NAME` 已升到 `tcg-poweroff-v10.29.0`，会自动更新。
- Android / iOS 安装包版本号 10.29.0（versionCode 102900）。

## 发布后检查

- Android / iOS 构建成功，Release 资产包含 apk / ipa / sha256。
- `version.json` 的 `downloadUrl` 指向 v10.29.0 直链。
- Pages 线上版本号为 10.29.0。
