---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: f648e86f5ed916b055a1d1b5623eab41_891a351cfb8b11f1bd875254007c7a16
    ReservedCode1: EdhCpWnIkcKNjhqMEuN840PY89GQ7izTMadCJverDfZQMEsymCuBEnE80/g6n3us+vyY8D7CCnq4o2As/gDOb4wUb1wBJHXTOTBXUcFWU4W0sjTR5AVBvK7+MZBXUIuD+BrAOFtc78LQ4iQdHLMSS1PzIUOfY8d1sgCLk2bTNh3oGwZF3gQCmNTvHzM=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: f648e86f5ed916b055a1d1b5623eab41_891a351cfb8b11f1bd875254007c7a16
    ReservedCode2: EdhCpWnIkcKNjhqMEuN840PY89GQ7izTMadCJverDfZQMEsymCuBEnE80/g6n3us+vyY8D7CCnq4o2As/gDOb4wUb1wBJHXTOTBXUcFWU4W0sjTR5AVBvK7+MZBXUIuD+BrAOFtc78LQ4iQdHLMSS1PzIUOfY8d1sgCLk2bTNh3oGwZF3gQCmNTvHzM=
---

# V10.35.11 发布说明

发布日期：2026-12-19

本次版本是**「车型详情 / 资源库 / COS 页」三端媒体流转测试的收口修复**。
三条上传链路本身已在模拟器实测跑通，但复测过程中发现四处「界面看得见、别处拿不到」
或「静默失败」的问题，全部在本版修复。

## 一、实测结论（模拟器 v10.35.10 → 本版回归）

测试车型：`三向闭环1219B`（id `1797668574752878`）
COS 桶：`tcg-poweroff-guide-1539213542`

| 链路 | 步骤 | 结果 |
| --- | --- | --- |
| 测试一 | 车型详情上传照片/视频 → 资源库 → COS | COS HEAD 200、Range 206；资源库 2 项云端✓；详情页正常 |
| 测试二 | 资源库上传 → 车型详情 → COS | 摘要 total=4 全 ok；资源库 4 项云端✓；COS 对象均在正确路径 |
| 测试三 | COS 页选择车型上传 → 资源库 → 车型详情 | 自动挂归属（source=manual_fix）；摘要 total=6 全 ok；详情 3 照片/3 视频均正常 |

最终车型媒体摘要：`total=6, photos=3, videos=3, ok=6, missing=0, lowRes=0`。

## 二、本版修复

### 1. 导出链路漏媒体（真实缺陷，优先级最高）
- 现象：资源库上传、COS 页挂归属只写「媒体登记表」，车型 `photoPaths/videoPaths` 仍是发版基线。
  详情页渲染走 `mediaViewPaths`（基线 + 登记表合并），但导出链路（Excel / Word / PDF / HTML / 批量）
  全部只读基线数组 —— 同一台车「详情页 3 张照片，导出的表格只有 2 张」，分享给现场就丢图。
- 实测证据：该车型运行态 `mediaViewPaths` 返回照片 3 / 视频 3，而 `photoPaths` / `videoPaths` 基线各只有 2。
- 修复：`js/04-export.js` 新增 `exportPhotoPaths()` / `exportVideoPaths()`，导出侧统一走合并视图，
  合并视图不可用时才降级基线；Excel 媒体 Sheet、详情表照片统计与锚点、Word、PDF、HTML、汇总全部替换。
- 附带：`fetchPhotoDataURL()` 新增「源①.5 COS 直链」，本地打包目录未命中时先取对象存储，
  再走飞书兜底 —— 否则只在 COS 上的照片导出时永远是「照片未能内嵌」。

### 2. COS 页 0 字节文件静默卡在 50%
- 现象：文件选择器拿到 0 字节 Blob 时，sha 计算通过、key 生成看似合法，上传进度停在「上传 2/2 50%」，
  既不报错也不落库；测试过程中实际踩到过一次（文件名显示 `b3_p.jpg:0`）。
- 修复：`js/16-cos-browser.js` 在 `doUpload()` 入口过滤 `size<=0`，提示「已跳过 N 个空文件（0 字节），
  请重新导出/另存后再传」；全部为空直接返回，避免把空对象写进桶里。

### 3. COS 上传面板数据源优先级反了
- 现象：`vehicles()` 先读 `window.VEHICLES`（构建期全量镜像）再读 `window.state.vehicles`，
  嵌入方/测试台显式注入的数据集被全量镜像盖住 —— 表现为「数据源为空时面板仍列出一堆车型」，
  影响按车型目录上传与归属挂载。
- 修复：顺序改为 `State → window.state → window.VEHICLES`，显式注入的当前数据集优先，全量镜像仅兜底。

### 4. COS 上传提示文案与实际落盘路径不符
- 现象：提示写「视频进 vehicle_videos/」，实际视频按内容指纹进 `media-library/baseline/tcgv_<hash>.mp4`。
- 修复：提示改为真实规则（照片进 `vehicle_images/车型目录/`，视频进 `media-library/baseline/` 且按指纹去重）。

## 三、回归

- 全量测试：`node scripts/run_all_tests.js` —— 119 个套件全部通过。
- 新增回归：`tests/test_v1028_export_photo.js` 追加「导出媒体来源 = 合并视图」用例（10 项断言），
  锁死 ① 合并视图优先 ② 异常降级基线 ③ Excel 媒体表/照片统计用合并数 ④ COS 直链取图。
- 版本一致性：`scripts/check_version_consistency.js` 通过（config.xml / version.json / 00-bootstrap /
  sw.js / demo.html / 兜底字面量 / 关于板块全部同步 10.35.11 · 103511）。

## 四、待办（不阻塞本版）

- 飞书媒体登记表同步依赖构建期注入的 `FEISHU_APP_ID / APP_SECRET / FOLDER_TOKEN`；当前测试包与本地
  demo 未注入，运行时会提示「飞书配置不完整」，登记表保持待同步标记。该告警不影响 COS 上传、
  资源库可见性与车型详情渲染，正式构建注入后自动补交。
- `vehicle_images/三向闭环1219A/三向闭环1219A_p2_t2probe.jpg` 是历史探测残留对象，可择机清理。
*（内容由AI生成，仅供参考）*
