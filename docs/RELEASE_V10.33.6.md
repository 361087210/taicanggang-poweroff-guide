# V10.33.6 发布说明

发布日期：2026-12-17

## 一、COS 媒体真删闭环（现场点名对象已删除）

现场：`https://tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com/media-library/baseline/tcgv_f68be9db.mp4` 一直删不掉。

根因（两层）：

1. **App 端**：资源库视频条目的 `path` 是**裸资产名**（`tcgv_f68be9db.mp4`），并不是 COS 对象键。
   旧的 `_cosKeyFor()` 只在 `vehicle_videos/...` 前缀下做映射，裸名直接原样返回 →
   `remove('tcgv_f68be9db.mp4')` 删的是桶根对象（根本不存在），404 被当成幂等成功，
   HEAD 复核也 404，于是界面显示「已删除」，而 `media-library/baseline/tcgv_f68be9db.mp4` 一直躺在桶里。
2. **后台队列**：`handle_item()` / `enqueue_paths()` 只接受 `vehicle_images/`、`vehicle_videos/` 前缀，
   裸资产名与 `media-library/baseline/...` 会被判为「非法路径」跳过，手机端删除请求即使入队也不会被消费。

修复：

- `_cosKeyFor()` 增加裸视频资产名分支：`tcgv_x.mp4` → `media-library/baseline/tcgv_x.mp4`。
- `_cosDeleteVerified()` 增加**删前 HEAD 预检**：删前不存在且键等于原路径（说明没命中任何可信映射）时，
  不再报成功，直接返回失败原因交后台核验。
- 后台 `is_bare_video_asset()` / `cos_keys_for()` / `_match_keys()` / `handle_item()` / `enqueue_paths()`
  全面支持裸资产名与 `media-library/baseline/` 完整键，`kind` 统一按路径判定。
- 新增 `--head-key` / `--purge-key` / `--list-keys` 与对应 workflow 输入，可按真实 COS 键只读探测、列出、兜底真删；
  `purge_keys()` 对裸名会同时尝试 `media-library/baseline/<name>` 与桶根 `<name>`。
- 删除成功后仍按原逻辑登记对象键与资产名双墓碑，重建索引时过滤，避免复活。

## 二、验证

- `python3 scripts/process_media_delete_queue.py --head-key media-library/baseline/tcgv_f68be9db.mp4` → 404
- 公网直连 `curl` 该 URL → 404
- `--purge-key` 日志：删前存在 → DELETE → 删后 HEAD 404 → 登记墓碑
- 新增 `tests/test_v10336_cos_real_delete.js`

## 三、SCF 部署链路修复（cos-sts 不再 443 退出）

**现象**：云函数 `cos-sts` 更新代码后长期调用失败，返回 `443 / 0 code exit unexpected`，
实例 `MemUsage=0`、日志无输出。

**根因（两层）**：

1. **打包缺实现**：`sts-service/cos-list.js`、`sts-service/cos-ops.js` 是转发壳，
   `require` 指向包外的 `../cloudfunctions/cos-sts/...`，而云端部署包只含 `sts-service/`，
   init 阶段 require 直接抛错退出，函数从未进入 handler。
2. **打包缺依赖**：线上函数 `InstallDependency=FALSE`，不会在线装依赖，
   `node_modules` 必须随包自包含。

**修复**：

- 重写 `scripts/pack_sts_service.py`：打包时用 `cloudfunctions/cos-sts/` 下的真实实现覆盖同名转发壳，
  并默认把 `node_modules` 打进包。
- 新增 `--no-node-modules` 开关（仅调试用），`.gitignore` 增加 `build/`。
- `sts-service/index.js` 保留 `exports.main = exports.main_handler`，函数入口不变。
- 关联提交：`b5785415` fix(scf): 修复 sts-service 打包缺实现与缺依赖导致的 init 退出

**验证**：

- 上传 `build/sts-service.zip`（约 647.7KB / 663,255 bytes）后函数 `Status=Active`，
  `MemUsage≈21MB`、`Duration=3ms`，443 退出消失。
- `action=feishu_ping` 自检返回
  `{"ok":true,"service":"feishu-proxy","version":"v10.34.0","configured":true}`
  （只做健康自检，不访问飞书、不产生任何写操作）。
- 8 个环境变量键全部保留；临时诊断函数 `cos-sts-diag`、`cos-sts-diag-gz` 已删除，
  `ap-shanghai` 仅保留正式函数 `cos-sts`。

## 四、附件说明

| 附件 | 说明 |
| --- | --- |
| `tcg_poweroff_v10.33.6.apk` | Android 安装包（CI 构建） |
| `tcg_poweroff_v10.33.6.apk.sha256` | APK 校验和 |
| `tcg_poweroff_v10.33.6_ios.ipa` | iOS 安装包（CI 构建） |
| `sts-service.zip` | SCF 部署包（自包含实现 + node_modules） |
