# tcg-poweroff 资产引进评估与落地清单

> 源仓库：`361087210/tcg-poweroff`，`master` @ `6f02942`（2026-12-04，只读参考）
> 目标仓库：`361087210/taicanggang-poweroff-guide`，`main` @ `436eb2a`（v10.28.4）
> 引进分支：`feat/tcg-assets-import-v2`
> 评估日期：2026-12-05

本文是本次资产引进的**总台账**：逐类盘点源仓库资产，给出可复刻性、适配成本、价值与采纳结论；已采纳项列在文末“引进清单”，未采纳项逐条说明原因。

---

## 0. 评估口径

| 维度 | 判定标准 |
|---|---|
| 可复刻性 | 不依赖源仓库私有环境（WorkBuddy Cloud、特定 AppID、私有数据库）即可在目标仓库复现 |
| 适配成本 | 低：改路径/配置即可；中：需改接口或数据契约；高：需换技术栈或重建后端 |
| 价值 | 目标仓库当前是否缺失、是否解决真实痛点（以 `docs/dev/21` 的差距清单为基线） |
| 结论 | 采纳 / 部分采纳 / 不采纳 |

**总原则**：只引进“目标仓库缺、且能在现有 H5/Cordova + 飞书 + COS 架构内落地”的资产；不引入第二套产品源码、不引入私有云依赖、不把 600MB 二进制塞进 Git。

---

## 1. 源仓库总体盘点（1325 个跟踪文件 / 610.9 MB）

| 类别 | 规模 | 内容 | 结论 |
|---|---:|---|---|
| `cos-upload/` | 233 文件 / 459.5 MB | 已上传 COS 的 186 张照片 + 46 个视频 + 清单 | 不采纳（二进制） |
| `manual-sync-staging/` | 32 文件 / 107.9 MB | 手机上传媒体的人工同步暂存 | 不采纳（运维暂存） |
| `assets/` | 270 文件 / 14.7 MB | APK 解包出的 `assets/www`（旧版 H5）+ Cordova 插件 | 不采纳（旧构建产物） |
| `res/`、`META-INF/`、`classes.dex`、`resources.arsc`、`kotlin/`、`org/` | 约 500 文件 | APK 反编译/打包产物 | 不采纳（不可维护） |
| `poweroff-miniprogram/` | 115 文件 / 1.0 MB | 微信小程序完整源码（当前交付物） | 不采纳为代码；仅作方案参考 |
| `docs/dev/` | 34 文件 / 约 0.4 MB | 00–23 开发手册、PRD、COS 方案 | 部分采纳 |
| 顶层方案/报告 | 6 文件 | 媒体治理、项目评估、再定位、HTML 评审报告 | 部分采纳 |
| `scripts/`、`tools/` | 20 文件 / 约 0.1 MB | COS 上传/校验、媒体审计、密钥扫描 | 部分采纳 |
| `functions/cos-sign/` | 4 文件 | CloudBase 预签名云函数 | 不采纳（私有云依赖） |
| `db/` | 48 文件 / 0.3 MB | WorkBuddy Cloud Postgres 迁移与备份 | 不采纳（目标无数据库） |
| `tests/` | 15 文件 / 0.1 MB | 小程序单测（依赖 WorkBuddy SDK） | 不采纳（不可移植） |
| `ci_patch/`、`.github/` | 8 文件 | 旧构建 CI 补丁 | 不采纳（目标 CI 更新） |
| `.workbuddy/` | 13 文件 | 个人 AI 记忆与应用配置 | 不采纳（私有） |
| `.baseline-media/` | 4 文件 / 16.7 MB | 视频基线样本 | 不采纳（二进制） |
| `migration_out/`、`media_audit_out/` | 9 文件 | 一次性迁移/审计输出 | 不采纳（过程产物） |

---

## 2. 逐项评估

### 2.1 代码与构建产物

| 资产 | 可复刻性 | 适配成本 | 价值 | 结论与理由 |
|---|---|---|---|---|
| `assets/www/`（H5 旧版） | 高 | 低 | 低 | **不采纳**。与目标仓库同源代码，但停留在 v10.25.4；目标已到 v10.28.4（新增资源库、错误上报、COS 源）。逐文件比对 16 个 JS 中 9 个已 DIFF，引入会造成“旧代码回灌”。 |
| `res/`、`classes.dex`、`resources.arsc`、`META-INF/`、`kotlin/`、`org/` | 低 | 高 | 无 | **不采纳**。APK 反编译产物，无源码价值，且含大小写冲突路径（`res/9N.9.png` / `res/9n.9.png`）。 |
| `assets/dexopt/*.prof*` | 低 | 高 | 无 | **不采纳**。Android 基线 profile，与目标构建链无关。 |

### 2.2 微信小程序源码 `poweroff-miniprogram/`

| 维度 | 评估 |
|---|---|
| 可复刻性 | 代码本身完整（115 文件、15 页、22 utils），但依赖 WorkBuddy Cloud（Database/Auth/Storage）、正式 AppID、CloudBase 环境与 COS 桶 |
| 适配成本 | **高**。目标仓库是 Cordova/PWA + 飞书，不是小程序；引入等于并行维护第二套产品 |
| 价值 | 高（作为方案参考）：离线作业队列、资源库软删除/单一真源、COS 端上直传，正好对应目标 `docs/dev/21` 的 P0/P1 缺口 |
| 结论 | **不采纳为代码**。其可复用价值已通过本次引进的《媒体资源治理方案（适配版）》与《COS 端上直传方案（参考）》提炼；代码留在源仓库只读参考 |

### 2.3 `docs/dev/` 开发文档

| 文件 | 适用对象 | 结论与理由 |
|---|---|---|
| `00`–`09`、`11`–`16`、`18` | H5 遗留版 v10.25.4 | **不采纳**。目标仓库已有 `CONTRIBUTING.md`、`SECURITY.md`、`TEST_MATRIX.md` 与 60+ 测试；整包引入会形成“v10.25.4 旧手册 vs v10.28.4 现码”的双真源 |
| `10-媒体路径契约.md` | H5 | **部分采纳**。三段式路径、两道门禁、改名漂移等要点并入《媒体资源治理方案（适配版）》；不单独复制，避免与 `js/00-media-paths.js` 现行注释重复 |
| `17-规范与红线.md` | H5 | **部分采纳**。红线要点与目标 `SECURITY.md`、`CONTRIBUTING.md` 对齐后并入治理方案；不单独复制 |
| `19-小程序版.md` | 小程序 | **不采纳**。描述另一套产品；其“离线队列/软删除”思想已在方案文档中引用 |
| `20-媒体资源与COS播放源交接.md` | 小程序 | **已存在**。目标仓库 `docs/dev/20` 已是其适配版（跨端参考口径），本次不重复引入 |
| `21-端上直传COS-PRD.md` | 小程序 | **部分采纳**。目标当前只做 COS 只读播放，不做端上直传；PRD 中的硬约束与决策项提炼进《COS 端上直传方案（参考）》 |
| `22-端上直传COS-架构设计.md` | 小程序 | **部分采纳**。预签名 PUT vs STS、键格式、TTL、幂等键、保真校验提炼进同一份参考方案，并改写为 H5/Cordova 口径 |
| `23-协作开发者手册.md` | 小程序 | **不采纳**。内容全部指向小程序目录与 WorkBuddy；目标仓库需要有自己版本的接手手册，不能照搬 |
| `docs/prd/`、`RELEASE_V1.0.15/16.md`、`personal-profile.md` | 小程序/个人 | **不采纳**。产品需求、发版记录与个人资料，均不属于目标仓库资产 |

### 2.4 顶层方案与评估报告

| 资产 | 结论与理由 |
|---|---|
| `媒体资源治理方案.md` | **采纳（适配）**。三层模型、清单即真源、内容哈希、三类缺失处置仍成立；其中“目录加 `001_` id 前缀”已被源文档自身更正为不采纳。适配版按目标 v10.28.4 的现行脚本与路径重写，并标注已实现/待补齐 |
| `项目再定位与整改方案.md` | **不采纳原文**。它是对目标仓库 v10.25.4 的一次性外部审计，含具体漏洞位置与部分敏感线索；结论已过时。仅把仍成立的架构问题（客户端持密钥、前端权限、全量覆盖）写入本次评估，不复制原文 |
| `项目评估与改进建议.md` | **不采纳原文**。同上，且包含密钥还原细节，不适合入库 |
| `行业标准评审报告.html`、`验证报告.html` | **不采纳**。一次性评审/验证报告，强绑定源仓库版本与数据，无长期维护价值 |

### 2.5 脚本与工具

| 资产 | 可复刻性 | 适配成本 | 价值 | 结论与理由 |
|---|---|---|---|---|
| `scripts/upload-photos-to-cos.py` | 高 | 低 | **高** | **采纳并适配**为 `scripts/cos_upload_photos.py`：源目录改为目标 `vehicle_images/`，对象键保持 `vehicle_images/<三段式相对路径>`，默认演练、懒加载 SDK、内容哈希幂等跳过 |
| `scripts/upload-videos-to-cos.py` | 高 | 低 | **高** | **采纳并适配**为 `scripts/cos_upload_videos.py`：源目录改为必填 `--src`（目标仓库不存视频），键前缀 `media-library/baseline/` 与目标 `MEDIA_COS_BASE` 契约一致 |
| `scripts/verify-cos-upload.js` | 高 | 低 | **高** | **采纳并适配**为 `scripts/verify_cos_upload.js`：零依赖 HEAD + MD5/字节数校验，新增 `--limit` 便于抽样，其余逻辑保持 |
| `scripts/cos-guardrails.py` | 高 | 中 | 中 | **不采纳**。会写桶级防盗链/生命周期/清单配置，属高危运维操作；目标仓库无该桶的运维授权约定，且脚本硬编码源仓库桶与小程序来源 |
| `scripts/media-closure-audit.py`、`media-closure-sync.sh`、`media-closure-db.sql` | 低 | 高 | 低 | **不采纳**。依赖 WorkBuddy Postgres 表结构与 RLS，目标无数据库 |
| `scripts/sync-manual-media-to-cos.py` | 低 | 高 | 低 | **不采纳**。A1–A5 流程绑定 WorkBuddy runtime 存储与私有对象键，目标上传走飞书 |
| `scripts/normalize-video.sh`、`transcode` 相关 | 高 | 中 | 低 | **不采纳**。目标已有 `scripts/transcode_videos.js` 与视频指纹体系，重复 |
| `scripts/scan-secrets.js` | 高 | 低 | 低 | **不采纳**。目标已有 `scripts/secret-scan.js` 且接入 CI |
| `scripts/build_dev_doc.js`、`sync-doc-library.sh` | 低 | 高 | 低 | **不采纳**。目标无对应文档真源/云文档库 |
| `scripts/verify.js` | 低 | 高 | 低 | **不采纳**。小程序发布门禁，目标有自己的 `run_all_tests.js` |
| `tools/media_audit.py`、`tools/media_migrate.py` | 高 | 中 | 低 | **不采纳**。功能与目标 `gen_media_library.js`、`audit_media_consistency.js`、`migrate_media_to_folders.js` 重叠；Python 版无法复用目标的 manifest 契约 |

### 2.6 云函数、数据库与 CI

| 资产 | 结论与理由 |
|---|---|
| `functions/cos-sign/` | **不采纳**。验签依赖 WorkBuddy 票据与 CloudBase 环境变量；目标 H5 没有 CloudBase 运行时。方案要点写入《COS 端上直传方案（参考）》，待目标确有服务端签发需求时再立项 |
| `db/migrations/*.sql`、`db/backups/*.b64` | **不采纳**。WorkBuddy Cloud Postgres 结构与备份；目标数据在飞书 Bitable/Drive，无对应表 |
| `ci_patch/` | **不采纳**。针对源仓库旧工作流的补丁，目标 `.github/workflows` 已更新到 v10.28.4，补丁无法应用 |
| `.github/workflows/ci.yml` | **不采纳**。小程序测试/门禁流水线，目标 CI 覆盖面更广 |

### 2.7 媒体二进制与私有资料

| 资产 | 结论与理由 |
|---|---|
| `cos-upload/`（459.5 MB） | **不采纳**。其中照片/视频已上传到 `tcg-poweroff-guide-1539213542` 桶，目标 `js/00-config.js` 的 `MEDIA_COS_BASE` 正是该桶；二进制入 Git 只会让仓库膨胀。需要补传时用本次引进的上传脚本，从目标 `vehicle_images/` 直接推送 |
| `manual-sync-staging/`（107.9 MB）、`.baseline-media/`（16.7 MB） | **不采纳**。人工同步暂存与视频基线样本，属过程资产 |
| `migration_out/`、`media_audit_out/` | **不采纳**。一次性迁移/审计输出，可随时重跑生成 |
| `.workbuddy/` | **不采纳**。个人 AI 记忆、应用卡与环境配置，含私有上下文 |
| `tests/` | **不采纳**。15 个小程序单测依赖 `@tencent-ai/workbuddy-cloud-sdk` 与 `wx` mock，无法在目标 H5 测试体系运行；其“发布前门禁”思想目标已具备 |

---

## 3. 引进清单（本分支实际新增/修改）

| 路径 | 类型 | 来源 | 适配说明 |
|---|---|---|---|
| `docs/imports/tcg-poweroff/README.md` | 评估台账 | 本次新写 | 本文 |
| `docs/imports/tcg-poweroff/媒体资源治理方案-适配版.md` | 方案 | `媒体资源治理方案.md` | 按目标 v10.28.4 现行脚本/路径重写；删除已被源文档更正的 id 前缀建议；增加“已实现/待补齐/不适用”状态列 |
| `docs/imports/tcg-poweroff/COS资源上传与校验.md` | 操作手册 | 源仓库 COS 脚本说明 | 改为目标仓库的目录、桶与 npm/python 调用方式 |
| `docs/imports/tcg-poweroff/COS端上直传方案-参考.md` | 方案参考 | `docs/dev/21`、`22` | 提炼预签名 PUT、键格式、TTL、幂等键、保真校验；改写为 H5/Cordova 口径，明确“未接入、需立项” |
| `scripts/cos_upload_photos.py` | 脚本 | `scripts/upload-photos-to-cos.py` | 源目录 `vehicle_images/`；默认演练；懒加载 `qcloud_cos`；凭据只读环境变量/本地文件；内容哈希幂等 |
| `scripts/cos_upload_videos.py` | 脚本 | `scripts/upload-videos-to-cos.py` | `--src` 必填；键前缀 `media-library/baseline/`；默认演练；懒加载 SDK |
| `scripts/verify_cos_upload.js` | 脚本 | `scripts/verify-cos-upload.js` | 零依赖；新增 `--limit`；保持 HEAD + Content-Length + ETag(MD5) 双校验 |

> 未修改目标仓库任何现有业务代码、配置、CI 与数据文件；本次只新增文档与独立工具脚本。

---

## 4. 未采纳项汇总（按原因）

1. **第二套产品代码**：`poweroff-miniprogram/`、`tests/`、`docs/dev/19`、`docs/prd/` —— 与目标 H5 架构不兼容，引入即双产品维护。
2. **私有云依赖**：`functions/cos-sign/`、`db/`、`media-closure-*`、`sync-manual-media-to-cos.py` —— 依赖 WorkBuddy Cloud/CloudBase/Postgres，目标无对应运行时。
3. **旧构建产物与补丁**：`assets/www/`、`res/`、`classes.dex`、`resources.arsc`、`META-INF/`、`kotlin/`、`org/`、`ci_patch/` —— 版本落后或不可维护。
4. **大体积/过程资产**：`cos-upload/`、`manual-sync-staging/`、`.baseline-media/`、`migration_out/`、`media_audit_out/` —— 459MB+ 二进制与一次性输出，不入 Git。
5. **一次性审计与私有资料**：`项目评估与改进建议.md`、`项目再定位与整改方案.md`、两个 HTML 报告、`.workbuddy/` —— 内容已过时或含敏感/私有信息。
6. **功能重复**：`tools/media_audit.py`、`scan-secrets.js`、`normalize-video.sh`、`verify.js` —— 目标已有更贴合自身契约的实现。

---

## 5. 验证记录（本机实跑）

| 检查 | 结果 |
|---|---|
| `py -m py_compile scripts/cos_upload_photos.py scripts/cos_upload_videos.py` | 通过（Python 3.13） |
| `py scripts/cos_upload_photos.py --src vehicle_images --limit 3` | 输出 3 条 `PLAN`，未联网、未需要 SDK |
| `py scripts/cos_upload_videos.py --src <临时目录> --limit 1` | 输出 1 条 `PLAN`，键为 `media-library/baseline/demo_v1_test.mp4` |
| `node --check scripts/verify_cos_upload.js` | 通过 |
| `node scripts/verify_cos_upload.js <单文件目录> https://tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com vehicle_images --limit 1` | `OK _共享/image1.jpeg`，`ok=1 failed=0` |

> 以上上传脚本默认演练；真正上传需显式 `--apply` 并提供 COS 凭据，凭据不落库。
