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
