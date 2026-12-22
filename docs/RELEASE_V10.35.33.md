# V10.35.33 发布说明（草案，未发版）

编写日期：2026-12-22
对应 tag：`v10.35.33`（**尚未打 tag**）
上一正式版：`v10.35.32`

## 一、本版定位

工程治理版，只做一件事：**把"视频直链映射"从共享代码里搬出来，消掉两端错配门禁的持续噪音**。不改界面、不改数据口径、不动云端结构、不轮换 `approved_users.web.json`。

起因：`.github/workflows/sync-videos-release.yml` 每次同步新视频都会往 `js/00-bootstrap.js` 的 `MEDIA_DIRECT_ASSETS` 追加映射行并自动提交。`js/` 属于 `scripts/check_two_end_sync.js` 的 `SHARED_CODE_PATHS`（共享代码），于是**每次自动提交都会把仓库推到"共享代码变了但版本号没升"的状态**，门禁随之报错。纯数据增量却要为了过门禁升一次版本号，明显不合理。

## 二、改动内容

### 1. 映射数据外置（核心）

| 项目 | 旧 | 新 |
| --- | --- | --- |
| 映射存放 | `js/00-bootstrap.js` 内联 `const MEDIA_DIRECT_ASSETS={...}` | 根目录数据文件 `media_direct_assets.js`（`var MEDIA_DIRECT_ASSETS = {...}`） |
| 加载顺序 | 随 bootstrap 加载 | `demo.html` 中 `media_direct_assets.js` **先于** `js/00-bootstrap.js` 加载 |
| 离线缓存 | — | `sw.js` 预缓存清单加入 `./media_direct_assets.js` |
| bootstrap 内 | 完整字面量 | 仅保留兜底声明（单独加载不抛 `ReferenceError`） |

根目录数据文件不属于共享代码白名单，后续自动提交不再触发错配门禁。

### 2. 维护脚本改指向

- `scripts/sync_videos_to_release.js`：从 `media_direct_assets.js` 解析，写回改为**整文件幂等渲染**（`renderAssetsFile()`），末项保留尾逗号，避免手写拼接产生格式漂移；
- `scripts/gen_media_mapping.js`：改为解析数据文件后再生成 `docs/vehicle_media_mapping.*` 与 manifest（本次运行输出"无变化，跳过写入"，104 条记录 / 52 条视频引用不变）；
- `scripts/process_media_delete_queue.py`：`strip_bootstrap_asset()` 改为读写数据文件；
- `scripts/publish_media_release.js`：退化解析路径与提示语同步改指向；
- `.github/workflows/sync-videos-release.yml`：`git add js/00-bootstrap.js` 改为 `git add media_direct_assets.js`。

### 3. 打包与发布链路补齐（漏了就是播放页直连全挂）

- `.github/workflows/android-release.yml`、`.github/workflows/ios-release.yml`：新增 `cp media_direct_assets.js tcg_app/www/`；
- `.github/workflows/deploy-pages.yml`：触发路径加入 `media_direct_assets.js`；
- `scripts/prepare_pages.sh`：发布目录复制清单加入该文件。

### 4. 测试

- `tests/test_v1017_registration_video.js`、`tests/test_video_playback_v1019.js`、`tests/test_v103521_media_unify.js`：映射表读取改指外置数据文件；
- `tests/test_video_playback_v1019.js` 新增 **S9 组 7 条静态门禁**：数据文件被加载、加载顺序先于 bootstrap、SW 预缓存、bootstrap 不再内联字面量、兜底声明存在、Android 打包复制、网页发布复制；
- `tests/test_video_playback_v1019.js` 的 `KNOWN_UNWIRED` 补入 3 个历史孤儿键（`测试同步A-1218_v1/v2`、`零跑零跑_零跑B10.mp4`）——这三个键在数据文件里配了直链但 `vehicles_data.js` 侧从未接入，属模拟器联调残留；**先把真相记下来而不是删掉掩盖**，车型侧接入或确认下线后再同步清理；
- `tests/test_v10286_rollback.js`：R4g 的临时源目录补 `media_direct_assets.js`（`prepare_pages.sh` 现在硬依赖该文件，缺了就该失败）。

## 三、验证

| 项 | 结果 |
| --- | --- |
| `npm run test:all` | 145 通过 / 1 失败（唯一失败为 `check:two-end`，原因见第四节） |
| `node tests/test_video_playback_v1019.js` | 65 通过 / 0 失败（含新增 S9 组） |
| `node scripts/gen_media_mapping.js` | 无变化跳过写入，104 车型 / 52 视频引用，口径未漂移 |
| 外置映射集与 HEAD 内联块比对 | 53 个 key，键与顺序完全一致，无增删 |
| 模拟器 `emulator-5554` 实测 | 装 10.35.33 debug 包后，WebView 内 `window.MEDIA_DIRECT_ASSETS` 53 条，`mediaDirectUrl()` 对 53 个 key 全部返回有效地址，`bad=[]`；样例映射正常解析到 COS 直链 |
| APK 内容校验 | `assets/www/media_direct_assets.js` 与仓库文件 md5 一致（`975e3851…`） |

## 四、遗留

1. `check:two-end` 在本次改动下报 FAIL：`demo.html`、`js/00-bootstrap.js`、`sw.js` 属共享代码，`version.json` 仍为 10.35.32。**发版本号 + 打 tag 后自动转 PASS**；本版是否立即发，等确认。
2. 本版不含任何业务逻辑改动，升级风险集中在"数据文件是否随包/随站点分发"这一条，已由 S9f/S9g 两条静态门禁常驻看住。
