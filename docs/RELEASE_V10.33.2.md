# RELEASE V10.33.2

- 版本：10.33.2（versionCode 103302）
- 日期：2026-12-17
- 范围：车型删媒体「假成功」根治、资源库/COS 组长专属并补缩略图预览、问题反馈板块两级细化

## 一、现场三问题与落点

| # | 现场问题 | 根因 | 实现落点 | 关键行为 |
|---|----------|------|----------|----------|
| 1 | 组长删除「比亚迪海狮皮卡」媒体后，弹窗进度与云端同步都显示成功，重开车型媒体仍在 | `_ownersOf()` 把「登记表里本车残留的 vehicleId」也算成 owner，独享媒体被判为共享媒体 → 跳过回收站/墓碑/硬删；`mediaPathsFor()` 又把登记表路径合并回车型视图，于是复活 | `js/13-media-library.js` `_ownersOf(path,{baselineOnly})`、`onVehicleMediaRemoved`、`pendingDeleteCount`；`js/03-vehicles.js` `saveVehicle` | 共享判定只看**其他车型基线引用**；独享媒体必进「回收站 + 墓碑 + 云端硬删队列」；推送后回查滞留数，未清零提示「云端删除暂未完成，N 项已排队自动重试」，不再谎报纯成功 |
| 2 | 资源库、COS 页不对组员开放；两页要有媒体缩略图预览 | 底栏 tab 对全角色可见；COS 视频行只有灰图标 | `js/01-state.js` `LEADER_ONLY_SCREENS` + `showScreen` 守卫；`js/02-auth.js` `applyLeaderOnlyNavGuard`；`js/13-media-library.js` `open`；`js/16-cos-browser.js` `rowHtml`/`hydrateVideoThumbs`；`css/app.css` `.cos-thumb` | 组员底栏不见这两个 tab，直连/open()/详情跳转/返回栈/深链全部弹回车型页；资源库行保持大缩略图整行点开预览；COS 图片直出、视频抓首帧并带播放角标（仅进视口才抓，省流量） |
| 3 | 问题反馈「问题板块」选项分类太粗 | 原 15 项扁平列表，缺资源库/媒体删除/云端删除/权限等现场高频场景 | `js/10-feedback.js` `CATEGORY_GROUPS`、`feedbackCategoryLeaves()`、`catOptions`、提交降级重提 | 改为「板块 / 细分项」两级：6 板块 36 细分项；落库值形如「媒体与资源库 / 媒体删除与回收站」，云端既可聚合也可细分；弹层可滚动；云端不认新值时降级为「其他问题」并把原板块写进描述，反馈不丢 |

## 二、验证结果

| 项 | 命令 | 结果 |
|----|------|------|
| 本次三需求 | `npm run test:v10332` | 31 passed / 0 failed（含行为级：共享媒体只解引用、独享媒体必入队入回收站） |
| 车型删除链路 | `npm run test:v10284-media-hard-delete` | 51 passed / 0 failed |
| 资源库 | `npm run test:v10257-media-library`、`test:v10266-media-independence` | 87 / 23 passed，0 failed |
| COS 契约与同步 | `npm run test:cos-contract`、`test:v10320-cos-and-sync` | 78 / 49 passed，0 failed |
| 反馈板块 | `npm run test:feedback-status-enum`、`test:feedback-version-field` | 61 / 8 passed，0 failed |
| 登录守卫 | `npm run test:nav-guard` | 14 passed / 0 failed |
| 全量回归 | `npm run test:all` | 见本节末行 |
| CI 覆盖 | `npm run test:ci-coverage` | 106 文件全部可触达，PASS |
| 版本一致性 | `npm run test:version` | version 10.33.2 / code 103302 一致 |

- 全量门禁：`npm run test:all` 106 套件，本版修完 nav-guard 与 v1038 的片段执行兼容后复跑。

## 三、安全边界

- 组员既看不到入口，也进不了页面：`showScreen` 为收口点，`open()` 为第二道闸，避免"只有一个入口判断"被旁路。
- 删除仍走「移入回收站 → 写墓碑 → 云端硬删队列（15 分钟内）」，不做同步物理删除；共享媒体只解除引用，不删他人文件。
- 删除队列推送失败不再吞异常：滞留项明确提示并自动重试，可回溯。
- 反馈降级重提只在云端拒绝新板块值时触发，且原板块原文并入描述，不篡改用户表述。

## 四、发版

1. 推送 `main` 并打 tag `v10.33.2`。
2. tag 触发 `android-release` / `ios-release` 产出 APK/IPA 与 SHA256。
3. `sync-release-feishu` 同步产物与本文档到飞书。
4. `version.json` 由流水线刷新，App 内检测到 10.33.2 可更新。

## 五、遗留与后续

- 真机（Android WebView）未实机验证：`adb` 无连接设备，CSP / `file://` 上传链路仍以 Playwright 模拟为准，建议组长在真机复验「海狮皮卡删媒体 → 重开不再出现」。
- 反馈板块若后续在飞书侧同步扩展单选选项，可移除降级重提分支，改为严格映射。
