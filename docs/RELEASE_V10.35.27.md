# V10.35.27 发布说明

- 版本号：10.35.27
- versionCode：103527
- 发布日期：2026-12-21
- 类型：可读性补丁（承 V10.35.26）

## 背景：V10.35.26 在真机上暴露的新缺口

V10.35.26 把 10 种媒体状态的人话解释挂在 `title` 属性上，桌面浏览器悬停可见，
但 AVD `dsh_pixel` 真机（V10.35.26）复核发现：

1. WebView 长按状态标签不弹 `title`，现场**看不到任何解释**；
2. 图例点过「知道了」以后，即使用户当场想再核对「缺失 / 待入库 / 云端✓」口径，
   也没有任何入口能重新打开，只能重启 App。

需求 4「组长看不懂一个视频在云端、一个待入库」的解释能力，在手机端实际是失效的。

## 本轮改动

### 1. 点标签即出人话说明（`js/13-media-library.js`）

- 新增 `CLOUD_HINTS`：`cloud-present`、`cloud-absent` 两条云端口径；
- 新增 `tagHint(key)`：状态 key → 人话说明，未知 key 返回空串，不猜；
- 新增 `explainTag(key)`：以 5.2s 长时长 toast 展示说明，够现场读完；
- 行内「缺失 / 共享 / 未归类 / 孤儿 / 无主目录 / 改名失配 / 无素材 / 低清」等异常标签、
  「待入库」、以及「云端✓ / 云端✗」均绑定 `onclick`，并 `event.stopPropagation()`，
  避免点说明时误触发整行预览；
- `title` 保留，桌面端仍可悬停查看。

### 2. 图例随时可重看

- 「更多」展开区新增「状态说明」入口，调用新增的 `showLegend()`；
- `showLegend()` 只复位 `_legendDismissed` 与指纹，不改缺口统计，
  因此不会在下次刷新时被误判为"缺口变多"而重复打扰；
- 图例语义不变：仅在存在缺失 / 待入库 / 云端✗ 时出现，回收站模式不出现。

### 3. 导出面

`window.MediaLibrary` 新增 `explainTag`、`tagHint`、`showLegend`。

## 测试

- 新增 `tests/test_v103527_tag_explain.js`：44 项断言
  - 8 类异常标签 + 待入库 + 云端✓/✗ 的点击说明与 `stopPropagation`；
  - 正常行仍不挂异常标签；
  - `tagHint` 覆盖 10 种状态 + 2 种云端记号，未知/空 key 返回空串；
  - `explainTag` 的 toast 内容与时长；
  - `showLegend` 复位后图例回归、仍只有一个「知道了」；
  - 「更多」区入口存在且仅展开时出现；
  - 新 API 已导出。
- 已登记 `package.json` 的 `test:v103527-tag-explain` 与 `scripts/run_all_tests.js` 的 `TEST_SUITES`。

## 回滚

本版为纯前端展示层改动，无数据迁移、无表结构变更。
回滚到 V10.35.26 只需还原 `js/13-media-library.js` 与三个版本文件。
