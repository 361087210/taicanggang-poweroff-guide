# V10.32.2 发版说明

- 版本：`10.32.2` / `versionCode 103202`
- 基线：V10.32.1（`10.32.1 / 103201`）
- 主题：同步超时误报清零、保存不再假死、资源库排版舒展、COS 页提档、无效代码守卫

## 一、现场问题与修复（需求1 同步）

| 现场现象（用户截图） | 根因 | 修复 |
| --- | --- | --- |
| 「操作超时未完成」进度停在 8%，提示「超过240秒没有进展」 | 看门狗默认 240s 按“总耗时/无进展”判定，而分片上传大视频阶段只回调文本进度（`pct=null`），旧实现 `typeof pct==='number'` 才续期，看门狗收不到心跳 | 手动同步与保存后自动同步的 `P.open` 均传入 `timeoutMs:600000`；回调改为 `pct`/`text` 任一非空即 `P.set()` 续期，只有两者都为 `null` 才跳过 |
| 「已完成」弹窗 100%，但界面还在原地，进度条显示「调度云端同步」却看不到结果 | `saveVehicle` 把“最多 2.5 秒落盘等待”放在最前面，之后才刷新列表/跳转；云端同步被标成已完成的语义也不准 | 先 `renderBrandTags()`/`renderVehicleList()`/页面跳转，再 `await State.flushPersist()`（上限 2.5s）并提示「已保存；云端同步在后台继续」；失败时给出明确降级文案 |
| 恢复备份 / 刷新后又被云端拉取冲掉 | V10.31.2 已引入 `LOCAL_DIRTY` 标记，本轮保持并在保存链路中继续生效 | 不改逻辑，只在保存顺序调整后复跑 restore 回归确认无回退 |

## 二、资源库排版（需求2）

- `.ml-list`：`padding 6px 14px`，行距 `gap 8px`，底部安全区留白。
- `.ml-row`：`gap 12px`、`padding 10px 12px`，缩略图收小后标题/副信息/标签三层分明，长文件名仍省略不撑破。
- 顶部五张统计卡在上个版本已合并为一条汇总条，本轮不再新增卡片噪音。

## 三、COS 页（需求3）

- 与「我的」同级的一级导航页（`js/16-cos-browser.js`），直接浏览桶 `tcg-poweroff-guide-1539213542`（`ap-shanghai`）里的真实对象。
- 提档能力：每页 200 条、自动翻页上限 10 页 / 2000 对象；按文件类型分类；目录 chip 过滤；首屏 120 行 + 增量渲染。
- 可用性：目录 chip 27px → 36px、提档按钮 32px → 36px，UI 审计小点击区 5 处 → 0 处。
- 安全：客户端仍只用 STS 临时凭据，不下发 ListBucket 权限；列举走云函数前缀白名单（`vehicle_images/`、`media-library/`）。

## 四、代码质量（需求4）

删除 7 个零调用函数：

| 文件 | 函数 | 说明 |
| --- | --- | --- |
| `js/05-sync.js` | `uploadJsonToFeishu` | `getFeishuToken + uploadJsonToFolder` 包装，无调用 |
| `js/05-sync.js` | `pruneDuplicateCloudFiles` | 与 `uploadJsonToFolder` 的「先快照旧档 token 再删除」链路重复 |
| `js/07-cache.js` | `sanitizeStr` / `isValidPhone` / `downloadUpdate` / `debounce` | 无调用 |
| `js/04-export.js` | `generateExcel` | 旧全量导出，实际走 `generateExcelSingle/Batch` |

新增守卫：`scripts/check_dead_code.js` + `npm run test:deadcode`（已纳入 `test:all`），扫描 `js/*.js` 函数定义与引用语料，硬死代码直接非零退出。测试/契约依赖的 4 个入口登记在 `ALLOW` 并注明原因。

## 五、测试与审计

| 项目 | 结果 |
| --- | --- |
| `npm run test:all` | 104 个套件，通过 104 / 失败 0（跨网络套件因缺飞书 Secret 按环境缺失跳过） |
| `npm run audit:ui` | 14 个页面（含 COS 页、资源库），溢出/裁切 0 处，总计问题 0 处 |
| `npm run test:deadcode` | 函数定义 713 个，硬死代码 0 个 |
| `npm run test:v10320-cos-sync` | 49 / 0 |
| `npm run test:v10320-cos-browser` | 42 / 0 |
| `npm run test:v1020-crud` | 51 / 0 |
| `npm run test:v10312-five` | 75 / 0 |

## 六、配套改动

- `version.json`：`10.32.2 / 103202`，releaseNotes 追加本轮 8 条并完整保留历史 225 条。
- `config.xml`：`version="10.32.2" android-versionCode="103202"`。
- `js/00-bootstrap.js`：`APP_VERSION='10.32.2'`；`js/11-about.js` 关于页版本同步。
- `sw.js`：`CACHE_NAME='tcg-poweroff-v10.32.2'`，旧缓存自动失效。
- E2E 脚本（`restore_sync_check.py` / `touch_swipe_check.py` / `thumb_coverage_check.py` / `ui_audit.py`）不再写死 IndexedDB 版本 1，改为打开现有最高版本并补建 `media_blobs`。

## 追加修复（同一版本内）

### 视频缩略图黑块
- `mediaThumbBox` 视频分支：COS 托管→COS 直链；非托管相对路径在 Web 端跨域抓不到帧，
  改用 `mediaDirectUrl(同名)` 换 Release 公网直链，失败才回退原路径。
- 影响面：详情页、资源库、最近查看、编辑页视频缩略图首帧。

### 测试假绿
| 问题 | 后果 | 处置 |
|---|---|---|
| `test:video` 沙箱缺 `_isCosManagedPath` | `ReferenceError` → `exit 2` 被当 SKIP | 补注入，改真跑（57/57） |
| 崩溃分支用 `exit 2` | 异常与"环境缺失跳过"撞码 | 崩溃统一 `exit 1` |
| runner 只认 exit code | 任何崩溃都能冒充跳过 | `exit 2` 必须带 `[SKIP]` 标记，否则判失败 |
| S2g/S2h/S5h 断言按旧实现写 | 实现演进后恒假/恒真 | 对齐单一真源实现，S5h 改守真漏洞 |

### 复验
- `npm run test:all`：104 / 104，`test:video` 由 SKIP 变为真跑通过（57 项）
- `npm run audit:ui`：总计 0 问题
- `npm run test:deadcode`：573 个函数定义，硬死代码 0
