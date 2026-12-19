# V10.35.15 回收站恢复一致性修复

- 版本: `10.35.15` / versionCode `103515`
- 基线: V10.35.14（功能同 V10.35.13；本次为缺陷修复）

## 为什么要发 V10.35.15

V10.35.14 已在安卓模拟器（emulator-5554，`com.taicanggang.poweroff`，versionName 10.35.14）上做真机 UI 流程验证，
发现两个会在使用中真实暴露的问题，必须修复后再发布：

1. **恢复车型后关联媒体仍然"已删除"**
   删除车型时 `MediaLibrary.trashVehicleMedia()` 会把独享媒体移入媒体回收站（写 `tcg_media_trash` 记录 + 登记表墓碑）。
   旧 `restoreVehicleFromTrash()` 只调用 `MediaLibrary.registryRestore()`，仅清掉登记表墓碑，
   **媒体回收站记录仍在**，`isTrashed()` 依旧返回真：车型恢复了，但资源库里照片/视频仍显示在回收站，车型详情也看不到，
   与删除前的表现不一致。
   现在恢复时先判断 `MediaLibrary.isTrashed(p)`：在媒体回收站里的走 `restoreFromTrash(p)`
   （摘墓碑 + 移出回收站 + 调度同步），只在登记表留墓碑的（共享媒体等）退回 `registryRestore(p)`；
   单条媒体恢复异常只 warn，不阻断车型恢复。

2. **字符串 id 会静默删除/编辑失败**
   `State.removeVehicle / updateVehicle / mediaShare` 用 `v.id === id` 严格比较，而车型 id 是数字。
   任何字符串 id 入口（回收站恢复后重新渲染的按钮、深链、外部回调）都会静默失败：
   `removeVehicle` 返回 false、`updateVehicle` 返回 null、`mediaShare` 返回空导致删除文案退化。
   模拟器实测确认：`State.removeVehicle('1797999000123')` → false（车没删），传数字 → true。
   现统一改成 `String(x.id) === String(id)`；`_renderVehicleDetail` / 编辑页查找同步加固，
   并保留 `state.currentVehicleId = v.id`（用查到的真实对象 id，不回写字符串）。

## 验证

- `node tests/test_v103515_restore_media_and_id.js`：12 通过 / 0 失败
- `npm run test:v103513-trash`：91 通过 / 0 失败（未回归）
- 版本一致性、回滚一致性门禁、两端错配门禁、全量测试
- 安卓模拟器 WebView 实测：删除 → 媒体入回收站 → 恢复 → 媒体回收站清空、`isTrashed=false`、车型详情可见媒体；
  恢复后再次删除（字符串 id 路径）真实删除成功
