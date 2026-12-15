# 配置方案总纲：GitHub / 飞书 / 腾讯云 COS

> 适用版本：V10.31.0（versionCode 103100）
> 文档性质：工程配置说明书 + 排障手册
> 安全红线：**本文档不包含任何密钥明文**。所有机密项只写"名称 / 用途 / 存放位置 / 轮换方式"，值一律以 `<占位符>` 表示，实际值存放于本机凭据文件与 CI Secrets。

---

## 0. 先读懂三方分工

本项目是 **Cordova WebView 单页应用（H5 + 原生壳）**，没有自建后端，所有"服务端能力"由三方托管服务拼装而成：

| 服务 | 在项目里的角色 | 承担的数据 | 不可替代性 |
|------|----------------|------------|------------|
| **GitHub** | 代码仓 + 版本分发 + 只读网页镜像 | 源码、Release（APK/IPA/sha256）、Pages（`version.json`、`web-data/` 镜像） | 唯一的分发与回滚基线 |
| **飞书（自建应用）** | 协同数据后端 | 车型主数据、媒体登记表、反馈多维表格、云盘备份包 | 唯一的多端协同存储（组员共享） |
| **腾讯云 COS** | 媒体对象存储 | 照片、视频原文件（公有读直链） | 唯一能承载大视频的通道（飞书单文件有上限） |

### 0.1 数据流（当前版本真实链路）

```
                         ┌────────────────────────────┐
   组长手机 / 组员手机 ──▶ │  Cordova WebView (file://) │
                         └──────────────┬─────────────┘
                                        │
             ┌──────────────────────────┼───────────────────────────┐
             │                          │                           │
      ① 媒体原文件                ② 结构化数据                ③ 版本/资产
             ▼                          ▼                           ▼
   ┌──────────────────┐      ┌────────────────────┐      ┌──────────────────┐
   │ UploadCenter     │      │ 05-sync.js         │      │ GitHub           │
   │ ├ COS(STS 临时密钥)│      │ ├ 飞书云盘 JSON    │      │ ├ Pages version  │
   │ └ 飞书 drive 回退 │      │ ├ 增量合并(双通道) │      │ └ Release 安装包 │
   └────────┬─────────┘      └─────────┬──────────┘      └──────────────────┘
            │                          │
            ▼                          ▼
   ┌──────────────────┐      ┌────────────────────┐
   │ COS 公有读桶      │      │ 飞书云盘 + 多维表格 │
   │ 照片/视频 直链    │      │ 主数据/登记表/反馈  │
   └──────────────────┘      └────────────────────┘
```

**关键结论（决定了排障方向）：**

1. 媒体文件走 **COS 优先、飞书回退**；结构化数据只走 **飞书**；安装包与版本只走 **GitHub**。
2. 三者任一故障，**不应**导致另外两条链路不可用（当前代码已按此隔离，`UploadCenter` 是隔离层）。
3. 因此"媒体传不上云"要区分三种情况：COS 凭证/权限问题、飞书接口问题、端上代码问题——**三者的 toast 文案与错误码完全不同**，见 §5.4 判定表。

---

## 1. GitHub 配置方案

### 1.1 仓库与分支基线

| 项 | 值 | 说明 |
|----|----|------|
| 仓库 | `361087210/taicanggang-poweroff-guide` | 主仓库（本仓库） |
| 主分支 | `main` | 所有发布都从 main 出 |
| 注册收集箱 | `361087210/tcg-registration-inbox` | 网页端自助注册申请转投，由 `relay.yml` 每 5 分钟转发到飞书 |
| 配置真源 | `js/00-config.js` | 仓库/分支/飞书公开 ID 的唯一来源，禁止在其它模块再写死 |

**为什么集中到 `00-config.js`**：历史上 `GITHUB_REPO`、`FEISHU_APP_ID`、`BASE_APP_TOKEN` 分散在 5 个文件里，改一处漏一处，出现过"网页镜像推错分支"的事故。现在所有模块必须 `TCG_CONFIG.xxx` 读取。

### 1.2 GitHub Pages（版本与镜像）

- Pages 源：`main` 分支根目录（或 `docs/`，以仓库设置实际为准）。
- 端上启动会拉 `version.json` 做静默更新检查：

```json
{ "version": "10.31.0", "versionCode": 103100, "url": "…发布页…", "notes": "…" }
```

- `web-data/`：网页端只读镜像目录（`WEB_MIRROR_BASE`），由 CI 在数据同步后提交，网页端无后端也能看数据。
- **注意**：Pages 是公网可读的。写入 `web-data/` 的内容必须是**已脱敏的展示数据**（不含手机号、不含 linkKey 明文、不含密钥）。

### 1.3 Actions / Secrets 清单

仓库 Settings → Secrets and variables → Actions：

| Secret 名称 | 用途 | 谁在用 | 轮换建议 |
|-------------|------|--------|----------|
| `FEISHU_APP_ID` | 飞书自建应用 ID | 构建注入、AI 反馈工作流 | 极少轮换 |
| `FEISHU_APP_SECRET` | 飞书应用密钥（换取 tenant_access_token） | 构建注入、AI 反馈工作流 | 怀疑泄露即轮换 |
| `FEISHU_FOLDER_TOKEN` | 云盘根目录 token（也可写作公开常量） | 构建注入 | 目录迁移时更新 |
| `FEISHU_FEEDBACK_CHAT_ID` | 反馈通知群 chat_id | 反馈工作流 | 群变更时更新 |
| `DEEPSEEK_API_KEY` | 反馈 AI 分析 | 反馈工作流 | 按账单/泄露风险轮换 |
| `TCG_REGISTER_TOKEN` | 注册收集箱写入用 fine-grained PAT | 网页端注册投递 | 建议 90 天 |
| `ANDROID_KEYSTORE_*` | 安卓签名（如启用） | Android CI | 严禁轮换（轮换=老版本无法覆盖安装） |

**密钥注入链路（单向，可审计）：**

```
CI Secrets ──▶ scripts/inject_build_secrets.js ──▶ www/demo.html 的 window.__BUILD_SECRETS__
                                                        │
端上读取：00-bootstrap.js 优先 __BUILD_SECRETS__，其次 localStorage（用户手填）
```

- 源码里**永不出现** appSecret；`npm run scan:secrets` 是 CI 必过门禁。
- 构建步骤 `Inject Feishu build secrets ... (strict fail)`：Secret 缺失时**直接失败**，不产出"看似正常但上传必失败"的包。

### 1.4 版本一致性（最容易踩的坑）

一次发版必须同步 **7 处**，缺一处会出现"App 显示旧版本 / 更新检查死循环 / 缓存不刷新"：

| # | 文件 | 字段 |
|---|------|------|
| 1 | `package.json` | `version` |
| 2 | `config.xml` | `widget version` + `android-versionCode` |
| 3 | `js/00-bootstrap.js` | `APP_VERSION` |
| 4 | `demo.html` | 资源引用版本号（缓存穿透） |
| 5 | `js/11-about.js` | 关于页展示版本 |
| 6 | `sw.js` | 缓存名 `CACHE_NAME`（含版本） |
| 7 | `version.json` | `version` + `versionCode` |

> `versionCode` 规则：`major*10000 + minor*100 + patch`（10.31.0 → 103100），必须**单调递增**，否则安卓拒绝覆盖安装。

`npm run test:all` 中已有版本一致性断言，改漏会被门禁拦住。

### 1.5 发布流程（标准动作）

```bash
# 1) 本地校验
npm run test:all            # 全量 96 套
npm run test:ci-coverage    # 测试覆盖门禁
npm run scan:secrets        # 密钥扫描

# 2) 提交并打 tag
git add -A && git commit -m "release: v10.31.0 …"
git tag v10.31.0 && git push origin main --tags

# 3) CI 产出 Release（APK/IPA + sha256），Pages 更新 version.json

# 4) 校验线上
curl -s https://<pages>/version.json   # 应返回新版本
```

### 1.6 GitHub 侧排障表

| 现象 | 根因 | 处理 |
|------|------|------|
| CI 在 "Inject Feishu build secrets" 报错 | Secret 未配置/被删 | 补 Secret 后 rerun，不要跳过步骤 |
| App 一直提示更新但装完还是旧版 | `version.json` 与 `config.xml` 不同步，或 `versionCode` 未增 | 按 §1.4 七处对齐 |
| 网页镜像页面空白 | `web-data/` 未生成或路径与 `WEB_MIRROR_BASE` 不符 | 检查镜像任务产物与常量 |
| Release 附件 404 | tag 与 CI 触发规则不匹配（tag 命名/分支） | 核对 workflow `on.push.tags` |
| 扫描门禁报警 | 误把密钥写进源码或文档 | 移除后改为占位符，重新扫描 |

---

## 2. 飞书配置方案

### 2.1 应用与权限

自建应用（企业自建）需开通并**发布生效**以下权限：

| 权限 | 用途 | 缺失表现 |
|------|------|----------|
| `drive:drive` | 云盘文件上传/下载/列举/删除 | 上传 403/1061043 |
| `drive:file`（或 `drive:file:upload`） | 单文件上传 | 上传被拒 |
| `bitable:app` | 多维表格读写 | 反馈表读写失败 |
| `im:message`（可选） | 群通知 | 拒绝注册通知发不出 |
| `contact:user.base:readonly`（可选） | 用户名展示 | 头像/昵称缺失 |

> 权限变更后必须**重新发布应用版本**，否则调用侧仍按旧权限判定——这是"明明加了权限还是不生效"的最常见原因。

### 2.2 公开配置项（非机密，写在 `js/00-config.js`）

| 常量 | 含义 | 当前值 |
|------|------|--------|
| `FEISHU_APP_ID` | 应用 ID | `cli_aa315800e5f8dd14` |
| `FEISHU_FOLDER_TOKEN` | 云盘根目录 token | `CeT0fYNgalU4fQdW9etcJLJGn1b` |
| `BASE_APP_TOKEN` | 多维表格 app_token | `Rv29b7CMAaKXj3sH2RBcRS5rnWb` |
| `FEEDBACK_TABLE_ID` | 反馈表 table_id | `tblxq32PwxKuUXOg` |
| `DEFAULT_CHAT_ID` | 通知群 | `oc_5f7c4e8becbfeb487b0eb107ede3f5fb` |

机密项（`APP_SECRET`）**不入代码**，只经 CI 注入或用户本地填写。

### 2.3 云盘目录契约

```
<FEISHU_FOLDER_TOKEN>/
├── APP数据备份/
│   ├── 车型主数据/<linkKey前8位>.json      # 主数据快照（增量合并用）
│   ├── 媒体登记表/<linkKey前8位>.json      # 媒体路径 ↔ 车型 的登记表
│   └── 发版产物/v10.31.0/…                # 发版物归档（APK/IPA/说明）
├── vehicle_images/…                       # 媒体回退通道（COS 不可用时）
├── vehicle_videos/…
└── registrations/…                        # 网页注册申请转投落地
```

**为什么按 linkKey 前缀分文件**：多组长/多账套共存时不互相覆盖；同时文件名不含手机号，避免目录被他人扫描到身份信息。

### 2.4 接口限制（写代码前必须知道）

| 限制 | 数值 | 影响 |
|------|------|------|
| `upload_all`（整文件一次上传） | 单文件 ≤ **20MB** | 超过必须走分片 |
| `upload_prepare/part/finish` 分片 | 单片 4MB，最多 1000 片 | 大视频走这条 |
| 空文件 | 直接拒绝（`1061002`） | 端上已前置拦截 0 字节 |
| 同名文件 | 不覆盖，生成新副本 | 用内容哈希命名规避 |
| `tenant_access_token` | 有效期 7200s | 代码内已缓存 + 提前刷新 |

### 2.5 错误码对照（端上已做中文映射）

| 错误码 | 含义 | 现实根因 | 处理 |
|--------|------|----------|------|
| `1061043` | 无权限访问该文件/文件夹 | 应用权限未发布 / folder_token 不属于该应用 | 发布权限；核对 token |
| `1061045` | 文件不存在或被删除 | folder_token 失效 | 重新获取目录 token |
| `1062507` | 父目录不存在 | 目录被移动/删除 | 重建目录 |
| `1061002` | 参数错误（含空文件） | 0 字节文件 | 端上前置拦截 |
| `99991663` | token 失效 | 缓存过久 | 强制刷新 token 重试一次 |
| `1069902` | 上传任务不存在 | 分片流程中断 | 重新 prepare |

> 端上实现：`js/00-bootstrap.js` 的 `feishuErrText()` 把这些码翻译成中文，并拼进失败明细，用户不再只看到"上传失败"。

### 2.6 数据同步机制（`js/05-sync.js`）

**两条独立链路，互不阻塞：**

1. **主数据链路**：`doSyncUpload()` / `doSyncDownload()`
   - 上传：本地快照 → 云盘 `车型主数据/<key>.json`
   - 下载：**双通道决策** = `timestamp` 比较 + ID 集合差集
     - 纯 timestamp 会在"同秒操作 / 时钟回拨"时丢数据；
     - 纯差集会因"新安装无历史"误判为新增；
     - 两者取并集的保守策略：任一路径判定"云端更新"就合并。
2. **媒体登记链路**：`mediaRegistrySync()`（3 秒防抖）
   - 只同步"路径 ↔ 车型"的轻量 JSON，不含二进制。
   - 二进制在 `UploadCenter` 完成后再登记，避免"登记成功但文件不存在"的孤儿记录（失败会回滚：删掉刚上传的云端文件）。

**自动同步触发：** `scheduleAutoSyncAfterSave()` 8 秒防抖，仅组长 + 飞书配置就绪时执行；`_autoSyncBusy` 防重入，避免连续编辑时并发推送互相覆盖。

### 2.7 飞书侧排障表

| 现象 | 判定方法 | 处理 |
|------|----------|------|
| 媒体传不上飞书 | 看 toast 是否含 `1061043` | 发布应用权限 + 核对 folder_token |
| COS 正常但组员看不到新媒体 | 登记表未上云（COS 上传成功、`mediaRegistrySync` 失败） | 检查 `BASE_APP_TOKEN`/目录 token；同步中心跑"云端同步自检" |
| 备份成功但恢复为空 | 备份文件名 linkKey 前缀不一致（换账号） | 用同一账号恢复；或手动指定备份文件 |
| 大视频飞书通道失败 | 文件 > 20MB 且未走分片 | 已默认走分片；仍失败看 §2.4 限制 |
| 同步偶发"数据变少" | timestamp 被设备时钟影响 | 双通道已缓解；仍出现时以"云端+本地并集"为准并留日志 |

---

## 3. 腾讯云 COS 配置方案

> 官方文档要点必须先理解再动手：STS 临时密钥、桶策略（Policy）、CORS、分片上传（Multipart Upload）四者缺一不可。以下为"官方语义 → 本项目落地"的对应说明。

### 3.1 桶与基础属性

| 项 | 值 | 说明 |
|----|----|------|
| 桶名 | `tcg-poweroff-guide-1539213542` | 名内含 APPID，属正常 |
| 地域 | `ap-shanghai` | 与 SCF 同地域，内网时延最低 |
| 访问权限 | **公有读、私有写** | 读走直链（可 Range、可缓存）；写只走 STS 临时凭证 |
| 直链基址 | `https://tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com` | `MEDIA_COS_BASE` |
| 静态网站/自定义域名 | 未启用 | 如需 CDN，只改 `MEDIA_CDN_BASE`，不动播放链路 |

**为什么"公有读"是安全的**：桶内只有车型照片与视频（业务公开内容），不含任何用户隐私文件；上传能力由 STS 按身份签发，不依赖桶 ACL。若未来出现敏感材料，必须新增独立私有桶，不能改本桶为私有（会打断全网播放）。

### 3.2 CORS（跨域）配置

Cordova WebView 的 Origin 是 `file://`/`null`，浏览器调试是 Pages 域名，两者都要放行：

| 配置项 | 建议值 |
|--------|--------|
| 来源 Origin | `*`（或精确列出 Pages 域名 + `null`） |
| 允许方法 | `GET, PUT, POST, HEAD, DELETE, OPTIONS` |
| 允许头部 | `*`（至少含 `Content-Type`、`Authorization`、`x-cos-security-token`） |
| 暴露头部 | `ETag, x-cos-request-id, Content-Length, Content-Range, Accept-Ranges` |
| 缓存时间 | `600` |

> **必须暴露 `ETag`**：分片上传完成后 SDK 需要每个分片的 ETag 去 `CompleteMultipartUpload`。漏配时表现为"分片全 200，但合并失败/403"，极难排查。

### 3.3 STS 云函数（`cloudfunctions/cos-sts`）

**作用**：端上不可能持有永久密钥。端上拿 `linkKey`（PBKDF2 派生，非手机号）向云函数换 900 秒临时密钥，云函数按角色签发**最小权限** policy。

**部署方式**：腾讯云函数 SCF（Node.js 运行时）+ 函数 URL（HTTP 触发器）。
端点（公开地址、非机密）：`https://1539213542-k0d2c9mqdu.ap-shanghai.tencentscf.com`

**环境变量清单（值只在云函数控制台，不落仓库）：**

| 变量名 | 是否必填 | 用途 |
|--------|----------|------|
| `COS_SECRET_ID` | 必填 | 子账号密钥 ID（仅授权本桶写） |
| `COS_SECRET_KEY` | 必填 | 子账号密钥 Key |
| `COS_BUCKET` | 选填 | 默认取代码内常量 |
| `COS_REGION` | 选填 | 默认 `ap-shanghai` |
| `TCG_COS_TOKEN` | 必填 | 备用共享令牌（`x-tcg-token` 通道）；**未配置时该通道一律拒绝** |
| `TCG_CORS_ORIGINS` | 选填 | 允许的 Origin 白名单，逗号分隔 |
| `TCG_APPROVED_USERS`（或文件） | 必填 | 已授权组长的身份清单（hash 形式优先） |

**密钥最小化（强烈建议）**：给 `COS_SECRET_ID/KEY` 对应的子账号只授予：
`PutObject`、`GetObject`、`HeadObject`、`DeleteObject`、分片相关动作，资源限定在本桶三个前缀。**不要**用主账号密钥。

### 3.4 Policy 生成逻辑（`buildPolicy()`）

```js
资源前缀 (ALLOWED_PREFIXES)：
  vehicle_images/       照片（与仓库三段式目录一致）
  vehicle_videos/       视频
  media-library/        基线视频与资源库素材

动作（缺一不可）：
  PutObject / PostObject                      单次上传
  InitiateMultipartUpload / UploadPart /
  CompleteMultipartUpload / AbortMultipartUpload   分片上传四件套
  ListMultipartUploads / ListParts            分片预检与断点续传
  GetObject / HeadObject                      读与校验
  DeleteObject                                删除（回收站彻底删除、失败回滚）
```

> ⚠️ **V10.30.2 实战教训**：`cos-js-sdk-v5` 的 `sliceUploadFile` 对 >5MB 文件会先 `GET /?uploads&prefix=…` 查询未完成分片。旧 policy 缺 `ListMultipartUploads`/`ListParts` → 直接 `AccessDenied` → 表现为"大视频完全传不上去"，且错误信息里看不出是哪个动作被拒。**这条已修复，不要再删。**

### 3.5 端上配置项（`js/00-config.js`）

| 常量 | 当前值 | 说明 |
|------|--------|------|
| `COS_PRIMARY_ENABLED` | `true` | 总开关；关掉即完全退回飞书 |
| `COS_BUCKET` / `COS_REGION` | 见上 | 非机密 |
| `COS_STS_ENDPOINT` | 见上 | 函数 URL |
| `COS_PUBLIC_READ` | `true` | 读走直链 |
| `COS_MULTIPART_THRESHOLD` | 5MB | ≥ 此值走分片 |
| `COS_PRESIGN_EXPIRES` | 7200 | 预签名有效期 |
| `COS_CRED_REFRESH_AHEAD` | 60s | 凭证提前刷新窗口 |

### 3.6 分片上传的执行顺序（SDK 实际行为）

```
1. 取 STS 凭证（缓存 900s，提前 60s 刷新）
2. 若 size > 5MB：GET /?uploads&prefix=<key>   ← 需要 ListMultipartUploads
3. POST /<key>?uploads            → uploadId   ← InitiateMultipartUpload
4. PUT /<key>?partNumber=N        → ETag       ← UploadPart（并发，CORS 必须暴露 ETag）
5. POST /<key>?uploadId=…         → 完成        ← CompleteMultipartUpload
6. HEAD /<key>                    → 200 + 大小/类型校验
```

**幂等与去重**：文件名 = `车型安全名_p序号_<内容哈希>.jpg`。同内容重复上传得到同一 key，云端天然幂等；端上再用"首尾采样哈希"跳过重复，避免重复占空间。

**`_cloudKey(scope,name)` 的作用**：早期登记表只按文件名判重，不同车型出现同名文件时会误判为"已上传"，导致 A 车型的视频被记到 B 车型名下。现已按 `scope + name` 组合键隔离。

### 3.7 路径契约（不要随意改）

```
media-library/baseline/tcgv_<hash>.mp4     基线视频（与 GitHub Release 同字节）
vehicle_images/<车型目录>/<文件名>.jpg      照片
vehicle_videos/<车型目录>/<文件名>.mp4      视频
```

改动前必须同步三处：`TCG_COS.buildKey()`、删除/回收站逻辑、播放映射。否则会出现"能传上去但播不了/删不掉"。

### 3.8 生命周期与成本

| 策略 | 建议 |
|------|------|
| 标准存储 → 低频（30 天） | 车型照片访问集中在交付期，可降频 |
| 低频 → 归档（180 天） | 历史车型媒体 |
| 删除碎片（未完成分片） | **必须配**，否则中断的分片会长期计费 |
| 版本控制 | 不开启（会翻倍存储） |
| CDN 加速 | 按播放量决定；启用只改 `MEDIA_CDN_BASE` |

### 3.9 COS 侧排障表

| 现象 | 根因 | 处理 |
|------|------|------|
| 小图能传、大视频 403 | policy 缺 `ListMultipartUploads`/`ListParts` | 补动作并重部署云函数 |
| 分片 PUT 全 200 但合并失败 | CORS 未暴露 `ETag` | 补 `ExposeHeaders` |
| 上传返回 `AccessDenied`，resource 显示 `/` | policy 资源前缀与目标 key 不匹配 | 核对 `ALLOWED_PREFIXES` 与 `buildKey` |
| 端上提示"COS 未启用" | `COS_PRIMARY_ENABLED=false` 或 `_cosReady()` 判定失败 | 看"资源库→自检"输出 |
| 传上去打不开/拖动卡 | `Content-Type` 错或非 206 | 校验上传 MIME；确认桶支持 Range（公有读默认支持） |
| 云函数 401 | `TCG_COS_TOKEN` 未配 / linkKey 不在授权清单 | 配环境变量、同步授权清单 |
| 换手机后 STS 被拒 | 授权清单里旧 hash 残留 / 新 linkKey 未加 | 更新清单，移除明文 web 用户表 |

---

## 4. 三方协同：上传优先级与回退链

### 4.1 统一通道（`js/00-upload-center.js`）

```
UploadCenter.upload({ blob, name, kind, prefer:'cos'|'feishu', cosKey, folderToken, token })
   ├─ cosReady() ? 走 COS（STS → PUT/分片 → HEAD 校验）
   │     └─ 失败 → 结构化返回 {ok:false, error:'中文原因'}（不抛异常，便于批量继续）
   └─ 否则/失败 → 飞书（目录 → 分片 → 返回 file_token）
```

**为什么要收敛到一个通道**：改造前 COS 与飞书各写一套判定与报错，出现"资源库能传、同步中心报错"的分裂现象，且错误文案五花八门无法定位。现在：
- 就绪判定、上传、错误翻译、结果结构只有一份；
- 降级（无统一通道时直连 COS）也保留，避免脚本缓存缺失导致能力直接退化。

### 4.2 回退链与熔断

```
COS → （凭证/身份/网络类错误）→ 熔断整批，不再逐个文件撞墙
    → 飞书；飞书上下文获取失败也熔断
    → 都失败：进度弹窗保留，列出失败明细（最多 3 条）+ 中文原因
```

### 4.3 进度与结果反馈（V10.31.0 新增）

所有数据变动入口统一接入 `TCGProgress`：

| 入口 | 阶段显示 | 结束 |
|------|----------|------|
| 备份到云端 | 收集 → 打包 → 上传 → 校验 | 成功自动收起 / 失败保留明细 |
| 从云端恢复 | 拉取 → 解析 → 合并 → 落地 | 同上 |
| 手动上传/下载 | 逐项百分比 | 同上 |
| 自动同步 | dock 浮层（不遮挡操作） | 成功静默收起 |
| 资源库上传 | 判重 → 上传 → 登记 | 有失败则保留 |

---

## 5. 密钥与凭据管理台账（不含明文）

| 凭据 | 存放位置 | 备注 |
|------|----------|------|
| `FEISHU_APP_SECRET` | CI Secrets + 本机凭据文件 | 不进源码；构建期注入 |
| `TCG_REGISTER_TOKEN` | CI Secrets | fine-grained PAT，仅收集箱仓库 contents:write |
| `DEEPSEEK_API_KEY` | CI Secrets | 反馈分析 |
| `COS_SECRET_ID` / `COS_SECRET_KEY` | 云函数环境变量 | 子账号，最小权限 |
| `TCG_COS_TOKEN` | 云函数环境变量 | 备用通道令牌 |
| `ANDROID_KEYSTORE_*` | CI Secrets | 不可轮换 |
| 组长 linkKey | 端上 PBKDF2 派生 | 由密码派生，不上传明文 |

**本机凭据文件**：`~/Desktop/秘钥.txt`（用户维护，含上述多项）。使用原则：
1. 只在终端命令里 `cat`/`grep` 取值，**不回显到对话**；
2. 不写入仓库、不写入 `www/`、不写入文档；
3. 每次发布前跑 `npm run scan:secrets`。

**已知待处理风险**：`sts-service/approved_users.web.json` 曾以跟踪文件形式存在于仓库，内含 64 位 linkKey（等价于凭据）。建议改为只保留 `cloudfunctions/cos-sts/approved_users.hash.json`（哈希形式），移除明文 web 表。**该操作影响线上 STS 授权，需单独确认后执行。**

---

## 6. 验证清单（发布前逐条过）

```bash
# 代码与门禁
npm run test:all            # 期望 96+ 通过 / 0 失败
npm run test:ci-coverage    # 覆盖门禁
npm run scan:secrets        # 密钥扫描

# 真实链路上传（比亚迪鲨鱼皮卡 作为测试车型）
python3 scripts/e2e/cos_upload_e2e.py    # 期望 21 通过 / 0 失败
  覆盖：小图 putObject、>5MB 分片与凭证续期、幂等重传、Range 206、清理

# 线上版本
curl -s https://<pages>/version.json
```

端上人工回归（建议每次发版都做）：
1. 资源库上传一张小图 → 立即能在列表看到、可预览；
2. 上传一个 >20MB 视频 → 进度条逐段推进、成功后能拖动播放；
3. 断网后上传 → 明确中文失败原因，不崩溃；
4. 备份到云端 → 进度弹窗 → 成功提示；
5. 恢复 → 本地数据不丢、条数一致；
6. 车型页左右滑动各控件（品牌、最近、反馈筛选、资源库筛选）。

---

## 7. 变更记录

| 版本 | 变更 |
|------|------|
| V10.30.2 | STS policy 补分片列举权限；前端 403 回退 `multipartUpload`；资源库上传与飞书解耦 |
| V10.31.0 | 统一上传通道 `UploadCenter`；全局进度组件 `TCGProgress`；飞书错误码中文映射与自检；base64 分块解码降内存；资源库提为一级 tab；横滑修复 |
| V10.31.1 | 资源库对 `UploadCenter` 缺失做降级兜底（直连 COS），避免能力退化；E2E harness 同构加载新模块 |
