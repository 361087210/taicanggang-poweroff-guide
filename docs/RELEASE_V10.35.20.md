---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: f648e86f5ed916b055a1d1b5623eab41_dd6be46bfc3711f1912d5254009b0b6d
    ReservedCode1: Fl4HAYa7JA82uIbgIP+An1AURwDENHHFvOB7vXmsdqxqq8ryRICPjKi2tMcd0LLvHvfjUMNGr9fdvR1SBLjRZDQ0GBAJ1LVcdbUYMeXiM79nvLi0essFuUPJg5UDhHGUNklZ/0iZHzFoz70jeFM+1FEBG1l1v8QtIonkxR7Lgbj+IzQ/aA6JiAU/U4=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: f648e86f5ed916b055a1d1b5623eab41_dd6be46bfc3711f1912d5254009b0b6d
    ReservedCode2: Fl4HAYa7JA82uIbgIP+An1AURwDENHHFvOB7vXmsdqxqq8ryRICPjKi2tMcd0LLvHvfjUMNGr9fdvR1SBLjRZDQ0GBAJ1LVcdbUYMeXiM79nvLi0essFuUPJg5UDhHGUNklZ/0iZHzFoz70jeFM+1FEBG1l1v8QtIonkxR7Lgbj+IzQ/aA6JiAU/U4=
---

# V10.35.20 现场七项问题修复：同步自检口径 / 我的页回收站 / COS 改归属 / 视频身份归一 / 三处联动 / 反馈 AI 结构化

- 版本: `10.35.20` / versionCode `103520`
- 基线: V10.35.19

## 为什么要发 V10.35.20

组长现场提出七个问题，其中三个是“看起来像故障、实际是口径或展示错误”，两个是操作失败，一个是能力不足，最后一项是交付纪律：

1. **数据同步中心“云端同步自检 异常失败：云端待清理删除队列 · 有 1 项排队”**
   自检把 `pending > 0` 直接判成异常。但删除队列的正常工作方式就是“入队 → 客户端直删 COS → 后台每 15 分钟清飞书/GitHub 副本”，排队 1 项属正常中间态；而云端 `media-hard-delete.yml` 的最近一次运行确实失败（COS 删除成功后被飞书 `DELETE /drive/v1/files` 的 403 打断，整条判 error），于是队列里那一项永远清不掉，自检也就永远红。
2. **「我的」页没有回收站入口**
   回收站能力早已存在（车型回收站 + 媒体回收站），但入口只藏在资源库“更多操作”里，现场要从“我的”页直接进。
3. **COS 选中媒体后改归属车型失败**
   COS 面板下拉用 `State.vehicles / window.state.vehicles / VEHICLES`，台账写入却用词法 `VEHICLES`；只要不是同一个数组实例，就会出现“选得到、查不到” → `vehicle_not_found`。另外旧实现摘引用只过滤 `photoPaths/videoPaths`，不同步 `photoSections/photoLabels`，改归属后照片分区会错位。
4. **车辆详情进入资源库看视频显示 2 个（一个云端、一个待入库）**
   同一条视频在索引里有三种 path 形态（`media-library/baseline/tcgv_x.mp4`、`vehicle_videos/车型/tcgv_x.mp4`、裸名 `tcgv_x.mp4`）。资源库按完整 path 去重 → 同片出两行；`liveAssetsOf()` 对车型引用固定给 `status:'new'`，于是其中一行永远“待入库”。
5. **车辆详情 / 资源库 / COS 三处增删改查不互通**
   各自改完只刷新自己，另一边要等重新进页面才更新。
6. **问题反馈的 AI 不够集中、不够成熟**
   AI 只拿到“板块 + 描述 + 平台 + 版本”，输出一段泛化摘要；没有现场状态，也不敢给结论。
7. **所有优化必须多轮多维度模拟测试满意后再提交**

## 变更内容

### 需求 1 同步自检三态（`js/05-sync.js`）

- 新增 `DIAG_DELETE_QUEUE_GRACE_MS`（30 分钟 = 2 个消费周期）与纯函数 `_diagDeleteQueueVerdict(items, now)`：
  - 无 pending → 正常；
  - 有 `status === 'error'` → 异常（并给出失败原因）；
  - pending 滞留 ≥ 30 分钟 → 异常（列最老项与等待分钟数）；
  - 其余 pending → 正常，文案说明「COS 已直删，飞书/GitHub 副本由后台每 15 分钟清理」。
- 时间字段兼容数字时间戳、数字字符串与 ISO 字符串（`_tsOf`），修掉旧实现 `Number(ISO)` = NaN 导致滞留永远判 0 分钟的 bug。

### 需求 1 云端消费脚本容错（`scripts/process_media_delete_queue.py`）

- 飞书副本删除失败（403/权限/网络）不再冒泡否决整条：COS 主源已确认删除后，仅登记 `notes` 与 `_feishuResidual`，日志 `[warn] 飞书副本清理失败(不阻断删除, 不入重试)`。
- COS 主源删除失败仍为致命（保持“主源未删不得标 done”的强不变式）。

### 需求 2 「我的」页回收站（`demo.html`、`js/13-media-library.js`、`js/02-auth.js`）

- 「我的」页“缓存管理”后新增“回收站”入口，带数量角标（`.red-dot.show`）与说明位。
- 新增 `openTrash()`（幂等进入，不 toggle）、`exitTrash()`（来自「我的」页则回「我的」页，否则回资源库）、`closeTrash()`、`myTrashCount()`、`refreshBadges()`、`openRecycleBin()`。
- 回收站视图有独立返回按钮与标题；`open()` 会清掉回收站态，避免从底部 Tab 进入时卡在回收站。
- `updateMyInfo()` 打开“我的”页时刷新角标。

### 需求 3 COS 改归属（`js/13-media-library.js`、`js/16-cos-browser.js`）

- `MediaLibrary.vehiclesList()` 导出，COS 下拉与台账共用同一数据源。
- `onCosObjectReassigned()`：id 精确匹配 → `display/plate` 兜底；找不到时返回带候选数量的 `detail`；摘引用改用 `detachVehicleRefs()`（含 `photoSections/photoLabels` 下标对齐）；目标车型挂载前去重。
- 失败 toast 展示 `detail` 而非裸 `error`。

### 需求 4 视频资产身份归一（`js/13-media-library.js`）

- 新增 `_assetIdentity()` / `_pathRank()` / `_foldAlias()`：哈希命名视频（`tcgv_<hex>.<ext>`）按文件名归一，中文命名视频与照片按完整路径（避免不同车的同名视频被误合）。
- `liveAssetsOf / mergeAssets / registryAssets / allAssets / _applyKnownCloudState` 全部改为按资产身份索引；同身份保留优先级更高的 path（`media-library/baseline/` > `vehicle_videos/` > 裸名），其余进 `aliases`。
- 展示/统计/去重归一只影响“看得到什么”，真实删除与迁移仍落 `_cosKeyFor()` 的真实 key。
- `_libAssetPath()` 让历史裸名视频也参与云端状态归一（删除白名单仍只认 `_isLibraryPath`）。
- 效果：同一条视频在详情-资源库只出现一行，且不会一边“云端”一边“待入库”。

### 需求 5 三处统一联动（`js/13-media-library.js`）

- 新增 `notifyMediaChange(reason)`：台账/墓碑写完统一广播，按当前可见屏幕刷新资源库、车辆详情、COS 列表，并刷新回收站角标；写 `window.TCG_LAST_MEDIA_CHANGE = { at, reason }` 供测试观察。
- 接入点：`_cosPersistChanged()`、`onCosObjectDeleted/Renamed/Reassigned`、`restoreFromTrash()`。

### 需求 6 反馈 AI（`js/10-feedback.js`、`scripts/process_feedback.js`、`demo.html`）

- 前端新增 `collectFeedbackDiagnostics()`：当前页面、版本/平台/角色、车辆台数、媒体台账状态分布、删除队列 pending/error/最老项、回收站数量、COS 通道、最近媒体变更、最近 30 分钟错误尾部；提交时写入 `feedback.diagnostics` 并拼进飞书问题描述的 `[诊断上下文]` 块（离线补提沿用提交当时现场）。
- 表单新增“现场诊断(自动附带)”可展开块，提交前可见。
- 服务端 `generateAnalysisPlan()` 改为结构化五层输出：`classification / evidence / rootCause / solution / verification / risks / confidence / needInfo`，`AI定位报告` 字段写“现场证据 → 根因 → 方案 → 验证 → 风险”证据链；无诊断时置信度封顶为“中”，规则兜底也会引用现场证据。
- 脚本改为可 `require` 的纯函数模块，`main()` 仍由 `require.main === module` 触发，CI 行为不变。

### 需求 7 测试

- 新增 `tests/test_v103520_seven_fixes.js`（85 项），覆盖七项需求的可观察行为与门禁；已登记进 `scripts/run_all_tests.js` 与 `package.json`。

## 验证

- `node --check`：`js/05-sync.js`、`js/10-feedback.js`、`js/13-media-library.js`、`js/16-cos-browser.js`、`js/02-auth.js`、`scripts/process_feedback.js` 全部通过
- `python3 -m py_compile scripts/process_media_delete_queue.py`：通过
- `node tests/test_v103520_seven_fixes.js`：85 通过 / 0 失败
- `npm run -s test:process-feedback`：75 通过 / 0 失败
- `npm run -s test:version`：`10.35.20` / `103520` 多源对齐
- `npm run -s test:v10284-media-hard-delete`：52 通过 / 0 失败
- `npm run -s test:all`：全量通过（详见 CI）

## 已知边界

- 中文命名且跨目录同名的视频不会自动合并（按设计保守处理，避免把两台车的不同片子合成一条）。
- 云端飞书副本 403 的根因（应用权限/文件归属）不在本版范围，本版只保证“不卡住队列”，残余会记在队列项的 `notes` 里。
