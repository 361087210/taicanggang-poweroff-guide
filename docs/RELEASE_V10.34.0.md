---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: f648e86f5ed916b055a1d1b5623eab41_a9b9335dfaae11f1aa13525400ffa3eb
    ReservedCode1: 175khxNlJlfdCeS1uJEkG6CiMMddU1onIGtQuz8uf1E++lzQmo7Vjx6WrczXdK5zS7XQcJXi2OolginsLDYNRFwutE5eHh1jEp7QModvCgmmJBtT1gjllqHQqeiEyF444X4ZzjL2NqkJXMu7C1gxlvmwi/8mizvJjxQzs5I2GgsY1VQUirPJUOibI18=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: f648e86f5ed916b055a1d1b5623eab41_a9b9335dfaae11f1aa13525400ffa3eb
    ReservedCode2: 175khxNlJlfdCeS1uJEkG6CiMMddU1onIGtQuz8uf1E++lzQmo7Vjx6WrczXdK5zS7XQcJXi2OolginsLDYNRFwutE5eHh1jEp7QModvCgmmJBtT1gjllqHQqeiEyF444X4ZzjL2NqkJXMu7C1gxlvmwi/8mizvJjxQzs5I2GgsY1VQUirPJUOibI18=
---

# V10.34.0 发布说明

发布日期：2026-12-18

## 一、SCF 部署链路修复（cos-sts 不再 443 退出）

**现象**：云函数 `cos-sts` 更新代码后长期调用失败，返回 `443 / 0 code exit unexpected`，
实例 `MemUsage=0`、日志无输出，看起来像「代码没跑起来」。

**根因（两层）**：

1. **打包缺实现**：`sts-service/cos-list.js`、`sts-service/cos-ops.js` 只是转发壳，
   `require` 指向包外的 `../cloudfunctions/cos-sts/...`。云端部署包只含 `sts-service/`，
   平台上根本不存在 `cloudfunctions/` 目录，init 阶段 require 直接抛错退出，函数从未进入 handler。
2. **打包缺依赖**：线上函数 `InstallDependency=FALSE`，不会在线装依赖，
   `node_modules` 必须随包自包含，否则即使实现打进去了也会在 require 第三方包时再次退出。

**修复**：

- 重写 `scripts/pack_sts_service.py`：打包时用 `cloudfunctions/cos-sts/` 下的**真实实现**
  覆盖 `sts-service/` 下的同名转发壳，并默认把 `node_modules` 一并打进包。
- 新增 `--no-node-modules` 开关（仅调试用），`.gitignore` 增加 `build/`。
- `sts-service/index.js` 保留 `exports.main = exports.main_handler`，函数入口不变。

**验证**：

- 上传 `build/sts-service.zip`（约 647.7KB / 663,255 bytes）后函数 `Status=Active`，
  `MemUsage≈21MB`、`Duration=3ms`，443 退出消失。
- `action=feishu_ping` 自检返回
  `{"ok":true,"service":"feishu-proxy","version":"v10.34.0","configured":true}`
  （该动作只做健康自检，不访问飞书、不产生任何写操作）。
- 8 个环境变量键全部保留；临时诊断函数 `cos-sts-diag`、`cos-sts-diag-gz` 已删除，
  `ap-shanghai` 现仅保留正式函数 `cos-sts`。

**关联提交**：`b5785415` fix(scf): 修复 sts-service 打包缺实现与缺依赖导致的 init 退出

## 二、版本升级

- 应用版本 `10.33.6` → `10.34.0`，`versionCode` `103306` → `103400`。
- 一致性覆盖 6 个来源：`config.xml`（version + android-versionCode）、`version.json`、
  `js/00-bootstrap.js`（APP_VERSION）、`sw.js`（CACHE_NAME）、`demo.html`（版本展示位）、
  `js/11-about.js`（版本历史 + APP_VERSION 兜底字面量）。
- `node scripts/check_version_consistency.js` 通过：`version=10.34.0, versionCode=103400`。

## 三、附件说明

| 附件 | 说明 |
| --- | --- |
| `tcg_poweroff_v10.34.0.apk` | Android 安装包（CI 构建） |
| `tcg_poweroff_v10.34.0.apk.sha256` | APK 校验和 |
| `tcg_poweroff_v10.34.0_ios.ipa` | iOS 安装包（CI 构建） |
| `sts-service.zip` | SCF 部署包（自包含实现 + node_modules，可直接覆盖上传到 `cos-sts`） |
*（内容由AI生成，仅供参考）*
