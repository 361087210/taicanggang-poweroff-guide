# V10.28.7 播放可观测性版

> 一句话：给视频播放补上第一份"用户到底看得卡不卡"的数据——首帧 / 卡顿 / 失败 / 源切换四件套，
> 全程不改已经跑通的 COS 主源与回退链。

## 背景：为什么是这一版

调研发现 COS 主源其实在 V10.28.1 就接好了（`MEDIA_COS_BASE`，实测 `HTTP 206` + Range 可用），
播放链 `COS 主 → GitHub 备 → 飞书兜底 → 本地缓存` 加 30 分钟源健康记忆也都在。
真正的缺口在**体验侧观测**：只有故障信号（源健康、全局错误上报），没有任何 QoE 数据——
服务端全绿、现场喊卡时无从下手。

技术选型沿用项目既有结论（`docs/VIDEO_SOURCE_EVAL.md`）：COS/CDN 加权 ≈4.2 分，高于飞书 3.15 与 GitHub 2.95，
主源方向不变；本版只补观测层。

> 版本说明：本版基于最新 main（V10.28.6 登录/注册按钮可见性修复版）迁移 QoE 改动，
> 因 v10.28.5 / v10.28.6 均已发布，顺延为 v10.28.7。

## 改了什么

### 1. 非侵入式 QoE 模块 `js/18-playback-qoe.js`

只监听 `<video>` 事件（捕获阶段，因为 video 事件不冒泡），三个硬约束：

- 不引用播放源注册表（`MEDIA_PLAYBACK_SOURCES` / `mediaDirectUrls` / `MEDIA_SOURCE_HEALTH`）
- 不改写 `video.src`，不接管回退链
- 零依赖：仅用 `localStorage` + 可选 `window.TCGErrorReport.capture`

核心四件套：

| 指标 | 口径 |
| --- | --- |
| 首帧 TTFF | 多次播放取中位数；`playing - play`；seek 后不重复计 |
| 卡顿率 | 卡顿总时长 ÷（播放总时长 + 卡顿总时长）；seek 引起的 waiting 不计入 |
| 播放失败率 | `error` 事件会话数 ÷ 总会话数 |
| 源切换次数 | 每次 `loadstart` 累计，`loadstarts - 1` |

### 2. 上报复用飞书反馈表

摘要形如 `[QoE] 播放3次 | 首帧中位420ms | 卡顿率12% | 失败率0% | 源切换1次 | v10.28.7`，
经 `TCGErrorReport.capture` 走既有飞书反馈表通道：

- 1 小时节流（独立键 `tcg_qoe_last_submit`，不与崩溃上报共用）
- 无密钥 / 离线 / 字段不匹配一律静默降级，绝不影响播放主流程
- 本地环形缓冲最多 50 条，重启不丢

### 3. 接线与版本

- `demo.html` 在 `17-error-report.js` 之后加载新模块，确保上报通道先就绪
- 版本七源对齐 10.28.6 → 10.28.7；`package.json` version 同步
- `run_all_tests.js` 与 `package.json` 登记 `test:v10287-playback-qoe`

## 先红后绿

1. 先写 `tests/test_v10287_playback_qoe.js`，模块不存在时跑：**6 组失败 / 0 通过**（红）
2. 实现模块 + 接线后跑：**32 通过 / 0 失败**（绿）
3. 断言覆盖：聚合纯函数 / 上报文案 / 事件状态机（含 seek 排除、error、多源切换）/ 上报节流 / 非侵入性

## 升级与兼容

- 无破坏性改动：不碰播放源、回退链、缓存、飞书同步任何既有逻辑
- 本版打 tag `v10.28.7` 触发 GitHub Actions 签名 APK 构建；`version.json` 的 `downloadUrl` 指向随包发布的 `tcg_poweroff_v10.28.7.apk`
- 老配置（未填 COS/CDN）行为不变：QoE 模块只是旁观，不影响播放结果

## 验收

```bash
node tests/test_v10287_playback_qoe.js   # 32 通过, 0 失败
npm run test:version                      # 七源对齐通过
node scripts/check_ci_coverage.js         # 新测试在 CI 可达闭包内
```
