# V10.35.38 发布说明

发布日期：2026-12-25
版本号：10.35.38 / versionCode 103538

## 一、本版要解决的问题

V10.35.37 上线后现场仍反馈"车辆详情页视频打不开"。这次不再用云端资产清单和模拟器抽样自证，而是把两个方向查透：

1. **媒体资产侧**：对车辆引用的每一个视频做 COS 存在性 + 编码兼容性逐个核验，发现 1 条视频在 COS 上根本不存在、7 条视频编码 Android WebView 解不了。
2. **代码侧**：历史版本会把 HTTP 404/403 的错误页回包（几百字节 XML）当成视频写进 `video_cache`，之后每次点开命中的都是这个坏缓存，播放器报 `MEDIA_ELEMENT_ERROR: Format error`，重装前一直复现——这正是"换个手机/重装才好、用久了又坏"的典型形态。

## 二、根因与修复

### 1. COS 缺失 1 条被引用的视频（真实 404）

- 车辆引用：`media-library/baseline/tcgv_e6e7f70cf0.mp4`（零跑 Leapmotor-C10）。
- COS `HEAD` 返回 `404`，`docs/vehicle_media_manifest.json` 与本地均未收录该对象，仅 GitHub Release `media-videos` 里有同名文件。
- 修复：从 Release 取回原始文件（`h264 High yuv420p 1280x720`、16,480,362 字节）补传 COS `media-library/baseline/`。

### 2. 7 条视频编码 Android WebView 不兼容

逐条 `ffprobe` 核验，下列视频不是 H.264 8bit，硬解/软解均可能失败（其中 `yuvj420p` 属全范围色度，部分 WebView 直接拒绝）：

| 文件 | 修复前编码 |
| --- | --- |
| `tcgv_2390f2570f.mp4` | h264 High `yuvj420p` |
| `tcgv_24411bae03.mp4` | hevc Main `yuv420p` |
| `tcgv_592deb3e23.mp4` | hevc Main `yuv420p` |
| `tcgv_5f94195e59.mp4` | hevc Main `yuv420p` |
| `tcgv_ac4b41ffc4.mp4` | hevc Main `yuv420p` |
| `tcgv_ad959cdfbe.mp4` | hevc Main `yuv420p` |
| `tcgv_f543b57fde.mp4` | hevc Main `yuv420p` |

修复：统一转码为 `h264 High / yuv420p / aac / faststart`，覆盖上传 COS，并同步覆盖 GitHub Release `media-videos` 同名资产（保证回退源也可播）。`docs/vehicle_media_manifest.json` 中 7 条的 `size` 与 `sha256` 已按新文件更新。

### 3. 坏缓存自愈（代码层，本版新增）

`js/00-bootstrap.js`：

- 新增 `CACHE_MIN_VIDEO_BYTES = 64 * 1024`。教学视频实际最小 2MB 以上，64KB 以下一律视为非视频。
- `cacheSaveBlob`：视频目录写入前校验体积，拒绝把 404/403 错误页回包写成 `.mp4`。文档目录不受影响。
- `cacheFileUrl`：视频缓存命中前先验体积，异常即删除并返回 `null`，直接回退网络源链，不再"先播一次坏的、等报错再回退"。
- `cacheUrlToDisk` 的 cordova 分支：补上 HTTP 状态码（非 200 拒绝）与 `Content-Type`（必须 `video/*`）校验，从源头堵住错误页入缓存。

已装机的老用户：升级后首次点开该视频时，坏缓存会被自动识别并删除，随后走 COS 首源正常播放，无需手动清缓存或重装。

## 三、验证

| 项目 | 结果 |
| --- | --- |
| `node scripts/check_version_consistency.js` | 通过，version=10.35.38 / versionCode 103538 |
| `node tests/test_v103538_video_cache_guard.js` | 12/12 通过（新增，已纳入 `npm run test:all`） |
| `npm run test:all` | 见提交记录 |
| `npm run audit:media` | 见提交记录 |
| COS 存在性 + 编码审计（48 条引用） | COS 缺失 0、非 H.264 8bit 0、探测失败 0 |
| 真实 APK WebView 详情页实播（CDP 驱动 `openVehicleDetail` → `openVideoPlayer`） | 48 车型 / 48 个唯一视频引用，48/48 起播成功，全部命中 COS 首源，回退次数 0 |

## 四、兼容性与回滚

- 纯前端与媒体资产修复，无接口/数据结构变更，无数据库迁移。
- 缓存门禁只对 `video_cache/` 生效，文档缓存逻辑不变。
- 回滚方式：`git revert` 本版提交并重打 tag 即可；媒体资产侧的回滚只需把 COS/Release 上的 7 条视频还原为原文件（原文件仍在发布历史中可追溯）。