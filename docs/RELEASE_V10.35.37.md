# V10.35.37 发布说明

发布日期：2026-12-25
版本号：10.35.37 / versionCode 103537

## 一、本版要解决的问题

V10.35.36 修掉了详情页三处断链（裸 `tcgv_*` 资产名取链为空、`media-library/` 前缀未被识别为 COS 托管、APK 内本地首源必然失败），并加了失败空态诊断。继续按现场反馈复查后，仍有一类视频播不出来：桶里以**中文原件名**保存的历史视频对象，它们既没有哈希资产名，也不在 `MEDIA_DIRECT_ASSETS` 映射表里。

本版补上这类视频的直链兜底，并修正一处"留档原名本身就是哈希名"的取链错配。

## 二、根因与修复

### 1. COS 桶内存量中文原名对象无候选链（主因）

历史版本曾有 3 个视频以中文原件名直接存进公有读桶 `media-library/baseline/`，对象本身 `HEAD 200` 可播，但：

- 名称形如 `吉利-银河-E2(EX2).mp4`，不含 `tcgv_` 前缀；
- 映射表里没有条目（映射表的键是上传后归一化的中文车型名，与这批名字不一致）；
- 播放链对这类引用取链结果为空 → 直接落到飞书云端源 → 真机无密钥必失败。

修复：`js/06-media.js` 新增 `_cosLegacyVideoCands(fileName, videoPath)`，在"未映射且非哈希资产名"时按文件名（其次取路径末段）拼一条 `media-library/baseline/<原名>` 公有读直链，插入到飞书云端源之前。命中即播；未命中（404）由 `_playCandidateChain` 快速失败并继续原有回退，不改变既有优先级。

已核验对象（逐个 HEAD 200）：

| 对象 |
| --- |
| `吉利-银河-E2(EX2).mp4` |
| `奇瑞-OMODA(欧萌达)-E4-EV.mp4` |
| `比亚迪-SEALION（海狮）-7-4.5s-EV-AWD.mp4` |

清单留档：`docs/media_cos_legacy_objects.json`（供审计脚本识别该引用形态，避免被误判为缺失）。

### 2. 留档原名已是哈希名时被归一化猜测张冠李戴

`mediaDirectUrlsAlias(fileName, canonicalName)` 用上传留档的官方原名做精确匹配。上游同步切名后，`videoBaseNames` 里记的可能已经是 `tcgv_xxx.mp4` 本身，此时映射表查不到，代码掉进归一化/前缀猜测分支，可能匹配到别的车型的视频。

修复：`js/00-bootstrap.js` 中当 `canonicalName` 命中 `/^tcgv_[0-9a-z]+(_\d+)?\.mp4$/i` 时，直接把它当作资产名构造双源直链。

## 三、验证

| 项目 | 结果 |
| --- | --- |
| `node scripts/check_version_consistency.js` | 通过，version=10.35.37 / versionCode 103537 |
| `npm run test:all` | 见提交记录（全部通过） |
| `npm run audit:media` | 通过，100 车型 / 274 照片 / 48 视频 / assets 194 项 |
| `npm run check:media-library` | 通过 |
| `npm run check:two-end` | PASS |

## 四、现场升级提示

1. 本版必须安装 **versionCode ≥ 103537** 的 APK，旧包不会自动获得播放链修复。
2. 若首播仍失败，失败空态底部会显示一行诊断小字（形如 `诊断 v10.35.37: 4@cos... / no-direct-chain`），请连同车型名一起截图回传，可直接定位到"取链为空 / COS 不可达 / 解码失败"哪一类。
3. 升级后如仍显示旧版本号，请在应用内「关于」页确认版本，或清理应用缓存后重进。