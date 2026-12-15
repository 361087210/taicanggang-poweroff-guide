# V10.31.1 发布说明（进度弹窗全量覆盖）

发布日期：2026-12-15
上一版本：V10.31.0（数据同步与资源库体验重构）

## 一句话总结

V10.31.0 只把同步/备份/上传接进了统一进度弹窗，导出、车型保存、反馈提交、回收站仍是老式 toast。
本版把这些遗漏路径逐条补齐，并清掉"弹了进度却没有结局"的悬挂分支，需求 13.3 的
"所有数据更新和变动都要有进度条弹窗与成功失败弹窗通知"至此真正闭环。

## 1. 补齐的写操作（对应需求 13.3）

| 场景 | 文件与函数 | 进度阶段 | 结果反馈 |
| --- | --- | --- | --- |
| 批量导出 | `js/04-export.js` `exportData` | 准备数据 → 生成文件 → 保存/分享 | 成功弹「导出完成」+ 车型数量；失败弹真实原因 |
| 单车导出 | `js/04-export.js` `exportSingle` | 准备数据 → 生成文件 | 成功/失败均有结局 |
| 车型新增/编辑保存 | `js/03-vehicles.js` `saveVehicle` | 写入本地数据 → 调度云端同步 | 成功弹「保存成功」+ 车型名称；写盘异常弹「保存失败」+ 原因 |
| 车型删除 | `js/03-vehicles.js` `confirmDeleteVehicle` | 移除车型信息 → 刷新列表 | 成功明确"媒体文件保留，可在资源库清理" |
| 反馈提交 | `js/10-feedback.js` `submitFeedback` | 上传截图 → 本地入库 → 写入云端 | 截图上传有百分比；云端失败/未连接云端/未捕获异常三条路径都弹失败 |
| 回收站恢复 | `js/13-media-library.js` `restoreFromTrash` | 摘除墓碑 → 刷新资源库 | 成功/失败 |
| 本地彻底删除 | `js/13-media-library.js` `runHardDelete` | 写入删除队列 → 本地隐藏 → 云端清理 | 成功/失败，删除队列兜底保留 |
| 云端永久删除 | `js/13-media-library.js` `doPurge` | 删除云端对象 → 写入墓碑 → 刷新资源库 | 成功/失败，失败透出真实错误 |

## 2. 修掉的弹窗悬挂

- `!window.jspdf` 两处早退分支原来直接 `return`，进度弹窗打开后永不关闭；现在补 `fail('PDF 组件未加载…')`，
  用户至少知道"为什么没导出"。
- `submitFeedback` 接入进度后仍保留 `finally` 内的按钮复位，异常路径不会把提交按钮永久禁用。
- 车型保存的"调度自动同步 → showToast('保存成功')"顺序刻意保持不变，避免破坏既有断言与用户感知节奏。

## 3. 版本与工程

- 版本号统一到 10.31.1（versionCode 103101）：`version.json` / `config.xml` / `js/00-bootstrap.js` /
  `sw.js` CACHE_NAME / `demo.html` / `js/11-about.js`（版本历史 + APP_VERSION 兜底字面量）/ `package.json`。
- 新增 `tests/test_v10311_progress_coverage_full.js`（42 项）：
  A 导出 / B 车型 / C 反馈 / D 回收站 静态契约，E 组用 jsdom 真实运行 `TCGProgress`
  （`set(40)+inc(10)=50`、`stage` 字符串与对象两种形式、`fail` 后仍可 `open`），F 组版本一致性。
- 把上一版 `tests/test_v10310_sync_ux.js` 的 G 组从"写死 10.31.0"改为以 `version.json` 为唯一基准的
  联动校验（bootstrap / sw / 发布说明三者同版本），升版不再必然误红。
- 全量测试 100/100 通过；CI 覆盖率闭包 101 文件 / 覆盖 100 / 未覆盖 0。

## 4. 验证记录

| 项目 | 结果 |
| --- | --- |
| `node scripts/run_all_tests.js` | 通过 100 / 失败 0 / 总计 100 |
| 版本一致性门禁 | 通过（version=10.31.1, versionCode=103101） |
| CI 覆盖率可达性 | PASS（未覆盖 0） |
| 秘密扫描 | 通过（仓库内无密钥明文） |

## 5. 未在本机完成的事项

- Android 真机手指滑动验证：当前 `adb` 无可连接设备（`adb devices` 为空），源码层横滑修复已在 V10.31.0
  落地并通过 UI 审计，但"真机手指实体滑动"仍需一台连上的设备复测，命令见
  `docs/RELEASE_V10.31.0.md` 附录与 `scripts/build_android.sh`。

## 6. 升级建议

- 组长端（可写）与组员端（只读）同步升级到 10.31.1，避免旧版 service worker 缓存造成新弹窗不生效；
  首次打开如仍显示旧版本，下拉刷新或清一次应用缓存即可（`CACHE_NAME` 已 bump）。
