# V10.33.5 发布说明

主题：**云端同步真正进到 App + COS 媒体真删除（展示路径 ≠ 对象键）**

## 现场反馈（本次修复的验收标准）

1. 云端同步并未真正打通；
2. COS 无法成功删除媒体。

## 根因

### A. 云端同步：CI 重建的索引永远进不了 App

- `media_library.json` 随 APK/IPA 打包进 App，`loadIndex()` 的取数顺序是「本地 → 本地 XHR → 线上 Pages」；
- 本地那份**永远存在**，所以线上（CI 每 15 分钟重建、已剔除删除项）的索引**永远轮不到**；
- 结果：车型数据、COS 桶、云端索引都更新了，资源库界面还是删除之前的旧快照；
- 附带缺陷：用户点「刷新」会用随包旧索引把内存里更新的索引顶掉，越刷越旧。

### B. COS 删除：删的是展示路径，不是对象键

- 资源库里视频的 `path` 是 `vehicle_videos/<车型目录>/<中文名>.mp4`（展示路径）；
- COS 里真实的视频对象键是 `media-library/baseline/tcgv_<hash>.mp4`；
- 旧代码 `TCG_COS.remove(path)` 删的是一个**不存在的键**，而 `remove()` 把 HTTP 404 当成功；
- 于是「弹窗显示成功、云端同步显示完成、桶里对象还活着」；回收站「彻底删除」、上传失败回滚同样如此。

## 修复

### 1. 路径 → 真实键换算（`_cosKeyFor`）

- `vehicle_images/...`：路径即键，原样；
- `media-library/...`：原样；
- `vehicle_videos/...`：取文件名，先查 `MEDIA_DIRECT_ASSETS` 精确命中，再用 `_mediaAliasByPrefix(_normMediaKey(name))` 前缀别名兜底（文件名带 `(1)` 等后缀漂移仍可命中）；
- 无法映射时**不猜**，原样返回交后台队列。

### 2. 删除必须 HEAD 复核（`_cosDeleteVerified`）

- `remove()` 成功不算数，删除后再 `head()` 一次；
- HEAD 仍存在 → 判定失败，原因写明「COS 复核仍存在: key」，留在队列重试；
- HEAD 能力不可用时**不否决**删除结果，由后台二次核验；
- 20s 删除超时 / 10s HEAD 超时，避免界面无限等待。

### 3. 所有删除入口同源修复

| 入口 | 修复 |
| --- | --- |
| 资源库彻底删除 `runHardDelete` | 换算真键 + HEAD 复核 + 结果对象透出 `cosKey` |
| 回收站彻底删除 `purgeFromTrash` | 同上；删除未完成**抛出失败**，不再假成功 |
| 上传失败回滚 | 用 `_cosKeyFor(rowPath)` 删真实对象，避免回滚删空 |

### 4. 视频资产名墓碑

视频删掉的是 `baseline` 里的 `tcgv_xxx.mp4`，而界面索引里那条 `path` 就是 `tcgv_xxx.mp4`；
删除成功后同时 `registryTombstone(asset, 'cos_asset_alias', ...)` 与 `markPurged(asset)`，
否则本机与其他设备的资源库仍会显示这条视频（「删了还在」）。

### 5. 云端索引跟进（`pullCloudIndexIfNewer`）

- 首屏仍用本地索引秒开，**不阻塞**；
- 随后后台拉线上索引，比对 `generatedAt`：线上更新则替换、落缓存时间戳、重渲染，并提示「资源库索引已同步最新」；
- 同一会话只自动比对一次；用户点「刷新」`force=true` 强制重比；
- 刷新读到随包旧索引时**不覆盖**内存里的新索引，并强制重拉线上；
- 线上更旧 / 格式异常 / 离线：静默保持现有索引，不崩。

### 6. 后台墓碑过滤，阻断「复活」

- 删除队列消费成功后写 `docs/media_tombstones.json`（`paths` + `items[].assets`）；
- `gen_media_library.js` / `gen_media_mapping.js` 重建时跳过墓碑路径与资产名；
- 共享/同名/映射层不再把已删媒体重新生成到索引里；
- 自检模式（`--selftest-e2e`）关闭墓碑写入，避免临时对象污染正式墓碑。

### 7. 后台结果口径修正

- GitHub Release/仓库资产清理失败不再覆盖 COS 删除成功结果，改为附注 `GitHub:清理失败(...), 待重试`；
- 避免真实删除成功被记成失败、反复重删。

## 验收

- `npm run test:v10335`：31 项全通过（路径换算 / HEAD 复核 / 三个删除入口接线 / 索引云端跟进）；
- `npm run test:version`：`version=10.33.5, versionCode=103305` 一致；
- `npm run test:all`：全量回归见 CI 记录；
- CI `media-hard-delete.yml`：`selftest_e2e=true, recheck_done=true` 端到端真删验证（照片 + 视频），`audit_keys=true` 交叉核对桶内 key 与队列命中。

## 版本

- version：`10.33.5`
- versionCode：`103305`
