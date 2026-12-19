---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: f648e86f5ed916b055a1d1b5623eab41_d746de5afad511f1aa13525400ffa3eb
    ReservedCode1: ah0hAQVoT8o8+LlFDBNL59E8SOduOWZhDNiFRndt2D0NXosenAP1b4aYE4YqyGdZPINJkPT22UOo01kcZaHHGDG/24sanggxNl6ldqg75MRlcJnNNM8YmoevLye1zalmCcDkzAt6Y/4Xvrn+TgrZFN32IZD7j2N9cgqX9VRAic5uJEQlTnH0xdWivKQ=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: f648e86f5ed916b055a1d1b5623eab41_d746de5afad511f1aa13525400ffa3eb
    ReservedCode2: ah0hAQVoT8o8+LlFDBNL59E8SOduOWZhDNiFRndt2D0NXosenAP1b4aYE4YqyGdZPINJkPT22UOo01kcZaHHGDG/24sanggxNl6ldqg75MRlcJnNNM8YmoevLye1zalmCcDkzAt6Y/4Xvrn+TgrZFN32IZD7j2N9cgqX9VRAic5uJEQlTnH0xdWivKQ=
---

# V10.34.1 发布说明

发布日期：2026-12-18

本次为**线上故障修复版本**：COS 资源库页面打不开（白屏/一直转圈）。根因不在客户端代码，
而在云函数 `cos-sts` 的「配置 → 代码」两处对不上，现已全部修复并复测通过。

## 一、故障现象

- 组长进入「COS」一级页，页面空白或长时间转圈，无法列出云端文件。
- 线上探活（管理员 linkKey）：

| 动作 | 修复前 | 修复后 |
| --- | --- | --- |
| `action=list` | `HTTP 502` `{"error":"cos_list_failed","message":"missing_server_credentials"}` | `HTTP 200` `{"ok":true,"count":5,"first":"_deploy/cos-sts.zip"}` |
| `action=sts` | `HTTP 200`，但 `credentials` 里没有 `tmpSecretId/tmpSecretKey/securityToken` | `HTTP 200`，`hasId/hasKey/hasToken` 全为 true |
| `action=feishu_ping` | `HTTP 200`（该动作不碰 COS，所以"看起来正常"，误导了初判） | `HTTP 200` |

**关键判断**：`feishu_ping` 正常而 `list` 502，说明不是网络、443、鉴权或部署包问题，
而是**用到 COS 永久密钥的那条路径**读不到配置。

## 二、根因 1：环境变量命名不一致

- SCF `cos-sts` 控制台注入的是裸名：`COS_SECRET_ID`、`COS_SECRET_KEY`、`COS_REGION`、`COS_BUCKET`。
- `sts-service/index.js` 读的是带项目前缀：`TCG_COS_SECRET_ID`、`TCG_COS_SECRET_KEY`、
  `TCG_COS_REGION`、`TCG_COS_BUCKET`、`TCG_COS_APPID`。
- 解构结果全是 `undefined` → 服务端签名时无凭据 → `missing_server_credentials`。
- 交叉验证：用桌面永久密钥**本地直连 COS 列举成功**（`count=5`），说明密钥本身有效，
  只是云端没读到。

**修复（两层）**：

1. **配置侧（已在线修复）**：为函数补齐 `TCG_COS_*` 五个变量，保留原有 8 个变量不变，共 13 个。
   仅改云函数配置，不改代码、不改桶内数据，回滚方式为删除新增变量。
2. **代码侧（本版本）**：`sts-service/index.js` 改为**双前缀兼容**——
   `process.env.TCG_COS_SECRET_ID || process.env.COS_SECRET_ID`，两套命名都可跑；
   并在需要永久密钥的 action（`list/sts/delete/rename/head`）入口加显式自检，
   缺失时直接返回 `500 {"error":"env_missing","message":"missing env: TCG_COS_SECRET_ID"}`
   并打日志，不再让问题沉到 SDK 里变成含糊的 `missing_server_credentials`。

## 三、根因 2：STS 凭据取值结构错误

修好列举后继续复测上传链路，发现 `action=sts` 虽 HTTP 200，但返回的 `credentials`
只有 `startTime/expiredTime`，没有令牌本体；客户端 `js/14-cos-transport.js` 校验
`tmpSecretId && tmpSecretKey && securityToken` 后抛「STS 响应无 credentials」，上传必然失败。

- 真因：`tencentcloud-sdk-nodejs-sts` 的 `GetFederationToken` 返回的是
  `res.Credentials.TmpSecretId / TmpSecretKey / Token`（嵌套），旧代码读 `res.TmpSecretId`（扁平）。
- 修复：改为 `const cred = res.Credentials || res`，兼容嵌套与旧扁平形态，同时保留
  `StartTime/ExpiredTime` 的兜底计算。本地直连 SDK 已复现并验证取值正确。

## 四、客户端体验兜底

旧代码在 `listObjects` / 写操作里用裸 `fetch`，没有超时。云函数冷启动或网关挂起时
Promise 长时间不 settle，页面就一直转圈，用户只能看到「打不开」。

- 新增 `fetchWithTimeout()`：列举 15 秒、写操作 20 秒上限；超时抛出可读文案
  「云端响应超时（15 秒），请稍后重试：列举云文件」，随后走已有的「回退本地索引 +
  标注原因」分支，页面不再空转。
- 老 WebView 无 `AbortController` 时自动退化为原生 `fetch`，不影响功能。

## 五、防复发：部署前命名门禁

新增 `scripts/check_cos_env_naming.js`（`npm run check:cos-env`）：

- 以 `sts-service/index.js` 为**单一真源**提取代码真正读取的变量名；
- 扫描 `scripts/*.py` 中 `os.environ.get('COS_*')` 的用法；
- 按「去掉 `TCG_` 前缀」建立映射表，逐个校验服务端是否有裸名回落，
  本地脚本使用的桶/密钥类变量是否被服务端接受；
- 纯静态、零依赖、不联网、不读密钥，已加入 `test:all` 与 `scripts/pack_sts_service.py`
  的打包前置检查（未通过直接拒绝出包，可用 `--skip-env-check` 临时跳过作实验）。

当前校验结果：`PASS`，5 个变量（`SECRET_ID/SECRET_KEY/REGION/BUCKET/APPID`）
两套命名全部互通；`COS_SESSION_TOKEN`、`COS_CREDENTIALS_FILE` 为本地脚本私有开关，
仅提示不判失败。

## 六、修复后验证

- 本地重打包：`build/sts-service.zip`（约 648.7 KB / 519 个文件，含 `node_modules`）。
- `UpdateFunctionCode` 后核验：`Status=Active`、`Runtime=Nodejs24.11`、
  `Handler=index.main`、`ModTime=2026-12-18 18:49:56`。
- 线上复测（等待实例就绪 3 秒后）：

| 动作 | 结果 |
| --- | --- |
| `list`（桶根） | `HTTP 200 826ms`，`count=5` |
| `list`（`media-library/`） | `HTTP 200 3191ms`，`count=3` |
| `sts` | `HTTP 200 310ms`，`hasId/hasKey/hasToken = true`，`bucket=tcg-poweroff-guide-1539213542` |
| `feishu_ping` | `HTTP 200 52ms`，`configured=true` |

首次冷启动约 3 秒，之后稳定在 1 秒内。

## 七、版本升级

- 应用版本 `10.34.0` → `10.34.1`，`versionCode` `103400` → `103401`。
- 一致性覆盖 6 个来源：`config.xml`、`version.json`、`js/00-bootstrap.js`（APP_VERSION）、
  `sw.js`（CACHE_NAME）、`demo.html`（版本展示位）、`js/11-about.js`（版本历史）。
- `node scripts/check_version_consistency.js` 与 `npm run check:cos-env` 均通过。

## 八、回滚方案

- 客户端：仅版本号与 `js/14-cos-transport.js` 超时逻辑变更，回滚到 `v10.34.0` 不影响
  COS 可用性（服务端修复才是主体）。
- 云函数：旧代码包可从 GitHub Release `v10.34.0` 的 `sts-service.zip` 重新上传；
  环境变量新增的 `TCG_COS_*` 可保留（旧代码不读，无副作用）。
- 注意：不要删除 `TCG_COS_*`，否则新代码虽能回落裸名，但一旦裸名被清理就会立刻复发。

## 九、附件说明

| 附件 | 说明 |
| --- | --- |
| `tcg_poweroff_v10.34.1.apk` | Android 安装包（CI 构建） |
| `tcg_poweroff_v10.34.1.apk.sha256` | APK 校验和 |
| `tcg_poweroff_v10.34.1_ios.ipa` | iOS 安装包（CI 构建） |
| `sts-service.zip` | SCF 部署包（自包含实现 + node_modules，可直接覆盖上传到 `cos-sts`） |

*（内容由AI生成，仅供参考）*
*（内容由AI生成，仅供参考）*
