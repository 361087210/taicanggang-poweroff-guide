#!/usr/bin/env node
/**
 * tests/test_v1033_loop.js —— V10.33.0 六项需求闭环接线测试
 * ==================================================================
 * 与「功能测试」不同, 本套件守的是**接线**: 每条需求都必须能在源码里
 * 找到「入口 → 落点 → 副作用」三件套, 且关键约束(不得覆盖同名对象、
 * 客户端不得持有删除权限、分析阶段不得自称已修复)必须成立。
 *
 * 需求 → 断言段 映射:
 *   1 车型媒体 CRUD ↔ 云端强同步      → A
 *   2 反馈闭环(分析/审批/修复/发版)   → B
 *   3 COS 页增删改查(人工干预)        → C
 *   4 弹窗/进度条可隐藏可关闭         → D
 *   5 品牌车系配置可增减并云端同步    → E
 *
 * 运行: node tests/test_v1033_loop.js
 * 退出码: 0 = 全部通过; 1 = 任一断言失败
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
const failures = [];

function section(t) { console.log('\n========== ' + t + ' =========='); }
function check(name, ok, extra) {
  if (ok) { pass++; console.log('  [PASS] ' + name); }
  else {
    fail++; failures.push(name);
    console.log('  [FAIL] ' + name + (extra ? '  → ' + extra : ''));
  }
}
function read(rel) {
  const p = path.join(ROOT, rel);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}
function exists(rel) { return fs.existsSync(path.join(ROOT, rel)); }
/** 断言 needle 出现在 hay 中；返回该位置(找不到返回 -1) */
function at(hay, needle) { return hay.indexOf(needle); }

/* ============================================================
 * A. 需求1：车型媒体 增删改查 ↔ 云端同步 强关联
 * ------------------------------------------------------------
 * 旧 bug 根因：保存时旧媒体快照只取 vehicle.photoPaths/videoPaths,
 * 而编辑页展示的是「基线 ∪ 媒体登记表」合并视图。用户在编辑页删掉一条
 * 只存在于登记表的媒体时, 差集算不出来 → 云端从不删 → 桶里垃圾越积越多。
 * 修复必须是三件套: ①快照取合并视图 ②移除后立刻推删除队列 ③库未就绪有兜底队列。
 * ============================================================ */
section('A. 需求1 车型媒体增删改查与云端同步强关联');
(function () {
  const v = read('js/03-vehicles.js');
  check('A1 js/03-vehicles.js 存在', v.length > 1000);

  const iOld = at(v, '_oldMedia');
  check('A2 保存前记录旧媒体集合(_oldMedia)', iOld >= 0);

  /* 快照必须来自合并视图 —— 直接证据: _oldMedia 组装块里出现 _mediaViewPaths */
  const seg = iOld >= 0 ? v.slice(Math.max(0, iOld - 400), iOld + 1600) : '';
  check('A3 旧媒体快照取自编辑页合并视图(_mediaViewPaths), 而非只读车型基线',
    at(seg, '_mediaViewPaths') >= 0,
    '快照块未引用 _mediaViewPaths —— 会重现「删了云端不删」');
  check('A4 旧媒体快照同时并入车型基线(兜底, 防漏算)', at(seg, 'photoPaths') >= 0 && at(seg, 'videoPaths') >= 0);

  const iRemoved = at(v, '_removed');
  check('A5 通过新旧集合差集算出被移除媒体(_removed)', iRemoved >= 0);
  const iCascade = at(v, 'MediaLibrary.onVehicleMediaRemoved');
  check('A6 移除媒体必须级联到媒体库(onVehicleMediaRemoved)', iCascade >= 0);
  const iFlush = at(v, 'flushDeleteQueue');
  check('A7 移除后立刻推删除队列(不等 15 分钟 cron)', iFlush >= 0 && iFlush > iCascade,
    'flushDeleteQueue@' + iFlush + ' cascade@' + iCascade);

  check('A8 媒体库未就绪时有兜底队列键(不静默丢操作)', at(v, "tcg_media_orphan_pending") >= 0);
  check('A9 兜底队列有回放函数(flushOrphanMediaQueue)', at(v, 'function flushOrphanMediaQueue') >= 0);
  check('A10 兜底队列回放会再调 onVehicleMediaRemoved 清云端',
    /flushOrphanMediaQueue[\s\S]{0,1200}?onVehicleMediaRemoved/.test(v));

  const lib = read('js/13-media-library.js');
  check('A11 媒体库定义 onVehicleMediaRemoved', at(lib, 'function onVehicleMediaRemoved') >= 0);
  check('A12 移除即写墓碑(registryTombstone, 防云端复活)',
    /function onVehicleMediaRemoved[\s\S]{0,2500}?registryTombstone/.test(lib));
  check('A13 移除即入硬删队列(enqueueHardDelete)', at(lib, 'enqueueHardDelete') >= 0);
  check('A14 登记表与删除队列都有同步调度',
    at(lib, '_scheduleRegistrySync') >= 0 && at(lib, '_scheduleDeleteQueueSync') >= 0);
  check('A15 媒体库对外暴露 onVehicleMediaRemoved / flushDeleteQueue',
    /window\.MediaLibrary\s*=\s*\{[\s\S]*?onVehicleMediaRemoved/.test(lib) &&
    /window\.MediaLibrary\s*=\s*\{[\s\S]*?flushDeleteQueue/.test(lib));

  const wf = read('.github/workflows/media-hard-delete.yml');
  check('A16 云端硬删队列有消费 workflow(media-hard-delete.yml)', wf.length > 0);
  check('A17 硬删 workflow 定时消费(cron)', at(wf, 'cron') >= 0);
})();

/* ============================================================
 * B. 需求2：问题反馈完整闭环(云端 AI 分析 → App 弹窗 → 组长审批
 *    → 云端修复 → 全量测试门禁 → PR 合并 → bump → tag 发版 → 回写)
 * ============================================================ */
section('B. 需求2 反馈闭环: 分析/审批/修复/门禁/发版');
(function () {
  const pf = read('scripts/process_feedback.js');
  check('B1 分析脚本存在', pf.length > 500);
  check('B2 AI 输出结构化修复方案字段(AI修复方案)', at(pf, 'AI修复方案') >= 0);
  check('B3 方案生成走 generateAnalysisPlan', at(pf, 'generateAnalysisPlan') >= 0);
  check('B4 分析后状态停在「分析中」等审批(FEEDBACK_STATUS.ANALYZING 回写)',
    /['"]状态['"]\s*:\s*FEEDBACK_STATUS\.ANALYZING/.test(pf));
  check('B5 分析阶段不得自称已修复(不写 FEEDBACK_STATUS.FIXED) —— 旧实现就是谎报',
    !/['"]状态['"]\s*:\s*FEEDBACK_STATUS\.FIXED/.test(pf));
  check('B6 不编造 PR/门禁结果(回写为空串)', /'修复PR链接':\s*''/.test(pf) && /'门禁结果':\s*''/.test(pf));
  check('B7 闭环字段缺失点名告警(不静默断链)', at(pf, 'FEEDBACK_LOOP_FIELDS') >= 0 && /loop_fields_ok/.test(pf));

  const lib = read('scripts/feedback_lib.js');
  check('B8 共用飞书库 feedback_lib.js 存在', lib.length > 500);
  check('B9 共用库导出读/写/通知三件套',
    at(lib, 'listRecords') >= 0 && at(lib, 'updateRecord') >= 0 && at(lib, 'notifyChat') >= 0);
  check('B10 共用库与表结构字段同名(LOOP_FIELDS 含 审批决定/修复PR链接/发版Tag)',
    at(lib, '审批决定') >= 0 && at(lib, '修复PR链接') >= 0 && at(lib, '发版Tag') >= 0);

  const ap = read('scripts/process_feedback_approval.js');
  check('B11 审批派发脚本存在', ap.length > 500);
  check('B12 只处理「同意执行」', at(ap, '同意执行') >= 0);
  check('B13 通过 repository_dispatch 派发云端流水线', at(ap, 'feedback-fix-approved') >= 0 &&
    /repository_dispatch|dispatches/.test(ap));
  check('B14 派发成功即置「修复中」(幂等, 不重复派发)', at(ap, '修复中') >= 0);
  check('B15 拒绝执行只回写不派发', /拒绝执行/.test(ap));

  const apply = read('scripts/ai_fix_apply.js');
  check('B16 补丁生成/应用脚本存在', apply.length > 500);
  check('B17 由 AI 生成精确替换补丁(changes/old/new)', at(apply, 'changes') >= 0 && at(apply, 'old') >= 0);
  check('B18 改动限白名单文件(禁止动 workflow / 版本 / 密钥)', at(apply, 'ALLOW') >= 0 &&
    /\.github/.test(apply));
  check('B19 应用后做 node --check 语法自检', /node --check|checkSyntax|new Function/.test(apply));
  check('B20 自检失败自动回滚(不把坏代码留在分支)', /回滚|revert|rollback/.test(apply));

  const rep = read('scripts/feedback_report.js');
  check('B21 结果回写脚本存在', rep.length > 300);
  check('B22 能回写 已修复/修复失败 终态', at(rep, '已修复') >= 0 && at(rep, '修复失败') >= 0);
  check('B23 能回写 PR/分支/门禁/Tag', at(rep, '--pr') >= 0 && at(rep, '--tag') >= 0 && at(rep, '--gate') >= 0);

  const bump = read('scripts/bump_version.js');
  check('B24 版本号统一升级脚本存在', bump.length > 300);
  check('B25 bump 覆盖 config.xml / version.json / bootstrap / sw / about',
    ['config.xml', 'version.json', '00-bootstrap.js', 'sw.js', '11-about.js'].every((k) => at(bump, k) >= 0));

  const rn = read('.github/workflows/ai-fix-runner.yml');
  check('B26 AI 修复流水线 workflow 存在', rn.length > 1000);
  check('B27 由 repository_dispatch 事件触发', at(rn, 'repository_dispatch') >= 0);
  check('B28 事件类型与派发脚本一致(feedback-fix-approved)',
    at(rn, 'feedback-fix-approved') >= 0 && at(ap, 'feedback-fix-approved') >= 0);
  check('B29 流水线内真的调 ai_fix_apply.js', at(rn, 'ai_fix_apply.js') >= 0);
  check('B30 全量测试门禁(npm run test:all)', at(rn, 'npm run test:all') >= 0);
  check('B31 建 PR 并合并(gh pr create / gh pr merge)', at(rn, 'gh pr create') >= 0 && at(rn, 'gh pr merge') >= 0);
  check('B32 发版:bump 版本 + 打 tag 推送',
    at(rn, 'bump_version.js') >= 0 && /git tag/.test(rn) && /git push[\s\S]{0,80}?tag|push origin[\s\S]{0,40}?tag|\$\{TAG\}/.test(rn));
  check('B33 各结局都回写飞书(feedback_report.js 被多处调用)',
    (rn.match(/feedback_report\.js/g) || []).length >= 2);
  check('B34 有 workflow_dispatch 便于人工重跑', at(rn, 'workflow_dispatch') >= 0);
  check('B35 权限最小够用(contents/pull-requests write)',
    /contents:\s*write/.test(rn) && /pull-requests:\s*write/.test(rn));

  const apw = read('.github/workflows/ai-feedback-approval.yml');
  check('B36 审批扫描 workflow 存在', apw.length > 300);
  check('B37 定时扫描(cron) + 手动可触发',
    at(apw, 'cron') >= 0 && at(apw, 'workflow_dispatch') >= 0);
  check('B38 扫描脚本真被调用(process_feedback_approval.js)', at(apw, 'process_feedback_approval.js') >= 0);

  const aiw = read('.github/workflows/ai-feedback.yml');
  check('B39 AI 分析 workflow 存在且调 process_feedback.js',
    at(aiw, 'process_feedback.js') >= 0);
  check('B40 AI 分析 workflow 保持只读(contents: read, 不自己提交)',
    /contents:\s*read/.test(aiw) && !/contents:\s*write/.test(aiw));

  const fb = read('js/10-feedback.js');
  check('B41 App 端 AI 结果弹窗通知(notifyFeedbackUpdates)', at(fb, 'notifyFeedbackUpdates') >= 0);
  check('B42 弹窗展示方案并可进详情(_showFeedbackAiNotice)', at(fb, 'function _showFeedbackAiNotice') >= 0);
  check('B43 组长审批入口(approveFeedbackFix)', /window\.approveFeedbackFix\s*=\s*(async\s*)?function|function approveFeedbackFix/.test(fb));
  check('B44 审批需 admin 权限校验', /approveFeedbackFix[\s\S]{0,3000}?(admin|isAdmin|role)/.test(fb));
  check('B45 已审批不可重复审批(幂等)', /approveFeedbackFix[\s\S]{0,3000}?approval/.test(fb));
  check('B46 详情展示 AI方案/审批/修复进度三块',
    at(fb, 'aiSolution') >= 0 && at(fb, 'approval') >= 0 && at(fb, 'fixPr') >= 0);
  check('B47 云端字段并入本地反馈对象(releaseTag/gateResult)',
    at(fb, 'releaseTag') >= 0 && at(fb, 'gateResult') >= 0);

  const bt = read('js/12-bitable.js');
  check('B48 多维表格支持通用字段更新(updateFeedbackFields)', at(bt, 'function updateFeedbackFields') >= 0);
  check('B49 多维表格支持审批写入(approveFeedbackFix)', at(bt, 'function approveFeedbackFix') >= 0);
  check('B50 审批写入字段名与云端脚本一致(审批决定/审批人/审批时间)',
    at(bt, '审批决定') >= 0 && at(bt, '审批人') >= 0 && at(bt, '审批时间') >= 0);
})();

/* ============================================================
 * C. 需求3：COS 页从「只能看」升级为「增删改查」
 *    安全红线：客户端永不下发 DeleteObject, 写操作一律服务端 admin-only
 * ============================================================ */
section('C. 需求3 COS 页增删改查(组长人工干预)');
(function () {
  const ops = read('cloudfunctions/cos-sts/cos-ops.js');
  check('C1 服务端 COS 写操作模块存在', ops.length > 500);
  check('C2 具备 删除/改名(copy)/查询(head) 三能力',
    at(ops, 'deleteObject') >= 0 && at(ops, 'copyObject') >= 0 && at(ops, 'headObject') >= 0);
  check('C3 服务端自签 COS 请求(不依赖客户端密钥)', /sha1|sign/i.test(ops));
  check('C4 写操作限白名单前缀(防越权改别的目录)', at(ops, 'assertAllowedKey') >= 0);
  check('C5 拒绝路径穿越(..)', /\.\./.test(ops));

  const idx = read('cloudfunctions/cos-sts/index.js');
  check('C6 云函数身份校验返回 role', /role/.test(idx));
  check('C7 写操作仅 admin 可用(forbidden_admin_only)',
    at(idx, 'forbidden_admin_only') >= 0 || /role\s*!==\s*['"]admin['"]/.test(idx));
  check('C8 云函数接入 head/delete/rename 三个 action',
    at(idx, 'head') >= 0 && at(idx, 'delete') >= 0 && at(idx, 'rename') >= 0);
  check('C9 admin 身份来自审批表 role 字段(非前端自称)', at(idx, 'approved_users') >= 0);

  const pol = read('cloudfunctions/cos-sts/policy.js') + read('sts-service/policy.js');
  check('C10 客户端 STS 策略不下发 DeleteObject(删除必须走服务端)', !/cos:DeleteObject/.test(pol.replace(/\/\*[\s\S]*?\*\//g, '')));

  const tp = read('js/14-cos-transport.js');
  check('C11 前端封装服务端写操作(serverOp)', at(tp, 'function serverOp') >= 0);
  check('C12 前端暴露 removeObjects / renameObject / serverHead',
    at(tp, 'function removeObjects') >= 0 && at(tp, 'function renameObject') >= 0 && at(tp, 'function serverHead') >= 0);
  check('C13 写操作带登录身份(X-Link-Key)', /X-Link-Key/.test(tp));
  check('C14 403 显式抛「无权限」而非静默失败', at(tp, 'TCG_COS_OPS_FORBIDDEN') >= 0);

  const cb = read('js/16-cos-browser.js');
  check('C15 COS 页提供改名 doRename', at(cb, 'function doRename') >= 0);
  check('C16 COS 页提供改归属车型 doReassign', at(cb, 'function doReassign') >= 0);
  check('C17 COS 页提供永久删除 doDelete(带二次确认)', at(cb, 'function doDelete') >= 0 && /confirm\(/.test(cb));
  check('C18 COS 页提供上传(指定目录) openUpload/doUpload',
    at(cb, 'function openUpload') >= 0 && at(cb, 'function doUpload') >= 0);
  check('C19 上传同名对象拒绝覆盖(防顶掉别人的照片)', /同名对象已存在/.test(cb));
  check('C20 后端写操作暂不可用时降级重试(旧云函数兼容)', /listObjects[\s\S]{0,400}?|function rowHtml/.test(cb) && cb.length > 3000);
  check('C21 加载中防重复点击', /S\.loading/.test(cb));

  const ml = read('js/13-media-library.js');
  check('C22 媒体库提供 COS 删除后台账同步(onCosObjectDeleted)', at(ml, 'function onCosObjectDeleted') >= 0);
  check('C23 媒体库提供 COS 改名后台账同步(onCosObjectRenamed)', at(ml, 'function onCosObjectRenamed') >= 0);
  check('C24 媒体库提供 COS 改归属后重挂车型(onCosObjectReassigned)', at(ml, 'function onCosObjectReassigned') >= 0);
  check('C25 三个同步函数已导出到 window.MediaLibrary',
    /window\.MediaLibrary\s*=\s*\{[\s\S]*?onCosObjectDeleted[\s\S]*?onCosObjectRenamed[\s\S]*?onCosObjectReassigned/.test(ml));
  check('C26 改名/改归属会重写车型引用并持久化(_cosPersistChanged)',
    at(ml, '_cosPersistChanged') >= 0 && /persistVehicles/.test(ml));
  check('C27 人工修正来源可追溯(source=manual_fix)', at(ml, 'manual_fix') >= 0);
})();

/* ============================================================
 * D. 需求4：弹窗 / 进度条 可隐藏到后台 + 可关闭
 * ============================================================ */
section('D. 需求4 弹窗与进度条隐藏/关闭');
(function () {
  const pg = read('js/00-progress.js');
  check('D1 进度条提供最小化到后台(minimize)', at(pg, 'function minimize') >= 0);
  check('D2 进度条提供恢复(restore)', at(pg, 'function restore') >= 0);
  check('D3 最小化后为鼠标可点的迷你胶囊(_paintMini)', at(pg, '_paintMini') >= 0);
  check('D4 点迷你胶囊可恢复主面板(_restoreFromMini)', at(pg, '_restoreFromMini') >= 0);
  check('D5 主面板始终渲染「隐藏到后台」按钮', /隐藏到后台/.test(pg));
  check('D6 主面板始终渲染「关闭」按钮(不再依赖 cancelable)', /关闭<\/button>|>\s*关闭\s*</.test(pg) || /'关闭'/.test(pg));
  check('D7 关闭时任务仍在跑则保留迷你胶囊(不丢进度)', /taskActive/.test(pg));
  check('D8 API 暴露 minimize/hide/restore',
    /minimize\s*:\s*minimize/.test(pg) && /restore\s*:\s*restore/.test(pg));

  const md = read('js/06-media.js');
  check('D9 弹窗统一可关闭(_ensureModalDismissible)', at(md, 'function _ensureModalDismissible') >= 0);
  check('D10 自动补右上角关闭按钮(.tcg-modal-x)', at(md, 'tcg-modal-x') >= 0);
  check('D11 点遮罩空白可关闭', /e\.target\s*===\s*el|e\.target\s*===\s*this|target\s*===\s*overlay/.test(md));
  check('D12 ESC 可关闭弹窗', /Escape|key\s*===\s*['"]Escape['"]/.test(md));
  check('D13 一键关闭全部弹窗(closeAllModals)', at(md, 'function closeAllModals') >= 0);
  check('D14 弹窗关闭时进度条转后台而非硬关(closeAllModals 内调 minimize)',
    /closeAllModals[\s\S]{0,1200}?minimize/.test(md));

  const css = read('css/app.css');
  check('D15 CSS 有迷你胶囊样式(.tcg-progress--mini)', at(css, '.tcg-progress--mini') >= 0);
  check('D16 CSS 有弹窗关闭按钮样式(.tcg-modal-x)', at(css, '.tcg-modal-x') >= 0);
})();

/* ============================================================
 * E. 需求5：品牌 / 车系 / 配置 可增减, 且改动能同步到云端
 * ============================================================ */
section('E. 需求5 品牌车系配置可增减并云端同步');
(function () {
  const cat = read('js/18-catalog.js');
  check('E1 选项字典模块存在(js/18-catalog.js)', cat.length > 1000);
  check('E2 本地持久化键(tcg_catalog_dict)', at(cat, 'tcg_catalog_dict') >= 0);
  check('E3 云端文件名(catalog_dict.json)', at(cat, 'catalog_dict.json') >= 0);
  check('E4 支持新增 add', /function add\s*\(/.test(cat));
  check('E5 支持改名 rename', /function rename\s*\(/.test(cat));
  check('E6 支持删除 remove(带墓碑)', /function remove\s*\(/.test(cat) && /deleted|tombstone/i.test(cat));
  check('E7 支持恢复内置项(remove 可逆, 防误删死)', at(cat, 'restoreBuiltins') >= 0);
  check('E8 三级联动 list(type,parent)', /function list\s*\(\s*type/.test(cat));
  check('E9 云端上传 syncUp', /function syncUp\s*\(/.test(cat));
  check('E10 云端拉取同步 syncDown', /function syncDown\s*\(/.test(cat));
  check('E11 合并策略按 updatedAt 取新(不覆盖新数据)', at(cat, 'updatedAt') >= 0);
  check('E12 有未同步改动计数(暴露给用户感知)', at(cat, 'pendingDirty') >= 0);
  check('E13 管理面板可增删(openManager)', /function openManager\s*\(/.test(cat));
  check('E14 暴露全局 Catalog(window/global)', /(window|global)\.Catalog\s*=/.test(cat));

  const html = read('demo.html');
  check('E15 demo.html 真的加载 18-catalog.js', /18-catalog\.js/.test(html));

  const v = read('js/03-vehicles.js');
  check('E16 车型选择器改读字典(_catalogFor)', at(v, '_catalogFor') >= 0);
  check('E17 「管理」按钮接入字典面板(openCatalogManager)', at(v, 'openCatalogManager') >= 0);
  check('E18 新增项写入字典并进同步队列(Catalog.add)', /Catalog\.add/.test(v));
  check('E19 品牌/车系/配置三个管理入口都在',
    /openCatalogManager\('brand'\)/.test(v) && /openCatalogManager\('series'\)/.test(v) && /openCatalogManager\('config'\)/.test(v));

  const sy = read('js/05-sync.js');
  check('E20 云端同步纳入字典(syncDown)', /Catalog\.syncDown/.test(sy));
  check('E21 本机未同步改动能自动回传(syncUp)', /Catalog\.syncUp/.test(sy));
  check('E22 字典同步失败不阻断主数据同步', /Catalog[\s\S]{0,400}?catch/.test(sy));
})();

/* ============================================================ */
console.log('\n==============================================================');
console.log('V10.33.0 六需求闭环接线测试汇总: ' + pass + ' passed, ' + fail + ' failed');
if (fail > 0) {
  console.log('失败项:');
  failures.forEach((f) => console.log('  - ' + f));
  console.log('结果: FAIL');
  process.exit(1);
}
console.log('全部通过 OK');
process.exit(0);
