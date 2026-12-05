# 22 tcg-poweroff 复刻评估与引进方案

> **基准**：目标仓 `361087210/taicanggang-poweroff-guide` `main` = `436eb2aa`（v10.28.4，公开，Apache-2.0）
> **源仓**：`361087210/tcg-poweroff` `master` = `6f029425`（v1.0.16，**私有**）
> **分支**：`feat/tcg-assets-import`（基于 `436eb2aa` 创建）
> **状态**：**批次 A 已落地**（跨仓校验基准 + 3 条断链修复 + 指纹 49/49 + 常驻门禁）。批次 B/C 待确认，未动。
> **方法**：只读 API 走查（1,590 个 tree 条目）+ 文件/清单逐条比对 + 90 个候选文本文件凭据扫描 + 3 个视频实体哈希实测；源仓全程只读。

---

## 0. 结论摘要

| 维度 | 结论 |
|---|---|
| 视频资产 | **两仓已同源，无需搬运 449 MB**。主仓 `media-videos` Release 已存 68 个资产，含全部被引用的 49 个视频。46 条按 bytes 与源仓清单零差异；3 条经下载实测，git blob SHA-1 与源仓 tree、MD5 与 `baseline-manifest.tsv` 双重一致 |
| 本轮真正缺口 | ① 3 条 Release 映射指向**不存在的** `tcgv_*.mp4` 规范名 → 播放必 404；② 视频指纹只覆盖 46/49；③ `media_library.json` 对应 3 条 sha256 为空。**已全部修复** |
| 照片资产 | **零增量**。源仓 186 张是主仓 202 张的子集（186/186 同名），平均 70.3 KB < 主仓 93.0 KB，无一张更大；主仓 63 条缺失照片**无法从源仓补齐**（缺的是第三代 `车型名_pN_hash` 文件，源仓只有旧 `imageN`），只能补拍 |
| 方案资产 | **不复制原文**。源仓 `docs/dev/00–18` 是主仓自身 H5 版的旧描述；`19/21/22/23` 是小程序 + CloudBase 方案，架构不适用。以本仓 `docs/dev/21-对照审查.md` 的 P0/P1/P2 为唯一裁决基准 |
| 高价值引进项 | `cos-upload/baseline-manifest.tsv`（48 行 MD5）+ `.baseline-media/upload-manifest.csv` → 已转为 `docs/video_crosscheck_tcg.json` 只读基准 |
| 禁止引进 | APK 反编译噪音（`res/`、`META-INF/`、`classes.dex`）、小程序代码、DB/RLS/云函数、449 MB 视频进 Git、含 `PUBLISHABLE_KEY` 的配置 |

**一句话**：源仓不是"更先进的上游"，而是「主仓旧版 APK 解包 + 小程序试验仓 + 与主仓同源的视频备份」。可复刻的是**校验基准 + 断链事实 + 几条方法论**，不是仓库结构或代码。

### 0.1 复核修正（对抗性复核发现，覆盖首版评估）

首版报告基于 `media_library.json` 的 `sha256` 字段判断"主仓视频指纹全空"，**该判断错误**。实际主仓已有完整管线：

| 首版说法 | 实测 | 影响 |
|---|---|---|
| 主仓无视频指纹 / 需新建校验清单 | 已有 `docs/video_fingerprints.json`（92 条）、`scripts/fingerprint_videos.js`、每周 CI `fingerprint-videos.yml` | 不新建平行管线，只补 3 条缺口 |
| 49 个视频需从源仓引进 | 主仓 `media-videos` Release 已有全部实体 | **取消 449 MB 搬运** |
| 源仓 MD5 清单用于"填补空白" | 用作**独立第二算法交叉校验 + 同源证明** | 定位从"补数据"改为"证同源" |
| 3 个临时名只是命名差异 | 是 3 条真实断链（映射目标在 Release 中不存在） | 升级为本轮首要修复项 |

---

## 1. 前置审查（六步）

| 步 | 结论 |
|---|---|
| ① 真实目标 | 让主仓拿到"能用的资产和经过验证的方案"，在独立分支可回滚；不是合并两个仓库 |
| ② 隐藏假设纠正 | "源仓图更全"→ 实测是子集且更小；"方案可照抄"→ 源仓 `媒体资源治理方案.md` 开篇自认 `001_` 前缀与主仓 `00-media-paths.js` 契约冲突；"链接可直读"→ 源仓私有，需凭据 |
| ③ 信息差 | 源仓 610.8 MB / 1,325 blob（463 MB 是视频）；目标仓已 v10.28.4，且已有 `docs/dev/20`（复刻手册）、`21`（差距清单）、视频指纹与 Release 管线 → 评估不必从零开始 |
| ④ 替代路径 | 整目录复制 ❌ / 精选文件 ✅ / **只搬"校验基准 + 方法论"、不搬代码与视频实体** ✅（最低成本、零架构污染） |
| ⑤ 反方 / 最可能失败点 | 盲目复制 → 449 MB 进公开 Git（超单文件 100 MB 上限）、私有仓 `PUBLISHABLE_KEY` 进公开仓、三份互相冲突的治理方案同时入库 |
| ⑥ 执行决策 | 原方案（整仓复刻）不值得继续；改「分批引进」：A 已完成 → B（P0 架构，待确认）→ C（P1/P2，可延后） |
| ⑦ 对抗性复核 | 修正 5 处：视频非 49/49 同名（46+3 别名）；主仓已有指纹管线；46 条 bytes 零差异；照片 0 条可补齐；3 个别名实为断链。并识别出首轮上传受凭据读取异常影响未完成，改用仓库内映射修复（零外部写、可回滚、与现有指纹 CI 兼容） |

---

## 2. 两仓基线

| 项 | 目标仓（公开） | 源仓（私有） |
|---|---|---|
| HEAD | `436eb2aa` v10.28.4 | `6f029425` v1.0.16 |
| 跟踪 blob | 499 / 24.1 MB | 1,325 / 610.8 MB |
| 形态 | Cordova + H5/PWA + 飞书 Drive/Bitable + GitHub Pages | 微信小程序 + WorkBuddy Cloud（DB/Auth/Storage）+ COS + 云函数 |
| 视频 | `media-videos` Release 68 资产；`media_library.json` 49 条视频（修复前 46 条有 sha256）；`video_fingerprints.json` 92 条；`media_release_map.json` 50 条 | 49 个 mp4 / 449 MB（46 个 `tcgv_` + 3 个 `default.tmp_`）+ 2 份校验清单 |
| 照片 | `vehicle_images/` 202 张；缺失 63 条；低清 170 | `assets/www/vehicle_images/` 172、`cos-upload/vehicle_images/` 186 |
| 文档 | `docs/` 71 篇（含 `codebase/` 7 篇、`dev/20`、`dev/21`、RELEASE_V10.28.x） | `docs/dev/00–23`（00–18 为 H5 遗留版，19–23 为小程序） |
| 工程门禁 | 七源版本一致性、凭证扫描、覆盖率、资产校验、15 条 workflow、每周视频指纹 | 小程序 CI + `scan-secrets` + 主包体积门禁 |

---

## 3. 资产盘点与可复刻性判定

| 源仓路径 | 规模 | 判定 | 依据 |
|---|---|---|---|
| `cos-upload/media-library/baseline/*.mp4` + `.baseline-media/*.mp4` | 49 个 / 449 MB | ✅ **已同源，不搬运** | 主仓 Release 已有全部实体。46 条源仓 `baseline-manifest.tsv` bytes 与主仓 fingerprints size **零差异**；3 条下载实测 git blob SHA-1 = 源仓 tree sha、MD5 = 源仓清单 |
| `cos-upload/baseline-manifest.tsv` + `.baseline-media/upload-manifest.csv` | 48 行 MD5 / 3 行 sha256_16 | ✅ **已引进（转基准）** | 生成 `docs/video_crosscheck_tcg.json`（49 条，含 bytes / md5 / sha256 / 同源证据 / canonicalAsset） |
| 3 个 `default.tmp_*.mp4` 别名 | 14.4 MB | ✅ **已修复断链** | 主仓 `media_release_map.json` 与 `MEDIA_DIRECT_ASSETS` 原映射到不存在的 `tcgv_ac4b41ffc4` / `ad959cdfbe` / `e3af4b5357`，改为 Release 实测存在的实际资产名 |
| `scripts/normalize-video.sh` | 3.2 KB，纯 ffmpeg | 🟡 候选（批次 C） | 主仓已有 `scripts/transcode_videos.js`，需先比对再决定是否引进，避免重复 |
| `cos-upload/vehicle_images/` | 186 张 / 约 13 MB | ❌ 不引进 | 186/186 与主仓同名，主仓多 16 张；源仓平均 70.3 KB vs 主仓 93.0 KB，**0 张更大** |
| `assets/www/vehicle_images/` | 172 张 | ❌ 不引进 | v10.25.4 APK 解包产物，主仓磁盘文件的历史子集 |
| 主仓 63 条缺失照片 | — | ❌ 源仓无解 | 按文件名 0 命中，只能补拍 |
| `res/` `META-INF/` `classes.dex` 等 | 490+ 文件 | ❌ 不引进 | APK 反编译噪音 |
| `poweroff-miniprogram/` | 115 文件 | ❌ 不引进代码 | 小程序原生，与主仓隐式全局 JS 架构不兼容 |
| `db/migrations/` `functions/cos-sign/` | 48 + 4 文件 | ❌ 不引进 | 依赖 PostgreSQL/RLS/CloudBase，21 号差距清单已裁定「架构性不适用」 |
| `tools/media_audit.py` `migration_out/` 等 | 一次性产物 | ❌ 不引进 | 主仓已有 `gen_media_library.js` / `check_media_ownership.js` 等价物 |

---

## 4. 方案盘点与可复刻性判定

| 源仓方案 | 判定 | 说明 |
|---|---|---|
| `docs/dev/00–18` | ❌ 不引进 | 描述的就是主仓自己的 v10.25.4（H5 版）；主仓已有 `docs/codebase/` 7 篇等更当前版本 |
| `19-小程序版` / `21-PRD` / `22-架构设计` / `23-协作开发者手册` | 🟡 只提炼，不复制 | 依赖 CloudBase 云函数 + COS 预签名 + RLS；可迁移的是「硬约束→验收逐条对应」「默认演练、`--apply` 才真写」等工程纪律 |
| `媒体资源治理方案.md` | ⚠️ 禁止整篇引进 | 开篇自我更正：`001_` id 前缀与主仓 `00-media-paths.js#folderNameForVehicle` 及 `check_media_ownership.js` A2/A4 门禁冲突。仅吸收 4 条仍成立原则：清单即真源、内容哈希去重、三类缺失处置、上传入口收敛 |
| `项目评估与改进建议.md` / `项目再定位与整改方案.md` | ⚠️ 历史参考 | 基于 v10.25.4（2026-11-17），主仓已 v10.28.4，多数结论已修复 |
| 三条不可动摇原则（媒体全挂主流程照常 / 删除可恢复 / 命名即归属） | ✅ 可迁移 | 本仓 21 号 §1 裁定：原则 1、3 ✅，原则 2 ❌ P0 |
| 软删除 + `deleted_reason` + 回收站、单一真源、内容哈希判重 + 失败回滚 | ✅ 可迁移（批次 B） | 本仓 21 号 §13 P0/P1 |
| 播放 stage / 来源标签 / 按 id 续播 / COS 国内主源 | ✅ 可迁移（批次 C） | 本仓 21 号 §7/§8；`MEDIA_CDN_BASE` / `MEDIA_COS_BASE` 已预留插入点 |

> **裁决基准**：本仓 `docs/dev/21-媒体资源与COS播放源对照审查.md` 是唯一有效差距清单。源仓方案与之冲突时以本仓 21 号为准。

---

## 5. 风险与红线

1. **私有 → 公开**：已扫 90 个候选文本文件，`poweroff-miniprogram/utils/cloud.js:7` 含硬编码 `PUBLISHABLE_KEY`，**不得复制**；其余命中为环境变量名、文档示例与测试桩。本分支新增文件已过 `npm run scan:secrets` ✓。
2. **449 MB 不进 Git**：GitHub 单文件 100 MB 上限、公开仓体积膨胀、21 号文档明确「不给视频进 Git」。本轮**零视频入库、零 Release 上传**。
3. **未新增 Release 资产**：首轮尝试以规范名补齐 3 个资产时本机凭据读取异常（非 GitHub 侧限制），未完成上传；最终采用仓库内映射修复（改 `media_release_map.json` + `MEDIA_DIRECT_ASSETS` 指向已存在的实际资产名），零外部写、可回滚，且与每周 `fingerprint-videos.yml` 的资产名口径一致。若后续希望资产名统一为 `tcgv_<hash>.mp4`，需用 `scripts/publish_media_release.js` 正规发版并同步回填指纹，不要手改。
4. **版本与规范门禁**：本批次不改 `version.json` / `config.xml` / `sw.js` 等七源版本文件，不升版本；`npm run test:version` ✓。CHANGELOG 以 `[Unreleased]` 记录。
5. **先解决真源再接 COS**：21 号 §13 明确 P0（硬删、双真源）未解决前接 COS 会在错误真源上叠加复杂度。
6. **生成物纪律**：`media_library.json` / `vehicle_media_manifest.json` / `vehicle_media_mapping.*` 均由现有生成脚本重生成，未手改。

---

## 6. 批次 A 落地清单（已完成）

| # | 动作 | 文件 | 验收 |
|---|---|---|---|
| A1 | 跨仓评估与方案 | `docs/dev/22-tcg-poweroff-复刻评估与引进方案.md`（本文档） | 首版 commit `c3b53a00`；本版随批次 A 更新 |
| A2 | 49 条只读校验基准 | `docs/video_crosscheck_tcg.json`（新增） | 46 条 bytes 零差异；3 条 git blob SHA-1 + MD5 双证同源 |
| A3 | 修 3 条 Release 映射断链 | `docs/media_release_map.json`、`js/00-bootstrap.js#MEDIA_DIRECT_ASSETS` | 映射目标改为 Release 实测存在的 `default.tmp_*.mp4` |
| A4 | 补 3 条视频指纹并回填生成物 | `docs/video_fingerprints.json`（46→49 asset）、`docs/vehicle_media_manifest.json`、`docs/vehicle_media_mapping.*`、`media_library.json` | 指纹 49/49；`media_library.json` 视频 sha256 49/49；`npm run check:media-library` ✓ |
| A5 | 离线门禁 + 常驻断言 | `scripts/check_video_crosscheck.js`、`tests/test_video_crosscheck.js`、`npm run test:video-crosscheck`、`scripts/run_all_tests.js`、`.github/workflows/ci.yml` | 门禁 A/B/C/D 四组共 12 类断言；`test:ci-coverage` PASS（89 文件 / 未覆盖 0） |
| A6 | 变更记录 | `CHANGELOG.md` `[Unreleased]` | 不含版本号变更 |

### 6.1 先红后绿证据

- **红**（修复前跑 `node scripts/check_video_crosscheck.js`，exit 1，13 项）：
  `B3 资源库视频 sha256 为空` ×3、`C1 指纹文件缺资产` ×3、`D2 映射表断链` ×3、`D3 MEDIA_DIRECT_ASSETS 未同步` ×3、A2 正则误报 ×1（已放宽为允许 `_2` 历史后缀与 `default.tmp_` 名）。
- **绿**（修复后）：`[video-crosscheck] 通过: 49 个视频 / 指纹 49/49 / Release 映射无断链 / 源仓同源`，exit 0。
- **常驻**：`tests/test_video_crosscheck.js` + CI 独立 step + `run_all_tests.js` 登记，防复发。

### 6.2 本轮门禁结果

| 门禁 | 结果 |
|---|---|
| `node scripts/validate_web_assets.js` | 全部校验通过 ✓ |
| `npm run check:media-library` | 索引与仓库一致 ✓ |
| `npm run scan:secrets` | 未发现密钥泄露 ✓ |
| `npm run test:version` | 10.28.4 / 102804 七源一致 ✓ |
| `npm run test:video-crosscheck` | PASS ✓ |
| `npm run test:ci-coverage` | 89 文件 / 未覆盖 0 / PASS ✓ |
| `npm run test:all`（`npm ci` 后） | 83/88 通过；剩余 5 个失败在**未改动的干净基线**上逐套复现（`VEHICLES is not defined`、`GITHUB_BRANCH is not defined`、`prepare_pages.sh` Windows 路径、vm 重复声明），与本轮改动无关，未在本分支处理 |

> 全量回归对比方法：`git archive HEAD` 导出未改动的干净基线，用同一 Node/依赖复跑失败套件，逐个确认错误一致。


---

## 7. 后续批次（待确认，本轮未做）

- **批次 B — P0 架构**：软删除 + `deleted_reason` + `_回收站/`、停止资源库上传写回 `photoPaths`（消除双真源）、统一内容哈希判重 + 覆盖确认 + 失败回滚。属功能改动，须先出方案确认，并走「先红后绿 + CHANGELOG + release notes + 七源版本对齐」。
- **批次 C — P1/P2**：COS 国内主源（`MEDIA_COS_BASE` + `config.xml` 白名单 + 直链分流）、播放 stage / 来源标签 / 按 id 续播；先比对源仓 `normalize-video.sh` 与本仓 `transcode_videos.js` 再决定是否引进。
- **不引进**：云函数、RLS、小程序代码、APK 反编译产物、186 张旧图、449 MB 视频进 Git。

---

## 8. 取证索引

| 材料 | 位置 |
|---|---|
| 两仓完整文件树 | 评估工作区 `assessment/main-tree.json`、`assessment/tcg-tree.json` |
| 主仓媒体台账 / 指纹 / 映射 | `media_library.json`、`docs/video_fingerprints.json`、`docs/media_release_map.json` |
| 源仓校验清单 | `cos-upload/baseline-manifest.tsv`（48 行）、`.baseline-media/upload-manifest.csv`（3 行） |
| Release 资产实测 | `media-videos` tag（68 资产，2026-12-05 只读查询） |
| 差距清单（裁决基准） | 本仓 `docs/dev/21-媒体资源与COS播放源对照审查.md` |
| 复刻手册（跨端参考） | 本仓 `docs/dev/20-媒体资源与COS播放源交接.md` |
| 凭据扫描 | 90 个候选文本文件，命中明细见评估工作区 `assessment/secret-scan-hits.json` |

> 本次未修改源仓，未改动目标仓 `main`，未上传任何 Release 资产，未引进任何小程序代码或大体积媒体。
