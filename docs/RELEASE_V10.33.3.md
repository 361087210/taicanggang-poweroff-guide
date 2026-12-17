---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: f648e86f5ed916b055a1d1b5623eab41_efffbd82f9cc11f1a94f525400de85a5
    ReservedCode1: /uW/gBlGZ7d3o5f0DzyAqCQ8AyBMJvgcklWsFgTMg+0I89fDtyOyxwAA1mEdffHkWtsD4TKHx8wCZP2QTMYA3TOOmpTkrzhDWlk2XzSyVU2DIA0hMVdmTjyKc2pLuh5xqM77lBaO72mVZaIaFsMpeo+7UxnUYwvHU3zuLP3O5QY382VpeXBarYRpWzQ=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: f648e86f5ed916b055a1d1b5623eab41_efffbd82f9cc11f1a94f525400de85a5
    ReservedCode2: /uW/gBlGZ7d3o5f0DzyAqCQ8AyBMJvgcklWsFgTMg+0I89fDtyOyxwAA1mEdffHkWtsD4TKHx8wCZP2QTMYA3TOOmpTkrzhDWlk2XzSyVU2DIA0hMVdmTjyKc2pLuh5xqM77lBaO72mVZaIaFsMpeo+7UxnUYwvHU3zuLP3O5QY382VpeXBarYRpWzQ=
---

# RELEASE V10.33.3

- 版本：10.33.3（versionCode 103303）
- 日期：2026-12-17
- 范围：按《AI开发软件避坑指南》做工程整改 + 「车型信息 — 资源库 — COS」三方打通
- 基线：`origin/main` @ `d730a476`（V10.33.2 已发布）

---

## 一、避坑指南对照：本项目踩过的坑

依据《AI开发软件避坑指南》逐条比对现有代码，确认踩中 7 条，本轮全部修复；另列 3 条已达标项与 1 条未闭环项。

### 1.1 已踩并已修复

| # | 指南条目 | 本项目表现（真实证据） | 根因 | 修复 |
|---|----------|------------------------|------|------|
| K1 | 「AI 负责理解，传统代码负责状态/事务/审计」；「不要假设一次调用成功」 | 资源库/回收站「彻底删除」只写墓碑 + 清登记表，**没有动车型 payload**。新设备没有墓碑，`mediaPathsFor()` 会把路径当正常媒体渲染 → 破图；`photoSections/photoLabels` 按下标跟随数组，路径删了标签没删 → 后面的图顶着前一张的板块名 | 删除流程把「索引层」当成真源，漏了「业务数据层」 | 新增 `detachVehicleRefs(path)`：倒序遍历 `photoPaths/videoPaths` 并 splice，照片同步 splice `photoSections/photoLabels`，逐车型 `markLocalDirty+persistVehicles`。接入 `runHardDelete`、`purgeFromTrash`、`onCosObjectDeleted` 三个入口 |
| K2 | 「任一层口径不一致 = 系统性错误」 | COS 页删对象只删 COS 对象，不通知仓库与索引 → 资源库留下「索引里有、点开 404」的幽灵项 | COS 页把「删对象」当成终点，缺收敛 | `onCosObjectDeleted` 对 `vehicle_images/ / vehicle_videos/` 前缀对象补投 `enqueueHardDelete` + `_scheduleDeleteQueueSync()`，由 CI 每 15 分钟 `git rm` 并重建索引；COS 已删时消费端 404 幂等 |
| K3 | 「数据多处存储必须定义唯一真源与收敛方向」 | CI 删除队列落地后只重建 `media_library.json` / mapping，**不清理车型镜像** `web-data/vehicle_sync_data.json` → 每次硬删都累积死引用，巡检「真缺失」只增不减 | 收敛链缺最后一环 | 新增 `scripts/prune_vehicle_media_refs.js`（剔引用 + 板块对齐 + 幂等 + `--check`），由 `process_media_delete_queue.py` 在删除成功后调用，之后依次 `gen_vehicles_data` → `gen_media_library` → `gen_media_mapping` |
| K4 | 「校验逻辑要正确，否则门禁退化成噪声」 | 巡检 `audit:media` 只按本地文件树判断，把「COS 托管、索引有、仓库无」的 68 张合法资产判成「真缺失，需补拍」 | 校验口径停留在「本地文件时代」 | `audit_media_consistency.js` 引入 `COS_INDEX`（读 `media_library.json`），C7 改三层：本地存在 → 仅存 COS → 真缺失。结果：`存在 206 / 引用失配 0 / 仅存COS 68 / 真缺失 0` |
| K5 | 「测试要可重复，不依赖易变外部数据」 | `test:v10263` 的 R2c 用「索引 missing 总数」对比「照片无法解析数」，索引同时收录视频，缺 1 个视频片就永远差 1 → 门禁常红 | 统计口径混入异类 | R2c 只统计 `vehicle_images/` 前缀的 missing，视频缺片归 `test:video` 负责 |
| K6 | 同上 | `test:v10283` 的 S0 要求仓库里有 >800KB 大图样本；V10.30 起打包照片统一瘦身到 ≤1600px，样本不存在 → S0/S1a/S2 恒红 | 测试依赖业务数据现状 | 改为「真图优先 + 合成兜底」：用 ImageMagick 随机噪声生成 2600×1800 不可压缩样本，仍完整验证「压缩生效 / 最长边 ≤1600 / 超预算退出 1」 |
| K7 | 「本地环境与 CI 环境要一致」 | 本地 `node_modules` 装了 jsdom@29（package.json 声明 ^26.1.0，lock 锁 26.1.0），jsdom 29 依赖 ESM-only 的 `@exodus/bytes`，Node 20 不支持 `require(ESM)` → 6 个套件（`test:v1033`、`test:crypto-capability`、`test:nav-guard`、`test:honest-empty`、`test:v10311-progress`、`test:cross`）全部因环境报错而红，与代码无关 | 没跑 `npm ci`，node_modules 是历史遗留的「漂移态」 | `npm ci` 按 lock 重装（jsdom 26.1.0），6 个套件全部转绿 |

### 1.2 对照后确认已达标

| 指南条目 | 现状 |
|----------|------|
| 权限必须在后端校验 | `cloudfunctions/cos-sts`：双通道鉴权（`x-tcg-token` / `linkKey` 按 `approved_users.hash.json` 判 role）；STS policy 只放行 `vehicle_images/`、`vehicle_videos/` 等前缀、TTL 900 秒；删除/改名/改归属在云函数内要求 admin，非 admin 返回 403 `forbidden_admin_only`，客户端 STS 永不下发 `DeleteObject` |
| 高危操作需确认 + 可回滚 | 删除走「回收站 → 墓碑 → 硬删队列」三段，硬删前 `askUser` 确认；墓碑让删除对同步可见，避免旧数据复活 |
| 失败不能静默 | V10.33.2 起保存后回查 `pendingDeleteCount()`，未清零提示「云端删除暂未完成，N 项已排队自动重试」，不再谎报成功 |

### 1.3 已知未闭环（本轮不做，需排期）

| # | 问题 | 风险 | 建议 |
|---|------|------|------|
| N1 | 飞书 JSON 数据（车辆/用户/通知）写入仍主要依赖共享 `app_token` + 租户 token，服务端未按登录用户身份二次校验 | 拿到 token 即可越权写业务数据 | 在云函数侧按 `linkKey → role` 复核写操作，逐步把写入口收拢到云函数 |
| N2 | 生产依赖里存在历史 deprecated 包（`glob@10.5.0`、`whatwg-encoding@3.1.1` 等，均为间接依赖） | 供应链与安全告警 | 随下个依赖升级窗口统一处理，不在修复版本混入 |

---

## 二、三方打通：断点与修复

目标：任意一方变动，其余两方必须同步。

| 变动来源 | 修复前 | 修复后 |
|----------|--------|--------|
| 车型编辑页删媒体 | 已 OK（V10.33.2 修复：进回收站 + 墓碑 + 硬删队列） | 不变 |
| 资源库「彻底删除」 | 只写墓碑/清登记表，车型 payload 仍留引用 | 摘车型引用（含板块/标签对齐）+ 写墓碑 + 入硬删队列 + 同步调度 |
| 回收站「彻底删除」 | 同上 | 同上 |
| COS 页删对象 | 只删 COS，仓库/索引/车型都不动 | `detachVehicleRefs` 摘车型引用 + 补投硬删队列（CI 收敛仓库与索引） |
| CI 删除队列落地 | 只重建 `media_library`/mapping，车型镜像留死引用 | 先 `prune_vehicle_media_refs.js` 清镜像，再 `gen_vehicles_data` 反写 `vehicles_data.js`，最后重建索引 |

消费链（每 15 分钟，`.github/workflows/media-hard-delete.yml`，`concurrency: media-hard-delete`）：

```
media_delete_queue.json
  → 删 COS 对象 / 飞书云盘文件 / GitHub 照片与 Release 视频
  → prune_vehicle_media_refs.js（只处理删除成功的路径，失败项保留引用供重试）
  → gen_vehicles_data.js（镜像 → vehicles_data.js）
  → gen_media_library.js（重建资源库索引）
  → gen_media_mapping.js（重建车型↔媒体映射与 manifest）
```

---

## 三、验证结果

| 项 | 命令 | 结果 |
|----|------|------|
| 本轮专项 | `npm run test:v10333` | 31 passed / 0 failed（含行为级：共享路径从多车型摘除、sections/labels 下标对齐、幂等、视频不影响板块、prune 行为） |
| 媒体一致性巡检 | `npm run audit:media` | 100 车型 / 274 照片 / 49 视频；照片 存在 206 \| 引用失配 0 \| 仅存 COS 68 \| 真缺失 0 |
| 资源库索引 | `npm run check:media-library` | 索引与仓库一致 |
| 共享引用门禁 | `npm run test:v10263-shared-refs` | R2c 口径修正后全部通过 |
| 打包照片预算 | `npm run test:v10283-package-photo-budget` | 15 passed / 0 failed |
| 覆盖率触达 | `npm run test:ci-coverage` | 测试文件 110 / 已覆盖 109 / 未覆盖 0 / 声明排除 1 → PASS |
| 死代码 | `npm run test:deadcode` | 硬死代码 0 |
| 版本一致性 | `npm run test:version` | 10.33.3 / 103303 通过 |
| 全量回归 | `npm run test:all` | 109 / 110 通过 |

**唯一红项**：`test:video` — 车型「比亚迪海狮SEALION-7-4.5s-AWD」引用的 `vehicle_videos/比亚迪海狮SEALION-7-4.5s-AWD/tcgv_9f6cfea.mp4` 在本地、`media_library.json`（`status: missing`）、manifest 中均为缺失状态，Release 也无对应资产。这是**真实业务缺片**，需要现场补传，不能用占位文件绕过（否则等于制造新的「假成功」）。

---

## 四、后续执行标准（SOP）

1. **改动必须三处收口**：车型 payload / 资源库索引 / COS 对象，任一处变动都要检查另外两处；只改一处视为未完成。
2. **删除必须三段**：回收站 → 墓碑 → 硬删队列；硬删前确认，落地后回查 `pendingDeleteCount()`。
3. **数组下标并存的字段必须同步 splice**：`photoPaths` 与 `photoSections/photoLabels` 永远等长。
4. **门禁红灯必须先归因**：区分「环境问题」「口径问题」「真实数据缺口」，前两类修测试，第三类如实上报，禁止用占位数据让它变绿。
5. **提交前跑**：`npm run test:v10333 && npm run test:all && npm run test:deadcode && npm run test:ci-coverage && npm run test:version`。
6. **本地 node_modules 与 lock 保持一致**：拉代码后先 `npm ci`，避免 jsdom 版本漂移制造假红。
*（内容由AI生成，仅供参考）*
