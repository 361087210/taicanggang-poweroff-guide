# V10.29.3 体验与媒体清理版

> 一句话：修复登录后进入数据同步页仍看不到 STS URL/令牌入口的问题，清理“通用断电视频”运行映射与有效引用链接，并在不改变现有业务流程的前提下完成整体 UI 刷新。

## 范围

- 发版分支：`release/v10.29.3`
- 版本：10.29.3，versionCode 102903
- 合并策略：仅推送独立分支与不可移动 tag，是否合并 `main` 由项目负责人决定
- 功能约束：保留既有 DOM id、事件绑定、数据结构、角色权限和导航流程

## 变更清单

| 类别 | 文件 | 说明 |
| --- | --- | --- |
| STS 修复 | `js/01-state.js` | 每次进入 `screen-sync` 时调用 `CosSync.applyVisibility()`，按当前身份重新计算入口可见性；未登录装载后再登录的组长可配置，组员仍不可见 |
| 回归测试 | `tests/test_nav_login_guard.js` | 新增未登录装载 → 组长进入同步页 → STS 卡片显示，以及组员保持隐藏的行为断言；完成连续三次复现与红绿红验证 |
| 媒体清理 | `js/00-bootstrap.js`、`docs/media_release_map.json`、`docs/video_fingerprints.json` | 删除“通用断电视频”的 Release 资产映射及对应内容指纹，不再生成相关 GitHub/COS 播放直链 |
| 媒体测试 | `tests/test_v10275_playback_sources.js`、`tests/test_v10281_cos_source.js`、`tests/test_video_playback_v1019.js` | fixture 改用仍存在的比亚迪海豚官方资产；移除失效的通用片断言，并补齐 COS 托管助手的真实依赖抽取 |
| 有效文档 | `docs/dev/20-媒体资源与COS播放源交接.md` | SQL 示例改用现存资产，不再保留旧 COS 链接；历史版本说明不改写 |
| UI | `css/app.css`、`demo.html` | 统一港口深海军蓝与信号青视觉，优化卡片、输入焦点、触控反馈、弹层与底部导航；桌面端限宽居中，支持减少动态效果设置 |
| 版本 | `config.xml`、`version.json`、`sw.js`、`js/11-about.js`、`package.json` 等 | 统一升级至 10.29.3，缓存名和关于页版本历史同步更新 |

## 远端清理

- GitHub Release `media-videos`：永久删除资产 `tcgv_b5fc668c92.mp4`（资产 ID 725436271）；删除后跨 Release 复查无同名目标。
- 远端分支：仅删除经 tag、提交内容或补丁等价性交叉验证的 `chore/governance-v10.26.7`、`feat/playback-qoe`、`fix/ci-mirror-alert-and-meta`、`release/v10.16.0`、`trae/agent-RfWPzT`、`trae/agent-eJ3FH4`。
- 保留：`main`、所有开放 PR 分支、活跃或仍有独立改动的分支，以及证据不足的 `feat/tcg-assets-import`。
- 飞书：严格用户模式下精确搜索未发现目标；项目文件夹读取返回权限拒绝，因此未执行任何删除，需获得文件夹权限后复查。

## 验证

| 检查 | 结果 |
| --- | --- |
| `test:nav-guard` | 16/16；仅移走生产修复时 B8 重新失败，恢复后通过 |
| `test:video` | 56/56；删除后官方资产 49 个，无孤儿映射 |
| `test:v10275-playback` | 31/31 |
| `test:v10281-cos` | 35/35 |
| `test:v10264-video-fp` | 20/20 |
| `test:registration` | 49/49；视频断言对齐当前 48 个唯一引用，并保持“全部引用命中官方直链”约束 |
| `build:tailwind`、`test:v10261-tailwind`、`test:validate-web` | 构建成功，21/21 与 3/3 |
| 浏览器回归 | 登录页移动端/桌面端、车型列表、详情返回、数据同步 STS 输入框、我的身份均通过；无新增运行时错误 |
| `test:version`、`scan:secrets` | 10.29.3 / 102903 一致；未发现密钥泄露 |
| `npm run test:all` | 90/90 套件通过；飞书真实跨网络套件因未提供 Secret 按既有设计跳过 |

## 上线注意

1. 本版只提交独立发版候选，不代表已合并主线。
2. 飞书目标文件仍需在获得项目文件夹权限后做一次补充复查。
3. APK 构建完成后按实际包体回写 `version.json` 的 `apkSize`。
