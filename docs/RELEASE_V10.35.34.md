# V10.35.34 发布说明

发布日期：2026-12-23
对应 tag：`v10.35.34`
上一正式版：`v10.35.33`（回滚对象）
功能基线：`v10.35.32`

## 一、本版定位

**回滚版。** 只做一件事：把 V10.35.33 引入的"视频直链映射外置"改动整体回滚，视频直链映射恢复为 `js/00-bootstrap.js` 内联，修复车辆详情页无法播放视频的问题。

不改界面、不改数据口径、不动云端结构、不轮换 `approved_users.web.json`。

## 二、故障与根因

| 项目 | 内容 |
| --- | --- |
| 现象 | 车辆详情页视频无法播放（真机） |
| 引入版本 | V10.35.33 |
| 根因 | V10.35.33 将 `MEDIA_DIRECT_ASSETS` 由 `js/00-bootstrap.js` 内联 `const` 改为根目录数据文件 `media_direct_assets.js`，bootstrap 内退化为兜底声明。真机上该数据文件未生效（未随包进入 / 加载顺序失效）时映射表为空，视频既取不到官方精确直链，后续回退链也无法命中，详情页表现为"点了播不出来" |
| 回滚方式 | `git revert` V10.35.33 的发布提交，保留历史，不篡改已推送提交 |

## 三、改动内容

| 文件/范围 | 改动 |
| --- | --- |
| `js/00-bootstrap.js` | 恢复 `MEDIA_DIRECT_ASSETS` 内联完整字面量（53 条）；`APP_VERSION` = 10.35.34 |
| `media_direct_assets.js` | 删除（回滚外置方案） |
| `demo.html` | 恢复为仅按序加载 `js/00-bootstrap.js`，不再预加载数据文件；`#sync-local-ver` 显示 v10.35.34 |
| `sw.js` | 预缓存清单去掉 `./media_direct_assets.js`；`CACHE_NAME` = `tcg-poweroff-v10.35.34` |
| 同步/发布脚本 | `gen_media_mapping` / `process_media_delete_queue` / `publish_media_release` / `sync_videos_to_release` / `prepare_pages.sh` 恢复指向 `js/00-bootstrap.js` |
| 工作流 | `android-release` / `ios-release` / `deploy-pages` / `sync-videos-release` 中的 `media_direct_assets.js` 复制与触发路径一并回退 |
| 文档 | 移除 `docs/RELEASE_V10.35.33.md`（该版本说明随回滚退出主线，内容仍可从 tag `v10.35.33` 查阅） |

## 四、回滚期间的数据同步（不丢数据）

回滚与远端 3 个自动同步提交合并时做了数据收敛，避免"回滚把新数据一起吃掉"：

| 远端提交 | 内容 | 回滚后的处理 |
| --- | --- | --- |
| `70618410` | 硬删除旧资产，映射中移除 `长安深蓝_S7_S5.mp4 → tcgv_b1cd814e4b` | 内联表不再保留该旧直链 |
| `202c359a` | 新增 `长安深蓝_S7_S5.mp4 → tcgv_4b3e39ed2b` | 内联表已更新为新直链，该车型视频可正常播放 |
| `70247a5e` | 刷新 `releases_index.json` | 原样保留 |

即：回滚的是**架构改动**，远端已同步的媒体数据全部保留。

## 五、验证证据

| 项目 | 结果 |
| --- | --- |
| `npm run test:version` | 通过（config.xml / version.json / 00-bootstrap / sw.js / demo.html / js 兜底字面量 / 关于页版本历史 全覆盖） |
| `node tests/test_video_playback_v1019.js` | 57 通过 / 1 失败 |
| 失败项 S1d | 孤儿键告警：`测试同步A-1218_v2_e80d0c33.mp4`、`测试同步A-1218_v1_b20cf165.mp4`、`零跑零跑_零跑B10.mp4`。前两项属已删除测试车的遗留映射（V10.35.33 曾将其列入 `KNOWN_UNWIRED` 白名单，回滚后白名单同步回退），不影响正常车型取直链 |
| `npm run check:two-end` | 回滚提交时 PASS（WARN 降级：版本 10.35.32 与 tag v10.35.33 不一致）；本版打 tag 后恢复一致 |
| 媒体源链顺序 | S7d 通过：官方精确直链 → 飞书 → 官方别名 → CDN，顺序未被回滚破坏 |

## 六、本版不做

- 不删除、不重打 `v10.35.33` 的 tag 与 Release（历史保留，便于事后复盘该方案为何在真机失效）。
- 不轮换 `approved_users.web.json` 既有 linkKey。
- 不改媒体引用口径（沿用 `media-library/baseline/<asset>`）。

## 七、后续建议

映射外置本身不是坏设计（能让自动同步不再改共享代码、不再点红两端错配门禁），问题在于真机加载链路没有验证到位。若后续重启该方案，需要先补齐：

1. 打包产物内 `media_direct_assets.js` 的存在性断言（Apk 内 assets 层实测，而非仅静态门禁）；
2. `demo.html` 与 Cordova 首屏加载顺序的真机验证（含 Service Worker 首装/更新两种场景）；
3. 映射表为空时的显式降级提示，避免"静默播不出"。

## 八、升级方式

App 内「我的 → 数据同步」检查更新，或直接下载 `tcg_poweroff_v10.35.34.apk`。网页端刷新即可（`sw.js` 缓存名已随版本更换）。
