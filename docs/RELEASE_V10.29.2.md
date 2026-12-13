# V10.29.2 COS 主源接线版

> 一句话：把**已部署并全链路验证的 cos-sts 云函数**接入 V10.29.1 的 `TCG_COS` 门面（tcg 协议适配器），资源库上传 / 删除 / 替换接线 COS-first（失败自动回退飞书），展示链优先 COS 公有读直链。**未配置 STS 时所有行为与 V10.29.1 逐字节等价**；`COS_PRIMARY_ENABLED` 总开关维持默认关闭，数据同步中心入口不变。

## 背景与范围

- 目标分支：`main`
- 云侧现状（本版前置，已就绪）：SCF 云函数 `cos-sts` 已部署（函数 URL，`GET + x-tcg-token`，STS 900s 最小权限，policy 仅放行 `vehicle_images/`、`vehicle_videos/`、`media-library/` 三前缀写删分片动作，不含 GetObject——桶公有读）；桶 CORS 已配置并经浏览器级预检验证；端到端探针 7/0（签发 → 白名单内 PUT/HEAD/DELETE → 白名单外 403 反证）
- 影响端：网页版、Android WebView、iOS WebView（共用 `js/**`）
- 行为变化：仅在"数据同步页录入 STS URL + 令牌"后生效；未配置时零行为差异

## 变更清单

| 类别 | 文件 | 说明 |
| --- | --- | --- |
| 传输 | `js/14-cos-transport.js` | `getCredentials` 双协议：本机有令牌 → tcg 协议（`GET + x-tcg-token`，响应 `sessionToken` 映射 `securityToken`，服务端时间校准 `timeOffset`）；否则 linkKey 协议（sts-service，未来部署后自动启用）。端点/令牌经 `setStsOverride` **内存注入**，新增 `getStsConfig` / `testConnection` |
| 入口 | `js/15-cos-sync.js` | 数据同步设置区新增「COS 主源（STS）配置」卡片（仅组长）：URL/令牌只存本机 localStorage，保存后注入门面；「测试连接」一键验证 |
| 资源库 | `js/13-media-library.js` | 上传 COS-first（`_cosReady()` 判定，失败自动回退飞书通道，登记失败回滚删 COS 对象）；硬删即时删 COS 对象（尽力而为，队列兜底）；回收站彻底删除走 COS 分支（不再要求飞书文件句柄）；新增原地替换 `replaceFlow` / `onReplaceFile`（旧对象经公有读拉回备份到 `media-library/history/`，覆盖失败自动还原），预览面板对 COS 托管资产出现「替换文件」按钮；导出 `_cosReady` / `_cosManaged` / `_assetUrl` |
| 展示 | `js/03-vehicles.js` | 新增 `mediaPhotoSrc(path)`：登记表里 COS 托管（`source=upload-cos/cos-upload`）的资产主源走公有读直链；列表缩略图与详情照片格接线；失败仍落 `imgLoadError` / `thumbImgError` 回退链 |
| 展示 | `js/06-media.js` | 新增 `_isCosManagedPath`；照片查看器主源直链；视频播放新增**源⓪**——COS 托管视频优先公有读直链（本地/Release/jsDelivr 均无对应文件），失败回原源链 |
| 页面 | `demo.html` | 引入 `vendor/cos-js-sdk-v5.min.js`（1.10.1 UMD）；同步设置区新增 STS 配置卡片 |
| 依赖 | `vendor/cos-js-sdk-v5.min.js`（新增） | 官方 SDK 1.10.1 本地化，web 适配器依赖 `window.COS` |
| 云函数 | `cloudfunctions/cos-sts/`（恢复入库） | 已部署函数源码从桶内 `_deploy/cos-sts.zip` 取回归档（含 proxy 修复：不透传 proxy，qcloud-cos-sts 的 proxy 处理在空串/任意值下会 `ENOTFOUND undefined`，SCF 内网直连无需代理） |
| 测试 | `tests/test_v10292_media_cos_wiring.js`（新增，`test:v10292-media-cos-wiring`） | 30 断言（vm 归因加载完整 js/13）：助手分支 / 硬删 / 回收站 / 替换备份还原与守卫 / 上传 COS-first / 失败回退 / 登记失败回滚 / 未配置 STS 等价性 |
| 测试 | `tests/e2e_harness.js` | `inlineDeferScripts` 跳过 `vendor/` UMD（SDK 顶层执行依赖浏览器全局，vm 沙箱必崩），修复 `test:runtime` |
| 版本 | 七源 + `package.json` | 10.29.1 → 10.29.2，versionCode 102902 |

## 设计要点

- **双协议并存**：tcg 协议（共享令牌，编辑者本机录入，已上线）与 linkKey 协议（`sts-service/`，按用户角色最小授权，未部署）由"是否有令牌"自动选择；sts-service 部署后无需改客户端即可切换。
- **红线不破**：`test_v10291` 断言"门面非注释代码零 localStorage 引用"继续成立——持久化只发生在 `15-cos-sync`（令牌是编辑者本机的共享凭据，不入仓库、不随账号同步），门面内存驻留。
- **替换不用 COS copyObject**：已部署 STS policy 不含 CopyObject（最小权限），桶公有读使"拉回再传"零额外授权，语义等价且被 30 断言守住。
- **上传回退链**：COS 失败 → 飞书通道 → 登记失败则删除刚上传的云端对象（防孤儿），与 V10.28.6 语义一致。

## 验证

| 检查 | 结果 |
| --- | --- |
| `npm run test:version` | 通过（10.29.2 / 102902，七源一致） |
| `test:v10292-media-cos-wiring` | 30/0 |
| `test:cos-runtime` | 40/0（红线：门面非注释代码零 localStorage） |
| 云侧冒烟 | 函数 URL 四项（401/200/401/204）+ 端到端 7/0（含白名单外 403 反证） |
| `npm run test:all` | 与基线一致（既有 5 个失败均为 V10.29.1 遗留，与本版无关；`test:runtime` 经 vendor 内联修复由红转绿） |
| `npm run scan:secrets` | 通过，无密钥泄露（令牌只存编辑者本机） |

## 上线前置

1. 编辑者本机：数据同步页 → COS 主源配置 → 填函数 URL 与访问令牌 → 测试连接通过
2. 真机端到端：上传 / 删除 / 替换 / 播放 / 回退（未配置 STS 时应与 V10.29.1 完全一致）
3. APK 构建后按实际包体回写 `version.json` 的 `apkSize`
