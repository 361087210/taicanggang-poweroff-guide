# V10.35.22 发布说明 — 反馈诊断证据层集中化

> 基线：V10.35.21（媒体口径统一收口）
> 本版只动"问题反馈 → AI 定位"这一段：让证据层一次说清、口径与媒体库真实字段对齐，不新增业务入口。

## 一、现场问题

| 编号 | 现象 | 组长原话 |
| --- | --- | --- |
| P6 | 问题反馈里的 AI 分析"不够集中、不够成熟"：要模型自己从一长串日志里猜结论 | “问题反馈 AI 智能化集中度和成熟度提升” |
| P6-a | 反馈页"查看诊断详情"点了没反应 | 内联 `onclick="toggleFeedbackDiag()"`，函数未挂到 `window` |
| P6-b | 诊断里的"媒体台账"整行消失，墓碑永远是 0 | `registryRows()` 返回 `{path:row}` 对象，旧代码按数组用 `.length/.forEach` |

## 二、根因

1. **台账形态错配**：`MediaLibrary.registryRows()` 返回的是扁平对象 `{ "media-library/xxx.jpg": {…} }`，旧诊断代码把它当数组，`rows.length === undefined` → 整块被跳过，证据层少一整段。
2. **墓碑字段错配**：登记表墓碑由 `_regMarkDeleted()` / `_regPurge()` 写成 `deletedAt` / `purgedAt`，旧诊断只认 `deleted` / `purged` → 墓碑恒 0，已删媒体还被算进"有效行"，状态分布跟着虚高。
3. **结论分散**：旧文本是"环境信息表 + 最近日志"，结论靠模型自己归纳；组长看到的是一堆底稿，不是一个判断。
4. **展开失效**：`toggleFeedbackDiag` 定义在 IIFE 内，未挂 `window`，HTML 内联 onclick 调不到。

## 三、本版改动（`js/10-feedback.js`）

### 1. 台账解析兼容两种形态

```js
const regRows = Array.isArray(rowsRaw) ? rowsRaw
  : (rowsRaw && typeof rowsRaw === 'object'
      ? Object.keys(rowsRaw).map(k => rowsRaw[k]).filter(Boolean)
      : []);
```

### 2. 墓碑口径与媒体库 `_regDead()` 对齐

```js
if (r.deletedAt || r.purgedAt || r.deleted || r.purged) { tomb++; return; }
```

- 有效行 = `regRows.length - tomb`，状态分布只统计有效行；
- 0 行不再是"空白"，而是一条证据：`未加载(0 行, 本地台账为空)`。

### 3. 诊断结论前置到首行

`诊断结论:` 作为第一行输出，按证据生成句子：

| 证据 | 结论句 |
| --- | --- |
| 队列有 error | `删除队列有 N 项清理失败(COS 侧未确认删除, 相关媒体可能在云端残留)` |
| 队列有普通 pending | `删除队列有 N 项排队中(正常后台回收, 非故障)` |
| 台账 0 行 | `本地媒体台账未加载(0 行, 归属只能按车辆引用推断)` |
| 回收站有项 | `回收站有 N 项(媒体 x / 车型 y)` |
| 全部干净 | `环境各项无异常, 更像功能/交互类问题, 请看下面的页面与最近错误` |

### 4. 队列"最老项"时间口径统一

`it.processedAt || it.at`，与 `_diagDeleteQueueVerdict()` 同源；旧代码只认 `at`，重试过的项会被判成 0 误当最老。

### 5. 展开可用

```js
window.toggleFeedbackDiag = toggleFeedbackDiag;
```

## 四、验证

### 1. 单测

| 套件 | 断言 | 结果 |
| --- | --- | --- |
| `tests/test_v103522_feedback_diag.js` | 41 项（D0–D8 + D1b 墓碑字段） | 41/0 |
| `tests/test_v103522_feedback_coverage.js` | 68 项（C0–C11 行为覆盖） | 68/0 |
| `npm run test:all` | 132 套件 | 132/0 |
| `npm run test:coverage-gate` | 单文件下限 | PASS（`js/10-feedback.js` 55.91% ≥ 55%） |

### 2. 模拟器现场（`emulator-5554`，V10.35.22 APK）

| 场景 | 期望 | 实测 |
| --- | --- | --- |
| 空台账（现场真实态） | 首行结论 = 台账未加载；台账行如实写"0 行" | 通过 |
| 注入 4 行台账（含 `deletedAt` 墓碑） | `有效 3 行 (ok=1, pending=1, cloud=1) \| 墓碑 1` | 通过 |
| 队列 13 条全 `done` | 结论不把"已完成"当失败，判定 `pending:0/errored:0` | 通过 |
| `toggleFeedbackDiag` | `typeof === 'function'`（window 可见） | 通过 |
| 恢复 | 台账/脏标记清空，队列 13 条 `pending=0`，车辆 104 | 通过 |

## 五、直链表孤儿键清理（收口补充）

远端 `52a9825a chore: 同步新视频直链映射` 把已删除测试车型的历史映射一并带入 `js/00-bootstrap.js`，`test:video` S1d 检出：

```
S1d 映射表无未被任何车型引用的孤儿键 || 测试同步A-1218_v2_e80d0c33.mp4, 测试同步A-1218_v1_b20cf165.mp4
```

处置：删除这两条无任何车型引用的映射（`车主引用数 = 0`，`vehicles_data.js` 中 `A-1218` 命中 0 次），`test:video` 由 57/1 恢复 58/0，`test:all` 132/0。

遗留：`vehicles_data.js` 仍有 4 台 `测试同步*` 车型（T1-1219 / T1B-1220 / T1C-1220 / T2-1220，其中 3 台带视频），属生产数据里的历史测试残留，需业务确认后清理，已登记 `docs/codebase/CONCERNS.md` Top Risks。

## 六、风险与未覆盖

- 服务端 `scripts/process_feedback.js` 五层报告仍依赖组长审批流转，本版未改其状态机，只补前端证据层。
- 飞书副本 403 容错已在 V10.35.20 处理，本版无改动。
- `js/12-bitable.js` 行覆盖 50.32%，仍是 JSDOM 段已知缺口（非阻断）。
