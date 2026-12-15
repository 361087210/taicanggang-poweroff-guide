---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: f648e86f5ed916b055a1d1b5623eab41_5e555810f89311f1a94f525400de85a5
    ReservedCode1: PDbxUKqm8NlxWVNZ0bHpJd5Rxe6Tegs4AcZVdrv+pOH1OV/B62yhcxA1QGz173k7EcIOiQG61tZXGoHShOKiUfhOidiDRrORaw21zDCXFvjj1kj7SthQy/MXvG6ygs+Q+RlxdyC2+uzRwNb39DyX7XCdHNOZwUfJ6z3NshboEzxVKpjI1Bo4wo+D5/w=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: f648e86f5ed916b055a1d1b5623eab41_5e555810f89311f1a94f525400de85a5
    ReservedCode2: PDbxUKqm8NlxWVNZ0bHpJd5Rxe6Tegs4AcZVdrv+pOH1OV/B62yhcxA1QGz173k7EcIOiQG61tZXGoHShOKiUfhOidiDRrORaw21zDCXFvjj1kj7SthQy/MXvG6ygs+Q+RlxdyC2+uzRwNb39DyX7XCdHNOZwUfJ6z3NshboEzxVKpjI1Bo4wo+D5/w=
---

# 同类开源方案调研结论（第 10 条落实）

> 目的：回答"能力不足时去 GitHub 找合适项目辅助决策开发"。本文只做**决策记录**，不引入任何第三方依赖。
> 调研方式：GitHub / 公开资料关键词检索（离线优先 PWA、车辆/场站检查清单、IndexedDB 同步冲突），
> 结论按"能否直接复用 / 可吸收的思路 / 不采纳理由"三档给出。

## 1. 候选方案与匹配度

| 候选 | 类型 | 与本项目重叠点 | 可直接复用 | 结论 |
|---|---|---|---|---|
| `hamidmayeli/checklist` | 离线 Checklist PWA（YAML 模板 + localStorage） | 离线优先、模板化条目 | 否 | 仅作"模板驱动"思路参考，量级远小于本项目 |
| `Sepehrmasihpour/car-parts` | 车型/配件浏览管理 PWA（React + Vite + SQL.js + IndexedDB） | 车型数据 + 本地持久化 | 否 | 技术栈不同（React/SQL.js），迁移成本 > 收益 |
| `yardcheck` | 卡车场站检查 PWA（React + Firebase offline persistence） | 场站/车辆检查 + 实时协作 | 否 | 强依赖 Firebase，与本项目"飞书 + 腾讯 COS"双通道不兼容 |
| RxDB / SyncKit 等本地优先同步库 | 同步引擎 | IndexedDB 本地优先、冲突解决 | 否（仅思路） | 引入即需重写数据层，违背"不影响既有功能"的约束 |

## 2. 为什么不做整体替换

1. **数据层已成型**：本项目以 `web-data/vehicle_sync_data.json` 为真源，IndexedDB 局部缓存 + 飞书云盘/腾讯 COS 双通道同步，已有 100 车型、媒体归属门禁、覆盖率门禁在跑；换同步引擎等于重写并让 100 项既有测试全部失效。
2. **离线能力已满足**：Service Worker（`sw.js`）+ 本地缓存 + 进度弹窗已覆盖导出、同步、上传、回收站等写操作；候选项目提供的"离线可用"并非增量能力。
3. **协作模型不同**：`yardcheck` 依赖 Firebase 实时数据库；本项目是多端（手机/PWA）经飞书与 COS 的**最终一致**模型，不需要 CRDT 级别的实时协同。
4. **风险约束**：用户第 7 条要求"重要或风险大的操作未经同意不要乱改"，整体替换数据层属于高风险改动。

## 3. 实际吸收的三条思路（已落地或已具备）

| 思路来源 | 具体做法 | 本项目落点 |
|---|---|---|
| RxDB / SyncKit 的 LWW（最后写入胜出） | 同步时以 `timestamp` 比较决定保留哪份 | 现有 `js/05-sync.js` 已按时间戳合并，本次复核确认无回退风险 |
| car-parts 的 schema 版本迁移 | 本地数据带 `appVersion` 字段，读入时校验 | 现有 IndexedDB 写入已带 `appVersion`，不匹配时走云端回源 |
| checklist 的模板化清单 | 检查项结构化、可批量渲染 | 现有车型字段已在 `web-data` 结构化管理，无需引入 YAML 层 |

## 4. 若将来确实要引入第三方库的准入条件

1. 有明确的能力缺口（不是"重写更优雅"）；
2. 能保持 `web-data` 真源不变、七源版本一致性门禁不破；
3. 通过全量测试（当前 100 项）+ 覆盖率 ≥ 95% + 秘密扫描；
4. 改动前先出方案与回滚预案，经用户同意（第 7 条）。

## 5. 本次结论（一句话）

调研的四个方向**均不整体采用**；现有架构在离线能力、同步模型、测试覆盖上已优于候选项目的可复用部分，
仅吸收"LWW 合并 / schema 版本 / 结构化清单"三条思路并确认已在代码中具备，故**不产生代码迁移**。

## 6. 附：真机触摸滑动验证（第 14 条闭环）

- 脚本：`scripts/e2e/touch_swipe_check.py`（Playwright + CDP `Input.dispatchTouchEvent` 真实触摸事件）
- 覆盖：S1 品牌标签横滑、S2 最近查看横滑、S3 资源库筛选条横滑、S4 详情页左边缘右滑返回、S5 横滑后 chip 仍可点
- 结果：**5 / 5 通过**，报告 `temp/touch_swipe_report.json`，截图 `temp/touch_shots/`
- 说明：本机 `adb devices` 无实体设备连接，故以 Chromium 移动视口 + 真实触摸事件替代；如后续接入真机，`adb forward` 后同脚本可复用。
*（内容由AI生成，仅供参考）*
