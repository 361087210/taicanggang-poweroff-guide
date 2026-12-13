# 太仓港断电指导 APP — COS 升级为主源 · 架构设计文档

> 基准 V10.28.6（2026-12-11） · 由腾讯云 COS 能力调研 + 项目代码审计 + 架构设计三方专家成果整合
> 配套可执行代码见同目录 `README.md` 文件清单

---

## 0. 决策点（详见 README 第二节）

D1 STS 路线（A 主+B 辅）· D2 SCF 承载 · D3 私有桶 · D4 混合 SDK · D5 云端 kill-switch。编码前请拍板。

---

## 1. 总体架构

```
┌───────────────────────────────────────────────────────────────┐
│ 客户端层：js/14-cos-transport.js → window.TCG_COS 统一门面      │
│   Android/iOS → cordova-plugin-tcg-cos → 原生 SDK（分块/断点）   │
│   PWA/浏览器  → vendor/cos-js-sdk-v5（本地化 UMD）              │
└──────────────────────────┬────────────────────────────────────┘
                           │ ① 飞书身份换临时凭证（HTTPS POST /sts）
                           ▼
┌───────────────────────────────────────────────────────────────┐
│ 临时密钥服务（SCF）：校验飞书 token → 角色判定 → STS 签发         │
│   永久 CAM 凭据仅存环境变量；900s 临时凭证；审计日志              │
└──────────────────────────┬────────────────────────────────────┘
                           │ ② 临时凭证直连 COS
                           ▼
┌───────────────────────────────────────────────────────────────┐
│ 腾讯云 COS（ap-shanghai，私有桶，版本控制）★字节主源★            │
│   vehicle_images/<model-slug>/<sha12>-<name>.<ext>             │
│   vehicle_videos/<model-slug>/tcgv_<sha10>.mp4                 │
│   inbox/<opaque-uid>/...（组员暂存，最小权限）                   │
└──────────────────────────┬────────────────────────────────────┘
                           │ ③ 元数据写回（客户端持飞书凭据）
                           ▼
┌───────────────────────────────────────────────────────────────┐
│ 单一真源：tcg_media_registry + media_registry.json（飞书 Drive） │
│   墓碑 + LWW + 增量并集；kill-switch 控制源链与 COS 写开关        │
└──────────────────────────┬────────────────────────────────────┘
                           │ ④ CI 镜像/兜底/归档
                           ▼
┌───────────────────────────────────────────────────────────────┐
│ 飞书 + GitHub：降级为镜像/兜底/归档；保留双写支撑无损回退          │
└───────────────────────────────────────────────────────────────┘
```

**核心划分：COS 管字节，registry 管事实。** 客户端绝不靠 `ListObjects` 推断有哪些媒体，只读 registry；LIST 仅用于 CI 对账。

### 角色重新定位

| 组件 | 升级前 | 升级后 |
|---|---|---|
| COS | 公有读备源 | **主源**（字节写入/删除/播放第一优先） |
| GitHub | 静态镜像 + Release 视频源 | 镜像/归档 + 回写目标 |
| 飞书 | 视频上传入口 + 云盘承载 | 兜底读源 + 注册表快照 + 审核/审计 |
| registry | 元数据单一真源 | 仍为单一真源 + 新增"源链开关"职责 |

---

## 2. 临时密钥方案

### 路线对比

| 维度 | A 自建 STS（推荐主） | B CI 轮换+预签名（辅） |
|---|---|---|
| 原生 SDK/分块/断点 | ✅ 直接喂 TmpSecret | ❌ 逐片签名复杂 |
| 细粒度权限 | ✅ 按角色动态 policy | ⚠️ 固定 key |
| 时效 | ✅ 900s，泄露窗口小 | ⚠️ 有效期内不可撤销 |
| 基础设施 | 需 SCF+CAM+APIGW | 复用现有 Actions |
| 适合 | 写/删/私有读 | 只读分发/应急 |

**推荐 A 主 B 辅**：写操作、分块、删除、私有读签名走 STS；只读分发与应急只读由 CI 生成预签名 GET 下发 `web-data/`。

### 调用流程

```
客户端 → SCF: POST /sts { feishuToken, intent:'rw'|'ro' }
SCF → 飞书: user_info 校验（role: admin/member，注意生产用 admin）
SCF → STS: GetFederationToken(Policy, DurationSeconds=900)
SCF → 客户端: { tmpSecretId, tmpSecretKey, securityToken, expiredTime, serverTime }
客户端 → COS: SDK 直连（凭证内存驻留，不落盘）
```

- admin：写 `vehicle_images/*`、`vehicle_videos/*`
- member：只写 `inbox/<opaque-uid>/*`，组长审批后 CI 提升
- 删除权**不下发客户端**（走墓碑 + CI 物理删）
- 用服务端 `serverTime` 校准签名时间，规避设备时钟漂移

### 最小权限策略

见 `sts-service/policy.js`（已验证输出）。要点：
- resource 锁到 `qcs::cos:ap-shanghai:uid/1539213542:tcg-poweroff-guide-1539213542/<path>/*`
- 读：`GetObject`/`HeadObject`；写：Put + 分块全套；删除不在客户端策略内
- action 前缀 `cos:` 与 `name/cos:` 二选一，实测确定（见 README 第七节）

---

## 3. 对象键规范

| 类型 | Key 模板 |
|---|---|
| 照片 | `vehicle_images/<model-slug>/<sha256前12>-<safe-name>.<ext>` |
| 视频 | `vehicle_videos/<model-slug>/tcgv_<sha256前10>.mp4` |
| 暂存 | `inbox/<opaque-uid>/<sha256前12>.<ext>` |

规则：
1. 目录用**规范化 modelId**（来自 Bitable 车辆表），别名歧义（命中>1）整体拒绝上传。
2. 内容哈希幂等：`HEAD key` 存在且哈希一致→跳过；不一致→隔离告警不覆盖。
3. 元数据头：`x-cos-meta-sha256`、`x-cos-meta-model-id`、`x-cos-meta-uploader`、`x-cos-meta-registry-id`。
4. **不可变优先**：内容变=新哈希=新 key，registry 指针更新 + 旧 key 墓碑，从根上规避覆盖竞态。
5. 文件名安全化，禁 `../` 穿越，扩展名白名单。

---

## 4. 五大操作实现

### 上传
- 小文件（≤5MB）：简单上传 PutObject + Content-MD5 + 元数据
- 大文件/视频：分块 MultipartInit→UploadPart(并发3~5)→Complete，失败 Abort
- 断点续传：检查点 `{key,sha256,uploadId,part→etag}` 存本地，重启后 ListParts 对账续传
- 完成即写 registry（status ready, at, hash, size）

### 删除
```
客户端: registry 写墓碑 → 追加 media_delete_queue.json → UI 立即隐藏（missing 空态）
CI(15min): 读队列 → HEAD 校验墓碑 hash 与对象一致 → DeleteObject/DeleteObjects
         → 清理 GitHub + 飞书 → 出队 + 审计
```
- 幂等：404/NoSuchKey 视为成功
- 版本控制下：逐 versionId 删 + 清删除标记
- 竞态守卫：出队时 hash≠墓碑 hash（同名被重传）→ 跳过删除告警

### 更改
- 首选不可变 key（新内容=新 key + 指针更新 + 旧 key 墓碑）
- 若必须同名覆盖：HEAD 比对 ETag，哈希相同跳过，不同走带条件覆盖（If-Match，视 SDK 支持）
- 缓存刷新三件套：URL 加 `?v=<hash前8>` / CDN 刷新 / SW 缓存名随版本升级

### 查看/播放
```
图片: COS(预签名/直链) → 本地缓存 → GitHub → 飞书 → 诚实空态
视频: COS(预签名GET,Range) → CDN(可选) → GitHub Release → 飞书 → 诚实降级
```
- 私有桶：`signGetUrl(key,{expires:7200,method:'GET'})`
- **预签名不签 Range**：让 `<video>` 自己发 Range，COS 返回 206；播放器读 `Accept-Ranges`
- 播放中过期：TTL 覆盖最长时长，`error/seeking` 重签名并恢复 currentTime
- COS 404 必须标 `missing` 继续回退，**不能误判 never**（诚实空态语义）

### 列表/元数据
- 唯一写入口：`RegistryRepo.update(entry)`（LWW by at + 墓碑 + 并集）
- COS 上若有 `media_registry.json` 只能是 CI 生成的**派生只读快照**，客户端不得当真源
- 对账：registry=ready 但 COS 404→补传；COS 有但 registry 无→孤儿告警（不自动删）

---

## 5. 数据迁移

现状：照片 40/40 抽查 404；视频 46/49 在桶。

`scripts/migrate-media-to-cos.js`（已实现）：
- manifest 驱动，逐对象：计算规范 key → HEAD →（存在且哈希一致跳过 / 不一致隔离 / 404 则下载源）→ 校验源 SHA256 → 上传 → HEAD 复验 → 写 registry
- 默认 dry-run，`--apply` 才写；凭据仅环境变量/本地文件，不打印不入库
- 验收：照片 100% HEAD 200、视频 49/49、conflict=0、missing=0

---

## 6. 实施路线

| 阶段 | 交付 | 验收 | 影响文件 |
|---|---|---|---|
| **P0** | 私有桶+CORS+版本控制；SCF STS 服务；CI Secrets；配置片段 | 飞书 token 换 900s 凭证；越权 403；secret-scan 全绿 | `sts-service/*`、`config/*`、`00-config.js`* |
| **P1** | `14-cos-transport.js`+插件+cos-js-sdk；key 幂等；删除即时化；播放置顶 | 三端上传/分块/删除/206 播放跑通；`test:all` 全绿 | `14-cos-transport.js`*、`00-media-paths.js`*、`06-media.js`*、`13-media-library.js`*、`demo.html`*、`config.xml`* |
| **P2** | 迁移+对账；更改能力；kill-switch 灰度+双写+回退演练 | 数据补齐；无事故全开；回退不发版 | `scripts/*`、CI、`09-web-sync.js`*、`media_registry.json` |

`*` = 改 js/**，必须同批升版本 + 打 tag。建议 P0=v10.29.0、P1=v10.30.0、P2=v10.31.0（占位，禁写死进测试）。

---

## 7. 安全与治理

- 权限最小化：STS 按角色动态、读写分离、900s；删除不下发；member 限 inbox
- 零明文：永久 CAM 凭据仅 CI/SCF；占位符 `<COS_SECRET_ID>`；测试占位用 `// noqa:secret`
- 防盗链：私有桶+预签名为主；Referer+CDN 鉴权为辅（原生 WebView Origin 需兼容）
- 生命周期：版本控制+非当前版本 30 天+未完成分块 72h 清理
- 门禁兼容：七源对齐、两端错配、git show 判版本归属、tag 保护不可移动、YAML 避免 heredoc、不参照作废 ARCHITECTURE.md

---

## 8. 风险与回退

| 风险 | 缓解 |
|---|---|
| STS 故障/配额 | 多实例+限流；B 路线预签名只读应急；kill-switch 关 COS 写 |
| 播放中过期 | TTL=7200s；error/seek 重签名恢复进度 |
| 原生插件构建失败 | 先在 PWA 验证；保留纯 JS SDK 兜底 |
| CORS WebView 失败 | 预签名 + 兼容 null/file://；必要时走原生通道 |
| 迁移哈希冲突/别名歧义 | 冲突隔离不覆盖；别名拒绝；dry-run→apply |

**灰度**：内测(admin) → 5~10%(linkKey 哈希) → 全量；回退翻 kill-switch 即恢复 `COS→GitHub→飞书` 旧链，因保留 COS→GitHub/飞书双写镜像，回退后读源新鲜（目标 RPO≤15min）。

---

## 附：影响文件清单

- **P0**：`js/00-config.js`*、`scripts/sts-scf/*`、`.github/workflows/*`、`SECURITY.md`、`docs/RELEASE_V10.29.0.md`*
- **P1**：`js/14-cos-transport.js`*、`js/00-media-paths.js`*、`js/06-media.js`*、`js/13-media-library.js`*、`js/07-cache.js`*、`demo.html`*、`config.xml`*、`vendor/cos-js-sdk-v5.min.js`、`cordova-plugin-tcg-cos/`、`tests/*`、`package.json`、`docs/RELEASE_V10.30.0.md`*
- **P2**：`scripts/migrate-media-to-cos.js`、CI 工作流、`js/09-web-sync.js`*、`media_registry.json`、`docs/RELEASE_V10.31.0.md`*
