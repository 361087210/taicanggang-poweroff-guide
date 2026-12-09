# COS 资源上传与校验（目标仓库版）

> 适用：`taicanggang-poweroff-guide` v10.28.4
> 桶：`tcg-poweroff-guide-1539213542`（ap-shanghai，公有读私有写）
> 来源：`361087210/tcg-poweroff` 的 `scripts/upload-*-to-cos.py`、`scripts/verify-cos-upload.js`，已按目标目录与契约适配。

---

## 1. 对象键契约

必须与 `docs/dev/20` 20.8 和 `js/00-config.js` 的 `MEDIA_COS_BASE` 保持一致：

```
vehicle_images/<车型目录>/<文件名>          照片（与仓库三段式路径逐字一致）
media-library/baseline/<tcgv_*.mp4>        视频（与 GitHub Release 同名同字节）
```

- 照片键 = 本地 `vehicle_images/` 下的相对路径，不做任何重命名。
- 视频键 = `media-library/baseline/` + 源文件名；文件名应与 Release 资产一致。
- 绝不把绝对 URL、签名参数写进键。

---

## 2. 凭据

脚本按以下优先级读取，**任何情况下都不打印密钥**：

1. 环境变量：`COS_SECRET_ID`、`COS_SECRET_KEY`，可选 `COS_SESSION_TOKEN`
2. JSON 文件：`COS_CREDENTIALS_FILE`，默认 `~/.tcg/cos-credentials.json`

```json
{ "secret_id": "...", "secret_key": "...", "token": "" }
```

建议使用只授权目标桶 `PutObject` / `GetObject` / `HeadObject` 的子账号，并给凭据文件设置最小权限（Linux/macOS `chmod 600`）。

---

## 3. 上传照片

默认**演练**，只打印 `PLAN` 行，不联网、不需要 SDK：

```bash
python scripts/cos_upload_photos.py --src vehicle_images --limit 20
```

确认无误后真正上传：

```bash
python scripts/cos_upload_photos.py --src vehicle_images --apply
```

行为：

- 只处理 `.jpeg/.jpg/.png/.webp`；跳过隐藏文件与目录。
- 对象键 = `vehicle_images/<相对路径>`。
- 远端已存在且 `Content-Length` 与 `ETag(MD5)` 均一致 → `SKIP`，不重复上传。
- 上传带 `Cache-Control: public, max-age=604800`。
- 任一失败退出码非 0，便于 CI/脚本判断。

常用参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--src` | 仓库 `vehicle_images/` | 本地源目录 |
| `--prefix` | `vehicle_images` | COS 键前缀 |
| `--bucket` | `tcg-poweroff-guide-1539213542` | 桶名 |
| `--region` | `ap-shanghai` | 地域 |
| `--limit` | 0（全部） | 只处理前 N 个文件，便于抽样 |
| `--apply` | 关 | 不加只演练 |

---

## 4. 上传视频

目标仓库不存视频，必须显式指定源目录（例如从飞书下载到临时目录后）：

```bash
python scripts/cos_upload_videos.py --src D:\tcg-videos --limit 3
python scripts/cos_upload_videos.py --src D:\tcg-videos --apply
```

- 键前缀默认 `media-library/baseline`，可用 `--prefix` 覆盖。
- 只处理 `.mp4/.mov/.m4v/.webm`；内容类型按扩展名推断，未知回退 `video/mp4`。
- 同样默认演练、内容哈希幂等、失败退出非 0。

---

## 5. 校验（零依赖）

`scripts/verify_cos_upload.js` 不需要 COS SDK，只用 HTTP HEAD：

```bash
# 全量校验照片
node scripts/verify_cos_upload.js vehicle_images https://tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com vehicle_images

# 抽样 5 个
node scripts/verify_cos_upload.js vehicle_images https://tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com vehicle_images --limit 5
```

判定依据：

1. `Content-Length` 必须等于本地字节数（压缩/转码必然改变字节数）。
2. `ETag` 为 32 位 hex 时即单次 PUT 的 MD5，必须与本地 MD5 一致；分片上传的 ETag 形如 `xxx-8`，只校验字节数。

退出码：`0` 全部一致 / `1` 存在差异 / `2` 参数或网络错误。

---

## 6. 安全与边界

- 默认演练；只有显式 `--apply` 才写远端。
- 不压缩、不转码、不改文件名；保真优先。
- 不触碰 `media-library/manual/`（手机上传私有对象）和其它前缀。
- 本工具只补齐 COS 播放源，不改变目标仓库“飞书为数据真源、COS 为播放源”的架构。
