# V10.29.1 COS 主源第一步版

> 一句话：合入 COS 图片/视频主源的第一步——配置、传输门面、linkKey 身份通道、数据同步中心上传入口，以及独立部署的 STS 最小权限服务。**总开关 `COS_PRIMARY_ENABLED` 默认关闭**：入口不显示、不发起任何 STS 请求；读链、飞书上传链、删除链零改动。同时修复 V10.29.0 遗留的版本元信息问题。

## 背景与范围

- 目标分支：`main`
- 决策依据：D3 = 公有读桶（读走直链）+ STS 临时密钥只用于写
- 影响端：网页版、Android WebView、iOS WebView（共用 `js/**`）
- 行为变化：默认开关关闭时，**与 V10.29.0 行为一致**；开关打开后新增一个仅组长可见的 COS 上传入口

## 变更清单

| 类别 | 文件 | 说明 |
| --- | --- | --- |
| 配置 | `js/00-config.js` | 追加 `COS_BUCKET` / `COS_REGION` / `COS_PUBLIC_READ` / `COS_STS_ENDPOINT` / `COS_PRIMARY_ENABLED`（默认 `false`）等非机密字段 |
| 传输 | `js/14-cos-transport.js`（新增） | `window.TCG_COS` 统一门面：`getCredentials` / `upload` / `head` / `remove` / `signGetUrl`；临时密钥仅内存驻留、过期前 60s 刷新、用服务端时间校准 |
| 入口 | `js/15-cos-sync.js`（新增） | `window.CosSync`：选文件 → SHA-256 → 上传 → 登记 registry；key 一律经 `buildKey`，与现有 `vehicle_images/<车型目录>/<文件>`、`media-library/baseline/<tcgv_hash>.mp4` 契约一致 |
| 页面 | `demo.html` | 引入上述两个脚本；同步中心新增「上传到 COS 主源」入口，默认 `display:none`，与开关同步 |
| 身份 | `js/02-auth.js` | 登录成功与会话恢复两处把 `linkKey` 注入门面；`doLogout` 清除 |
| 服务端 | `sts-service/`（新增） | SCF 云函数：`X-Link-Key` → 脱敏镜像反查角色 → 最小权限策略签发 900s 临时密钥；未知/停用一律拒绝 |
| 脚本 | `scripts/migrate-media-to-cos.js`、`scripts/gen_migration_manifest.js`（新增） | 媒体迁移，默认 dry-run，`--apply` 才写 |
| 测试 | `tests/test_cos_contract.js`（新增，`test:cos`） | 76 项契约：key 契约、策略最小权限、fail-closed、合入态（脚本顺序 / 三处注入 / 开关默认关） |
| 测试 | `tests/test_v10291_cos_runtime.js`（新增，`test:cos-runtime`） | 40 项运行时：凭证缓存/刷新、三端适配器分支、上传/HEAD/删除、入口全部守卫；使新增模块获得真实行覆盖（门面 93.9%、入口 96.3%） |
| 候选 | `docs/cos/cordova-plugin-candidate/` | 原生插件源码留档，未接入构建（决策：暂缓） |
| 版本 | 七源 + `package.json` | 10.29.0 → 10.29.1，versionCode 102901 |

### 运行时测试发现并修复的缺陷

- **车型目录名被 ASCII 清洗**：`buildKey` 的 `modelSlug` 分支原按 `[^A-Za-z0-9_-]` 清洗，而仓库 71 个车型目录无一纯 ASCII，7 个会被清空（如 `上汽名爵(赛博斯特)` → `""`），上传会落到错误目录。现改为只做路径安全处理（禁分隔符与 `..` 穿越），目录名与单一真源保持一致。
- **`relPath` 生成畸形 key**：`../../etc/x.jpg` 原会生成 `vehicle_images///etc/x.jpg`，现按段过滤为 `vehicle_images/etc/x.jpg`。
- **适配器缺失时同步抛出**：SDK/原生插件缺失时原为同步 throw，调用方 `.then().catch()` 会漏掉；现统一返回 rejected Promise。

### 版本元信息修复（V10.29.0 遗留）

- `version.json.releaseNotes` 补 `V10.29.0` 与 `V10.29.1` 条目（此前缺失导致 `test:registration` E7 与 `test:v108` A16 失败、CI 红）。
- `js/11-about.js` 的 `VERSION_HISTORY`：V10.28.6 条目此前被误改名为 V10.29.0，本版还原 V10.28.6 并新增 V10.29.0、V10.29.1 两条正确记录。
- `package.json` 版本由 10.28.6 同步到 10.29.1。

## 验证

| 检查 | 结果 |
| --- | --- |
| `check_version_consistency.js` | 通过（版本集唯一 10.29.1，versionCode 102901） |
| `test:cos`（契约） | 76 / 76 通过 |
| `scan:secrets` | 通过（前端配置无密钥；`approved_users.web.json` 为已公开的脱敏镜像） |
| `check_ci_coverage.js` | PASS（`test:cos` 已登记进 `test:all`） |
| `check_field_duplicates` / `check_media_ownership` | 通过 |
| `test:registration` / `test:v108` | 通过（releaseNotes 修复后） |
| `test:cos-runtime`（运行时） | 40 / 40 通过 |
| 行覆盖率门禁 | 通过（可归因 js/ 合计 95.43% ≥ 95%） |
| 全部改动文件 | `node --check` 通过 |

## 启用前提（部署后操作）

1. 部署 `sts-service/` 到 SCF，环境变量注入 `TCG_COS_SECRET_ID/KEY/REGION/BUCKET/APPID`、`TCG_STS_DURATION=900`；API 网关暴露 HTTPS `/sts`。
2. 把网关地址填入 `js/00-config.js` 的 `COS_STS_ENDPOINT`。
3. 真机验证：STS action 前缀、CORS、WebView Origin、Range 206。
4. 再将 `COS_PRIMARY_ENABLED` 翻为 `true` 并发版，小范围灰度。

## 升级与兼容

- 无破坏性改动；开关关闭时不产生任何网络请求。
- Service Worker 缓存名升至 `tcg-poweroff-v10.29.1`，网页版自动更新。
- Android / iOS 安装包版本号 10.29.1（versionCode 102901）。
