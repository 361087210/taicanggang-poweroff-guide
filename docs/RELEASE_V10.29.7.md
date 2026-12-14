# V10.29.7 测试版

> 一句话：资源库上传照片与视频统一改为「**先 COS，再飞书**」双写；任一路径成功即可用，两边都失败才报错。沿用「测试版」展示后缀，不合并 `main`。

## 需求与落地

| 项 | 旧（V10.29.6） | 新（V10.29.7） |
| --- | --- | --- |
| 资源库照片 | 先 COS，COS 失败才回退飞书（二选一） | 先 COS，成功后再写飞书镜像（双写） |
| 资源库视频 | 只写飞书 | 先 COS（键换算到 `media-library/baseline/<文件名>`），再写飞书镜像 |
| 登记 `source` | COS 成功 → `upload-cos`，否则 `upload` | 同左（COS 成功即 `upload-cos`，读取优先 COS） |
| 单边失败 | COS 失败 → 静默降级 | COS 失败 → 提示「COS 未成功 N 项(已存飞书)」；飞书失败 → 提示「飞书镜像失败 N 项(COS 已存)」，仍登记 |
| 两边都失败 | 抛错 | 抛错，提示带首个原因 |

为什么两处都写：COS 给公有读直链（预览/播放快、不占飞书配额），飞书是历史读取链与**未配 STS 的设备/旧版 APK** 的唯一来源；任一通道全丢都会表现为「媒体看不见」。

## 关键设计：对象键换算 `_cosKeyOf`

照片与路径同构：`vehicle_images/<车型目录>/<文件>` → COS 键 = 路径。

视频**不同**：COS 视频键契约是 `media-library/baseline/<文件名>`
（见 `js/14-cos-transport.js#buildKey`、`scripts/process_media_delete_queue.py`
对 `vehicle_videos/*` → `baseline/<名>` 的映射）。

因此新增纯函数：

```js
function _cosKeyOf(path){
  if(/^vehicle_videos\//i.test(path)) return 'media-library/baseline/' + path.split('/').pop();
  return path;
}
```

三处必须用同一换算，否则会出现「传上去了但看不到 / 删不掉 / 替换无效」：

1. **写**：`onUploadFiles` → `TCG_COS.upload({ key: _cosKeyOf(rel) })`
2. **读**：`_assetUrl()` → `publicUrl(_cosKeyOf(path))`；`03-vehicles.mediaPhotoSrc` 与
   `06-media` 视频源⓪ 改为调 `MediaLibrary._assetUrl`（不再自己拼 `path`）
3. **删/替换**：`hardDelete` / `purgeFromTrash` / `onReplaceFile` 全部按 `_cosKeyOf` 删除与覆盖

这样与 CI 发布链（baseline）、删除队列、播放映射保持**同一契约**，不会在 `vehicle_videos/` 前缀下产生永远删不掉的孤儿对象。

## 变更文件

| 文件 | 变更 |
| --- | --- |
| `js/13-media-library.js` | 新增 `_cosKeyOf`；上传改双写（COS→飞书）+ 单边失败仍登记；`_assetUrl`、硬删、清空、替换统一按换算键；提示区分两条链路的降级 |
| `js/03-vehicles.js` | `mediaPhotoSrc` 改走 `MediaLibrary._assetUrl`（视频 COS 键≠路径） |
| `js/06-media.js` | 视频源⓪ 改走 `MediaLibrary._assetUrl`，`cosUrl===path` 时不当作直链 |
| `tests/test_v10292_media_cos_wiring.js` | 38 → 45 项：键换算、双写顺序、视频 baseline 键、单边失败仍登记、视频 purge 键 |
| 版本 | 10.29.7 / 102907 / `sw.js` 缓存换桶 / 关于页与 version.json 同步 |

## 部署影响

- **无需改 STS 策略**：视频写到 `media-library/baseline/`，`cos-sts` 与 `sts-service` 都已放行（10.29.6 已补 `media-library/history/*` 供替换备份）。
- **无需改删除队列**：视频路径 → `baseline/<名>` 的映射早已存在，键名一致即可删到。

## 验证

```
npm run test:all                              # 90/90 套件
node tests/test_v10292_media_cos_wiring.js    # 45 passed
npm run scan:secrets
```

限制说明：本环境无真实 COS / 飞书凭据，以上为 jsdom/桩验证，**未做真实跨网络端到端上传**。

真机确认顺序：数据同步页配好 STS → 资源库传一张照片（COS `vehicle_images/` + 飞书同名）→ 传一段视频（COS `media-library/baseline/` + 飞书 `vehicle_videos/`）→ 点「核对云端」应显示「云端✓」→ 播放视频应优先命中 COS 直链。

## 版本

- 10.29.7 / versionCode 102907 / stage=测试版（展示 `10.29.7 测试版`）
- 分支 `release/v10.29.7-test`（基于 `release/v10.29.6-test`），tag `v10.29.7-test`；`main` 不动
