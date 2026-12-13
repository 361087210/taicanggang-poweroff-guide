# 22 COS 端上直传与图片/视频主源接入

> 适用版本：v10.29.0+
> 目标：把腾讯云 COS 从"CI 单向补传的只读备源"升级为**图片/视频主源**，并让组长在 App/网页内直接
> 上传、删除、替换、查看、播放；永久密钥不下发客户端。

---

## 22.1 一句话架构

```
组长 App / 网页
   │  ① POST /cos-sts（x-tcg-token）
   ▼
SCF 云函数 cloudfunctions/cos-sts
   │  ② 900 秒临时密钥（仅三个媒体前缀）
   ▼
COS SDK（vendor/cos-js-sdk-v5.min.js）
   │  ③ PutObject / 分块续传 / Delete / Copy / Head
   ▼
tcg-poweroff-guide-1539213542（ap-shanghai，公有读私有写）
   │  ④ 直链 + Range
   ▼
所有用户：照片 <img> / 视频 <video>，失败回退本地 → 飞书 → GitHub
```

三条硬约束：

1. **永久密钥只在云函数环境变量里**；端上只拿临时密钥（900 秒）和调用口令。
2. **写入范围只有三个前缀**：`vehicle_images/`、`vehicle_videos/`、`media-library/`。
3. **未配置 STS 时行为与 v10.28.6 完全一致**：上传仍走飞书，删除仍走 CI 队列。

---

## 22.2 对象键契约（与播放/校验脚本同一套）

| 内容 | 对象键 | 说明 |
|---|---|---|
| 照片 | `vehicle_images/<车型目录>/<文件名>` | 与仓库三段式路径逐字一致 |
| 端上上传的视频 | `vehicle_videos/<车型目录>/<文件名>` | 与车型 `videoPaths` 相对路径一致 |
| 官方基线视频 | `media-library/baseline/<tcgv_*.mp4>` | 与 GitHub Release 同名同字节 |
| 覆盖旧版本 | `media-library/history/<yyyyMMddHHmmss>/<原键>` | 替换前自动复制，便于回滚 |
| 回收站 | 不移动对象 | 软删除只写登记表墓碑，COS 对象保留 |

文件名规则沿用资源库：`<车型>_p<N>_<内容哈希>.<ext>` / `<车型>_v<N>_<内容哈希>.<ext>`。
**内容哈希不是时间戳**：同一文件重复上传得到同一个名字，天然幂等。

---

## 22.3 一次性部署（约 10 分钟）

### 步骤 1：准备 CAM 子账号

新建子账号（编程访问），只用于换票与写这三个前缀：

- 附加策略 `QcloudSTSFullAccess`（`sts:GetFederationToken` 必需，否则无法签发临时密钥）。
- 再附加一条自定义策略，把 COS 权限收窄到三个前缀：

```json
{
  "version": "2.0",
  "statement": [{
    "effect": "allow",
    "action": [
      "name/cos:GetObject", "name/cos:PutObject", "name/cos:DeleteObject", "name/cos:HeadObject",
      "name/cos:InitiateMultipartUpload", "name/cos:ListMultipartUploads", "name/cos:UploadPart",
      "name/cos:ListParts", "name/cos:CompleteMultipartUpload", "name/cos:AbortMultipartUpload",
      "name/cos:PutObjectCopy"
    ],
    "resource": [
      "qcs::cos:ap-shanghai:uid/1539213542:tcg-poweroff-guide-1539213542/vehicle_images/*",
      "qcs::cos:ap-shanghai:uid/1539213542:tcg-poweroff-guide-1539213542/vehicle_videos/*",
      "qcs::cos:ap-shanghai:uid/1539213542:tcg-poweroff-guide-1539213542/media-library/*"
    ]
  }]
}
```

### 步骤 2：部署云函数

```bash
cd cloudfunctions/cos-sts
npm install --omit=dev

export TENCENT_SECRET_ID=...        # 部署凭证（有 SCF + API 网关权限）
export TENCENT_SECRET_KEY=...
export TCG_COS_SECRET_ID=...        # 步骤 1 的子账号
export TCG_COS_SECRET_KEY=...
export TCG_COS_STS_TOKEN=$(openssl rand -hex 24)   # 端上要填同一个值
export STS_ALLOWED_ORIGINS="https://361087210.github.io,https://localhost,capacitor://localhost"
export TCG_COS_APPID=1539213542

npx serverless deploy --force
```

若 `serverless` 组件不可用，等价的控制台操作：

1. 新建 SCF 函数：Node.js 18.15、内存 128MB、超时 5s、入口 `index.main`，上传本目录；
2. 配置上述 5 个环境变量；
3. API 网关创建 `POST /cos-sts`，集成该函数，开启 CORS；
4. 记下公网地址，形如 `https://service-xxxx.ap-shanghai.apigw.tencentcs.com/release/cos-sts`。

### 步骤 3：配置桶 CORS（网页端直传必需）

COS 控制台 → 存储桶 → 安全 → 跨域访问：

- 来源：`https://361087210.github.io`、`https://localhost`、`capacitor://localhost`
- 方法：`GET, HEAD, PUT, POST, DELETE`
- Allow-Headers：`*`（SDK 会带 `x-cos-*`、`authorization`、`content-type`）
- Expose-Headers：`ETag`、`x-cos-request-id`
- 超时：600 秒

App（Cordova）走原生 WebView，同样受 CORS 约束；只加网页域名会让 App 上传失败。

### 步骤 4：端上填写

组长登录 → 数据 → 云端数据同步中心 → **COS 直传**：

- STS 服务地址：步骤 2 的地址
- 访问口令：`TCG_COS_STS_TOKEN`
- 点「保存」→「测试连接」，应显示 `COS：连接正常`。

也可在 `js/00-config.js` 预置 `COS_STS_URL`，口令经构建期 `window.__BUILD_SECRETS__.cosStsToken`
注入（与现有 `registerTokenEnc` 同一机制），避免每台设备手填。

---

## 22.4 能力矩阵

| 操作 | 入口 | 实现 | 失败兜底 |
|---|---|---|---|
| 上传 | 资源库 → 上传 | `CosStore.upload()`；≤5MB `putObject`，>5MB 分块 | 逐文件失败计数，断点保留，可重试 |
| 断点续传 | 自动 | localStorage `tcg_cos_uploads` 记 `uploadId` + 已传分片；续传前 `multipartListPart` 拉服务端真源 | 7 天后自动清理记录 |
| 查看 | 资源库预览 / 车型详情 / 缩略图 | COS 直链，`MEDIA_COS_PRIMARY` 默认开 | 本地相对路径 → 飞书 → 诚实缺失 |
| 播放 | 视频卡片 / 播放器 | COS 直链，支持 Range 分段 | 本地 → 飞书 → GitHub Release → 别名 → jsDelivr |
| 替换 | 资源库预览 → 替换文件 | 先 `copy` 到 `media-library/history/...`，再同键覆盖 | 备份失败仅告警，不阻断覆盖 |
| 删除 | 资源库预览 → 移出资源库 | 软删除只写墓碑；彻底删除立即 `deleteObject` | 队列仍保留，CI 对"已不存在"幂等 |
| 恢复 | 资源库 → 回收站 → 恢复 | 摘墓碑，COS 对象一直未被删 | 无 |

---

## 22.5 断点续传状态机

```
size ≤ 5MB ──► putObject(onProgress)
size > 5MB ──► 读本机记录
                 │ 大小/类型变了 → 丢弃记录 → multipartInit
                 │ 否则复用 uploadId
                 ▼
            multipartListPart（服务端分片为准）
                 ▼
            合并本地 ETag → 只补缺失分片（并发 3）
                 ▼
            multipartComplete → 清记录
```

- 每片成功即写回 `tcg_cos_uploads`，**进程被杀/断网也能续**；
- 进度单调递增（并发完成顺序不定，直接透传会来回跳）；
- 403/凭证过期自动换票并重试一次；`NoSuchUpload` 清记录重来一次。

---

## 22.6 安全边界

| 项 | 做法 |
|---|---|
| 永久密钥 | 只在 SCF 环境变量；源码、APK、localStorage 均无 |
| 临时密钥 | 900 秒，内存缓存，提前 60 秒刷新，不落盘 |
| 调用口令 | `x-tcg-token`，长度安全 + `timingSafeEqual`；端上可加密存本机 |
| 权限 | 仅三前缀的 9 个对象级动作，无桶级管理动作 |
| 限流 | 单 IP 30 次/分钟（`STS_RATE_LIMIT` 可调）；网关侧建议再配一层 |
| CORS | `STS_ALLOWED_ORIGINS` 精确回显；不匹配时不下发 ACAO |
| 日志 | 只打错误码/对象键/大小，绝不打印 secret/token |

残余风险：端上口令仍可从 APK 提取。因此它只用于换**受限临时密钥**，泄露后的最大影响是
"在三前缀内读写媒体"，不含删桶/改配置；发现异常时轮换 `TCG_COS_STS_TOKEN` 并重建安装包。

---

## 22.7 回滚

- **只关直传**：清空「COS 直传」配置，或把 `js/00-config.js` 的 `COS_STS_URL` 置空 → 上传/删除回到飞书 + CI 队列。
- **只关主源**：`MEDIA_COS_PRIMARY: false` → 照片/视频恢复"本地/Release 优先"，COS 仅作回退。
- **停云函数**：API 网关下线即可；端上会安静降级，不影响浏览与飞书同步。
- 已上传对象不需要迁移，键契约与旧脚本一致。

---

## 22.8 验收清单

- [ ] 未配置 STS：资源库上传仍成功（飞书），播放正常 → 旧行为无回归
- [ ] 测试连接：`COS：连接正常`
- [ ] 上传 1 张照片：资源库立即出现，预览来自 COS 直链
- [ ] 上传 >5MB 视频：进度到 100%，中途断网再传能续（`tcg_cos_uploads` 有记录）
- [ ] 替换照片：旧版本出现在 `media-library/history/<时间>/...`
- [ ] 软删除 → 回收站恢复：资源回到列表，COS 对象未丢
- [ ] 彻底删除：COS 对象消失；CI 队列仍能在 GitHub/飞书侧收尾
- [ ] 断网播放：`MEDIA_COS_PRIMARY` 开启时能回退本地/飞书，不出现假死
- [ ] `npm run test:v10287-cos-write` 全绿

---

## 22.9 成本与限制

- STS 与 SCF 在免费额度内基本为 0；主要成本是 COS 存储 + 外网下行流量。
- 单文件分片上限 10000 片；超过时脚本会自动放大片长（`14-cos-store` 已处理）。
- 公有读桶便于播放，但任何拿到 URL 的人都能读；敏感素材不要放进该桶。
- 覆盖旧版本不会自动清理；建议给 `media-library/history/` 配生命周期规则（如 30 天转低频/删除）。
