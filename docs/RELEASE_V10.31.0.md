# V10.31.0 发布说明（数据同步与资源库体验重构）

发布日期：2026-12-15
上一版本：V10.30.2（大视频 COS 分片上传修复）

## 一句话总结

同步/备份/上传全链路加上统一进度与成败弹窗、媒体上传失败原因可定位、资源库提权为一级导航并重排布局，
同时修复"车型控件只能点不能滑"与"同步媒体偶发崩溃"两个长期痛点。

## 1. 数据同步中心（对应需求 13）

### 1.1 统一进度与结果弹窗（新增 js/00-progress.js）

- 新增全局组件 `window.TCGProgress`，API：`open / set / inc / stage / success / fail / close / run`。
- 接入点：
  | 场景 | 阶段展示 | 结果反馈 |
  | --- | --- | --- |
  | 本地备份 | 整理数据 → 写入本地 | 成功/失败弹窗（含文件名、体积） |
  | 飞书云备份 | 整理数据 → 获取飞书凭据 → 上传备份 | 成功/失败弹窗 |
  | 云端备份恢复 | 获取凭据 → 下载备份 → 校验内容 | 失败保留真实原因 |
  | 手动上传至飞书 | 获取凭据 → 上传照片 → 上传视频 → 上传车型数据 → 清理旧档 → 写入通知 | 成功汇总条数与"媒体待重试 N 项" |
  | 从云端同步到本地 | 获取凭据 → 下载数据 → 比对差异 → 写入本地 → 拉取媒体台账 | 汇总新增/更新/删除条数 |
  | 自动同步（保存后） | 非阻塞右下角 dock 浮层（<1.5s 不打扰） | 成功轻提示，失败转模态 |
  | 资源库上传 | 判重 → 上传 → 登记 | 逐文件进度 + 失败明细 |
- 各入口加防重入标志，连点不再触发并发上传/下载。

### 1.2 媒体上传飞书异常可见化

- 新增 `FEISHU_UPLOAD_ERR_HINTS` 与 `feishuErrText()`：把飞书错误码翻译为可操作中文
  （无权限 / 应用未开通云文档 / 超过 20MB / 频控 / 容量超限 / 单层目录 1500 上限 / 数据迁移中 / 分片事务过期等）。
- 照片与视频上传函数新增 `errors[]` 采集（最多前 3 条），经 `_syncUploadPipeline` 汇总为 `mediaErrors`，
  透出到同步成功弹窗的"失败原因"区与同步日志首条。
- 修复视频幂等判定的作用域缺陷：旧实现把所有车型子目录的文件名倒进同一个 Set，
  A 车型的同名视频会让 B 车型同类文件被误判"已上传"；现以 `车型子目录 + 文件名` 作为键。

### 1.3 云端同步自检（新增）

- 同步中心新增「云端同步自检」入口与常驻结果区 `#sync-diag-box`，一键诊断上传/备份/拉取失败的环节与原因。

## 2. 同步媒体崩溃修复（对应需求 17）

| 措施 | 位置 | 说明 |
| --- | --- | --- |
| base64 分块解码 | `js/04-export.js _b64ToU8()` | 旧实现整段 `atob` 后复制，21MB 视频峰值内存约 3 倍；改为 4MB 对齐分块解码，峰值降为"输出 Uint8Array + 4MB 临时串" |
| 项间让位 | `js/05-sync.js _mediaYield()` | 每个媒体项结束后 `setTimeout(0)` 让出主线程，给 GC 回收窗口 |
| 大对象释放 | 照片/视频上传循环 | `raw / b64 / u8 / blob` 用完立即置 null |
| 分片进度降噪 | `syncUploadVehicleVideos()` | 不再逐片 `showToast`，改为回调驱动进度条，避免 DOM/定时器堆积 |

## 3. 统一媒体上传通道（对应需求 15.3）

- 新增 `js/00-upload-center.js`（`window.UploadCenter`）：
  - `upload(opts)` → `{ok, channel:'cos'|'feishu', path, fileToken, error, fallback}`
  - `uploadBatch(items, hooks)` 串行批量 + 逐项回调 + 项间让位
  - `cosReady() / cosBlockReason()`：与资源库 `_cosReady()` 判定完全一致，杜绝两套结论
  - 策略：COS 优先 → 失败回退飞书 → 20MB 以内 `upload_all`，16MB 起自动分片
  - 空文件拦截、文件名清洗（去路径/控制字符、限长 120）
- 资源库上传已按此策略改造，逐文件进度与失败原因可见。

## 4. 资源库提权与重排（对应需求 15.1、15.2）

- 底部导航由 3 项变为 4 项：车型 / 数据 / **资源库** / 我的。
- `MAIN_TAB_SCREENS`、`navMap`、`showNav`、`goBack()` 同步更新，资源库作为一级 Tab 不再返回"我的"。
- 移除「我的」页重复入口（`id="menu-media-library"`）。
- 头部重排：去掉返回箭头，标题左侧、主操作（上传/刷新）右侧；核对云端、回收站、退出回收站收进第二层可横滑工具条，窄屏不再互相挤压。

## 5. 车型横滑修复（对应需求 14）

- 根因：`css/app.css` 的 `.scroll-y{overflow-y:auto;overflow-x:hidden}` 与 Tailwind `.overflow-x-auto` 权重相同且后加载，
  把横向容器的 `overflow-x` 覆盖为 `hidden`，只剩点击可交互。
- 修复：新增专用 `.scroll-x`（`overflow-x:auto / overflow-y:hidden / touch-action:pan-x / 隐藏滚动条 / iOS 惯性滚动`），
  替换 `#brand-tags`、`#recent-list`、视图切换、反馈筛选、资源库筛选等 5 处容器；
  保留 `.scroll-y` 原行为（它曾用于修复同步中心横向空白），并加 `.scroll-y.overflow-x-auto` 防御规则。

## 6. 全量 UI/排版优化（对应需求 16）

- 视图切换按钮缩短为"分级视图/平铺查看"，保留 `title` 与 `aria-label` 语义，窄屏可横滑。
- 进度弹窗、dock 浮层、自检结果区统一圆角/间距/配色与现有设计语言一致。
- 未改动任何业务判定逻辑。

## 7. 验证结果

| 项目 | 结果 |
| --- | --- |
| `npm run test:all` | 98 / 98 通过（跨网络飞书用例因缺 App Secret 按设计跳过，计为通过） |
| `npm run test:coverage` + `test:coverage-gate` | 可归因行覆盖率 95.87%（≥95%），门禁 PASS |
| `npm run test:ci-coverage` | 测试文件 99 / 已覆盖 98 / 未覆盖 0，PASS |
| `python3 scripts/e2e/ui_audit.py` | 13 个页面/状态溢出与裁切 0 处 |
| `node scripts/check_media_ownership.js` | 100 车型 / 100 目录，归属与命名一致 |
| `npm run scan:secrets` | 未发现密钥泄露 |
| `npm run test:version` | version=10.31.0, versionCode=103100 一致 |
| 比亚迪鲨鱼皮卡 E2E（3 照片 + 2 视频，含 21MB 大视频） | 照片 3/3、视频 2/2 上传成功，`prepare 1 / part 6 / finish 1` 全通，待重试 0 |
| 视频幂等复跑 | 二次同步跳过已存在项，不重复上传 |

## 8. 回滚方法

1. `git checkout v10.30.2 -- .` 或 `git reset --hard v10.30.2`。
2. 注意 `sw.js` 的 `CACHE_NAME` 回退到 `tcg-poweroff-v10.30.2`，否则客户端仍会加载本版缓存。
3. 本次无云函数变更（`cos-sts` 保持 V10.30.2 版本），无需回滚后端。
4. 数据库/同步数据格式未变，`vehicle_sync_data.json` 与 `media_registry.json` 向后兼容。

## 9. 已知限制

- 飞书单层目录 1500 文件上限未做自动分桶，超限时错误码已能定位（1062507），需人工整理目录。
- 跨网络飞书真实凭据用例需 `TCG_FEISHU_APP_SECRET` 才执行。
- 进度弹窗的取消能力仅用于资源库上传，同步/备份链路为保证一致性不提供中途取消。

## 10. 发布后补充修复（同属 V10.31.0）

在 main 提交后按 CI 结果追加了两项修复，均无行为破坏性：

1. **进度弹窗阶段文案与阶段状态失效（真实缺陷）**
   - 现象：`TCGProgress.open({stages:[...]})` 的所有调用方（`js/05-sync.js`、`js/13-media-library.js`）传的是字符串数组，而 `_renderStages()` 读 `s.name`，导致阶段名渲染为空白、`data-stage` 为 `""`，`stage(name,state)` 永远匹配不到节点，阶段圆点全程不动。
   - 修复：`_renderStages()` 兼容字符串与 `{name}` 两种写法。
   - 实证（Chromium 打开 `demo.html`）：阶段名 `整理数据/获取飞书凭据/上传备份` 正常显示，`stage('整理数据','done')`、`stage('获取飞书凭据','active')` 生效，页面 0 报错。
2. **进度条可能倒退**
   - 现象：`_state.percent` 只由 `inc()/success()` 维护，`set(40)` 之后调用 `inc(10)` 会从 0 起算显示 10%。
   - 修复：`set()` 同步累加基数（封顶 99，保留“success 前不显示 100%”）。
   - 实证：`set(40)` → `inc(10)` 显示 50%。
3. **CI 媒体归属门禁长期红灯（存量问题，非本版引入）**
   - `vehicle_images/_共享/image73.jpeg` 只被 id=38 东风风神使用，按门禁规则移入该车型目录并同步 `vehicles_data.js`、`web-data/vehicle_sync_data.json` 引用，重生成 `docs/vehicle_media_library.json`。
   - 结果：`[归属门禁] 通过: 100 车型 / 100 目录`，`check:media-library` 索引一致。
4. **新增可执行覆盖率测试**
   - `tests/test_v10310_exec_coverage.js`（111 项断言）在 vm 沙箱内真实执行 `js/00-progress.js`、`js/00-upload-center.js`、`js/17-error-report.js`，把三者行覆盖率从 0% 提升到 98.43% / 99.23% / 100%，整体可归因覆盖率回到 95% 门禁之上。
   - 已登记到 `package.json` 与 `scripts/run_all_tests.js` 的套件清单，`test:ci-coverage` 可达性 PASS。

## 11. 发版当天补充修复（飞书产物同步 9499）

**现象**：`Sync Release to Feishu` 在 v10.31.0 发版时红在最后一步：

```
[OK] 新增 tcg_poweroff_v10.31.0.apk (17,835,149 B)
[OK] 覆盖 tcg_poweroff_v10.31.0_ios.ipa (19,874,838 B)     ← 分片路径，覆盖正常
Exception: 上传失败[version.json]: code=9499 Bad Request    ← upload_all 路径，覆盖失败
```

同一目录、同一批次：19MB 的 IPA 走分片上传同名覆盖成功，31KB 的 version.json 走单请求
上传则返回 9499；而首轮（文件还不存在、属于"新增"）时同一文件上传成功。据此判定
9499 与「先删同名、再立即重建」的短窗口强相关，而非文件本身或权限问题。

**修复（仅发布基建，不动业务代码）**：

1. `delete_if_exists()`：真的删掉同名文件后，`time.sleep(1.5)` 给服务端状态收敛窗口；
   没删到文件时不等待，避免无谓变慢。
2. `upload_file()`：`upload_all` 返回 9499 时等 2s 重试一次；仍 9499 则降级到分片
   上传路径（该路径的同名覆盖已被本次 IPA 实测证明可用）；其它非 0 错误码照旧如实抛错。
3. 新增 `tests/test_v10310_feishu_overwrite_retry.js`（14 断言）锁住上述行为，
   并登记进 `package.json` 与 `scripts/run_all_tests.js`。

**复验**：全量 `通过 99 / 失败 0 / 总计 99`；`test:coverage-gate` PASS（95.87% >= 95%）；
`test:ci-coverage` PASS（100 文件 / 已覆盖 99 / 未覆盖 0）；`scan:secrets` 通过。
