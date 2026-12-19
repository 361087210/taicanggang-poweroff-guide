# V10.35.12 发布说明

**版本**: 10.35.12 / 103512
**日期**: 2026-12-19
**主题**: 提示条与弹窗的尺寸、位置、显示时长优化

## 现场问题

| 现象 | 根因 |
| --- | --- |
| 提示条"一闪就没"，长句子读不完 | `showToast` 固定 `setTimeout(...,1500)`，与文案长度无关；"已跳过 3 个空文件(0 字节), 请重新导出/另存后再传"这类关键提示 1.5 秒根本读不完 |
| 连续操作时前一条提示消失、信息丢失 | 每条提示都直接改写同一个 `#toast`，后一条覆盖前一条，无队列 |
| 多行长提示被挤成细长条 / 尾巴被裁 | 基础样式 `white-space:nowrap` + `max-width:90%`，长句只能单行延伸 |
| 失败提示与普通提示长得一样，容易被忽略 | 无语义样式，失败信息也是黑底白字 |
| 居中弹窗贴死在屏幕最底部，按钮紧贴手势条 | `.modal-overlay` 为 `align-items:flex-end`，`.modal-center` 无下边距，全面屏上易误触 |
| 底部弹层内容被手势条压住 | `.modal-sheet` 未计入安全区 |

## 改动

### 1. 提示时长按字数自适应（`js/07-cache.js`）

- 新增 `toastDuration(msg, type)`：`900 + 字数 × 70ms`，普通提示夹在 **1.8s ~ 5s**；`type:'error'` 为 `900 + 字数 × 90ms`，夹在 **2.2s ~ 6.5s**。
- `showToast(msg, opts)` 支持 `opts.duration` 显式覆盖、`opts.type`（`error` / `success`）。
- 完全向后兼容：现有 200+ 处 `showToast('...')` 单参调用行为不变，只是时长更合理。

### 2. 连续提示串行排队，不再互相覆盖

- 同一时刻只播放一条；后续提示进入队列（上限 3 条，超出丢最早一条），淡出 200ms 后接续下一条，避免两段文字粘连。
- 队列排空后 `_busy` 复位、`show` 类清除，元素回到初始态。
- `#toast` 节点不存在时（沙箱 / 早期加载）直接返回，不再抛错。

### 3. 尺寸与位置（`css/app.css`）

- `.toast`：`max-width:min(88vw,420px)` + `width:max-content`，长句换行成 2~3 行整块；`padding:10px 16px`、`border-radius:12px`（原胶囊 20px 在多行时像被压扁）、`line-height:1.5`、`word-break:break-word`、轻阴影。
- 位置仍是底部居中、抬离导航与手势条（`bottom:calc(90px + var(--safe-bottom))` 保持不变），新增 6px 上浮 + 淡入过渡，视觉上更明确"浮在内容之上"。
- `.toast-error` / `.toast-success` 语义色（深红 / 深绿），配合加长停留。
- `.modal-center` 增加 `margin-bottom:calc(20px + var(--safe-bottom))`，居中弹窗不再贴死底边。
- `.modal-sheet` 高度 80vh → **82vh**，并加 `padding-bottom:var(--safe-bottom)`，长列表少一次内滚且不被手势条压住。

### 4. 关键失败提示接入语义色

`js/04-export.js`（Excel 内嵌失败、库加载降级、导出失败、备份生成失败）、`js/16-cos-browser.js`（复制链接失败）改为 `{ type:'error' }`，停留时间与配色随之生效。

## 测试

新增 `tests/test_v103512_toast_ui.js`（35 项断言），已登记 `package.json` 的 `test:v103512-toast` 与 `scripts/run_all_tests.js`：

| 组 | 内容 |
| --- | --- |
| S1 | 时长自适应：短句 1.8s、长句封顶 5s、错误 2.2s/6.5s、同长度错误 > 普通 |
| S2 | 单条提示：文案/`show` 类/语义类、计时器使用判定时长、`opts.duration` 覆盖、缺节点不抛错 |
| S3/S4 | 串行队列：首条不被覆盖、按提交顺序播放、排空后状态复位、上限 3 条丢最早 |
| S5/S6 | CSS：宽度封顶、圆角、内边距、行高、换行、居中动效、语义色、弹窗位置与 82vh |
| S7 | `#toast` 挂载点存在、旧 1500ms 硬编码已移除、`showToastSafe` 兜底仍可用 |

全量回归：`node scripts/run_all_tests.js` → **120 / 120 通过**；版本一致性门禁通过。

## 未纳入本次改动

- 模拟器内仍是 v10.35.10 测试包，本版未重新打包（本地 Cordova 构建环境不完整）。
- 飞书登记表配置（`FEISHU_APP_ID` / `FEISHU_APP_SECRET` / `FEISHU_FOLDER_TOKEN`）未注入，不影响 COS 上传与资源库显示，正式构建后补交。
