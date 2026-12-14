# V10.29.6 测试版

> 一句话：用户报障「媒体上云失败」。本版**逐条核验媒体上云的全部传输路径**（资源库照片/视频、车型现场拍照/视频分离上传、COS 直传、飞书回退、原地替换、删除队列），找出 5 处真实断点并修复。沿用「测试版」展示后缀，不合并 `main`。

## 传输入口与路径清单（核验范围）

| 路径 | 入口 | 媒体落点 | 旧状态 |
| --- | --- | --- | --- |
| ① 资源库照片 | 资源库「上传」 | COS `vehicle_images/<车型目录>/<文件>`，失败回退飞书同路径 | 可用 |
| ② 资源库视频 | 资源库「上传」 | COS `vehicle_videos/<车型目录>/<文件>`（错误键） | **断** |
| ③ 资源库替换 | 资源库「替换」 | 备份 `media-library/history/*` → 覆盖原键 | **断** |
| ④ 现场拍照 | 车型编辑保存 → 自动同步 / 手动上传 | 飞书 `vehicle_images/<车型目录>/<文件>` | 缓存坏则**永久断** |
| ⑤ 现场视频 | 同上 | 飞书 `vehicle_videos/<车型目录>/<文件>` | 缓存坏则**永久断** |
| ⑥ 核对云端 | 资源库「核对云端」 | 只枚举飞书云盘 | **误判** |

## 缺陷与修复

### 1) 资源库视频写错了 COS 键（②）

COS 视频键契约是 `media-library/baseline/<tcgv_hash>.mp4`（见 `js/14-cos-transport.js#buildKey`、`scripts/process_media_delete_queue.py`、`docs/dev/21`）。资源库入库路径却是飞书三段式 `vehicle_videos/<车型目录>/<文件名>`，旧实现把该路径直接当 COS key 上传：

- `sts-service` 的最小权限策略不放行 `vehicle_videos/` 前缀（403）；
- 删除队列对 `vehicle_videos/*` 只映射 `media-library/baseline/<名>`，写进去的对象**任何脚本都删不掉**，成为永久孤儿。

修复：资源库只对**照片**做 COS 直传，视频一律走飞书（`<16MB` 走 upload_all，`>16MB` 走官方分片，上限 500MB）。COS 上的视频仍只由 CI 发布链写入 `media-library/baseline/`。

### 2) linkKey 模式被认为「COS 不可用」（①）

`_cosReady()` 旧判据要求本机同时存有 `tcg_cos_sts_url` **和** `tcg_cos_sts_token`。但 `sts-service` 的 linkKey 协议只配端点、不配共享令牌（身份由登录瞬间注入内存的 linkKey 承担）。于是数据同步页显示「已配置 (linkKey 模式)」，上传却每次跳过 COS 回退飞书。

修复：判据改为「门面是否拿到 STS 端点」（`TCG_COS.getStsConfig().url`），两种协议一致；无 `getStsConfig` 的旧桩退回原两键判定。

### 3) 核对云端把 COS 资产判成「云端✗」（⑥）

`checkCloud()` 只枚举飞书云盘，随后 `allAssets()` 按飞书清单回写 `cloudState`。COS 直传的资产不在飞书里，于是刚上传成功的照片被标成「云端✗」——组长看到的就是「媒体上云失败」。

修复：核对时把登记表里 `source=upload-cos` 的托管行并入云端清单与计数（这类行没有飞书 `file_token`，删除走 COS 直删 + 后台队列）。

### 4) 目录 token 缓存坏了不会自愈（④⑤）

`getDataSubFolderToken()` 把 `vehicle_images` / `vehicle_videos` 的目录 token 缓存在 localStorage。云端目录被删/重建后 token 失效，但**照片段失败不会让随后的 JSON 上传失败**，`uploadJsonToDataFeishu` 的自愈分支永远不触发——每一轮同步都复用同一个坏 token，表现为「媒体永远上不了云」。

修复：照片/视频分离上传单项失败即 `removeItem('tcg_sub_vehicle_images' / 'tcg_sub_vehicle_videos')`；整段失败（取目录/权限）再清一次数据区目录缓存。

### 5) 替换备份前缀被策略拒绝（③）

资源库「原地替换」必须先把旧对象拉到 `media-library/history/` 再覆盖。`sts-service` 组长 rw 只放行 `vehicle_images/*` 与 `media-library/baseline/*`，备份那一步恒定 403，替换必然失败且旧图无退路。

修复：组长 rw 追加 `media-library/history/*`（仍不下发删除权）。

### 6) 失败原因不可见

资源库上传失败只 `console.warn`，用户只看到笼统「上传失败」；COS 回退飞书也没有任何痕迹。

修复：逐文件收集失败原因，全部失败时提示带首个原因（如 `飞书拒绝上传` / `COS 403 AccessDenied`）并落同步日志；COS 回退飞书记一条「已回退飞书」日志，成功提示标注「COS 不可用 N 项已改存飞书」。

## 变更文件

| 文件 | 变更 |
| --- | --- |
| `js/13-media-library.js` | `_cosReady` 改判端点；视频不直传 COS；`checkCloud` 并入 COS 托管行；失败原因可见；导出 `allAssets` 供联动/回归 |
| `js/05-sync.js` | 照片/视频分离上传失败即失效子目录 token 缓存；整段失败清数据区目录缓存 |
| `sts-service/policy.js` | 组长 rw 追加 `media-library/history/*`，同步 `__scopeNote` |
| `tests/test_v10292_media_cos_wiring.js` | 30 → 38 项：linkKey 判定、视频不直传、回退可见、失败原因、核对云端 COS 行 |
| `tests/test_cos_contract.js` | 76 → 78 项：策略含替换备份前缀 |
| `tests/test_v1025_media_paths_e2e.js` | 新增 M7 目录 token 缓存失效自愈（7 → 8 项） |

## 版本

- 10.29.6 / versionCode 102906 / stage=测试版（展示 `10.29.6 测试版`）
- `sw.js` 缓存名 `tcg-poweroff-v10.29.6`（JS 变更必须换桶）
- 同步：`config.xml`、`version.json`、`00-bootstrap`、`demo.html` 展示位、`11-about` 版本历史与兜底字面量、`package.json`/`lock`
- 分支 `release/v10.29.6-test`（基于 `release/v10.29.5-test`），tag `v10.29.6-test`；`main` 不动

## 验证

```
npm run test:all          # 90/90 套件
node tests/test_v10292_media_cos_wiring.js   # 38 passed
node tests/test_cos_contract.js              # 78 passed
node tests/test_v1025_media_paths_e2e.js     # 8 passed
npm run scan:secrets
```

限制说明：本环境无真实 COS / 飞书凭据，以上均为 jsdom/桩与 MockFeishuServer 验证，**未做真实跨网络端到端上传**；飞书跨网络用例按设计 SKIP。真机验证需在数据同步页配好 STS 端点后，用资源库上传照片（应落到 COS `vehicle_images/`）与视频（应落到飞书 `vehicle_videos/`），再点「核对云端」应显示「云端✓」。
