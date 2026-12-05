# V10.28.5 tcg-poweroff 资产引进版

> 一句话：把只读参考仓库 `361087210/tcg-poweroff` 中**可复刻**的媒体治理方案与 COS 工具链评估后引进；
> 本版**不改变 App 业务行为**，只新增文档与独立工具脚本。

## 背景与范围

- 源仓库：`361087210/tcg-poweroff`，`master` @ `6f02942`（只读，未做任何修改）
- 目标分支：`feat/tcg-assets-import-v2`（基于 `main` @ `436eb2a`，v10.28.4）
- 评估口径：可复刻性 / 适配成本 / 价值；只引进目标仓库缺、且能在 H5 + 飞书 + COS 架构内落地的资产

## 引进清单

| 文件 | 类型 | 适配说明 |
| --- | --- | --- |
| `docs/imports/tcg-poweroff/README.md` | 评估台账 | 逐类盘点 1325 个文件 / 610.9 MB，给出采纳/不采纳结论 |
| `docs/imports/tcg-poweroff/媒体资源治理方案-适配版.md` | 方案 | 按 v10.28.4 现行脚本与路径重写；删除已被源文档更正的 id 前缀建议 |
| `docs/imports/tcg-poweroff/COS资源上传与校验.md` | 操作手册 | 对象键、凭据、演练/上传/抽样校验流程 |
| `docs/imports/tcg-poweroff/COS端上直传方案-参考.md` | 方案参考 | 预签名 PUT、键格式、TTL、幂等键与保真校验；明确未立项 |
| `scripts/cos_upload_photos.py` | 工具 | 从 `vehicle_images/` 补传 COS；默认演练、懒加载 SDK、内容哈希幂等 |
| `scripts/cos_upload_videos.py` | 工具 | 视频补传 `media-library/baseline/`；`--src` 必填 |
| `scripts/verify_cos_upload.js` | 工具 | 零依赖 HEAD + 字节数/MD5 校验，支持 `--limit` 抽样 |

## 未引入项

1. 小程序源码、`tests/`、`docs/prd/`：另一套产品，依赖 WorkBuddy Cloud，目标仓库无对应运行时。
2. APK 反编译/构建产物（`assets/www`、`res/`、`classes.dex`、`resources.arsc` 等）：停留在 v10.25.4。
3. `functions/cos-sign/`、`db/`、`media-closure-*`：依赖 CloudBase / Postgres。
4. `cos-upload/`（459.5 MB）等二进制：桶中已有对象，目标 `MEDIA_COS_BASE` 正指向该桶。
5. 旧 CI 补丁、一次性审计报告、`.workbuddy/` 私有资料。
6. 与目标现有脚本重复的媒体审计/密钥扫描/转码工具。

## 验证

| 检查 | 结果 |
| --- | --- |
| 版本一致性 `check_version_consistency.js` | 通过（10.28.5 / 102805） |
| `py_compile` 两个 Python 脚本 | 通过 |
| 照片/视频上传演练 | 输出 PLAN，未联网、未写远端 |
| `node --check verify_cos_upload.js` | 通过 |
| 真实 COS 抽样校验 | `OK _共享/image1.jpeg` |
| `npm run test:all` | 81/87 通过；6 个失败为本机 Node 26 的 `vm` 沙箱兼容问题，与本次仅新增文档/独立脚本无关 |

## 升级与兼容

- 无破坏性改动；App 业务行为与 V10.28.4 一致。
- 新增上传脚本默认演练，必须显式 `--apply` 且配置 COS 凭据才写远端。
- COS 凭据只从环境变量或 `~/.tcg/cos-credentials.json` 读取，不写入仓库、不打印。

## 发布后检查

- Android / iOS 构建成功，Release 资产包含 `apk` / `ipa` / `sha256`
- `version.json` 的 `downloadUrl` 与 `apkSize` 已回写为 v10.28.5 实际值
- Pages 线上版本号为 10.28.5
- 飞书「发版产物 / v10.28.5」四件齐全
