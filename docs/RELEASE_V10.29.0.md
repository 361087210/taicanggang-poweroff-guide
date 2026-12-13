# V10.29.0 COS 图片/视频主源与端上直传版

> 一句话：资源库上传/删除/替换直连腾讯云 COS（STS 临时密钥 + 分块断点续传），照片视频默认走 COS 直链播放，失败自动回退本地/飞书/GitHub。
> 未配置 STS 时，上传与删除行为与 V10.28.6 完全一致。

## 背景与范围

- 现状：COS 只由 CI 脚本单向补传（只读备源），资源库上传仍走飞书；大视频弱网无断点，播放依赖 GitHub Release。
- 本版：把 COS 升级为图片/视频主源，并在端上补齐写能力（上传/删除/替换），同时保持"媒体故障不影响主流程"的既有原则。
- 涉及端：网页版、Android WebView、iOS WebView；云函数部署在腾讯云 SCF。

## 变更清单

| 类型 | 文件 / 能力 | 说明 |
| --- | --- | --- |
| 新增 | `cloudfunctions/cos-sts/` | SCF 签发 900 秒临时密钥；仅授权三个媒体前缀；`x-tcg-token` 口令 + 按 IP 限流 + CORS 白名单 |
| 新增 | `js/14-cos-store.js` | 5MB 分片、并发 3、`uploadId`/已传分片落本机实现断点续传；删除/HEAD/覆盖/签名 URL |
| 新增 | `vendor/cos-js-sdk-v5.min.js` | 官方 SDK 本地化，离线可用，不走 CDN |
| 新增 | `tests/test_v10287_cos_write.js` | 键契约、分片续传、STS 鉴权边界、播放源顺序 |
| 新增 | `docs/dev/22-COS端上直传与主源接入.md` | 部署、CORS、CAM 策略、验收、回滚 |
| 变更 | `js/13-media-library.js` | 上传优先 COS；预览走直链；替换同名覆盖并备份旧版；彻底删除即时清 COS |
| 变更 | `js/06-media.js` / `js/03-vehicles.js` / `js/00-bootstrap.js` | 照片与视频候选链 COS 优先，失败逐级回退本地 → 飞书 → GitHub |
| 变更 | `js/00-config.js` | 新增 `COS_BUCKET` / `COS_REGION` / `COS_STS_URL` / `MEDIA_COS_PRIMARY` |
| 变更 | `demo.html` / `js/01-state.js` | 同步中心新增「COS 直传」卡片（仅组长可见） |
| 变更 | `sw.js` | 预缓存端上模块与 COS SDK |
| 变更 | 版本七源 | 10.29.0 / versionCode 102900 |

## 数据与兼容

- 对象键契约不变：`vehicle_images/...`、`vehicle_videos/...`、`media-library/baseline/...`。
- 既有照片/视频引用无需迁移；未上传到 COS 的路径自然回退本地/飞书。
- 删除仍先写墓碑与队列：即使 COS 即时删除失败，CI 队列也会兜底；对"对象已不存在"幂等。
- 覆盖旧版本写入 `media-library/history/<时间>/<原键>`，不会静默丢旧文件。

## 部署要求（上线前必做）

1. 部署 `cloudfunctions/cos-sts`（步骤见 `docs/dev/22`），设置四个环境变量：
   `TCG_COS_SECRET_ID`、`TCG_COS_SECRET_KEY`、`TCG_COS_STS_TOKEN`、`STS_ALLOWED_ORIGINS`。
2. 配置桶 CORS：放行网页域名与 `capacitor://localhost`，方法含 `PUT/POST/DELETE/HEAD`。
3. 组长在「同步中心 → COS 直传」填写 STS 地址与口令，点「测试连接」应为连接正常。
4. 若暂不部署 STS：保持 `COS_STS_URL` 为空即可，旧行为不受影响。

## 验证

| 检查 | 结果 |
| --- | --- |
| `node scripts/check_version_consistency.js` | 通过（10.29.0 / 102900） |
| `node tests/test_v10287_cos_write.js` | 51 passed / 0 failed |
| `node tests/test_v10281_cos_source.js` | 通过（查看器改为 COS → 本地 → 飞书） |
| `npm run test:all` | 88 / 88 通过 |
| `npm run test:coverage-gate` | 95.77% ≥ 95% |
| 真机上传/续传/替换/回收站 | **需部署 STS 后按 `docs/dev/22` 22.8 验收**（本次未在真实桶上执行写操作） |

## 风险与回滚

- 端上口令可从 APK 提取，但只能换到三前缀的 900 秒临时密钥，不含桶级管理权限；异常时轮换 `TCG_COS_STS_TOKEN`。
- 回滚：清空 `COS_STS_URL`（或关闭云函数）→ 上传/删除回到飞书 + CI；`MEDIA_COS_PRIMARY: false` → 播放恢复本地/Release 优先。
- 公有读桶便于播放；敏感素材不应放入该桶。

## 发布后检查

- 云函数与 API 网关可访问，`OPTIONS` 预检 204，错误口令 401。
- 上传 1 张照片与 1 个 >5MB 视频；断网重传能续；替换后 `media-library/history/` 有旧版本。
- Android / iOS 构建成功，回写 `version.json` 的 `downloadUrl` 与 `apkSize` 实际值。
- Pages 线上版本号为 10.29.0。
