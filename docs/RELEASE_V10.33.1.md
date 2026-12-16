# RELEASE V10.33.1（内容同 V10.33.0）

- 版本：10.33.1（versionCode 103301）
- 日期：2026-12-16
- 说明：V10.33.0 的 tag 因 rebase 指向旧提交对象被两端错配门禁判红，tag 受保护不可移动，改以 10.33.1 正式发布，功能零改动。
- 范围：车型媒体与云端强关联、问题反馈修复发版全自动、COS 页可增删改查、弹窗/进度可隐藏可关闭、品牌车系配置同步

## 一、六项需求与落点

| # | 需求 | 实现落点 | 关键行为 |
|---|------|----------|----------|
| 1 | 车型媒体增删改查与云端同步强关联 | `js/03-vehicles.js` `saveVehicle` / `flushOrphanMediaQueue`；`js/13-media-library.js` | 旧媒体快照取「合并视图 ∪ 基线」，编辑页删/换的媒体全部进墓碑+回收站+云端删除队列；模块未就绪进兜底队列，下次保存回放 |
| 2 | 反馈→AI 分析→通知→组长审批→修复→测试→发版 | `js/10-feedback.js`；`.github/workflows/ai-feedback.yml`、`ai-feedback-approval.yml`、`ai-fix-runner.yml`；`scripts/process_feedback*.js`、`ai_fix_apply.js`、`feedback_lib.js` | 全流程在云端；`test:all` 门禁不过不合并、不打 tag；发版结果回写反馈并在 App 弹窗展示 |
| 3 | COS 页可增删改查 | `js/16-cos-browser.js`；`js/14-cos-transport.js`；`cloudfunctions/cos-sts/cos-ops.js`；`sts-service/cos-ops.js` | 上传/改名/永久删除；写操作服务端 admin-only，客户端无 DeleteObject；成功后同步车型引用与台账并写墓碑 |
| 4 | 弹窗与进度条可隐藏、可关闭 | `js/00-progress.js`；`js/06-media.js` | 隐藏=后台继续+右下角胶囊；关闭=收起提示层，任务跑完仍落结果；弹窗支持 ×/ESC/点遮罩 |
| 5 | 品牌/车系配置可增减并同步云端 | `js/18-catalog.js`；`js/03-vehicles.js` `openCatalogManager` | 本地字典 + `updatedAt` + 墓碑，与云端字典合并，增量随同步上云 |
| 6 | 闭环验证 | `tests/test_v1033_loop.js`、`scripts/run_all_tests.js`、`test:deadcode`、`test:ci-coverage` | 132 项新增断言；全量 105 套件通过；死代码 0；CI 覆盖 100% |

## 二、验证结果

| 项 | 命令 | 结果 |
|----|------|------|
| 六需求闭环 | `npm run test:v1033-loop` | 132 passed / 0 failed |
| 全量回归 | `npm run test:all` | 105 通过 / 0 失败 |
| 死代码 | `npm run test:deadcode` | 781 定义 / 硬死代码 0 |
| CI 覆盖 | `npm run test:ci-coverage` | 105 文件全部可触达 |
| 版本一致性 | `node scripts/check_version_consistency.js` | version 10.33.0 / code 103300 一致 |

## 三、安全边界

- 客户端不下发 COS `DeleteObject` 权限；删除/改名只走服务端签名接口并校验 admin。
- 密钥不落地客户端、不入库、不在日志与回复中出现。
- 删除类操作先二次确认；危险操作弹窗标记 `data-lock=1` 时不允许误关。

## 四、发版

1. 推送 `main` 并打 tag `v10.33.0`。
2. tag 触发 `android-release` / `ios-release` 产出 APK/IPA 与 SHA256。
3. `sync-release-feishu` 同步产物与文档到飞书。
4. `version.json` 由流水线刷新，App 内检测到 10.33.0 可更新。
