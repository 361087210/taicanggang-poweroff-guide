# 第一步执行手册 — 补齐 COS 数据 + 打通客户端写

> 决策已定：**D3 = 公有读写**（公有读直链读 + STS 只用于写）
> 目标：做完这一步，用户立刻能感知改善——照片不再大面积缺失，组长能在 App 里直接上传照片到 COS。
> 前置：你有 COS 写凭据、有一台能访问 GitHub 的机器、有一台 Android 真机。

---

## 为什么先做这一步

- 现状：COS 桶里照片抽查 40 张全部 404，「COS 主源」对照片根本不成立；视频 46/49 在桶。
- 这是当前唯一**真实可感知**的痛点，且改造风险最低（迁移脚本不碰 js/**，不触发发版门禁）。
- 读路径保持公有读直链不动，避免一次性重写整套读链路的风险。

---

## 阶段 A — 补齐桶内数据（不碰 App，不发文）

### A1. 生成 manifest

在一台已 checkout 本仓库的机器上：

```bash
cd <你的仓库根目录>
node <实施包>/scripts/gen_migration_manifest.js \
  --repo . \
  --video-list <实施包>/videos-assets.json \
  --out manifest.json
```

- `videos-assets.json` 是 `media-videos` Release 的资产名数组（`["tcgv_xxx.mp4", ...]`）。
  可从 Release 页面或 `docs/vehicle_media_mapping.json` 的 `MEDIA_DIRECT_ASSETS` 派生。
- 生成结果检查：照片 key 应为 `vehicle_images/<车型目录>/<文件>`，视频 key 为 `media-library/baseline/tcgv_*.mp4`。

### A2. 演练（dry-run，不写远端）

```bash
cd <实施包>
npm install cos-nodejs-sdk-v5
export COS_SECRET_ID='<你的写凭据ID>'
export COS_SECRET_KEY='<你的写凭据Key>'
# 凭据也可放 ~/.tcg/cos-credentials.json（secret_id/secret_key），不入库、不打印

node scripts/migrate-media-to-cos.js --manifest <路径>/manifest.json
```

产出 `migration-report-dryrun.json`。检查：
- `expected` = 清单总数
- `plan-upload` 的应是那 40+ 缺失照片和 3 个缺失视频
- `invalid-key` 必须为 0（否则 key 契约错了，先修）

### A3. 执行补齐

确认 PLAN 无误后：

```bash
node scripts/migrate-media-to-cos.js --manifest <路径>/manifest.json --apply
```

产出 `migration-report.json`。验收标准：
- `uploaded` ≈ 缺失数，`conflict=0`，`missing=0`，`failed=0`
- 报告中每个 `uploaded` 条目都通过 HEAD 复验

### A4. 公有读直链抽检

用浏览器/curl 打开几个直链确认可访问、Range 正常：

```bash
curl -I 'https://tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com/vehicle_images/<车型>/<文件>.jpg'
curl -r 0-1023 -I '<视频直链>'   # 视频应返回 206 Partial Content
```

---

## 阶段 B — 打通客户端写（改 js/**，需发文）

> 这一步才触碰 js/**，必须七源同步升版本 + 打 tag（建议 v10.29.0，占位）。

### B1. 部署 STS 写凭证服务（SCF）

1. `sts-service/` 打包上传 SCF，配置环境变量（永久密钥只在服务端）。
2. **必须实现** `index.js` 的 `verifyFeishuIdentity()`：接项目飞书 `user_info` 校验，role 用 `admin`（不是 `leader`）。
3. API 网关暴露 `POST /sts`，HTTPS。
4. 自测：用组长飞书 token 换凭证，应拿到只含写权限的 900s 临时密钥；用组员 token 换到的 scope 应是 `inbox/<uid>/*`。

### B2. 合入配置与门面

1. 把 `config/cos-config-additions.js` 的内容合入 `js/00-config.js`（`COS_PUBLIC_READ: true`）。
2. 把 `client/14-cos-transport.js` 放到 `js/`，在 `demo.html` 中于 `00-config.js` 之后、`06-media.js` 之前引入。
3. 暂不做原生插件——先用 PWA/浏览器验证逻辑；视频大文件上传的原生插件放第二阶段。

### B3. 接线上传（最小改动）

`js/13-media-library.js` 的 `onUploadFiles()`：飞书上传成功后追加一步 COS 上传。

```js
// 伪代码：飞书上传成功后
if (window.TCG_COS && window.TCG_CONFIG.COS_PRIMARY_ENABLED) {
  var sha = await window.TCG_COS.sha256Hex(blob);
  var key = window.TCG_COS.buildKey({ category: 'photo', relPath: rel });
  await window.TCG_COS.upload({ key: key, blob: blob, sha256: sha });
  registryAdd({ id: ..., cosKey: key, hash: sha, at: Date.now() }); // 仍写 registry 单一真源
}
```

**守住**：仍写 registry（LWW+墓碑），绝不回写车型 payload 整份覆盖。

### B4. 验收

```bash
node scripts/check_version_consistency.js   # 七源一致（已升版）
npm run test:all                            # 全量，先建基线
npm run check:two-end                       # 两端错配
npm run scan:secrets                        # 零明文
node tests/test_cos_contract.js             # 45+ 项契约测试
```

真机：组长上传一张照片 → 确认 COS 直链可访问 → 换设备能看到 → 触发一次硬删除确认队列仍能清理。

---

## 阶段 C — 暂缓（等前两步跑稳）

- 私有桶 + 预签名（`COS_PUBLIC_READ=false` 平滑切换，调用方无需改）
- rename / 更改能力（不可变 key）
- 原生 SDK 插件（视频大文件分块上传）
- 播放链 COS 置顶（当前公有读直链已可用，改动很小，可提前做）

---

## 出问题怎么办

| 现象 | 原因 / 处理 |
|---|---|
| manifest `invalid-key` 非 0 | key 不符合 `vehicle_images/` 或 `media-library/baseline/` 契约，检查 gen 脚本 --repo 路径 |
| 迁移 `conflict` 非 0 | 同名对象哈希不一致，脚本已隔离不覆盖，人工核对后再决定 |
| STS 换凭证失败 | 检查 `verifyFeishuIdentity()` 是否仍是占位抛错；role 判定是否用了 `admin` |
| 上传 403 | STS policy 的 action 前缀 `cos:` 可能要改成 `name/cos:`，改 `policy.js` 的 `ACTION_PREFIX` 整体切换 |
| 两端错配门禁 FAIL | 改了 js/** 没升版本/没打 tag；推 main 后紧邻推 tag |
| 视频不能拖进度 | 公有读直链本身支持 Range；确认没给 URL 签 Range，播放器用 `<video src=直链>` |
