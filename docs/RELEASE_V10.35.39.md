# V10.35.39 发布说明

发布日期：2026-12-25
版本号：10.35.39 / versionCode 103539

## 一、本版要解决的问题

现场反馈：**同一段车辆视频，在 COS 控制台能播，在 App 的"资源库"里却播不了、甚至搜不到**。
V10.35.38 只覆盖了"车辆详情页"的播放链路，资源库是另一套入口与另一套取链逻辑，本版把它查透。

## 二、根因（三条，互相叠加）

### 1. 资源库取链用了桶里根本不存在的键（主因，404）

资源库的行大量来自"车型实时引用"，路径形如 `vehicle_videos/<车型>/tcgv_xxxxxxxx.mp4`。
COS 桶里**没有** `vehicle_videos/` 这个前缀下的视频对象——真对象一律落在 `media-library/baseline/<同名文件>`。
旧版资源库预览直接把这个路径当 URL 用：

- Web 端：请求 `.../vehicle_videos/...` → 404 错误页；
- App 端：相对路径被 WebView 解析成 `file:///android_asset/www/vehicle_videos/...` → 本地文件当然不存在，于是统一弹"视频无法加载（本地文件缺失，可在「核对云端」后从云端加载）"。

而详情页走的是 `_cosKeyFor` + 官方直链 + 历史中文名兜底，所以"详情页/COS 端能播、资源库播不了"。

### 2. COS 桶启用了 Referer 防盗链（带来源页 403）

实测同一 COS 直链：

| 请求头 | 结果 |
| --- | --- |
| 无 Referer | `206 Partial Content` / `video/mp4` |
| `Referer: http://127.0.0.1:8791/` | `403 Forbidden` |
| `Referer: https://tcg-poweroff-guide.pages.dev/` | `403 Forbidden` |

App 的 `file://` 场景不带 Referer 偶然通过，网页端/内嵌浏览器则全量 403。
另外 `<video>` 的 `referrerpolicy` 属性在 Chromium 里**不生效**（只有 `img/script/link/iframe` 生效），必须页面级 `<meta name="referrer" content="no-referrer">`。

### 3. 搜索只能按路径/车型，不能按人类可读原名反查（"查询不到"）

资源库视频对象名是 `tcgv_<hash>.mp4`，而现场嘴里的名字是"长安深蓝S05""比亚迪海狮"。
旧版 `filterAssets` 只比对 `vehicleText / path / kindLabel`，按原名搜必然 0 条。

## 三、修复

### 1. 资源库视频候选链（`js/13-media-library.js`）

- `preview()` 不再按台账状态 `remote` 直接显示文字、也不再给单一 `src`；所有视频统一生成 `<video id="ml-preview-video">` + 失败占位 `<div id="ml-preview-vfallback">`，并绑定 `_bindVideoCands()`，**上一源失败自动切下一源**。
- 新增 `_libVideoCands(path)`，候选顺序按"桶里真有的先试"：
  1. `cos-baseline`：`media-library/baseline/<同名>`（真对象所在）；
  2. `cos`：`_cosKeyFor(path)` 解析出的真实对象键；
  3. 官方资产多源：`mediaDirectUrls` / `mediaDirectUrlsAlias`（GitHub Release + CDN 回退）；
  4. `_cosLegacyVideoCands`：历史中文原名对象。
- `_assetUrl()` 与 `_cosKeyFor()` **保持"映射不到就原样返回、不猜键"的旧契约**（后台删除/迁移队列按它执行，猜错键会误删对象）。"能播"由候选链兜住，映射口径与播放取链分离。

### 2. 防盗链规避（页面级 + 元素级）

- `demo.html`、`index.html` `<head>` 增加 `<meta name="referrer" content="no-referrer">`，全站子资源不再带 Referer（这是 `<video>` 生效的唯一途径）。
- 纵深防御：`js/13-media-library.js` 的两处预览 `<video>`、`js/16-cos-browser.js` 的视频 `<video>`、`js/03-vehicles.js` 的首帧抓取 `video`（`referrerPolicy='no-referrer'`）与缩略图 `<img referrerpolicy="no-referrer">` 全部补齐。

### 3. 资源库可读名反查（"搜得到"）

- 新增 `_hashAliasIndexBuild()` / `_flattenNameReadable()` / `_aliasTextOf()`：用 `MEDIA_DIRECT_ASSETS`（原名 → 哈希）反查生成别名，下划线转空格；并对无映射的 3 条历史哈希补人工可读名（`_HASH_HUMAN_NAMES`）：
  - `tcgv_34bd98ed` → 长安深蓝S7 S5 S05
  - `tcgv_9f6cfea` → 比亚迪海狮SEALION 7 4.5s AWD
  - `tcgv_e6e7f70cf0` → 零跑Leapmotor C10
- `filterAssets()` 搜索字段扩展为 `vehicleText / path / aliasText / kindLabel`，按中文原名、车型名都能命中哈希视频行。

### 4. 预览页显式核对 COS 对象

视频预览信息区新增 `COS 对象：` 一行，调用 `TCG_COS.head(key)`（6 秒超时）：

- `存在 · <key>`（绿）；
- `不存在(404) · <key> —— 该登记已失效，建议替换文件或移出资源库`（红）；
- 未登录/无 linkKey 则如实显示"无法核对"。

用来直接区分"台账写着云端✓"与"桶里到底有没有这个对象"——现场截图里那条 `media-library/baseline/长安深蓝S05.mp4` 就是台账有、桶里没有的幽灵登记。

## 四、验证

### 1. 真实 Web 端全量实播（Playwright + Chromium）

- 取 `media_library.json` 中全部 48 条视频，逐条走 `MediaLibrary.preview(path)`，断言 `readyState>=2` 且 `videoWidth>0`。
- 首轮（仅改候选链、未加 meta）：22/48，39 次 COS 403；
- 加页面级 no-referrer 后：**48/48 全部真实出画**，COS 失败请求 0（仅剩 Web 端 `cordova.js` 404，属正常）。

### 2. 单测

| 套件 | 结果 |
| --- | --- |
| `test:v103539-library-play`（新增，22 项） | 22/22 |
| `test:v103539-referrer-guard`（新增，12 项） | 12/12 |
| `test:v10335`（云端链路，含"不瞎猜键"契约） | 31/31 |
| `test:v10292-media-cos-wiring` / `test:v1033-media-exec` | 通过 |
| `check_version_consistency` | 10.35.39 / 103539 通过 |

## 五、影响面与回滚

- 只改前端取链、页面 Referer 策略与搜索字段，不动台账数据结构、不动 COS 桶配置、不动删除/迁移逻辑。
- 回滚：`git revert` 本版提交即可；无数据迁移，无双写。

## 六、现场处置建议

1. App 内进「资源库」→ 找到台账显示"云端✓"但播不了的条目 → 点「核对云端」：新版本会把真实 `head` 结果显示在预览页，404 的直接「移出资源库」或「替换文件」。
2. 网页端资源库现在也能播（此前网页端 100% 403），可用浏览器直接核对。
3. 搜索框支持按中文原名/车型名搜索，不再只能搜 `tcgv_` 哈希名。
