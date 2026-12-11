# V10.28.6 登录/注册按钮可见性修复版

> 一句话：修复 Tailwind 预编译产物头部注释提前闭合，导致登录、注册等渐变主按钮「白底白字」不可见的问题。
> 本版仅修复样式构建链路，不改变业务逻辑与数据。

## 背景与范围

- 目标分支：`main`（含 PR #80 修复提交 `b7f496a2`）
- 影响页面：登录页、注册页、重置密码页等所有使用 `bg-gradient-to-r from-* to-*` 的主按钮
- 影响端：网页版、Android WebView、iOS WebView（同一套 CSS）

## 根因

1. V10.26.2 起 Tailwind 改为预编译 `css/tailwind.build.css`，构建脚本 `scripts/build_tailwind_css.js` 会向产物头部注入说明注释。
2. 注释中的扫描范围写作 `js/**/*.js`，其中 `**/` 构成 CSS 注释结束符 `*/`，注释提前闭合。
3. 浏览器把被污染文本与紧随其后的第一条规则 `*,:after,:before{--tw-gradient-*}` 视为非法规则整条丢弃（CSSOM 首条规则直接变成 `::backdrop`）。
4. `--tw-gradient-from-position` 等变量因此未定义，`.bg-gradient-to-r` 的 `background-image` 计算为 `none`。
5. 主按钮类名为 `bg-gradient-to-r from-blue-600 to-blue-500 text-white`：无底色 + 白字 + 白色卡片 = 肉眼不可见；元素仍占据布局且可点击。

## 修复清单

| 文件 | 说明 |
| --- | --- |
| `scripts/build_tailwind_css.js` | 头部注释改为「js 目录下全部 .js」，不再输出裸注释结束符 |
| `css/tailwind.build.css` | 同步修正已生成产物头部，CSS 正文未改 |
| `tests/test_v10261_tailwind_static.js` | 新增 T1d：首条规则之前只允许一个注释结束符，防止再次生成坏产物 |

## 验证

| 检查 | 结果 |
| --- | --- |
| 版本一致性 `check_version_consistency.js` | 通过（10.28.6 / 102806） |
| 移动端 390×844（Chromium） | 登录/注册按钮可见、有渐变底色、无遮挡，点击有响应 |
| WebView 模拟（Android `; wv)` UA + `window.cordova`） | 同上，36 项检查全过 |
| 桌面 1280×900（Chromium） | 同上 |
| `node tests/test_v10261_tailwind_static.js` | 21 passed / 0 failed |

修复前同环境按钮 `background-image` 为 `none`；修复后为 `linear-gradient(...)`，截图对比确认按钮恢复可见。

## 升级与兼容

- 无破坏性改动，业务逻辑、数据格式、接口均未变化。
- 网页版受 Service Worker 缓存影响，需 `CACHE_NAME` 升到 `tcg-poweroff-v10.28.6` 后自动更新。
- Android / iOS 安装包需重新构建，版本号为 10.28.6（versionCode 102806）。

## 发布后检查

- Android / iOS 构建成功，Release 资产包含 `apk` / `ipa` / `sha256`
- `version.json` 的 `downloadUrl` 与 `apkSize` 已回写为 v10.28.6 实际值
- Pages 线上版本号为 10.28.6
- 飞书「发版产物 / v10.28.6」四件齐全
