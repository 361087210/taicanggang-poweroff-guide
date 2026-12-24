---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: f648e86f5ed916b055a1d1b5623eab41_67b64884ff2a11f1912e5254009b0b6d
    ReservedCode1: AtYfspzuVgT9N3qhguEP2KbTtWAKTCXPxclmxsLfv+Kozv2PduVH3OsWGDcloA70OvkrR3mCxutb+gTIQcA/HWmZqRW1wMPdICA2Dk6OjBdCNp/KLBPE83nxM9S8BBwisVa6x8wakR0MswHSydLO0cJtxmVYaHX+cuubFSzuT5Z7FghULQX4Fc4n+vA=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: f648e86f5ed916b055a1d1b5623eab41_67b64884ff2a11f1912e5254009b0b6d
    ReservedCode2: AtYfspzuVgT9N3qhguEP2KbTtWAKTCXPxclmxsLfv+Kozv2PduVH3OsWGDcloA70OvkrR3mCxutb+gTIQcA/HWmZqRW1wMPdICA2Dk6OjBdCNp/KLBPE83nxM9S8BBwisVa6x8wakR0MswHSydLO0cJtxmVYaHX+cuubFSzuT5Z7FghULQX4Fc4n+vA=
---

# V10.35.35 发布说明

发布日期：2026-12-24
对应 tag：`v10.35.35`
上一正式版：`v10.35.34`
功能基线：`v10.35.34`

## 一、本版定位

**数据与媒体质量版。** 不新增功能、不改界面、不改播放链路结构，只做两件事：

1. 修复 1 条车辆视频因编码为 10bit HEVC 导致安卓端无法解码播放的问题；
2. 清理生产数据中残留的 4 台历史「测试同步*」车型及其测试媒体资产，消除双源 404 引用。

## 二、故障与根因

| 项目 | 内容 |
| --- | --- |
| 现象 1 | 长安深蓝S7/S5/S05 车辆详情页视频黑屏、播放失败（安卓 Chrome/WebView：`zero-dimension 0x0`、`media-error code 4`） |
| 根因 1 | 该视频资产 `tcgv_34bd98ed.mp4` 为 **HEVC / Main 10 / yuv420p10le / 1920x1080**（10bit），安卓 WebView 与多数设备硬解不支持 Main10，元数据都无法解析 |
| 处理 1 | 转码为 **H.264 High 8bit yuv420p / 608x1080（竖屏原方向）/ CRF 21 / +faststart / AAC 96k**，覆盖 COS `media-library/baseline/tcgv_34bd98ed.mp4`，并补传 GitHub Release `media-videos`，双源一致 |
| 现象 2 | 车辆列表出现 4 台「测试同步 T1-1219 / T1B-1220 / T1C-1220 / T2-1220」测试车型，其视频引用 `tcgv_b20cf165.mp4`、`tcgv_75dc043f.mp4`、`tcgv_b64fa3bde4.mp4` 在 COS 与 Release 双源 404 |
| 根因 2 | 历史测试同步任务写入生产数据后未回收，随数据镜像进入 `web-data/vehicle_sync_data.json` 与 `js/00-bootstrap.js` 直链映射 |

## 三、改动内容

| 文件/范围 | 改动 |
| --- | --- |
| `tcgv_34bd98ed.mp4`（COS + Release） | 10bit HEVC 转 H.264 8bit，尺寸 168,588,187 → 13,250,212 字节，`+faststart` 支持边下边播与 Range seek |
| `docs/vehicle_media_manifest.json` | 补录该视频 `sha256` / `size` 指纹（视频指纹覆盖 47/49 → 48/49） |
| `web-data/vehicle_sync_data.json` | 删除 4 台测试车型，`vehicleCount` / `meta.counts.vehicles` 104 → 100 |
| `js/00-bootstrap.js` | 移除测试直链键 `测试同步T1B-1220_v1_75dc043f.mp4 → tcgv_b64fa3bde4.mp4` |
| `vehicles_data.js` / `media_library.json` | 按 100 车重新生成（100 车型 / 274 照片 / 49 视频 / assets 194 项） |
| `docs/vehicle_media_mapping.json` `.csv` | 重新生成，100 条映射，视频引用 49 条 |
| `docs/media_tombstones.json` | 登记 5 条测试媒体路径墓碑（3 条 COS 基线视频 + 1 条测试视频 + 1 条测试照片），防止同步任务回收后重传 |
| `vehicle_images/测试同步T1B-1220/` | 删除测试照片目录（孤儿文件） |
| 版本文件 | `config.xml` / `version.json` / `js/00-bootstrap.js` / `sw.js` / `demo.html` / `js/11-about.js` 统一 10.35.35 / versionCode 103535 |

## 四、验证

### 4.1 云端媒体核对（车辆主数据口径）

| 项目 | 结果 |
| --- | --- |
| 车辆视频引用 | 49 条引用 / 48 条去重资产 / 无映射 0 |
| COS 主源可播 | **48 / 48** |
| GitHub Release 兜底资产齐备 | 是（本轮补齐 `tcgv_34bd98ed.mp4`、`tcgv_9f6cfea.mp4` 两条缺失资产） |
| 照片真缺失 | 0（存在 211 / 仅存COS 63 / 引用失配 0） |

### 4.2 安卓模拟器真实播放（Chrome / WebView，经 adb 通道）

| 轮次 | 覆盖 | 结果 |
| --- | --- | --- |
| `cos`（全量主源） | 48 条视频，逐条校验 `loadedmetadata` 尺寸/时长、播放推进、中段 seek 二次推进 | **48 / 48 通过** |
| `cos-replay`（抽样二次播放） | 15 条，模拟重复进入详情页 | **15 / 15 通过** |
| 合计 | 64 项断言 | **64 / 64 通过，0 失败** |

修复前同一套探针结果为 69/79：`cos` 轮唯一失败项即 `tcgv_34bd98ed.mp4`（zero-dimension），修复后转绿。

### 4.3 仓库质检

| 检查 | 结果 |
| --- | --- |
| `npm run test:all` | 0 失败（含 146/146 汇总套件） |
| `npm run audit:media` | 巡检通过：100 车型 / 274 照片 / 49 视频 / 真缺失 0 / 视频指纹 48-49 |
| `npm run check:media-library` | 索引与仓库一致 ✓ |
| `node scripts/check_version_consistency.js` | 通过：10.35.35 / 103535 |
| `npm run check:two-end` | PASS（发版后回归） |

### 4.4 已知非阻断项

| 项目 | 说明 |
| --- | --- |
| 6 条 HEVC(8bit, Main) 视频 | 模拟器实测可播（Chromium 软件解码），未转码；若后续出现低端机型硬解缺失反馈，可按同一流程转 H.264 |
| 63 条照片仅存 COS | 现场加载正常，仓库缺本地备份，属既有历史问题，不在本版范围 |
| 15 条 C4 孤儿照片 | 历史上传未归类文件，无车型引用，不影响播放与列表 |
| iOS CI | 既有失败，与本版改动无关 |

## 五、发版与回滚

- 本版为纯数据/媒体修复，前端加载链路（`MEDIA_DIRECT_ASSETS` 内联 + CDN→COS→Release 三级回退）未变更。
- 回滚方式：`git revert` 本版发布提交；媒体侧如需恢复原视频，COS 对象同名覆盖即可（原 10bit 源仍可从仓库 `docs/` 记录的源文件名回溯）。
- 墓碑已登记，删除的测试资产不会被同步任务重新拉回。
*（内容由AI生成，仅供参考）*
