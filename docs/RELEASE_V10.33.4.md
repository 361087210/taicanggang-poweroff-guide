# V10.33.4 — 云端同步真打通 & COS 真删除

> 现场反馈（V10.33.3 发布后）：**「1.云端同步并未真正打通。2.COS无法成功删除媒体。」**
> 本轮不再以「静态测试通过 / 已发版」作为验收，改为以**真实队列消费日志 + COS 对象存亡**为准。

## 一、COS 删不掉：三个真根因

### 1. 队列合并把新请求压掉了（最致命）
`deleteQueueMerge()` 原按状态优先级 `done > error > pending` 合并。云端历史 `done` 会覆盖手机刚写的新 `pending`，于是无论用户点多少次删除，CI 永远打印：

```
[queue] 共 2 条, 待处理 0 条
```

**修复**：改成「`at` 新者胜」——同 path 只保留一条，请求时间新者覆盖旧者；仅时间戳完全相同时才按 `done > error > pending` 收敛。`enqueueHardDelete()` 写入 `at: max(now, prevAt+1)`，设备时钟回拨或同毫秒连点也不会被旧记录压住。

### 2. DELETE 404 被当成成功
旧逻辑只要 `cos_delete()` 不抛异常就记 done。但 key 猜错时删除不存在的对象 COS 也返回 204/404，状态显示成功、对象仍在桶里。

**修复**：`handle_item()` 改为双向核验——删前 `HEAD`（200 才删，404 记「本就不存在」），删后 `HEAD` 复核，仍存在直接判失败并**留在队列重试**，不再写 done。

### 3. key 与桶里实际对象名不一致
- 媒体类型曾信任手机端 `kind`，视频被当照片算出错误 key；
- 历史上传存在文件名插空格、Unicode NFC/NFD 差异、扩展名大小写差异、视频转码后缀漂移（`.jpg`→`.mp4`）。

**修复**：
- 新增 `kind_of()`，由 `vehicle_images/` / `vehicle_videos/` 前缀决定类型，路径永远比手机字段更可信；
- `cos_keys_for()` 增列表兜底：照片在同目录按**归一化 basename**（去全部空白 + NFC + 小写）匹配；视频在 `media-library/baseline/` 按**去扩展名 stem** 匹配；
- 无 `ListBucket` 权限时自动降级为仅按候选 key 删除，不阻断主流程。

### 4. 历史「假成功」捞回
新增 `--recheck-done`：每轮对历史 done 项做 COS `HEAD`，对象仍存在则重置为 `pending`、`tries=0` 重新入队。单轮最多 80 项、每项 24h 节流，避免刷爆配额。workflow 已接入该开关（默认开启）。

### 5. 队列回写不再覆盖他人请求
新增 `write_queue_back()`：回写前重新下载云端队列，只按 path 更新状态/结果/重试次数/复核时间，App 期间别的设备新提交的 pending 不会被整文件覆盖丢掉。

## 二、云端同步没打通：CI 改了数据，组员端不知道

根因在于 **timestamp 语义**：`js/05-sync.js` 判断 `cloudTs > localSyncTs` 才亮红点、才拉取。CI 回写 `同步数据/vehicle_sync_data.json` 时沿用了云端旧 `timestamp`（甚至没写 `data_update_notice.json`），组员端永远认为「没有新数据」，现场表现就是「同步没打通」。

**修复**：
- `_iso_strictly_newer()`：生成**严格大于**云端旧值的时间戳（毫秒精度，设备时钟回拨/未来时间也保证 +1ms）；
- `sync_vehicle_backup()` 上传前刷新 `timestamp`，并写 `uploadedBy='媒体清理(自动)'`、`vehicleCount`；
- 新增 `write_update_notice()`，按 App 同结构重写 `同步数据/data_update_notice.json`（`type/version/timestamp/vehicleCount/uploadedBy/photoCount/videoCount/mediaAt`），保证组员端感知；
- 上传前旧档备份为 `vehicle_sync_data.json.bak`，失败仅告警不阻断删除主流程。

## 三、客户端不再「假成功」

| 场景 | 旧表现 | V10.33.4 |
|---|---|---|
| 点彻底删除 | 立即弹「已删除」 | 真实等待 COS 删除 + 队列提交结果 |
| 队列提交失败 | 静默 warn | 「云端清理未提交：<原因>」 |
| 已入队未处理 | 无提示 | 「云端删除处理中，N 项已排队重试」 |
| 保存车型 | 只说成功 | 回查 `pendingDeleteCount()`，三态提示 |
| 删除后云端车型数据 | 不自动推 | `scheduleAutoSyncAfterSave()` 立即上云，不留死引用 |

## 四、测试

新增 `tests/test_v10334_real_chain.py`（A–I 九组，**51 项**），全部跑真实函数而非静态字符串匹配：

| 组 | 覆盖 |
|---|---|
| A | `kind_of()` 按路径判类型 |
| B–C | `handle_item()` 真删 + 删前后 HEAD 核验；DELETE 成功但对象仍在判失败；HEAD 异常不盲删 |
| D | `prune_payload_paths()` 清死引用并同步 `photoSections/photoLabels` 下标 |
| E | `sync_vehicle_backup()` 真改写飞书「同步数据」；timestamp 严格递增；`data_update_notice.json` 内容与位置 |
| F | `write_queue_back()` 不覆盖 App 新 pending，持久化 `recheckAt` |
| G | `recheck_done_items()` 复活历史 done + 24h 节流 |
| H | main / workflow / CLI 接线顺序与开关 |
| I | COS key 漂移兜底（空格、后缀、无 List 权限降级、不误删他车视频） |

全量：**110 通过 / 1 失败**，唯一失败为 `test:video`（车型「比亚迪海狮SEALION-7-4.5s-AWD」引用 `vehicle_videos/比亚迪海狮SEALION-7-4.5s-AWD/tcgv_9f6cfea.mp4` 在仓库、索引、manifest、Release 四者皆无，属历史真缺片，非本轮引入）。

## 五、验收标准（本轮变更）

1. CI 日志不再出现「待处理 0 条」而队列里有新请求；
2. 删除后 `HEAD` 该 key 返回 404，队列项 `status=done` 且 `notes` 含「COS:已删除(...)」；
3. 组员端在 CI 回写后 15 分钟内亮红点并拉到清理后的车型数据；
4. 客户端提示与云端真实状态一致，不允许「提示成功但对象仍在」。
