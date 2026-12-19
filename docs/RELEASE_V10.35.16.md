# V10.35.16 删除队列直删 + 中文 key HEAD 校验

- 版本: `10.35.16` / versionCode `103516`
- 基线: V10.35.15（本次为缺陷修复）

## 为什么要发 V10.35.16

媒体硬删队列依赖飞书侧执行，缺少飞书环境时 pending 项不会收敛，桶里对象已删、队列却一直挂着。
排查中还发现中文 key 存在客户端 head 误报：对象已被删除，服务端 `serverHead` 返回 `exists:false`，
但客户端临时密钥 `COS.head` 仍返回 `exists:true`，队列因此长期 pending。

修复内容：

1. **客户端直连 COS 删除**（`js/13-media-library.js`）
   新增 `_directCosDeletePending()`，优先处理 `vehicle_images/`、`vehicle_videos/`、`media-library/` 前缀的 pending 项，
   每项调用 `COS.removeObjects([path])`，`flushDeleteQueue()` 改为先走直删、仍有 pending 再走 `deleteQueueSync()`。

2. **删除完成判定以服务端 HEAD 为准**
   `_directCosDeletePending()` 优先调用 `COS.serverHead(it.path)`，`gone = !(sh && sh.exists)`；
   无 `serverHead` 或异常时才退回客户端 `COS.head`；仅 `gone === true` 才写 `status='done'`、`doneAt`、`doneBy='client-cos'` 并清理 reason。

3. **cos-sts 云端部署与 cos-ops 签名修复**
   新增 `scripts/deploy_cos_sts.py` 与 `.github/workflows/deploy-cos-sts.yml`（只调 `UpdateFunctionCode`，不改环境变量）；
   `cloudfunctions/cos-sts/cos-ops.js` 修 `x-cos-copy-source` 去掉 `https://`，签名 403/400 时按 raw 路径重签。

## 验证

- `node tests/test_v103516_delete_queue_direct.js`：14 通过 / 0 失败（含 D6 headLies 仍判 done、D7 无 serverHead 退回客户端 head、D8 服务端仍存在保持 pending）
- 媒体链路回归：`test_v10284_media_hard_delete` 52/0、`test_v10332_fixes` 31/0、`test_v1033_media_exec` 169/0、`test_v1033_loop` 132/0、`test_v1033_cos_write_exec` 85/0、`test_v10336_cos_real_delete` 30/0、`test_v10320_cos_browser` 42/0、`test_v10293_sts_identity` 24/0
- `scripts/verify_cos_ops_v103516.js` 线上自检 4/4 PASS（STS、中文/空格 key 删除、中文 key HEAD、rename 签名）
- SCF 部署 run `50506902139` 成功，线上冒烟正常
- 安卓模拟器实测：`flushDeleteQueue()` 后 13 done / 0 pending，`versionName=10.35.16`，车型 104、回收站与媒体回收站均为 0
- 清理复核：`verify_cleanup_1219.js` 线上 HEAD 11 个媒体 key 全部 GONE
