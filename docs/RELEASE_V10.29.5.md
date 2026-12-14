# V10.29.5 测试版

> 一句话：修复数据同步页「测试连接」误报 **未配置 COS_STS_ENDPOINT**——输入框有值时先校验并落本机再测，上传入口端点真源统一走 `getStsConfig()`，本机存储写失败如实反馈。沿用 V10.29.4 的「测试版」展示后缀，不合并 `main`。

## 缺陷根因（用户报障：连接失败: [TCG_COS] 未配置 COS_STS_ENDPOINT）

内置 `TCG_CONFIG.COS_STS_ENDPOINT` 本就如仓库设计为空，端点依赖本机保存的 `tcg_cos_sts_url`。但旧实现存在三处真源分裂：

| 位置 | 旧行为 | 后果 |
| --- | --- | --- |
| `testSts()` | 只从 localStorage 读，忽略输入框当前值 | 填了 URL/令牌但没成功落盘（未点保存 / 校验被拦 / 写失败）就报"未配置" |
| `saveSts()` | localStorage 写失败被 catch 静默吞掉，仍提示"已保存" | 用户以为已保存，测试连接继续报未配置，误导排查 |
| `open()` 上传入口 | 只看内置 `COS_STS_ENDPOINT`，不看本机 override | 即使本机已配好，上传入口仍报"尚未配置" |

## 修复

| 文件 | 变更 |
| --- | --- |
| `js/15-cos-sync.js` | `testSts()`：输入框 URL/令牌任一非空时先走 `saveSts()`（校验+落本机），失败即中止并展示真实原因；`saveSts()` 返回成功与否，写本机存储失败明确提示"保存失败"，不再伪报"已保存"；`open()` 端点检查改读 `TCG_COS.getStsConfig().url`（override 优先、回落内置），无 `getStsConfig` 的旧桩行为不变 |
| `tests/test_v10291_cos_runtime.js` | 新增 4 项回归：未保存直接测试应成功、非法 URL 报校验原因而非未配置、存储写失败不得提示已保存、override 已配置时上传入口不误拦。前三项修复前精确复现用户报错文案 |

## 版本

- 10.29.5 / versionCode 102905 / stage=测试版（展示 `10.29.5 测试版`）
- `sw.js` 缓存名 `tcg-poweroff-v10.29.5`（JS 变更必须换桶，否则老客户端拿不到修复）
- 同步：`config.xml`、`version.json`、`00-bootstrap`、`demo.html` 展示位、`11-about` 版本历史与兜底字面量、`package.json`/`lock`
- 分支 `release/v10.29.5-test`（基于 `release/v10.29.4-test`），tag `v10.29.5-test`；`main` 不动

## 验证

| 检查 | 结果 |
| --- | --- |
| `test:cos-runtime` | 44/44（新增 4 项；修复前 3 项红，精确复现"连接失败: [TCG_COS] 未配置 COS_STS_ENDPOINT"） |
| `test:version` | 通过：10.29.5 / 102905 / 标识=测试版 |
| `test:all` | 90/90 |
| `scan:secrets` | 通过 |

## 边界

- 未产出安装包；`downloadUrl` 按既有命名规则指向 `v10.29.5` 直链，正式发版由 CI 回写。
- 真实 cos-sts 云函数连通性未在本环境实测（需有效 URL+令牌），本次修复的是配置链路的误报与真源分裂。
