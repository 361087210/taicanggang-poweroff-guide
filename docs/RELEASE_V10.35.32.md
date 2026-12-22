# V10.35.32 发布说明

发布日期：2026-12-22
对应 tag：`v10.35.32`
上一正式版：`v10.35.31`

## 一、本版定位

纯稳定性修复版，只做一件事：**把"进一次 COS 页打出 600 条 STS 401"收敛成 3 条**。界面与交互沿用 V10.35.31，不改数据口径、不动云端结构、不轮换 `approved_users.web.json` 的既有 linkKey。

V10.35.31 的 tag 与 APK 已于本日先行发布，该包里不含本修复，因此按"升版发布"处理，装 10.35.31 的用户可以在 App 内「我的 → 数据同步 → 检查更新」收到 10.35.32。

## 二、问题现场

模拟器真机点底部「COS」后，`logcat` 在 **4.3 秒内打出约 600 条** `[TCG_COS] STS HTTP 401`，页面虽然靠本地索引兜底没有白屏，但首屏被拖慢，云函数也在被同一批失败反复敲。

两条叠加的根因：

| 位置 | 旧行为 | 后果 |
| --- | --- | --- |
| `js/14-cos-transport.js` `getCredentials()` | 只缓存成功结果，失败不缓存，也没有并发合并 | 每个 `head()` 各自独立走完三通道换密钥（表单 POST → JSON 预检 → GET+X-Link-Key） |
| `js/16-cos-browser.js` `fromLocal()` | `Promise.all(keys.slice(0,300).map(head))` | 一次进页面 300 路并发取密钥，300 × 2 条 401 |

## 三、修复内容

1. **换密钥 single-flight + 失败负缓存**（`js/14-cos-transport.js`）
   - 同一 intent 的并发 `getCredentials` 共用同一个 Promise，300 个 `head` 只产生一轮真实请求；
   - 失败后写入 15 秒负缓存，窗口内复用同一错误、不再打网络；
   - 只有在拿到"真正的 401/403 结果"时才写负缓存：缺 endpoint、缺 linkKey 属于本地配置问题（`e.tcgLocal`），不打网络也不缓存，避免掩盖刚注入的身份；
   - 成功、`setLinkKey()`、`clearCredentials()` 三处都会清空 `_cachedCred` / `_credInflight` / `_credFailCache`，所以"重新登录后立刻可用"，不会被负缓存挡在门外；
   - `ro` 与 `rw` 分桶互不牵连：`ro` 失败不会让编辑用的 `rw` 一起失败。

2. **本地兜底 head 校验改为固定 8 路并发**（`js/16-cos-browser.js`）
   - 仍是 300 个 key 全量校验、结果口径不变（`truncated`、`nextMarker` 与原来一致），只是把瞬时 300 并发收成 8 路小池子；
   - 单个 key 校验失败仍按"桶里没有"处理（旧语义）；但**全部失败**时如实抛错 `本地索引校验全部失败（N 个 key 均无法 head）`，不把"判定不了"渲染成"桶里空"，守住诚实空态底线。

错误语义整体不变：失败照旧抛给上层，只是不再重复打同一张网。

## 四、验证证据

| 项目 | 结果 |
| --- | --- |
| `npm run test:all` | **147 / 147 通过，0 失败** |
| `test:v103531-cos-storm`（本版新增，22 项） | 30 并发失败只发一轮降级链（3 次请求）；负缓存窗口内零新增请求；`ro` 失败不影响 `rw`；`setLinkKey` / `clearCredentials` 清空负缓存；成功路径 20 并发只发 1 次请求；缺 linkKey/端点不打网络；300 key head 峰值并发 ≤ 8 且 ≥ 4；另有 5 项静态门禁 |
| `test:v10320-cos-browser` | 42 passed / 0 failed（含 C5a 兜底全失败时给出可读错误） |
| `check:ci-coverage` | PASS（测试文件 146，已覆盖 145，未覆盖 0，声明排除 1） |
| `check:version-consistency` | 通过：version=10.35.32，versionCode=103532（config.xml / version.json / 00-bootstrap / sw.js / demo.html / js 兜底字面量 / 关于版本历史 全部一致） |
| **真机复测**（模拟器 `emulator-5554`，App 内真实 WebView 执行） | 30 路并发 `getCredentials('ro')` 失败**只发 3 次** XHR（旧版 600 条）；15 秒负缓存窗口内再压 10 次请求，**新增 0 次**；`rw` 独立一轮 3 次不被 `ro` 牵连；`setLinkKey` 后立即可重试（3 次） |
| APK 安装校验 | `versionCode=103532`，`versionName=10.35.32` |

## 五、本版不做

- 不改媒体引用口径（沿用 V10.35.30 的 `media-library/baseline/<asset>`）。
- 不改回收站软删/硬删语义。
- 不轮换 `sts-service/approved_users.web.json` 现有 linkKey（组长已明确不轮换，作为已知项保留）。
- 不调整界面样式，V10.35.31 的现代化视觉与交互原样保留。

## 六、升级方式

App 内「我的 → 数据同步」检查更新，或直接下载 `tcg_poweroff_v10.35.32.apk`。网页端刷新即可（`sw.js` 缓存名已随版本更换）。
