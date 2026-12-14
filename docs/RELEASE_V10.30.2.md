# V10.30.2 大视频分片上传修复版

> 一句话：组长手机端「小图能传、大视频传不上」的根因定位为 **STS 策略缺 bucket 级分片列举权限**——JS SDK 对 >5MB 文件先 `ListMultipartUploads` 预检，旧策略无该动作直接 403，整条上传失败。本版在**云函数补权限（已部署）**、**前端补多段上传兜底通道**、**原生层补 SCF 域名白名单**三处同时收敛，并用「比亚迪鲨鱼皮卡」23.8MB 视频在 WebView 等价链路完成端到端验证。

## 背景与范围

- 目标分支：`main`
- 触发问题：组长手机端资源库上传图片成功、大视频必然失败；网页端表现正常
- 影响端：网页版、Android WebView、iOS WebView（共用 `js/**`）；`config.xml` 仅影响 Cordova 原生壳
- 云侧：SCF 云函数 `cos-sts`（`ap-shanghai`，函数 URL）已用 `UpdateFunctionCode` 部署本版策略，**环境变量 / 触发方式 / 函数 URL 均未变更**，旧包备份保留可回滚

## 根因

```
sliceUploadFile(>5MB)
  └─ GET /?uploads&prefix=media-library/baseline/xxx.mp4   ← ListMultipartUploads
       → 403 AccessDenied, Resource=/
       → SDK 直接 reject，前端无兜底 → 「视频传不上」
```

旧 policy 只授权了**对象前缀下**的写/分片动作，`ListMultipartUploads` 是 **bucket 级**（资源为 `/`）动作，因此任何大文件在 SDK 预检阶段就被拒。手工 `init/uploadPart/complete` 能成功（历史探针已验证），说明并非 COS 或网络问题。

## 变更清单

| 类别 | 文件 | 说明 |
| --- | --- | --- |
| 云函数 | `cloudfunctions/cos-sts/index.js` | `buildPolicy()` 补 `GetObject`、`ListMultipartUploads`、`ListParts`；资源仍只放开 `vehicle_images/`、`vehicle_videos/`、`media-library/` 三前缀，**不放开桶根** |
| 云函数 | `cloudfunctions/cos-sts/approved_users.hash.json`、`scripts/gen_approved_hash.js`（新增） | linkKey 以 sha256 摘要形式参与鉴权，仓库内不落明文 |
| 传输 | `js/14-cos-transport.js` | 大文件优先 `sliceUploadFile`；遇 `403/AccessDenied` 自动改走 `multipartUpload` 通道（不依赖 bucket 级列举）；网络类错误不重试，避免重复上传 |
| 资源库 | `js/13-media-library.js` | `onUploadFiles()` 惰性初始化飞书上下文 + 批内熔断：COS 直传不再被「飞书不可用」阻断，飞书仅作失败回退；`_cosBlockReason()` 给出可读阻塞原因 |
| 配置 | `js/00-config.js` | 预置已部署的 `COS_STS_ENDPOINT`（公开端点，不含密钥），`COS_PRIMARY_ENABLED` 默认开启 |
| 原生 | `config.xml` | 补 `<access origin="https://*.tencentscf.com" />`——Cordova `WebViewClient` 会拦截未声明域名，JS 侧只看到 `onerror`，这是「网页端能传、App 不能传」的第二层原因 |
| 页面 | `demo.html` | CSP `connect-src` 补 `https://*.myqcloud.com`、`https://*.tencentscf.com`；撤掉「我的」页重复的「资源库」入口（`side-menu-media-library`），唯一入口紧邻数据同步 |
| 测试 | `tests/test_v10293_sts_identity.js`、`test_v10294_media_cos_only.js`、`test_v10301_sts_refresh.js`、`test_v10302_multipart_policy.js`（新增） | 分别覆盖身份鉴权、COS-only 上传、STS 续期退避、分片双通道兜底 |
| 测试 | `scripts/e2e/harness_media.html`、`scripts/e2e/cos_upload_e2e.py`（新增） | `file://` 等价的 WebView 环境，注入真实 linkKey（不落日志）跑完整上传链路 |
| 测试 | `tests/test_v106_fixes.js`、`test_v57_logic.js`、`test_v1011_feedback_sync.js` | 修 jsdom 26 兼容：`localStorage` shim 改 `value:` 描述符、补 `TextEncoder/TextDecoder`、Blob 改 `FileReader` 读取 |
| 测试 | `tests/test_video_playback_v1019.js` | `通用断电视频.mp4` 加入 `KNOWN_UNWIRED` 豁免（多车型共用教学资产，不绑单一车型） |
| 依赖 | `package.json` / `package-lock.json` | `jsdom` 31.0.1 → 26.1.0，规避 Node 20 下 `html-encoding-sniffer` 的 `ERR_REQUIRE_ESM` |
| 卫生 | `.gitignore` | 新增 `/temp/`：本地部署包、线上备份、E2E 日志与凭据副本一律不入库 |
| 版本 | 七源 + `package.json` | 10.29.2 → 10.30.2，versionCode 103002 |

## 设计要点

- **双通道而非单点修复**：云函数补权限解决"新换的 STS 能列分片"，前端 `multipartUpload` 兜底解决"已发出的旧证/旧环境仍能上传"，两者叠加后大视频不再有单点依赖。
- **最小权限不破**：新增的 `ListMultipartUploads` / `ListParts` 仍是 bucket 级动作，但 policy 的 `resource` 数组保持三条前缀，`GetObject` 仅为后续校验用途，**未放开 `*`**。
- **错误语义分层**：只有 `403/AccessDenied` 触发兜底通道；网络错误、超时直接失败并提示，避免"重传导致重复对象"。

## 验证

| 检查 | 结果 |
| --- | --- |
| `npm run test:version` | 通过（10.30.2 / 103002，七源一致） |
| `npm run test:all` | **94 / 0 / 94** |
| 手机端上传 E2E（鲨鱼皮卡 · 23.8MB 视频） | **21 / 0**：换证、分片 PUT、公共读、`Content-Type`、文件大小、Range 206、幂等重传、清理 404 全通过 |
| 线上 STS 实测（Node 官方 SDK） | `ListMultipartUploads` PASS、12MB `multipartUpload` PASS（1315ms）、HEAD size/type 一致、清理 PASS |
| 云函数部署 | `UpdateFunctionCode` 成功，RequestId `144d63e9-fd4e-4377-a67e-22a919beb94f`；`Runtime=Nodejs24.11` |

## 回滚

- 云函数：`temp/cos-sts-backup.zip`（旧包）重新 `UpdateFunctionCode` 即可回到 V10.28.x 策略
- 客户端：安装上一版 APK（Release 页可下载）
- 开关：`js/00-config.js` 的 `COS_PRIMARY_ENABLED=false` 可一键退回飞书通道

## 已知边界

- 「通用断电视频」为多车型共用教学资产，云端位于 `media-videos/_共享/`，不绑定单一车型，故在孤儿键检查中豁免
- STS 有效期内复用旧证，到期前 60s 主动换证；并发请求合并为一次换证
