#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * V10.33.2 现场三需求回归测试
 * ============================================================
 * 需求1: 组长在车型编辑页删掉媒体后, 弹窗显示「上云成功」、同步也显示成功,
 *        重开该车型媒体仍在(海狮皮卡为例)。
 *  根因: _ownersOf(path) 把「其他车型基线引用」和「媒体登记表里本车残留行」
 *        混在一起判断 -> 独享媒体被判成共享媒体 -> 不进回收站、不写墓碑、
 *        不入云端硬删队列, 而 mediaPathsFor 又把登记表路径合并回车型视图。
 *  修法: 删除判定只看其他车型的基线引用(baselineOnly), 并回查删除队列是否清零。
 *
 * 需求2: 资源库/COS 页不对组员开放 + 两页补媒体缩略图预览。
 * 需求3: 问题反馈「问题板块」分类过粗(15 项扁平), 需按板块分两级。
 *
 * 运行: node tests/test_v10332_fixes.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const rd = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const STATE = rd('js/01-state.js');
const AUTH = rd('js/02-auth.js');
const VEH = rd('js/03-vehicles.js');
const FEED = rd('js/10-feedback.js');
const LIB = rd('js/13-media-library.js');
const COS = rd('js/16-cos-browser.js');
const CSS = rd('css/app.css');

let pass = 0;
const fails = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fails.push(name + (extra ? ' -> ' + extra : '')); console.log('  [FAIL] ' + name); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

/* ---------------- 需求1: 删除媒体真实性 ---------------- */
section('需求1 车型媒体删除必须真生效');

check('1.1 _ownersOf 支持 baselineOnly 选项(跳过登记表本车残留行)',
  /function _ownersOf\(path, opts\)/.test(LIB) && /opts\s*&&\s*opts\.baselineOnly/.test(LIB));

check('1.2 删除判定只比对其他车型基线引用, 不含本车登记表行',
  /_ownersOf\(p,\s*\{\s*baselineOnly:\s*true\s*\}\)\.filter\(/.test(LIB),
  '未找到 baselineOnly 调用');

check('1.3 仍保留共享媒体保护: 其他车型还在引用则只解除引用不删',
  /if\(owners\.length > 0\)\{ sharedKept\+\+; return; \}/.test(LIB),
  '共享分支缺失');

check('1.4 独享媒体仍走 回收站+墓碑+云端硬删 三件套',
  /moveToTrash\(/.test(LIB) && /registryTombstone\(/.test(LIB) && /enqueueHardDelete\(/.test(LIB));

check('1.5 删除队列有可回查的待处理计数导出',
  /pendingDeleteCount\s*:/.test(LIB));

/* V10.33.4: 提示语义升级为结构化结果——未提交/处理中/已提交三态, 不再笼统说"暂未完成" */
check('1.6 保存车型后回查删除队列, 未清零不再谎报纯成功',
  /flushDeleteQueue\(\)/.test(VEH) && /pendingDeleteCount\(\)/.test(VEH) &&
  /云端清理未提交/.test(VEH) && /云端删除处理中/.test(VEH),
  'saveVehicle 未回查 pendingDeleteCount 或未区分提交失败/处理中');

/* ---- 需求1 行为级验证: 真正跑一遍 MediaLibrary 的删除链路 ---- */
const vm = require('vm');
const store = {};
let ML = null;
try {
  const sandbox = {
    window: {},
    console: console,
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
    fetch: function () { return Promise.reject(new Error('no net')); },
  };
  sandbox.window.navigator = {};
  sandbox.window.localStorage = sandbox.localStorage;
  /* 关键造数: 登记表里保留一条「本车 11」的历史行 —— 复现场景根因 */
  store['tcg_media_registry'] = JSON.stringify({ rows: {
    'vehicle_images/11/haisi_own.jpg': { path: 'vehicle_images/11/haisi_own.jpg', vehicleId: '11', at: 1 },
  } });
  sandbox.window.VEHICLES = [
    { id: '11', display: '比亚迪海狮皮卡', photoPaths: ['vehicle_images/11/haisi_own.jpg', 'vehicle_images/11/haisi_shared.jpg'], videoPaths: [] },
    { id: '22', display: '另一台车', photoPaths: ['vehicle_images/11/haisi_shared.jpg'], videoPaths: [] },
  ];
  vm.createContext(sandbox);
  vm.runInContext(LIB, sandbox, { filename: path.join(ROOT, 'js', '13-media-library.js') });
  ML = sandbox.window.MediaLibrary;
} catch (e) {
  check('1.7 模块可在无 DOM 环境加载', false, e.message);
}

check('1.7 模块可在无 DOM 环境加载', !!ML);

const sharedPath = 'vehicle_images/11/haisi_shared.jpg';
const ownedPath = 'vehicle_images/11/haisi_own.jpg';
const nShared = ML ? ML.onVehicleMediaRemoved('11', [sharedPath]) : -1;
const qShared = ML ? (ML.deleteQueueItems() || []).some((it) => it.path === sharedPath) : true;
check('1.8 共享媒体(另一车仍在引用)只解引用, 不删云端', nShared === 0 && qShared === false,
  'queued=' + nShared + ' inQueue=' + qShared);

const nOwned = ML ? ML.onVehicleMediaRemoved('11', [ownedPath]) : -1;
const qOwned = ML ? (ML.deleteQueueItems() || []).some((it) => it.path === ownedPath) : false;
const trashed = ML ? (ML.trashAll() || []).some((t) => t.path === ownedPath) : false;
const pending = ML ? ML.pendingDeleteCount() : -1;
check('1.9 独享媒体(仅登记表残留本车行) 必进回收站与云端硬删队列',
  nOwned === 1 && qOwned === true && trashed === true,
  'queued=' + nOwned + ' inQueue=' + qOwned + ' trashed=' + trashed);
check('1.10 待删计数返回数字(数组会让 `left>0` 恒 false, 又是假成功)',
  typeof pending === 'number' && pending >= 1, 'pending=' + JSON.stringify(pending));

/* ---------------- 需求2: 组长专属 + 缩略图 ---------------- */
section('需求2 资源库/COS 仅组长可用且带缩略图');

check('2.1 受限页面清单存在且含资源库与 COS',
  /LEADER_ONLY_SCREENS/.test(STATE) &&
  /LEADER_ONLY_SCREENS[^\n]*screen-media-library/.test(STATE) &&
  /screen-cos/.test(STATE));

check('2.2 showScreen 对受限页做组长校验(挡住细节跳转/深链/返回栈)',
  /LEADER_ONLY_SCREENS\.includes\(id\)/.test(STATE) && /isLeader\(\)/.test(STATE));

check('2.3 底栏入口按身份显隐, 组员看不到这两个 tab',
  /function applyLeaderOnlyNavGuard\(\)/.test(AUTH) &&
  /isLeaderOnlyNavTab\(/.test(AUTH) &&
  /data-tab/.test(AUTH) &&
  /t\.style\.display\s*=\s*leader/.test(AUTH));

check('2.4 登录/会话恢复/登出都重算入口显隐(避免换账号后残留)',
  (AUTH.match(/applyLeaderOnlyNavGuard\(\)/g) || []).length >= 4,
  '调用次数=' + (AUTH.match(/applyLeaderOnlyNavGuard\(\)/g) || []).length);

check('2.5 MediaLibrary.open 自身也拦非组长(不只靠底栏)',
  /open\(\).*?|_canEdit\(\)/.test(LIB) && /资源库仅组长可用/.test(LIB));

check('2.6 CosBrowser.open 自身也拦非组长',
  /COS 页面仅组长可用/.test(COS));

check('2.7 资源库行仍是大缩略图 + 整行点击预览',
  /thumbHtml\(a\)/.test(LIB) && /MediaLibrary\.preview\(/.test(LIB));

check('2.8 COS 视频行改用统一缩略图盒抓首帧, 不再是灰图标',
  /mediaThumbBox\(it\.key/.test(COS) && /kind === 'video'/.test(COS));

check('2.9 COS 列表只有一套行渲染(搜索/整页共用), 无重复实现',
  (COS.match(/class="cos-row"/g) || []).length === 1);

check('2.10 视频缩略图只为可见行抓帧(进视口触发)',
  /hydrateVideoThumbs\(/.test(COS));

check('2.11 .cos-thumb 容器可容纳铺满的缩略图',
  /\.cos-thumb\{[^}]*position:\s*relative/.test(CSS) && /\.cos-thumb img\{[^}]*object-fit:\s*cover/.test(CSS));

/* ---------------- 需求3: 问题板块两级分类 ---------------- */
section('需求3 问题板块分类细化');

check('3.1 存在按板块分组的两级结构',
  /const CATEGORY_GROUPS\s*=\s*\[/.test(FEED));

const groupCount = (FEED.match(/group:\s*'/g) || []).length;
check('3.2 板块分组数 >= 5(车辆/媒体/同步/账号/界面/其他)',
  groupCount >= 5, '实际 ' + groupCount);

/* 直接从源码里取出 CATEGORY_GROUPS 字面量求值, 避免用正则猜项数 */
let groups = null;
try {
  const src = FEED.slice(FEED.indexOf('const CATEGORY_GROUPS = ['));
  const lit = src.slice(src.indexOf('['), src.indexOf('];', src.indexOf('[')) + 1);
  groups = new Function('return ' + lit)();
} catch (e) { groups = null; }
const leafCount = groups ? groups.reduce((n, g) => n + g.items.length, 0) : -1;
check('3.3 细分项显著多于旧 15 项(>= 30)',
  leafCount >= 30, '实际 ' + leafCount);
check('3.3b 每个分组都有名称与至少 2 个细分项',
  !!groups && groups.every(g => g.group && Array.isArray(g.items) && g.items.length >= 2));

check('3.4 覆盖本次现场场景: 媒体删除 / 云端删除 / 资源库 / COS / 权限',
  /'媒体删除与回收站'/.test(FEED) && /'云端删除未生效'/.test(FEED) &&
  /资源库/.test(FEED) && /COS上传与签名|COS页面浏览/.test(FEED) &&
  /'组长与组员权限'/.test(FEED));

check('3.5 选择器按组渲染小标题, 项内只显示细分项',
  /CATEGORY_GROUPS\.map\(g =>/.test(FEED) && /font-bold text-gray-400/.test(FEED));

check('3.6 落库值为「板块 / 细分项」, 云端可聚合可细分',
  /g\.group \+ ' \/ ' \+ it/.test(FEED));

check('3.7 板块弹层可滚动(36 项不再超出屏幕点不到)',
  /max-height:62vh;overflow-y:auto/.test(FEED));

check('3.8 云端不认新板块值时降级重提, 不整条丢失',
  /降级为其他问题重试/.test(FEED) && /'其他问题'/.test(FEED) &&
  /【板块】/.test(FEED));

check('3.9 校验文案仍是「请选择问题所属板块」, 空选无法提交',
  /请选择问题所属板块/.test(FEED));

/* ---------------- 汇总 ---------------- */
console.log('\n==============================================================');
console.log('V10.33.2 现场三需求回归: 通过 ' + pass + ' / 失败 ' + fails.length +
  ' / 总计 ' + (pass + fails.length));
if (fails.length) {
  console.log('失败项:');
  fails.forEach(f => console.log('   - ' + f));
  process.exit(1);
}
console.log('全部通过 OK');
