# 22. COS 端上直传与主源接入：部署与联调手册

> 适用版本：V10.29.0 及以后。本文是把「COS 从只读播放源升级为可写主源」真正跑起来的操作手册。
> **核心红线**：永久 SecretKey 只存在于云函数环境变量，绝不进仓库、绝不下发客户端。

## 22.1 架构总览

```
App 端(静态 Pages / Cordova)
   │ ① 请求头 x-tcg-token: <编辑者本机令牌>
   ▼
SCF 云函数 cos-sts (Node 18, 公网访问)
   │ ② 校验 x-tcg-token == 环境变量 TCG_COS_TOKEN
   │ ③ 用 COS_SECRET_ID/KEY 调用腾讯云 STS, 签发 900s 临时凭证
   │    policy 仅放行: vehicle_images/  vehicle_videos/  media-library/  前缀的写/删/分片
   ▼
App 端 cos-js-sdk-v5 用临时凭证直传 COS
   └─ ≤5MB putObject; >5MB 分片(5MB/并发3/可断点续传)
```

为什么必须有服务端：本 App 是纯静态应用，没有常驻后端；COS 桶为 public-read / private-write。若把永久密钥放进客户端，任何人反编译 APK 就能写满整个桶。SCF 是「用永久密钥换发短 TTL 最小权限临时凭证」的唯一合规路径。

## 22.2 前置准备（需用户提供，不在本仓库范围）

1. 腾讯云账号，已开通 **对象存储 COS** 与 **云函数 SCF**。
2. 桶 `tcg-poweroff-guide-1539213542`（region `ap-shanghai`），权限：公有读私有写。
3. 一对子账号密钥 `SecretId` / `SecretKey`，**仅授予该桶的写权限**（不要用主账号密钥）。
4. 自选一个共享令牌字符串 `TCG_COS_TOKEN`（App 端与云函数环境变量一致即可，用于区分合法调用，建议 ≥32 位随机串）。

> 以上凭据由用户在腾讯云控制台 / 密钥管理中获取，**不要贴到本仓库的任何文件、Issue、PR 里**。仓库有 `npm run scan:secrets` 门禁与 `SECURITY.md` 零密钥策略，命中即 CI 失败。

## 22.3 部署 SCF 云函数 cos-sts

> **部署状态（2026-12-13）**：桶侧 CORS 已配置并经预检验证（见 §22.4）；STS 签发链路已用真实凭据本地验证通过。**函数创建被阻塞**：用子账号 API 密钥调 `CreateFunction` 一律返回 `ResourceNotFound.Role`（ZipFile/Cos 代码源、default/TCB 命名空间、`SCF_ExecuteRole`/`TCB_QcsRole`/空 Role 均尝试过；`CopyFunction` 可过角色检查但源函数是 TCB 托管元数据，复制报 `Stamp取值与规范不符`）。判定为 SCF 后端对子账号密钥的怪癖，与权限无关（该子账号持 AdministratorAccess）。**改为控制台部署**，包已备好在桶内：`cos://tcg-poweroff-guide-1539213542/_deploy/cos-sts.zip`，走 §22.3.3「COS 来源」一步即可。

### 22.3.1 本地校验（无需凭据）

```bash
cd cloudfunctions/cos-sts
npm install --omit=dev   # 装 qcloud-cos-sts 依赖
cd /workspace
npm run -s test:v10287-cos-write       # 服务端纯函数+客户端契约 73 断言
npm run -s test:v10288-cos-store-coverage  # js/14 写链路全分支 61 断言
```

### 22.3.2 打包

```bash
cd cloudfunctions/cos-sts
zip -r ../cos-sts.zip index.js package.json node_modules serverless.yml .gitignore
```

> `node_modules` 必须包含 `qcloud-cos-sts`（云函数运行时 `main()` 内 `require`，未安装会报 MODULE_NOT_FOUND）。

### 22.3.3 在 SCF 控制台创建并配置

1. **新建函数**：名称 `cos-sts`，运行环境 **Node.js 18**，部署方式「**对象存储 COS 来源**」（桶 `tcg-poweroff-guide-1539213542`，路径 `_deploy/cos-sts.zip`；或「本地上传 zip 包」上传 `cos-sts.zip`）。
2. **执行方法**：`index.main`（与 `serverless.yml` 声明一致；⚠️ 早期文档误写为 `index.main_handler`）。
3. **超时**：建议 10 秒（STS 调用通常 <1s，留足余量；不要用 900s，那是凭证 TTL，不是函数超时）。
4. **环境变量**（函数配置 → 环境变量；⚠️ 变量名以 `index.js` 实际读取为准）：

   | 变量名 | 示例 | 说明 |
   | --- | --- | --- |
   | `COS_SECRET_ID` | `AKIDxxxxxxxxxxxxxxxx` | 子账号 SecretId |
   | `COS_SECRET_KEY` | `xxxxxxxxxxxxxxxxxxxxxxxx` | 子账号 SecretKey |
   | `TCG_COS_TOKEN` | `自定的≥32位随机串` | 与 App 端填写的令牌一致 |
   | `TCG_CORS_ORIGINS` | `https://361087210.github.io,http://localhost,https://localhost,file://,null` | App 来源白名单，逗号分隔（⚠️ 早期文档误写为 `COS_ALLOWED_ORIGINS`，代码不读那个名字） |
   | `COS_BUCKET` | `tcg-poweroff-guide-1539213542` | 可省略，代码有默认值 |
   | `COS_REGION` | `ap-shanghai` | 可省略，代码有默认值 |

   > 限流参数（30 次/60s 单 IP 滑动窗口）是 `index.js` 内部常量，暂无环境变量覆盖；桶 APPID 由代码从桶名解析，无需配置。

5. **触发器**：创建「API 网关触发器」，开启**公网访问**，记录生成的访问 URL（形如 `https://xxxxxxxxx.ap-shanghai.apigw.tencentcs.com/release/cos-sts`）。这就是 App 端要填的 `COS_STS_URL`。
6. **网关 CORS**：在 API 网关的「CORS 配置」里允许 `OPTIONS` 方法（预检），允许头 `x-tcg-token`。

> 若用 `serverless.yml` 部署（需安装 `serverless` + 腾讯云组件），环境变量需在部署时通过 `--param` 或 `.env` 注入，**不要把密钥写进 serverless.yml 提交**。

### 22.3.4 部署后冒烟（命令行，无需 App）

```bash
# 不带 token → 应返回 401
curl -i "$COS_STS_URL"
# 带正确 token → 应返回 200, body 含 tmpSecretId/tmpSecretKey/sessionToken
curl -s -H "x-tcg-token: $TCG_COS_TOKEN" "$COS_STS_URL" | head -c 400
```

## 22.4 配置 COS 桶 CORS

在 COS 控制台 → 桶 `tcg-poweroff-guide-1539213542` → 安全管理 → **跨域访问 CORS** → 添加规则：

| 项 | 值 |
| --- | --- |
| 来源 Origin | `https://361087210.github.io`（⚠️ 真实 Pages 来源，早期文档误写为 `taicanggang.github.io`；及测试用 `http://localhost` / `https://localhost` / `file://`） |
| 允许方法 | `GET`, `PUT`, `POST`, `DELETE`, `HEAD` |
| 允许 Headers | `*`（或显式 `x-cos-*, authorization, content-type`） |
| 暴露 Headers | `ETag`（分片完成需要） |
| 超时 Max-Age | `600` |

> **状态（2026-12-13）：已通过 API（`PUT /?cors`）配置并验证生效** —— 模拟浏览器预检 `OPTIONS` 返回 200 且带 `Access-Control-Allow-Origin: https://361087210.github.io` / `Access-Control-Expose-Headers: ETag`，匿名公有读 200。无需再到控制台重复配置。

> 云函数侧的 CORS 白名单（22.3.3 `COS_ALLOWED_ORIGINS`）是对 STS 签发接口的来源限制；桶侧 CORS 是对直传 COS 的来源限制。**两处都要配**，缺一不可。

## 22.5 App 端配置与连通性测试

1. 打开 App → 「数据同步」页 → 找到 **COS 主源配置** 卡片（仅编辑者/组长可见）。
2. 填写：
   - **STS 云函数 URL**：22.3.3 第 5 步的公网 URL。
   - **访问令牌**：与 `TCG_COS_TOKEN` 环境变量一致的字符串。
3. 点「**测试连接**」：
   - 成功 → 提示「连接成功」，`CosStore.isConfigured()` 变为 true，上传按钮走 COS。
   - 失败 → 按提示检查 URL / 令牌 / 网络。
4. 配置保存在本机 `localStorage`，**不随账号同步、不上传云端**（令牌仅编辑者本人持有）。

> 桶名 `tcg-poweroff-guide-1539213542` / region `ap-shanghai` 已硬编码在 `js/00-config.js`，无需在 App 端填写。如需改桶，改配置后重新发版。

## 22.6 端到端冒烟（真机 / 浏览器）

| 步骤 | 操作 | 预期 |
| --- | --- | --- |
| 上传照片 | 资源库选一张 <5MB 图片上传 | 列表出现 `source=upload-cos`；`CosStore.head(key)` 返回 200；详情页能显示 |
| 上传大视频 | 传一个 >5MB 视频 | 走分片，进度推进；断点续传（刷新页面后继续）应接续 |
| 删除 | 硬删一条 COS 托管资产 | COS 对象被删除（`head` 返回 404/NoSuchKey = 成功）；列表移除 |
| 替换 | 对一条 COS 托管资产点「替换」选新文件 | 旧版本出现在 `media-library/history/`；新内容生效 |
| 播放 | 详情页点开 COS 上传的视频 | 视频从 COS 公有读直链播放 |
| 回退 | 清空 STS URL 后再上传 | 自动走回飞书通道，行为与 V10.28.6 一致 |

## 22.7 回滚与降级

| 场景 | 操作 | 效果 |
| --- | --- | --- |
| 紧急关闭 COS 主源 | 同步页把 STS URL 清空并保存 | `isConfigured()===false`，所有写回退飞书，行为 = V10.28.6 |
| 只关播放主源 | 改 `js/00-config.js` 的 `MEDIA_COS_PRIMARY=false` 重新发版 | 展示仍走本地/飞书，但已上传 COS 的资产仍可被删除/替换 |
| 完全下线 | SCF 控制台删除/禁用函数 | 端上「测试连接」失败，自动降级；已上传 COS 的文件仍可公有读播放 |

> 已上传到 COS 的历史资产不会因回滚消失（桶里对象还在）；若需清理，用 `scripts/verify_cos_upload.js` 抽样核对后手动或脚本删除。

## 22.8 常见问题排查

| 现象 | 可能原因 | 排查 |
| --- | --- | --- |
| 测试连接失败 401 | `x-tcg-token` 与环境变量 `TCG_COS_TOKEN` 不一致 | 核对两端字符串完全一致（含大小写） |
| 测试连接失败 404 | 网关 URL 错 / 函数未部署 / 路径不对 | 22.3.4 命令行 curl 先验证 |
| 上传 403 AccessDenied | STS policy 不含该动作 / 前缀 | 跑 `npm run test:v10287-cos-write` 确认 policy 含 PutObject/分片；核对对象键前缀在 3 个白名单内 |
| 上传分片 CompleteMultipartUpload 403 | policy 漏 `CompleteMultipartUpload` | 同上；v10287 A11 断言覆盖 |
| 浏览器报 CORS 错误 | 桶侧或网关侧 CORS 未配 | 22.4 + 22.3.3 第 6 步；浏览器 DevTools Network 看预检 OPTIONS 响应 |
| 上传后列表不显示 | `registryAdd` 写入失败触发回滚删了刚传的文件 | 看控制台 `[资源库] 回滚删除失败` 日志；检查 localStorage 配额 |
| 替换后旧版本找不到 | `media-library/history/` 不在白名单 → copy 被拒 | v10287 已覆盖前缀放行；核对桶 policy 未被人为收紧 |
| Android 7 上传报错 | `js/14-cos-store.js` 用了高版本语法 | 该文件强制 ES5；若被改动，`node --check` + grep `\?\.\|=>\|` 验证 |

## 22.9 安全自检清单（每次部署 / 发版前）

- [ ] `npm run scan:secrets` 全过，仓库无任何 SecretId/SecretKey 明文
- [ ] `TCG_COS_TOKEN` 仅出现在云函数环境变量与编辑者本机 localStorage
- [ ] 子账号密钥权限最小化：仅目标桶、仅写动作
- [ ] STS policy 不含 `*` 资源、不含 GetObject（桶已公有读）
- [ ] CORS 不放行来源 `*`
- [ ] `npm run test:v10287-cos-write` 73/0、`npm run test:all` 全绿
- [ ] `apkSize` 已按实际 APK 字节回写 `version.json`（非占位值）
