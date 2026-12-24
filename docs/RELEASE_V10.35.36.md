# V10.35.36 发布说明

发布日期：2026-12-24
版本号：10.35.36 / versionCode 103536

## 一、本版要解决的问题

现场反馈：车辆详情页点开教学视频后仍然"无法播放"。V10.35.35 虽然修掉了 10bit HEVC 视频在安卓 WebView 上的解码失败，并清理了历史测试车型，但真机详情页依旧播不出来。本版把排查从"云端媒体是否存在"推进到"详情页实际取链与播放"，修掉三处真实断链点。

## 二、根因与修复

### 1. 资源库裸资产名取不到直链（主因）

详情页拿到的视频引用存在三种形态：

| 形态 | 示例 |
| --- | --- |
| 车型目录路径 | `vehicle_videos/比亚迪海豚DOLPHIN(低配)/比亚迪海豚_低配.mp4` |
| 资源库路径 | `media-library/baseline/tcgv_31d9a7e1f6.mp4` |
| 裸资产名 | `tcgv_31d9a7e1f6.mp4` |

旧逻辑 `mediaDirectUrls(fileName)` 只查 `MEDIA_DIRECT_ASSETS` 内联映射表，键是原始中文名。凡是资源库上传或同步回写后变成 `tcgv_*.mp4` 的引用，映射表里查不到 → 候选链为空 → 只能落到飞书云端源，网页端与无密钥环境必然失败。

修复：`mediaDirectUrls` 对 `/^tcgv_[0-9a-z]+(_\d+)?\.mp4$/i` 直接按 COS 与 GitHub Release 双源构造候选直链，不再依赖映射表命中。

### 2. `media-library/` 前缀未被识别为 COS 托管

`MediaLibrary._cosManaged(path)` 只认登记表行，导致资源库路径被当成"本地相对路径"，走了必然失败的本地打包源。

修复：`_cosManaged` 将 `media-library/` 前缀直接判定为 COS 托管。

### 3. APK 内本地首源必然失败

发版 APK 的 `assets/www/vehicle_videos/` 与 `assets/www/media-library/` 实际为空（视频不进包），但播放链仍把"本地相对路径"当第一源，每次播放先撞一次必然的 404/加载失败，部分 ROM 在连撞后直接给出"无法播放"。

修复：`js/06-media.js` 新增 `MEDIA_LOCAL_ASSET_ENABLED=false`，App 内首源直接使用官方公网直链。

### 4. 失败空态增加诊断信息

现场只会反馈"播不了"，无法区分是取链为空、网络不可达还是解码失败。现在失败空态底部增加一行极小字诊断：

```
诊断 v10.35.36: 4@tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com / 4@github.com
```

其中 `4` 为 MediaError code，`no-direct-chain` 表示取链为空。现场截图即可定位。

## 三、验证

| 项目 | 结果 |
| --- | --- |
| `npm run test:video` | 58 通过 / 0 失败 |
| `npm run test:all` | 146 通过 / 0 失败 |
| 详情页视频引用取链审计（App WebView 内） | 100 车型 / 49 条视频引用，空链 0，首源非 https 0 |
| 资源库视频候选链加载（App WebView 内） | 48 / 48 成功加载 metadata |
| 真实详情页点击播放（模拟器 App 内） | `openVehicleDetail → openVideoPlayer` 成功，1280x720，currentTime 推进，源为 COS 直链 |

## 四、升级提示

本版必须重新安装 APK 才会生效：修复全部在打包进 APK 的 `js/` 内，网页端 `file:///android_asset/www/` 加载的是包内代码，不会被热更新替换。安装前请先在"我的"页确认版本号为 10.35.36。

若升级后仍无法播放，请把失败空态底部那行"诊断"信息截图反馈，可直接定位到具体失败源与错误码。
