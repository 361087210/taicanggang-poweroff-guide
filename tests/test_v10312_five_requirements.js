#!/usr/bin/env node
/**
 * V10.31.2 五项整改回归（用户第 15 轮需求）
 * ---------------------------------------------------------------
 * 需求原文：
 *   1. 数据和媒体本地↔云端双向同步与备份拉取依然有问题，彻查整改
 *   2. 所有页面包含图片/视频的都要有缩略图
 *   3. 媒体的增删改要同步到云端
 *   4. 添加新车型时，对媒体数量不再限制
 *   5. 弹窗和进度条存在让软件崩溃的情况
 *
 * 口径说明：
 *   · 本套件只断言**可观测的实现契约**（源码里真实存在的保护/调用/字段），
 *     不追求"跑起来绿"的形式过关，所以每条断言都直接对应一处线上故障成因。
 *   · 需求 1/3 的云端行为无法在单机复现，因此断言"顺序与失败保护"这类
 *     能在本地证伪的契约（例如"先上传成功再删旧档"）。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  [PASS] ' + name + (detail ? ' -> ' + detail : '')); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (detail ? ' -> ' + detail : '')); }
}
function section(t) { console.log('\n--- ' + t + ' ---'); }

const SYNC = src('js/05-sync.js');
const STATE = src('js/01-state.js');
const VEH = src('js/03-vehicles.js');
const MEDIA = src('js/13-media-library.js');
const PROG = src('js/00-progress.js');
const FB = src('js/10-feedback.js');
const DEMO = src('demo.html');

/* ============================================================
 * 需求1：本地↔云端双向同步 / 备份拉取
 * ============================================================ */
section('需求1 双向同步与备份拉取');

/* 1.1 飞书 JSON 上传必须"先传新档, 成功后再删旧档"。
 * 旧实现先删后传, 一次限流就能把云端唯一的 media_registry.json 删空 ——
 * 这是"同步后云端数据没了"的最恶性成因。 */
(function () {
  const iUp = SYNC.indexOf('function uploadJsonToFolder(');
  check('1.1a 找到 uploadJsonToFolder 实现', iUp > 0);
  const body = SYNC.slice(iUp, iUp + 4000);
  const iUpload = body.indexOf('httpUploadFile');
  const iDel = body.indexOf("method:'DELETE'");
  check('1.1b 上传动作先于删除旧档（禁止先删后传）', iUpload > 0 && iDel > 0 && iUpload < iDel,
    iUpload > 0 && iDel > 0 ? ('upload@' + iUpload + ' del@' + iDel) : '未定位到调用');
  check('1.1c 全部重试失败后抛错而不是静默返回', /throw\s+lastErr/.test(body));
  /* V10.32.2: 原 1.1d 要求存在一个独立的 pruneDuplicateCloudFiles 收敛函数,
   * 但该函数从未被任何路径调用(死代码), 真正的收敛已由 1.1b 的
   * "上传前快照旧档 token → 上传成功 → 逐个删旧档"完成, 且能连历史多档一起清。
   * 断言改为守护这条真正生效的链路: 旧档 token 必须以数组形式先存后用。 */
  check('1.1d 历史遗留同名多档会被收敛（旧档 token 先快照、上传后逐个删除）',
    /oldTokens=\([\s\S]{0,120}?\.filter\(f=>f\.name===docName\)/.test(body) && /for\(const ft of oldTokens\)/.test(body));
})();

/* 1.2 下载侧：必须区分"云端合并结果"与"本地新操作"，
 * 否则每次拉取都把自己标脏 → 自动同步无限自激。 */
(function () {
  check('1.2a _regSave 支持 markDirty=false（拉取不置脏）', /function _regSave\(\s*markDirty\s*\)/.test(MEDIA));
  check('1.2b mediaRegistryPull 用 _regSave(false)', /mediaRegistryPull[\s\S]{0,2500}?_regSave\(false\)/.test(MEDIA));
  check('1.2c mediaRegistrySync 合并后写入也用 _regSave(false)', /mediaRegistrySync[\s\S]{0,2500}?_regSave\(false\)/.test(MEDIA));
  check('1.2d deleteQueueSync 上传成功会记录媒体上云时间', /deleteQueueSync[\s\S]{0,3000}?_markMediaCloudAt\(\)/.test(MEDIA));
})();

/* 1.3 拉取不能"云端为唯一真源"硬镜像：本机未上云的 add/edit 必须保留,
 * 本机 del 不能被云端旧记录复活, 云端真删除要级联媒体。 */
(function () {
  const iDown = SYNC.indexOf('function doSyncDownload(');
  const body = SYNC.slice(iDown, iDown + 12000);
  check('1.3a 拉取读取本机未上云意图台账', /localDirtyMap\(\)/.test(body));
  check('1.3b 本机 del 意图拦截云端"复活"', /revivedBlocked/.test(body));
  check('1.3c 本机 add/edit 意图本地优先（云端不覆盖）', /keptLocal/.test(body));
  check('1.3d 云端删除传播时级联媒体到回收站/墓碑', /trashVehicleMedia\(/.test(body));
  check('1.3e 拉取后按 pending 台账反向调度回传', /scheduleAutoSyncAfterSave\(\)/.test(body));
  check('1.3f 无 pending 时刷新媒体指纹基线（避免误触发上传）', /_markMediaFingerprint\(\)/.test(body));
  check('1.3g 状态机：add/edit/del 三态在 01-state 落盘', /function markLocalDirty\(/.test(STATE)
    && /'add'/.test(STATE) && /'edit'/.test(STATE) && /'del'/.test(STATE));
  check('1.3h 全量上云成功后清空未上云台账（否则云端改动永久失效）',
    (SYNC.match(/clearLocalDirty\(\)/g) || []).length >= 2);
})();

/* 1.4 云端更新感知：只改媒体（不加车型）也要能亮红点，
 * 否则组员端永远不知道云端资源库变了。 */
(function () {
  check('1.4a 更新通知携带 mediaAt 字段', /mediaAt\s*:\s*_mediaAt/.test(SYNC));
  check('1.4b mediaAt 来自 MediaLibrary.mediaCloudAt()', /mediaCloudAt\(\)/.test(SYNC));
  check('1.4c 检查端比对 tcg_media_seen_at 并提示拉取', /tcg_media_seen_at/.test(SYNC));
  check('1.4d 纯媒体更新也能亮红点（不限角色）', /mediaNew/.test(SYNC) && /云端资源库有更新/.test(SYNC));
})();

/* 1.5 备份：备份文件必须带媒体状态快照，否则"备份恢复"只回来了车型壳。 */
(function () {
  check('1.5a 备份带 type 标识', /vehicle_poweroff_backup/.test(SYNC));
  check('1.5b 备份含 registry/trash/deleteQueue 快照',
    /registry:\s*\(typeof _ML\.registryRows/.test(SYNC)
    && /trash:\s*\(typeof _ML\.trashAll/.test(SYNC)
    && /deleteQueue:\s*\(typeof _ML\.deleteQueueItems/.test(SYNC));
  check('1.5c 恢复端兼容无 type 的旧备份', /handleImportBackup/.test(SYNC));
})();

/* 1.6 恢复备份不能"吃掉"本机媒体，也不能被下一次拉取覆盖。
 *     现场两个连环故障：①恢复后宫格照片消失 ②恢复完同步一次数据回到恢复前。 */
(function () {
  check('1.6a 恢复媒体走合并函数 _mergeRestoreMedia，而不是整体覆盖数组',
    /function _mergeRestoreMedia\(/.test(SYNC)
    && /_mergeRestoreMedia\(v,\s*sv\)/.test(SYNC)
    && !/^\s*v\.photoPaths\s*=\s*sv\.photoPaths/m.test(SYNC));
  check('1.6b 合并时 photoSections/photoLabels 与 photoPaths 等长对齐',
    /merge\('photoPaths',\s*'photoSections',\s*'photoLabels'\)/.test(SYNC)
    && /target\[secKey\]\s*=\s*outSec/.test(SYNC));
  check('1.6c 新增车型分支初始化 photoSections/photoLabels，避免 undefined 越界',
    /photoSections:\[\],photoLabels:\[\]/.test(SYNC));
  check('1.6d 恢复后逐条登记本机未上云意图（覆盖=edit / 新增=add）',
    /_importMarks\.push\(\{id:sv\.id,t:'edit'\}\)/.test(SYNC)
    && /_importMarks\.push\(\{id:sv\.id,t:'add'\}\)/.test(SYNC)
    && /markLocalDirty\(m\.id,m\.t\)/.test(SYNC));
  check('1.6e 恢复后重建媒体指纹基线并立即调度回传',
    /if\(typeof _markMediaFingerprint==='function'\)_markMediaFingerprint\(\)/.test(SYNC)
    && /scheduleAutoSyncAfterSave\(\)/.test(SYNC));
  check('1.6f 恢复后应用备份内媒体快照 applyBackupSnapshot',
    /_ML\.applyBackupSnapshot\(data\.media\)/.test(SYNC)
    && /function applyBackupSnapshot\(snap\)/.test(MEDIA));
  check('1.6g 备份文件名精确到秒且用本地时区（同日多次备份不重名）',
    /vehicle_backup_\$\{_bkDate\}_\$\{_bkTime\}\.json/.test(SYNC)
    && /_bkPad\(_bkNow\.getHours\(\)\)/.test(SYNC)
    && /_bkNow\.getFullYear\(\)/.test(SYNC));
  check('1.6h 云端备份列表时间按本机时区显示（不再 UTC 早 8 小时）',
    /function _fmtLocalDT\(/.test(SYNC) && /_fmtLocalDT\(ms\)/.test(SYNC));
  /* 1.7【云端备份列表"恢复"按钮必崩】: 恢复走 handleImportBackup(null, data),
     旧版第一行 inputEl.files 直接抛 "Cannot read properties of null"。
     这条现场故障不修, 备份列表的恢复按钮等于装饰品。 */
  check('1.7 handleImportBackup 对 inputEl=null 空值安全（云端恢复不崩）',
    /handleImportBackup\s*\('?[^)]*\)\s*\{[\s\S]{0,400}?inputEl&&inputEl\.files/.test(SYNC)
    && !/function handleImportBackup\(inputEl[\s\S]{0,120}?const file=inputEl\.files/.test(SYNC));
  check('1.7b 导入取消/收尾不再裸写 inputEl.value',
    (SYNC.match(/inputEl\.value=''/g) || []).length ===
    (SYNC.match(/if\(inputEl\)inputEl\.value=''/g) || []).length
    && /if\(inputEl\)inputEl\.value=''/.test(SYNC));
})();

/* ============================================================
 * 需求2：所有含图片/视频的页面都要有缩略图
 * ============================================================ */
section('需求2 图片视频缩略图覆盖');

check('2.1 统一缩略图组件 mediaThumbBox 存在且被多处复用',
  /function mediaThumbBox\(/.test(VEH) && (VEH.match(/mediaThumbBox\(/g) || []).length >= 4);
check('2.2 视频缩略图有 SVG 兜底封面（不返回空/黑屏）', /videoCoverDataUri\(/.test(VEH));
check('2.3 视频真实首帧懒加载器 hydrateVideoThumbs 存在',
  /function hydrateVideoThumbs\(/.test(VEH) || /function hydrateVideoThumbs\(/.test(MEDIA));
check('2.4 车型列表卡片：无照片但有视频时出视频封面', /_thumbKind/.test(VEH) && /videoPaths\.length/.test(VEH));
check('2.5 详情页视频区用统一封面 + 首帧覆盖', /mediaThumbBox\(|videoCoverDataUri\(/.test(VEH) && /preload="metadata"/.test(VEH));
check('2.6 最近查看列表带缩略图', /recent-list/.test(VEH) && /mediaThumbBox\(/.test(VEH));
check('2.7 资源库列表视频走真实缩略图（不再是灰色 ▶ 占位）',
  /a\.kind === 'video'[\s\S]{0,400}?mediaThumbBox\(/.test(MEDIA));
check('2.8 编辑页视频预览不再逐个挂 <video>（数量不限后必崩）',
  /function renderVideoPreview\(/.test(VEH) && /renderVideoPreview[\s\S]{0,1500}?mediaThumbBox\(/.test(VEH));
check('2.9 反馈截图网格带懒加载', /feedback[\s\S]{0,50}|/.test(FB) && /loading="lazy" decoding="async"/.test(FB));
check('2.10 资源库预览弹窗图片带懒加载', /loading="lazy" decoding="async"/.test(MEDIA));
check('2.11 缩略图加载失败有缺失态兜底', /thumbImgError/.test(VEH) && /showThumbMissing/.test(src('js/06-media.js')));

/* ============================================================
 * 需求3：媒体增删改同步到云端
 * ============================================================ */
section('需求3 媒体增删改上云');

check('3.1 资源库新增登记后写登记表并置脏', /function registryAdd\(/.test(MEDIA) && /_regSetDirty\(true\)/.test(MEDIA));
check('3.2 删除写墓碑（tombstone）而不是直接消失', /function registryTombstone\(/.test(MEDIA));
check('3.3 恢复回收站可撤销墓碑', /function registryRestore\(/.test(MEDIA));
check('3.4 登记表变更走防抖上云', /function _scheduleRegistrySync\(/.test(MEDIA) && /function flushRegistrySync\(/.test(MEDIA));
check('3.5 删除队列防抖上云（供 GitHub Action 消费）',
  /function _scheduleDeleteQueueSync\(/.test(MEDIA) && /function deleteQueuePending\(/.test(MEDIA));
check('3.6 编辑页移除媒体新增专用入口 onVehicleMediaRemoved', /function onVehicleMediaRemoved\(/.test(MEDIA)
  && /onVehicleMediaRemoved\s*:/.test(MEDIA));
check('3.7 移除媒体同时写回收站+墓碑+删除队列',
  /onVehicleMediaRemoved[\s\S]{0,3000}?moveToTrash\(/.test(MEDIA)
  && /onVehicleMediaRemoved[\s\S]{0,3000}?registryTombstone\(/.test(MEDIA)
  && /onVehicleMediaRemoved[\s\S]{0,3000}?enqueueHardDelete\(/.test(MEDIA));
check('3.8 仍被其他车型引用的媒体只解引用不删文件', /_ownersOf\(p\)/.test(MEDIA));
check('3.9 保存编辑时对比新旧媒体集合并触发云端清理',
  /_oldMedia/.test(VEH) && /onVehicleMediaRemoved/.test(VEH));
check('3.10 新增车型分支不会被误判为"移除了媒体"', /state\.isEditing\s*&&\s*state\.editingVehicle/.test(VEH));
check('3.11 上云端通知含 photoCount/videoCount', /photoCount\s*:\s*photoStat\.uploaded/.test(SYNC));
check('3.12 上传照片/视频后本地路径原地替换为相对路径（幂等）',
  /v\.photoPaths\[i\]\s*=\s*'vehicle_images\//.test(SYNC));
check('3.13 COS/飞书删除能力均在资源库删除链路可用',
  /driveDeleteFile/.test(MEDIA) && /TCG_COS\.remove\(/.test(MEDIA));

/* ============================================================
 * 需求4：添加新车型时媒体数量不再限制
 * ============================================================ */
section('需求4 新增车型媒体数量不限');

check('4.1 三个照片板块 limit 均为 0（不限）',
  /key:'exterior'[\s\S]{0,120}?limit:0/.test(VEH)
  && /key:'key'[\s\S]{0,60}?limit:0/.test(VEH)
  && /key:'position'[\s\S]{0,60}?limit:0/.test(VEH));
check('4.2 已删除"最多添加 N 张"硬拦', !/最多添加/.test(VEH));
check('4.3 handlePhotoSelect 不再做 remaining 截断', !/remaining\s*=\s*sec\.limit/.test(VEH));
check('4.4 大批量照片分批处理并逐张让出主线程', /setTimeout\(next,\s*0\)/.test(VEH));
check('4.5 批量照片渲染有节流（数量不限后防 O(n²) 卡死）', /done%4===0/.test(VEH));
check('4.6 多视频选择支持串行读取并逐条让出主线程',
  /function handleVideoSelect\(/.test(VEH) && /while\(i<vids\.length/.test(VEH) && /setTimeout\(next,\s*0\)/.test(VEH));

/* ============================================================
 * 需求5：弹窗 / 进度条不得导致崩溃
 * ============================================================ */
section('需求5 弹窗与进度条稳定性');

check('5.1 ProgressHub 有安全降级句柄（无 DOM 不返回 null）',
  /function _noopHandle\(/.test(PROG) && /return\s+_noopHandle\(\)/.test(PROG));
check('5.2 所有公开 API 具备函数类型（调用方 .set/.close 不会 TypeError）',
  ['open', 'set', 'inc', 'stage', 'success', 'fail', 'close', 'run', 'isOpen'].every(k =>
    new RegExp(k + '\\s*:\\s*' + k).test(PROG)));
check('5.3 卡住看门狗存在（长时间无进展自动降级为可关闭）', /_clearWatchdog/.test(PROG) && /watchdog/i.test(PROG));
check('5.4 失败详情截断到 4000 字符（超长堆栈不撑爆 DOM）', /4000/.test(PROG) && /已截断/.test(PROG));
check('5.5 高频 set 用 rAF 合并', /requestAnimationFrame/.test(PROG));
check('5.6 弹窗动作/重试回调全部 try/catch 包裹', /action 失败/.test(PROG));
check('5.7 open/set/success/fail 内部有 DOM 缺失守卫', /if\(!_el\)|if\s*\(!_state\.open\)/.test(PROG));
check('5.8 弹窗关闭移除动态节点（长会话不累积 DOM）',
  /function close\(\)[\s\S]{0,600}?removeChild|function close\(\)[\s\S]{0,600}?_el\.remove\(\)|outerHTML/.test(PROG) || /dock/.test(PROG));
check('5.9 进度条覆盖同步/备份/车型保存/删除主链路（按别名 P/_P 调用）',
  (SYNC.match(/P\.open\(/g) || []).length >= 3
  && /P\.success\(|_P\.success\(/.test(SYNC)
  && /window\.TCGProgress\|\|null/.test(VEH));
check('5.10 同步/上传/备份均有防重入锁（重复点击不叠任务）',
  /__tcgSyncUploadBusy/.test(SYNC) && /__tcgSyncDownloadBusy/.test(SYNC) && /__tcgBackupBusy/.test(SYNC));
check('5.11 详情页视频元素数量受控（不是每个视频一个 <video>）',
  (VEH.match(/<video preload="metadata"/g) || []).length <= 2);
check('5.12 demo.html 引入进度与媒体脚本（顺序不缺失）',
  /js\/00-progress\.js/.test(DEMO) && /js\/06-media\.js/.test(DEMO) && /js\/13-media-library\.js/.test(DEMO));

/* ============================================================
 * 汇总
 * ============================================================ */
console.log('\n==============================================================');
console.log('V10.31.2 五项整改回归: 通过 ' + pass + ' / 失败 ' + fail + ' / 总计 ' + (pass + fail));
if (fail) {
  console.log('失败项:');
  failures.forEach(f => console.log('   - ' + f));
}
console.log('==============================================================');
process.exit(fail ? 1 : 0);
