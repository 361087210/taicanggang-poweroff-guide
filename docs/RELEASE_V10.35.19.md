---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: f648e86f5ed916b055a1d1b5623eab41_dd6be46bfc3711f1912d5254009b0b6d
    ReservedCode1: Fl4HAYa7JA82uIbgIP+An1AURwDENHHFvOB7vXmsdqxqq8rypRICPjKi2tMcd0LLvHvfjUMNGr9fdvR1SBLjRZDQ0GBAJ1LVcdbUYMeXiM79nvLi0essFuUPJg5UDhHGUNklZ/0iZHzFoz70jeFM+1FEBG1l1v8QtIonkxR7Lgbj+IzQ/aA6JiAU/U4=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: f648e86f5ed916b055a1d1b5623eab41_dd6be46bfc3711f1912d5254009b0b6d
    ReservedCode2: Fl4HAYa7JA82uIbgIP+An1AURwDENHHFvOB7vXmsdqxqq8rypRICPjKi2tMcd0LLvHvfjUMNGr9fdvR1SBLjRZDQ0GBAJ1LVcdbUYMeXiM79nvLi0essFuUPJg5UDhHGUNklZ/0iZHzFoz70jeFM+1FEBG1l1v8QtIonkxR7Lgbj+IzQ/aA6JiAU/U4=
---

# V10.35.19 注释口径去版本号绑定 + 镜像同步源副本故障登记

- 版本: `10.35.19` / versionCode `103519`
- 基线: V10.35.18（纯文档/注释口径，无功能变更）

## 为什么要发 V10.35.19

V10.35.18 落地后有两处口径问题需要收口：

1. **注释里的版本号会与实际发布号漂移**
   `js/00-config.js`、`js/09-web-sync.js`、`scripts/check_coverage_threshold.js` 里用「Vx.y.z 修正」标注了改动引入版本。
   一旦同一处逻辑在后续版本再被补充，注释版本号就会与代码事实不符 —— 这正是本次「注释-实现不一致」风险的同类形态。
   改为不带版本号的定性标签（`注释-实现对齐修正`、`通道可用性前置于字段校验`），版本归属由 git 历史与 `version.json` 承担。

2. **镜像同步既有故障需要进入风险台账**
   issue #85 显示 `Sync Web Data Mirror` 自 2026-12-19T14:27 起连续 5 次失败：
   飞书「同步数据」目录存在同名陈旧 `vehicle_sync_data.json`，本次取到 100 车 / v10.35.17，
   而已有产物为 104 车 / v10.34.1，被拒写保护（`新镜像 100 车 < 已有产物 104 车`）拦下。
   该故障不阻断 App 与网页运行（镜像靠 `meta.syncedAt` 激活，不激活即走原生链路），
   但两端数据自 v10.34.1 起停更，必须在 `CONCERNS.md` 有据可查。

## 变更内容

- `js/00-config.js`、`js/09-web-sync.js`、`scripts/check_coverage_threshold.js`：注释版本标签去版本号绑定。
- `docs/codebase/CONCERNS.md`：
  - Top Risks 新增 `med` 项「镜像同步连续失败：飞书同步目录存在同名陈旧 `vehicle_sync_data.json`」，含证据链、影响面与两套处置路径（清理重复副本后重跑 / 确认下架后 `--force`）。
- `docs/codebase/TESTING.md`：覆盖率基线版本号校正为 V10.35.18。

## 验证

- `node --check js/00-config.js`、`node --check js/09-web-sync.js`、`node --check js/11-about.js`：通过
- `node tests/test_v103518_web_mirror_behavior.js`：125 通过 / 0 失败
- `node scripts/run_all_tests.js`：128 通过 / 0 失败
- `npm run -s test:coverage-gate`：vm 段 95.91%，JSDOM 段 71.80%，单文件下限全达标 → PASS
- `npm run -s test:version`：`10.35.19` / `103519` 七源对齐

## 待办（需人决策，非本版范围）

- 飞书「同步数据」目录同名 `vehicle_sync_data.json` 需组长确认：清理陈旧副本，或确认 4 台车确为下架后以 `--force` 放行。
*（内容由AI生成，仅供参考）*
