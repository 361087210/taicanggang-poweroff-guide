---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: f648e86f5ed916b055a1d1b5623eab41_81a85410f8b611f181d1525400cd780f
    ReservedCode1: G82QAQqPzgtLNQlZ8tF2jdPgQ81KB8zXdgNmRLIPiLtoYMjkL8bmOEezi0yWDBxS698A62CAML+gOJnD9IISM0YkFVgxldHy7N1LdTqn06FDxLvVApml7m9pwTFRZajQW0QkOdRlJI7X71IKecwgUHcA6ioZkrCtrnrj0rbNpFaRWp6SfXUI0vOFEng=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: f648e86f5ed916b055a1d1b5623eab41_81a85410f8b611f181d1525400cd780f
    ReservedCode2: G82QAQqPzgtLNQlZ8tF2jdPgQ81KB8zXdgNmRLIPiLtoYMjkL8bmOEezi0yWDBxS698A62CAML+gOJnD9IISM0YkFVgxldHy7N1LdTqn06FDxLvVApml7m9pwTFRZajQW0QkOdRlJI7X71IKecwgUHcA6ioZkrCtrnrj0rbNpFaRWp6SfXUI0vOFEng=
---

# V10.31.2 发布说明（五项整改：同步·缩略图·媒体上云·数量解限·稳定性）

发布日期：2026-12-16
上一版本：V10.31.1（进度弹窗全量覆盖）
版本号：10.31.2 / versionCode 103102

## 一句话总结

这一版处理的是现场最痛的五件事：**本地改的东西云上看不到、从云端拉回来把自己刚拍的照片弄丢、
有的页面只有灰方块没有缩略图、删了媒体云端还在、视频一多页面就闪退**。
逐条整改后，同步链路不再"以云端为唯一真相"，恢复备份变成"合并"而不是"覆盖"，
所有含图片视频的页面都有真实缩略图，媒体增删改全程上云，车型媒体数量不再设限，
进度弹窗与自动同步的后台失败也不会再把应用带崩。

## 1. 需求一：本地 ↔ 云端双向同步与备份拉取（`js/05-sync.js`、`js/01-state.js`、`js/13-media-library.js`）

### 1.1 上传：先删后传 → 先传后删

- `uploadJsonToFolder()` 旧逻辑是"先删同名旧档，再上传新档"。网络抖动或大文件超时的情况：
  旧档已经没了，新档失败 —— 云端只剩空目录，组员端拉取后本地数据被镜像清空。
- 现在改为：先把新档传到带时间戳的临时名，成功后删除旧档；失败保留旧档并报错。
  新增 `pruneDuplicateCloudFiles()` 清理历史残留的重复文件。

### 1.2 拉取：本机未上云意图优先

`js/01-state.js` 新增未上云意图台账 `tcg_local_dirty_vehicles`：

| API | 作用 |
| --- | --- |
| `markLocalDirty(id, 'add'/'edit'/'del')` | 本机发生改动时登记 |
| `localDirtyMap()` | 读取台账 |
| `clearLocalDirty()` | 全量上云成功后清空 |

`doSyncDownload()` 合并云端数据时逐条判断意图：

- `del` —— 云端仍在也不复活（旧版删掉的车会因云端存在而回来）；
- `add` / `edit` —— 以本机为准（`Object.assign({}, 云端, 本机)`），并计入 `keptLocal`；
- `_keepPendingLocalMedia()` —— 保留本机 `^data:` 待上云 media，并同步补齐
  `photoSections` / `photoLabels`，避免下标错位；
- 云端车型被删除时，经 `MediaLibrary.trashVehicleMedia()` 级联回收其媒体，不留孤儿。

### 1.3 自动同步触发条件

`_runAutoSyncAfterSave()` 旧判定只看两件事：本机有无 base64 媒体、媒体路径指纹是否变化。
现场后果非常直观：

- 新建一台只填文字、还没加照片的车 → 两个条件都不满足 → 永不上云，组员端永远看不到；
- 删掉一台本来没媒体的车 → 云端记录一直在；
- 只改配置 / 备注 / 断电位置 → 改动静默丢弃。

现在把未上云意图台账作为第三个触发条件：有意图就跑管线。上云成功后
`_markMediaFingerprint()` 重建基线、`clearLocalDirty()` 清台账、`flushRegistrySync()` 补交媒体登记表、
云端红点熄灭。

### 1.4 备份：恢复是合并，不是覆盖

- `doBackup()` 的备份体现在带 `media` 快照（`registry` / `trash` / `deleteQueue`）；
- `_mergeRestoreMedia(target, src)`：**备份路径在前 + 本机仍存在的路径去重追加**，
  同时把 `photoSections` / `photoLabels` 与 `photoPaths` 下标对齐，再重算 `photos` / `videos` 计数。
  旧版直接 `v.photoPaths = sv.photoPaths`，恢复一次就把本机新拍的照片全抹掉；
- 新增车型分支初始化 `photoSections: []` / `photoLabels: []`，不再因 `undefined` 越界；
- `applyBackupSnapshot(data.media)`：媒体快照按合并语义还原（registry 取新、trash 按 path+at 取新、
  deleteQueue 合并）；
- 恢复后立即登记 `_importMarks`（覆盖 → `edit`，新增 → `add`），调用 `_markMediaFingerprint()`
  重建基线，再 `scheduleAutoSyncAfterSave()` 调度回传。组员端无上传权限时静默跳过，但意图保留，
  下次保存或手动上传自动补交；`showToast` 会提示"待上云 N 条"。

### 1.5 崩溃修复：云端备份列表的"恢复"按钮

`restoreCloudBackup()` 调用 `handleImportBackup(null, data)`，旧版首行
`const file = inputEl.files && inputEl.files[0]` 直接抛
`Cannot read properties of null (reading 'files')` —— 备份列表里那个恢复按钮等于装饰品。

现在：

- `const file = (inputEl && inputEl.files) ? inputEl.files[0] : null;`
- 取消分支与收尾清理改为 `if (inputEl) inputEl.value = '';`

### 1.6 时间显示

云端备份列表原先用 `modified_time` 直接 `toISOString().slice(0,19)`，显示的是 UTC，
北京时间比实际早 8 小时，"刚备份的最新档"看起来最旧。新增 `_fmtLocalDT(ms)` 统一按本机时区
到秒输出；E2E 沙箱抽取不到模块级 helper 时内联兜底。

## 2. 需求二：所有含图片视频的页面都要有缩略图（`js/03-vehicles.js`、`js/13-media-library.js`）

- 统一组件 `mediaThumbBox()`：无路径显示"无图"；图片 `<img loading="lazy" decoding="async"
  onerror="thumbImgError(this)">`；视频先由 `videoCoverDataUri(display, label)` 出 SVG 封面；
- `hydrateVideoThumbs(root)`：`IntersectionObserver` + 并发队列，进入视口才用
  `preload='metadata'` → `onloadeddata` → `onseeked` → `canvas.toDataURL('image/jpeg',0.72)`
  抓真实首帧，成功后 `data-vthumb-done` 标记，失败保留封面；
- 覆盖范围：首页车型卡、最近查看列表、车型详情页、资源库列表、编辑页 12 照片 + 3 视频、
  反馈截图网格；
- 资源库 `thumbHtml(a)` 对 `missing` / `orphan` 且有 path 的项也先渲染真实图，失败才降级"无图"，
  不再一上来就是灰方块；
- 详情页视频不再为每条挂 `<video>`（N 个视频同时解码是闪退主因之一），统一走封面 + 首帧覆盖。

## 3. 需求三：媒体增删改同步云端（`js/13-media-library.js`、`js/05-sync.js`）

- 新增 `MediaLibrary.onVehicleMediaRemoved(id, removedPaths)`：保存车型时被移除、且无其它车型引用的媒体，
  进入 `trash` + `tombstone` + `hard-delete` 队列，并由同步管线清理云端对象；
- `trashVehicleMedia(id, display)`：删车型时级联回收其全部媒体；
- `registryMerge()`：按 `at` 取新，时间相同**删除优先**，避免已删媒体被云端旧记录复活；
- `mediaRegistrySync()` / `mediaRegistryPull()` / `flushRegistrySync()`：防重入 + 脏标记重试；
- `data_update_notice.json` 新增 `mediaAt`，`checkCloudDataUpdate()` 可仅凭媒体变化点亮红点。

## 4. 需求四：新增车型不再限制媒体数量（`js/03-vehicles.js`）

- `PHOTO_SECTIONS` 三个板块 `limit` 全部改为 `0`（无限制），删除"最多添加 5 张"的截断逻辑；
- 配合需求二的封面 + 懒加载首帧，数量放开后列表与详情页不再随视频数量线性变卡。

## 5. 需求五：弹窗与进度条崩溃（`js/00-progress.js`）

`TCGProgress.run(title, fn, opts)` 内部新增 `_failWith(e)`：

- 默认**不外抛**，返回 `{ ok:false, error }`，同时 `fail()` 弹窗给出真实原因；
- 仅显式 `{ rethrow:true }` 时才向上抛（给需要自己处理的调用方）；
- `silent:true` 的后台任务同样走 `_failWith`，不再产生未捕获 Promise rejection。
  App WebView 里一个未挂 `.catch` 的 rejection 就足以弹出全局错误层甚至掉出应用，这是"弹着弹着就闪退"的根因；
- `_showDetail(detail)` 支持 string / Error / 对象，超长截断 4000 字符；
- 加固异常参数、高频 `set()`、重复 `open()`、关闭后再 `open()`、无 DOM 节点的场景。

## 6. 验证

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| 语法 | `node --check js/*.js` | 全部通过 |
| 五项整改专项 | `npm run test:v10312-five` | 75 / 75 |
| 全量测试 | `node scripts/run_all_tests.js` | 101 / 101（`test:cross` 因无真实 Secret 按约定跳过） |
| 缩略图/数量/稳定性 E2E | `npm run e2e:thumb` | 19 / 19 |
| 恢复备份 × 下一次拉取 E2E | `npm run e2e:restore` | 14 / 14 |
| UI 审计 | `npm run audit:ui` | 问题 0 处 |
| 密钥扫描 | `node scripts/secret-scan.js` | 通过 |

`scripts/e2e/restore_sync_check.py` 是本版新增的真机口径回归：注入本地车型 8801（含本机新图），
导入备份（8801 旧图 + 新增 8802 两张），点二次确认完成恢复，断言合并结果、下标对齐、意图登记；
再 mock 下载函数真调 `doSyncDownload()`，断言本机新图仍在、意图仍在；
最后打桩上传管线跑 `_runAutoSyncAfterSave()`，断言恢复的数据确实被回传、台账被清空。
这条链路正是用户反馈"备份恢复后本地媒体没了、下次拉取又被覆盖"的完整复现路径。

## 7. 升级说明

- 版本号：10.31.2 / versionCode 103102（`version.json`、`config.xml`、`package.json`、
  `js/00-bootstrap.js`、`js/11-about.js`、`sw.js`、`demo.html` 全部同步）；
- 无需数据迁移：未上云意图台账为新增 localStorage 键，缺失按空处理；
- 旧备份文件（无 `media` 快照、无 `photoSections`）仍可恢复：媒体快照缺失时跳过，下标缺失时补齐。
*（内容由AI生成，仅供参考）*
