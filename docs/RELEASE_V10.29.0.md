# V10.29.0 COS 端上直传与主源接入版

> 一句话：新增腾讯云 COS 作为媒体主源，支持照片/视频在 App 端直传、删除、替换与播放；永久密钥零下发，未配置 STS 时自动回退到 V10.28.6 行为。

## 背景与范围

- 目标：把 COS 从「只读播放源」升级为「可写主源」，让编辑者在 App 内即可完成媒体资产的上传 / 删除 / 替换 / 播放，不再依赖仓库发版或飞书文件夹中转。
- 影响端：网页版（GitHub Pages）、Android、iOS（同一套静态资源）。
- 非目标：不替换既有飞书数据同步通道；未部署云函数前上传仍走飞书，行为不变。

## 架构（为什么必须有服务端）

本 App 是静态 Pages + Cordova，没有常驻后端；COS 桶 `tcg-poweroff-guide-1539213542` 为 public-read / private-write。
永久 SecretKey 绝不能下发到客户端（仓库有 `scan:secrets` 门禁 + `SECURITY.md` 零密钥策略），因此写入只能靠服务端用永久密钥换发**最小权限 + 短 TTL** 的临时凭证：

```
App 端 ──x-tcg-token──> SCF cos-sts ──(永久密钥)──> 腾讯云 STS
  │                          │
  │<── 900s 临时密钥 ────────┘
  │
  └── cos-js-sdk-v5 ──> COS (PutObject / Multipart / DeleteObject)
```

安全控制：
- **最小权限**：STS policy 仅放行 `vehicle_images/`、`vehicle_videos/`、`media-library/` 三个前缀的写 / 删 / 分片动作。
- **短 TTL**：凭证 900 秒过期；token 泄露也只能在窗口期内写限定前缀。
- **鉴权**：请求头 `x-tcg-token` 与服务端环境变量比对（不用 `Authorization`，避免与网关 Allow-Headers 冲突）。
- **限流**：单 IP 滑动窗口 30 次 / 60 秒。
- **CORS**：仅放行配置的 App 来源，不放行 `*`。

## 变更清单

| 文件 | 说明 |
| --- | --- |
| `cloudfunctions/cos-sts/` | 新增 SCF 云函数：STS 签发 + CORS + 限流 + 最小权限策略；纯函数挂 `__test` 可单测 |
| `js/14-cos-store.js` | 新增客户端模块：≤5MB putObject、>5MB 分片(5MB/并发3)、断点续传、删除、查头、复制(版本备份)、签名 URL、设置页 |
| `vendor/cos-js-sdk-v5.min.js` | 新增官方 UMD 构建（1.10.1），提供 `window.COS` |
| `js/00-config.js` | 新增 `COS_BUCKET` / `COS_REGION` / `COS_STS_URL` / `MEDIA_COS_PRIMARY` |
| `js/00-bootstrap.js` | 新增 `mediaCosObjectUrl` / `mediaCosPrimary` / `mediaPhotoSrc`；版本升 10.29.0 |
| `js/03-vehicles.js` | 详情照片 / 列表缩略图 / 视频封面优先走 COS（`mediaPhotoSrc`），失败回退 |
| `js/06-media.js` | 未登记视频新增 `cos-object` 候选源；测试环境 `typeof` 守卫 |
| `js/13-media-library.js` | 上传 / 替换 / 删除接入 CosStore（带回退）；导出 `replaceFlow` / `onReplaceFile` / `_cosReady` 等 |
| `js/01-state.js` | 同步页 COS 配置卡片仅编辑者可见 |
| `demo.html` | 加载 14-cos-store；同步页新增 STS 地址 / 令牌输入与连通性测试 |
| `sw.js` | 预缓存新增 14-cos-store + vendor SDK；缓存名升 10.29.0 |
| `tests/test_v10287_cos_write.js` | 新增 73 断言：键契约、最小权限 policy 动作、STS 鉴权/限流/CORS、分片计划、断点续传门控、未配置降级、替换流守卫 |
| `tests/test_v10288_cos_store_coverage.js` | 新增 61 断言（vm 归因加载完整 js/14）：覆盖 COS 写链路全部分支，顺带揪出并修复 `_multipartUpload` 并发竞态 |
| `tests/test_v10289_media_library_cos_branches.js` | 新增 34 断言（vm 归因加载完整 js/13）：覆盖上传 COS-first / 失败回退 / 登记失败回滚、硬删、回收站清空、替换备份还原的 cos 分支 |
| `docs/dev/22-COS端上直传与主源接入.md` | 新增部署与联调手册 |

## 兼容性

- **未配置 `COS_STS_URL`**：`CosStore.isConfigured()` 为 false，所有写操作 reject，资源库上传自动回退飞书通道，行为与 V10.28.6 逐字节等价。
- **主源开关 `MEDIA_COS_PRIMARY`**：开启时详情照片 / 视频封面优先 COS，加载失败依次回退本地 → 飞书，不丢展示。
- **Android 7 WebView**：`js/14-cos-store.js` 强制 ES5 写法（不用 `?.` / `??` / 箭头 / 模板串 / async-await），保证低版本 WebView 可直接解析。

## 部署与联调（需用户提供腾讯云凭据）

详见 `docs/dev/22-COS端上直传与主源接入.md` §22.3，核心三步：

1. ~~在腾讯云 SCF 部署 `cloudfunctions/cos-sts`~~ **进行中**：桶 CORS 已配置并验证；SCF 函数创建因子账号 API 密钥被后端 `ResourceNotFound.Role` 拒绝，改走控制台「COS 来源」部署（包已备好在 `cos://tcg-poweroff-guide-1539213542/_deploy/cos-sts.zip`）。
2. ~~在 COS 桶控制台配置 CORS~~ **已完成**（2026-12-13 经 API 配置并经预检验证）。
3. App「数据同步」页填写云函数 URL 与 `TCG_COS_TOKEN`，点「测试连接」通过后即可上传。

> 凭据不在仓库、不下发客户端；`TCG_COS_TOKEN` 仅存在编辑者本机 localStorage。

## 验证

| 检查 | 结果 |
| --- | --- |
| `npm run test:all` | 全绿 90/0（含新增 test_v10287 / v10288 / v10289） |
| `npm run test:coverage-gate` | 96.11% 通过（≥95%；js/14 98.62%、js/13 86.37%） |
| `npm run test:version` | 版本一致性通过 |
| `npm run scan:secrets` | 无密钥泄露 |
| 端到端上传 / 播放 | 桶侧就绪；待 SCF 函数控制台部署后真机联调（见 docs/dev/22 §22.6） |
