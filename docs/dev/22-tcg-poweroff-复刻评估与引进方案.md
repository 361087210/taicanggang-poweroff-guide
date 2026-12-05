# 22 tcg-poweroff 复刻评估与引进方案

> **基准**：目标仓 `361087210/taicanggang-poweroff-guide` `main` = `436eb2aa`（v10.28.4，公开，Apache-2.0）
> **源仓**：`361087210/tcg-poweroff` `master` = `6f029425`（v1.0.16，**私有**）
> **分支**：`feat/tcg-assets-import`（基于 `436eb2aa` 创建）
> **状态**：本分支当前仅含本文档。**未引进任何代码、资产或功能改动**。
> **方法**：只读 API 走查（1,590 个 tree 条目）+ 文件/清单逐条比对 + 90 个候选文本文件凭据扫描；源仓全程只读。

---

## 0. 结论摘要

| 维度 | 结论 |
|---|---|
| 唯一有实质增量的资产 | **49 个 mp4 教学视频原片 ≈ 449 MB**：46 个与主仓引用同名精确匹配，3 个为临时文件名，需别名映射 |
| 照片资产 | **零增量**。源仓 186 张是主仓 202 张的子集（186/186 同名），平均 70.3 KB < 主仓 93.0 KB，无一张更大；主仓 63 条缺失照片**无法从源仓补齐**（缺的是第三代 `车型名_pN_hash` 文件，源仓只有旧 `imageN`） |
| 方案资产 | **不复制原文**。源仓 `docs/dev/00–18` 是主仓自身 H5 版的旧描述；`19/21/22/23` 是小程序 + CloudBase 方案，架构不适用。应基于本仓已有 `docs/dev/21-…对照审查.md` 的 P0/P1/P2 落地 |
| 高价值轻量项 | `cos-upload/baseline-manifest.tsv`（48 行 MD5 清单，覆盖主仓 43/49 视频）+ `scripts/normalize-video.sh`（ffmpeg 规格归一，主仓缺视频转码管线） |
| 禁止引进 | APK 反编译噪音（`res/`、`META-INF/`、`classes.dex`）、小程序代码、DB/RLS/云函数、449 MB 视频进 Git、含 `PUBLISHABLE_KEY` 的配置 |

**一句话**：源仓不是"更先进的上游"，而是「主仓旧版 APK 解包 + 小程序试验仓 + 视频原片库」。可复刻的是**视频实体 + 校验清单 + 几条方法论**，不是仓库结构或代码。

---

## 1. 前置审查（六步）

| 步 | 结论 |
|---|---|
| ① 真实目标 | 让主仓拿到"能用的资产和经过验证的方案"，并保持在独立分支可回滚；不是把两个仓库合并 |
| ② 隐藏假设纠正 | 假设"源仓有更完整/更高清的图"→ 实测相反（子集且更小）；假设"源仓方案可直接照抄"→ 源仓自己的 `媒体资源治理方案.md` 开篇就声明 `001_` id 前缀与主仓 `00-media-paths.js` 契约冲突；假设"链接可直读"→ 源仓为私有，需凭据 |
| ③ 信息差 | 源仓 610.8 MB / 1,325 个 blob，其中 463 MB 是视频；目标仓已迭代到 v10.28.4，且**已有** `docs/dev/20`（复刻手册）与 `21`（差距清单 P0/P1/P2）→ 评估不必从零开始 |
| ④ 替代路径 | 整目录复制 ❌ / 按文件树精选 ✅ / 只搬"数据 + 方法论"不搬代码 ✅（最低成本、零架构污染） |
| ⑤ 反方 / 最可能失败点 | 盲目复制 → 449 MB 进公开 Git（超单文件 100 MB 上限、仓库膨胀）、私有仓配置带 `PUBLISHABLE_KEY` 进公开仓、三份互相冲突的治理方案同时入库造成规范漂移 |
| ⑥ 执行决策 | **原方案（整仓复刻）不值得继续**；改为「分批引进」：批次 A（只读资产 + 校验清单，不改运行时）→ 批次 B（P0 架构，单独确认）→ 批次 C（P1/P2，可延后）。先出本评估，确认后再落地 |
| ⑦ 对抗性复核 | 已修正 4 处：视频不是 49/49 同名（46+3 别名）；MD5 清单只覆盖 43/49（缺 6 条）；照片 0 条可补齐；源仓 3 份治理方案互相冲突，指定 `21-对照审查` 为唯一裁决基准 |

---

## 2. 两仓基线

| 项 | 目标仓（公开） | 源仓（私有） |
|---|---|---|
| HEAD | `436eb2aa` v10.28.4 | `6f029425` v1.0.16 |
| 跟踪 blob | 499 / 24.1 MB | 1,325 / 610.8 MB |
| 形态 | Cordova + H5/PWA + 飞书 Drive/Bitable + GitHub Pages | 微信小程序 + WorkBuddy Cloud（DB/Auth/Storage）+ COS + 云函数 |
| 媒体 | `vehicle_images/` 202 张；`media_library.json` 314 条（照片 265 / 视频 49 / 缺失 63 / 低清 170 / 视频 sha256 全空） | `assets/www/vehicle_images/` 172、`cos-upload/vehicle_images/` 186、`cos-upload/media-library/baseline/` 46 mp4、`.baseline-media/` 3 mp4 |
| 文档 | `docs/` 71 篇（含 `codebase/` 7 篇、`dev/20`、`dev/21`、RELEASE_V10.28.x） | `docs/dev/00–23`（00–18 为 H5 遗留版，19–23 为小程序） |
| 工程门禁 | 七源版本一致性、凭证扫描、覆盖率、资产校验、15 条 workflow | 小程序 CI + `scan-secrets` + 主包体积门禁 |

---

## 3. 资产盘点与可复刻性判定

| 源仓路径 | 规模 | 判定 | 依据 |
|---|---|---|---|
| `cos-upload/media-library/baseline/*.mp4` + `.baseline-media/*.mp4` | 49 个 / 449 MB | ✅ **引进（外置，不进 Git）** | 主仓 49 条视频引用 `status=remote`、本地 0 文件、`sha256` 全空。46 个文件名与主仓 `tcgv_*.mp4` 精确一致；3 个为 `default.tmp_*.mp4` 临时名，可经清单映射 |
| `cos-upload/baseline-manifest.tsv` | 48 行 / 3.2 KB，含 MD5 | ✅ **引进（裁剪后）** | 主仓缺视频完整性校验基准；覆盖主仓 43/49，缺 6 条需补算 |
| `scripts/normalize-video.sh` | 3.2 KB，纯 ffmpeg | 🟡 **适配引进（批次 C）** | 主仓 21 号差距清单 §6「无转码/降档」；脚本无云依赖、只降不升、moov 前置，可直接用 |
| `cos-upload/vehicle_images/` | 186 张 / 约 13 MB | ❌ 不引进 | 186/186 与主仓同名，主仓多 16 张；源仓平均 70.3 KB vs 主仓 93.0 KB，**0 张更大** |
| `assets/www/vehicle_images/` | 172 张 | ❌ 不引进 | v10.25.4 APK 解包产物，主仓磁盘文件的历史子集 |
| 主仓 63 条缺失照片 | — | ❌ 源仓无解 | 缺的是 `车型名_pN_hash.jpeg`（登记了但从未落盘）；源仓只有 `imageN.jpeg`，按文件名 0 命中 → 只能补拍 |
| `res/` `META-INF/` `classes.dex` `resources.arsc` `AndroidManifest.xml` | 490+ 文件 | ❌ 不引进 | APK 反编译噪音，与业务无关 |
| `poweroff-miniprogram/` | 115 文件 | ❌ 不引进代码 | 小程序原生（WXML/WXSS/Cloud SDK），与主仓隐式全局 JS 架构不兼容；仅提炼方法论 |
| `db/migrations/` `functions/cos-sign/` `cos-upload/` 上传链路 | 48 + 4 + 233 文件 | ❌ 不引进 | 依赖 PostgreSQL/RLS/CloudBase 云函数/COS 签名，主仓无服务端、无 DB；21 号差距清单已裁定「架构性不适用」 |
| `tools/media_audit.py` `migration_out/` `media_audit_out/` `manual-sync-*` | 一次性产物 | ❌ 不引进 | 主仓已有 `gen_media_library.js` / `check_media_ownership.js` / `media_library.json` 等价物；且这些清单含小程序路径口径 |

---

## 4. 方案盘点与可复刻性判定

| 源仓方案 | 判定 | 说明 |
|---|---|---|
| `docs/dev/00–18` | ❌ 不引进 | 描述的就是主仓自己的 v10.25.4（H5 版），主仓已有 `docs/codebase/` 7 篇 + `ARCHITECTURE.md` 等更当前版本；且源仓 README 明示「00–18 是 H5 遗留版」 |
| `19-小程序版` / `21-PRD` / `22-架构设计` / `23-协作开发者手册` | 🟡 **只提炼，不复制** | 内容为 CloudBase 云函数 + COS 预签名 + RLS + 小程序 15 页，主仓架构不适用；但其"硬约束→验收逐条对应""默认演练、--apply 才真写""改代码前/中/后门禁"是通用工程纪律 |
| `媒体资源治理方案.md` | ⚠️ **禁止整篇引进** | 开篇自我更正：`001_` id 前缀与主仓 `js/00-media-paths.js#folderNameForVehicle` 及 `check_media_ownership.js` A2/A4 门禁冲突。仅吸收文中 4 条仍成立的原则：清单即真源、内容哈希去重、三类缺失处置、上传入口收敛 |
| `项目评估与改进建议.md` / `项目再定位与整改方案.md` | ⚠️ 历史参考 | 基于 v10.25.4（2026-11-17），主仓已 v10.28.4，其中多数结论（缺清单、无 CI、门禁没接线）已被修复，直接引进会造成"已修复问题复发"的误判 |
| **三条不可动摇原则**（媒体全挂主流程照常 / 删除可恢复 / 命名即归属） | ✅ 可迁移 | 主仓 21 号 §1 已裁定：原则 1、3 ✅，原则 2 ❌ P0 |
| **软删除 + `deleted_reason` + 回收站、单一真源、内容哈希判重 + 覆盖确认 + 失败回滚** | ✅ 可迁移（批次 B） | 主仓 21 号 §13 P0/P1：当前硬删不可恢复、资源库上传写回 payload 造成双真源、哈希含 `Date.now()` 永不判重 |
| **播放 stage / 来源标签 / 按 id 续播 / COS 国内主源** | ✅ 可迁移（批次 C） | 主仓 21 号 §7/§8：6 段候选链已强于源仓，但 `cand.label` 未渲染；`MEDIA_CDN_BASE` 为空、`config.xml` 无 COS 白名单 |

> **裁决基准**：本仓 `docs/dev/21-媒体资源与COS播放源对照审查.md`（基线 V10.27.8 之后，逐条带代码证据）是唯一有效差距清单。源仓方案与之冲突时，以本仓 21 号为准。

---

## 5. 风险与红线

1. **私有 → 公开**：源仓私有、目标仓公开（Apache-2.0）。已扫 90 个候选文本文件：`poweroff-miniprogram/utils/cloud.js:7` 含硬编码 `PUBLISHABLE_KEY`（`wbpk_` 前缀），**不得复制**；其余命中为环境变量名、文档示例与测试桩，未发现腾讯云 SecretKey / 飞书 appSecret 明文。任何引进必须过 `npm run scan:secrets` 与 CI 凭证扫描。
2. **449 MB 视频不进 Git**：GitHub 单文件 100 MB 上限、公开仓体积膨胀、21 号文档明确「不给视频进 Git」。交付走 GitHub Release Assets 或飞书 Drive，主仓已有 6 段候选链可直接消费。
3. **版本与规范门禁**：主仓有七源版本一致性校验；本批次不改 `version.json` / `config.xml` / `sw.js` 等，不升版本，不触发两端错配。后续批次 B/C 属功能改动，须按 CHANGELOG + release notes + 规范 commit message + 七源对齐执行。
4. **先解决真源再接 COS**：21 号 §13 明确 P0（硬删、双真源）未解决前接 COS，会在错误真源上叠加复杂度。
5. **数据缺口**：3 个临时名视频需别名映射；`baseline-manifest.tsv` 缺 6 条 MD5（含 `.baseline-media/` 3 个与 `default.tmp_` 3 个），需补算后入库。
6. **凭据卫生**：本分支不含任何 token、密钥或源仓私有配置。

---

## 6. 引进方案（分批，待确认后执行）

### 批次 A — 只读资产与校验（推荐先做，零运行时改动）

| # | 动作 | 落地位置 | 验收 |
|---|---|---|---|
| A1 | 本评估报告入分支 | `docs/dev/22-tcg-poweroff-复刻评估与引进方案.md` | 已随本分支提交 |
| A2 | 由 `baseline-manifest.tsv` 生成 49 条视频校验清单（43 条现成 MD5 + 6 条补算），新增只读校验脚本并接入 CI | `scripts/video-integrity.json`、`scripts/check_video_integrity.js`、`.github/workflows/` | 49/49 有 MD5；脚本对缺失/不匹配返回非 0；CI 绿 |
| A3 | 46 个同名 + 3 个别名视频上传 **GitHub Release / 飞书 Drive**，回写 `media_library.json` 状态；**不进 Git** | 仓库外Release/Drive + `media_library.json` | 49/49 有可达实体；仓库体积不增长；`media_library.json` 视频 `status` 不再全部 `remote` |

### 批次 B — P0 架构（需单独确认，改运行时）

- 软删除标记 + `deleted_reason` + `_回收站/`（替代硬删）
- 停止资源库上传写回 `photoPaths` → 改「资源库登记 + 详情页渲染时合并」（消除双真源）
- 统一内容哈希判重口径 + 同名不同内容覆盖确认 + 上传失败回滚
- 遵循「先红后绿」：先补失败断言测试，再修复，配常驻断言防复发

### 批次 C — P1/P2（可延后）

- COS 国内主源：`MEDIA_CDN_BASE` 配置 + `config.xml` 白名单 + `isDirectUrl/isCosUrl` 分流
- 播放 `stage` 显式 / 来源标签渲染 / 按 id 续播
- `normalize-video.sh` 适配进 `scripts/`（视频规格归一、moov 前置）
- **不引进**云函数、RLS、小程序代码

---

## 7. 待确认事项

1. 视频实体落地位置：GitHub Release（免鉴权直链，推荐）/ 飞书 Drive / COS？
2. 本轮是否只做批次 A？B/C 是否排期？
3. 3 个临时名映射与 6 条缺失 MD5：由本分支补算，还是等现场确认？

---

## 8. 取证索引

| 材料 | 位置 |
|---|---|
| 两仓完整文件树 | 本次评估工作区 `assessment/main-tree.json`、`assessment/tcg-tree.json` |
| 主仓媒体台账 | `media_library.json`（314 条 / 视频 49 / 缺失 63 / 低清 170） |
| 视频 MD5 清单 | 源仓 `cos-upload/baseline-manifest.tsv`（48 行） |
| 差距清单（裁决基准） | 本仓 `docs/dev/21-媒体资源与COS播放源对照审查.md` |
| 复刻手册（跨端参考） | 本仓 `docs/dev/20-媒体资源与COS播放源交接.md` |
| 源仓版本口径 | 源仓 `CHANGELOG.md`（v1.0.16）、`docs/dev/README.md` |
| 凭据扫描 | 90 个候选文本文件，命中明细见评估工作区 `assessment/secret-scan-hits.json` |

> 本次评估未修改源仓，未改动目标仓 `main`，未引进任何资产或运行时代码。
