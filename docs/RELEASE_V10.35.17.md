# V10.35.17 三向闭环删除/改名一致性修复

- 版本: `10.35.17` / versionCode `103517`
- 基线: V10.35.16（本次为缺陷修复）

## 为什么要发 V10.35.17

按「车型信息 → 资源库 → COS」三个入口互为写入源做三向 CRUD 实测（43 项），
发现 4 个删除/改名断点。共同后果：COS 对象已经变了，但硬删队列没有收到通知，
仓库里的 `vehicle_images/`、`media-library/baseline/` 文件、
`media_library.json` 索引 / 映射 / Release 资产继续保留死引用，
其他设备或重装后会把已删媒体重新显示出来。

1. **COS 页改名后旧 key 不入硬删队列**
   `onCosObjectRenamed()` 只搬车型引用和登记表，旧 key 在仓库/索引里的副本没人清。
2. **回收站「彻底删除」不入硬删队列**
   与资源库 `runHardDelete()` 不同，`purgeFromTrash()` 只删 COS 对象 + 写墓碑，
   后台清理作业收不到请求，仓库文件永久残留。
3. **COS 改名到已存在的 key 产生重复引用**
   旧实现 `arr.map(p => p === from ? to : p)` 不折叠目标 key，
   车型 payload 里出现两条完全相同的 path，详情页重复卡片且 `photoSections/photoLabels` 下标错位。
4. **COS 页删除 baseline 视频不入硬删队列**
   入队条件只认 `vehicle_images/`、`vehicle_videos/`，
   `media-library/baseline/tcgv_xxx.mp4` 被漏掉，mapping 与 Release 资产残留。

## 修复内容

- `js/13-media-library.js`
  - 新增 `_renameRefInVehicle()`：改名时折叠 `from`/`to` 为唯一一条 `to`，照片板块/标签同步重排。
  - `onCosObjectRenamed()`：改名成功后旧 key 补投硬删队列并调度上云。
  - `purgeFromTrash()`：与 `runHardDelete()` 同构，真实删除成功后补投硬删队列并调度上云。
  - `onCosObjectDeleted()`：入队前缀与后台白名单对齐，补上 `media-library/baseline/`。
- `tests/test_v103517_three_way_fix.js`：12 项回归断言（去重、板块对齐、三条入队路径）。
- `tests/test_v10333_three_way_sync.js`：T3d 断言同步为新的双前缀口径。

## 验证

- 三向实测（车型信息/资源库/COS 互为写入源）：43 通过 / 0 失败
- `node tests/test_v103517_three_way_fix.js`：12 通过 / 0 失败
- `node tests/test_v10333_three_way_sync.js`：31 通过 / 0 失败
- `node tests/test_v103510_tri_way_consistency.js`：26 通过 / 0 失败
- `node tests/test_v10284_media_hard_delete.js`：52 通过 / 0 失败
- `node tests/test_v1033_media_exec.js`：169 通过 / 0 失败
- `node tests/test_v1033_cos_write_exec.js`：85 通过 / 0 失败
- `node tests/test_v10320_cos_browser.js`：42 通过 / 0 失败
- `node tests/test_v103516_delete_queue_direct.js`：14 通过 / 0 失败
- 版本一致性门禁：七源对齐 `10.35.17` / `103517`

## 附带修复：关于页脚本语法错误

- `js/11-about.js` 中 V10.35.16 条目的数组元素分隔符误写为分号（`;`），整个 IIFE 解析失败，关于页不渲染。
  该缺陷随 V10.35.16 产物一同发布（网页版、APK、IPA 均受影响），本版一并修复。
- 修复后 `node --check js/11-about.js` 通过，关于页可正常展示版本历史；线上 Pages 版已在 V10.35.16 阶段先行热修上线。

## 已知非阻断项

- `test:v10264-video-fp` 的 F3b「视频指纹覆盖率 ≥ 90%」在 V10.35.16 之前即已失败（45/52，87%），缺口为 7 个未入库指纹的视频，与本版无关。
