# V10.32.1 发版说明

- 版本：`10.32.1` / `versionCode 103201`
- 日期：2026-12-16
- 定位：10.32.0 的收尾修复版，发布内容补齐 10.32.0 tag 之后的全部修复

## 一、本版修的真实问题

| 问题 | 根因 | 处理 |
| --- | --- | --- |
| CI `test:coverage` 崩溃 | `c8@12` 依赖 `yargs@18`（纯 ESM），Node 20 下 `require()` 抛 `ERR_REQUIRE_ESM` | `c8` 降级 `^10.1.3`（`yargs@17`），覆盖率恢复可用 |
| COS 页切分类后还带旧搜索词 | 切 Tab 只重置 prefix/items，未清 `S.search` | 切分类时清空搜索 |
| COS 页本地兜底可能永远「加载中」 | `localKeys()/head()` 同步抛错逃出 Promise 链 | 兜底调用包 `Promise.resolve().then()`，异常进 catch 给可读提示 |
| 旧测试 `_persistNow is not defined` | 持久化队列函数在模块作用域，VM 只截取 `State` 时取不到 | 队列移入 `State` 内部，空闲同步落盘、忙时串行排队 |

## 二、10.32.0 六项需求的落地位置

1. **同步**：`js/00-progress.js`（无进展看门狗 + `touch()`）、`js/05-sync.js`（手动/自动共用互斥锁、本机 dirty 优先）、`js/03-vehicles.js`（保存语义改为「本地写入 + 云端后台排队」）
2. **资源库排版**：`js/13-media-library.js` 一行一卡 + `css/app.css` 新 `.ml-*` 体系
3. **COS 页**：`js/16-cos-browser.js` + `js/14-cos-transport.js`（`TCG_COS.listObjects`）+ `cloudfunctions/cos-sts/`（`action=list`，前缀白名单）
4. **代码收敛**：`sts-service/cos-list.js` 改为转发壳，单一实现落在 `cloudfunctions/cos-sts/cos-list.js`
5. **验证**：`tests/test_v10320_cos_and_sync.js`(40) + `tests/test_v10320_cos_browser.js`(33) + 全量 104 套件
6. **系统盘**：不跑 `npm run test:all` 之外的冗余产物，测试报告只写 `temp/`；本轮结束系统盘 44%（剩余 238G）

## 三、验证结果

| 项目 | 结果 |
| --- | --- |
| 全量回归 `node scripts/run_all_tests.js` | 通过 104 / 失败 0 |
| 覆盖率门禁 | 可归因 95.25%（≥95%），`js/16-cos-browser.js` 96.72% |
| 真实 Chromium 冒烟 | 通过 14 / 失败 0（五 Tab、COS 页、资源库 50 卡、预览、无横向溢出、无 JS 异常） |
| 版本一致性 | `10.32.1 / 103201` 全量一致 |

## 四、部署注意

- **COS 云函数需重新部署 `cloudfunctions/cos-sts/`**：只有部署后线上才支持 `action=list`，COS 页才会显示「服务端实时列举（桶内全部对象）」；
  未部署时自动降级为「本地索引 + 云端存在性校验」，页面不白屏、不报错，只显示已登记文件。
- Service Worker 缓存已升到 `tcg-poweroff-v10.32.1`，旧缓存自动失效。
