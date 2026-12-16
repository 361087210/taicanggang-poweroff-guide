# V10.32.0 发版说明

- 版本号：10.32.0
- versionCode：103200
- 分支：main
- 日期：2026-12-16
- 主题：同步超时误报根治 / 保存语义纠偏 / 媒体落盘外置 / 资源库重排版 / 新增 COS 页 / 系统盘保护

## 一、这版到底改了什么（对着六条需求逐条落）

| 用户要求 | 根因 | 本版做法 |
|---|---|---|
| 1 同步存在问题 | 进度弹窗按「总耗时 240s」判超时，大任务在跑也会被判卡死；保存流程把「调度云端同步」当成已完成，100% 卡几分钟；手动与自动上传各跑各的 | 看门狗改「无进展」判定并随超时收敛节流；保存阶段改「排队云端同步」且等真实落盘；手动/自动上传共用互斥锁 |
| 2 资源库太丑太拥挤 | 一行塞缩略图+文件名+车型+徽标+查看按钮，五张统计卡占满首屏 | 大留白卡片（缩略图+标题+副信息+标签，整行点击）；统计收敛为一条汇总；异常提示按需出现 |
| 3 要能看 COS 文件 | 客户端只有上传/下载/删除，没有列举能力；STS 策略也不含 ListBucket | 新增服务端 `action=list`（V1 签名 + 前缀白名单），客户端新增「COS」一级页；云函数未升级时降级为本地索引并标注来源 |
| 4 拒绝无效代码 | 资源库与 COS 各自重复实现缩略图/状态映射；测试硬编码四个主 Tab | 共用缩略图与状态映射；断言改为按 `MAIN_TAB_SCREENS` 判断 |
| 5 用尽一切办法 | —— | 服务端、客户端、SW 缓存、测试、文档全链路一起动 |
| 6 别把系统盘撑爆 | test:all 会产 coverage / 大报告 | 只跑定向契约 + 无数据渲染冒烟；SW 只缓存文本不缓存媒体 |

## 二、关键改动清单

### 同步与进度
- `js/00-progress.js`
  - `_armWatchdog(ms)` 记录 `watchdogMs` / `watchdogAt`，语义改为「无进展时长」
  - `_touchWatchdog()` 节流窗口 `min(3000, max(200, 超时/3))`，修掉短超时任务漏续期
  - 新增 `touch()` API；`set()` / `stage()` 自动续期
  - `success()` 撤 `--fail`、`fail()` 撤 `--ok`，状态类互斥
- `js/03-vehicles.js`
  - `saveVehicle()` 支持等待落盘（`State.flushPersist()`，2.5s 上限）
  - 阶段改「写入本地数据 / 排队云端同步」，文案改「本地已保存，云端同步在后台排队」
- `js/05-sync.js`
  - `_runAutoSyncAfterSave()` 与 `doSyncUpload()` 共用 `window.__tcgSyncUploadBusy`，撞车延后 15s 重试
- `demo.html`
  - CSP `connect-src` 补 `https://api.github.com`（版本检查与 GitHub Contents API 同步此前被浏览器直接拦掉）

### 持久化性能
- `js/00-bootstrap.js`
  - IndexedDB 升到 v2，新增 `media_blobs`
  - `_slimVehiclesForPersist()` 把内联 base64 换成 `@idb/p|v/<车型id>/<序号>.<ext>` 占位
  - `_embossVehicles()` 启动回填（缺失置空，保下标对齐）
  - `_pruneMediaBlobs()` 清孤立块（按瘦身形态判定）
  - `persistVehicles()` 先写媒体块、再写瘦主快照
- `js/01-state.js`
  - `_persistChain` 串行化写盘，新增 `State.flushPersist()`

### 资源库
- `js/13-media-library.js`：`rowHtml` / `listBlockHtml` / `bodyHtml` / `render` 重构
- `css/app.css`：新增 `.ml-*` 一套样式与 `.nav-tab` 五 Tab 等分

### COS 页
- `js/16-cos-browser.js`（新增）：`CosBrowser.open/refresh/preview`
  - 列表、分类（全部 / `vehicle_images/` / `media-library/`）、搜索、预览、复制直链、加载更多
  - 降级：服务端不支持 `action=list` 时用本地已知 key + `head()` 校验存在性，并显示「数据来源」
  - 只读：不删除、不上传、不改登记表
- `js/14-cos-transport.js`：新增 `TCG_COS.listObjects({prefix, marker, limit})`
- `sts-service/cos-list.js`（新增）：COS V1 签名 + ListBucket + XML 解析，零新增依赖，12s 超时，单页上限 500
- `sts-service/index.js`：新增 `action=list`，linkKey 鉴权 + 前缀白名单
- `js/01-state.js` / `demo.html`：`screen-cos` 容器、底部第五个 Tab、脚本引入
- `sw.js`：`tcg-poweroff-v10.32.0`，预缓存 `14/15/16` 号脚本

## 三、验证结果

| 项 | 结果 |
|---|---|
| `tests/test_v10320_cos_and_sync.js` | 37 / 37 通过 |
| 真实 Chromium 冒烟（五 Tab、COS 降级说明、资源库 50 行无溢出、卡片进预览、看门狗不误报） | 14 / 14 通过 |
| `tests/test_v10257_media_library.js` | 87 / 87 |
| `tests/test_v10273_media_link.js` | 23 / 23 |
| `tests/test_nav_login_guard.js` | 14 / 14 |
| `tests/test_cos_contract.js` | 78 / 78 |
| `tests/test_v10311_progress_coverage_full.js` | 42 / 42 |
| `tests/test_v10312_five_requirements.js` | 75 / 75 |
| 磁盘 | `/` 已用 44%（剩余 238G），未新增构建产物 |

## 四、部署必须做的一步（否则 COS 页只能降级）

`sts-service` 云函数需要重新部署，`action=list` 才会生效：

```
# 在 sts-service 目录打包 function.zip 后上传/更新腾讯云函数 1539213542-k0d2c9mqdu
# 或其 CI 部署流水线；未部署时客户端不报错，COS 页显示
# 「数据来源：本地索引 + 云端存在性校验（云函数未升级时只显示已登记文件）」
```

桶前缀白名单：`''`（根）、`vehicle_images/`、`media-library/`、`media-library/baseline/`。
客户端不下发 ListBucket 权限，STS 临时凭据仍只有 GetObject/HeadObject 与上传/分片权限。

## 五、已知边界

- COS 页“全部”分类在服务端可用时按 100/页 翻页；数据量大时首屏建议用分类或搜索缩小范围。
- 资源库缩略图仍是 `loading="lazy"`，滚动极快时会出现短暂占位。
- 备份恢复后的媒体合并仍依赖备份内含 media 快照，V10.31.2 之前的老备份只能合并车型路径。
