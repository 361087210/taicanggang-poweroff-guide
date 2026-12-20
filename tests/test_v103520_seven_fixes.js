/**
 * ============================================================
 * test_v103520_seven_fixes.js — V10.35.20 七项现场问题回归
 * ============================================================
 * 背景(组长反馈的 7 项):
 *   1 数据同步中心「云端同步自检异常失败: 云端待清理删除队列 · 有 1 项排队」
 *   2 「我的」页缺少回收站入口
 *   3 COS 选中媒体后更改归属车型失败
 *   4 车辆详情进资源库, 同一视频显示 2 个(一个云端 / 一个待入库)
 *   5 车辆详情 - 资源库 - COS 三处增删改查不互通、口径不统一
 *   6 问题反馈的 AI 分析不够集中、不够成熟
 *   7 全部改动须多轮多维度模拟测试通过后再提交
 *
 * 覆盖:
 *   Q1 删除队列自检三态(空/排队未超时/滞留/失败) + 毫秒与 ISO 双时间格式
 *   Q1b 云端消费脚本: 飞书副本 403 不否决主删除(源码契约 + python 真跑)
 *   Q2 「我的」页回收站入口 / 角标 / 幂等进出 / 点资源库 Tab 退出回收站态
 *   Q3 COS 改归属: 共用车型源、成功迁移、找不到车型给可读原因、照片板块索引对齐
 *   Q4 资产身份归一: 哈希视频跨目录合一条, 中文同名视频不误合, 照片按路径
 *   Q4b 合并链 liveAssetsOf → mergeAssets → registryAssets → _applyKnownCloudState 不再双行
 *   Q5 notifyMediaChange 统一广播: 导出、可见页刷新、最后变更留痕、三个 COS 回调都广播
 *   Q6 反馈 AI: 诊断上下文采集/携带/拼入描述, 服务端五层定位报告与置信度约束
 *
 * 运行: node tests/test_v103520_seven_fixes.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const H = require('./e2e_harness.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

const MEDIA_SRC = fs.readFileSync(path.join(ROOT, 'js', '13-media-library.js'), 'utf8');
const SYNC_SRC = fs.readFileSync(path.join(ROOT, 'js', '05-sync.js'), 'utf8');
const COS_SRC = fs.readFileSync(path.join(ROOT, 'js', '16-cos-browser.js'), 'utf8');
const FEEDBACK_SRC = fs.readFileSync(path.join(ROOT, 'js', '10-feedback.js'), 'utf8');
const DEMO_SRC = fs.readFileSync(path.join(ROOT, 'demo.html'), 'utf8');
const PY_SRC = fs.readFileSync(path.join(ROOT, 'scripts', 'process_media_delete_queue.py'), 'utf8');

/* ---------- 媒体库沙箱: 只装 js/13-media-library.js ---------- */
function makeEl() {
  const el = {
    innerHTML: '', textContent: '', value: '', className: '', style: {}, dataset: {}, children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild(c) { return c; }, removeChild() {}, remove() {}, focus() {},
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute() { return null; },
    removeAttribute() {}, insertAdjacentHTML() {}, scrollIntoView() {},
    querySelector() { return makeEl(); }, querySelectorAll() { return []; },
    getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 }; },
  };
  return el;
}
function makeDom() {
  const doc = {
    getElementById() { return makeEl(); },
    querySelector() { return makeEl(); },
    querySelectorAll() { return []; },
    createElement() { return makeEl(); },
    addEventListener() {}, removeEventListener() {},
    body: makeEl(), documentElement: makeEl(),
  };
  return doc;
}
function makeMediaEnv(seed) {
  const store = Object.assign({}, seed || {});
  const silent = { log() {}, warn() {}, error() {} };
  const sandbox = {
    document: makeDom(),
    window: {},
    console: silent,
    setTimeout: function () { return 0; },
    clearTimeout: function () {},
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
    fetch: function () { return Promise.reject(new Error('no-net')); },
  };
  sandbox.window.navigator = {};
  sandbox.window.console = silent;
  vm.createContext(sandbox);
  vm.runInContext(MEDIA_SRC, sandbox, { filename: path.join(ROOT, 'js', '13-media-library.js') });
  return { ML: sandbox.window.MediaLibrary, window: sandbox.window, localStorage: sandbox.localStorage, store, sandbox };
}

/* ============================================================
 * Q1 同步自检: 删除队列三态
 * ========================================================== */
section('Q1 同步自检「云端待清理删除队列」三态判定');
(function () {
  const ctx = { console: { log() {} } };
  vm.createContext(ctx);
  /* 注意: 顶层 const 不会挂到沙箱 globalThis 上, 必须用同一次/后续 script 求值取出,
   * 否则 grace=undefined 会让 29/31 分钟两条边界都用 NaN 时间, 假通过。 */
  vm.runInContext(H.extractNamedBlock(SYNC_SRC, 'DIAG_DELETE_QUEUE_GRACE_MS'), ctx);
  vm.runInContext(H.extractNamedBlock(SYNC_SRC, '_diagDeleteQueueVerdict'), ctx);
  const verdict = ctx._diagDeleteQueueVerdict;
  const grace = vm.runInContext('DIAG_DELETE_QUEUE_GRACE_MS', ctx);
  check('Q1a 纯函数已实现', typeof verdict === 'function');
  check('Q1b 宽限期 30 分钟(2 个消费周期)', grace === 30 * 60 * 1000, String(grace));

  const now = Date.UTC(2026, 11, 20, 8, 0, 0);

  const empty = verdict([], now);
  check('Q1c 空队列 → 正常且无待清理项', empty.ok === true && empty.pending === 0 && /无待清理项/.test(empty.detail));

  const doneOnly = verdict([{ path: 'vehicle_images/A/a.jpg', status: 'done', at: now - 3600e3 }], now);
  check('Q1d 只有 done 项 → 正常(不再误报异常)', doneOnly.ok === true && doneOnly.pending === 0);

  const queued = verdict([{ path: 'vehicle_images/A/a.jpg', status: 'pending', at: now - 5 * 60000 }], now);
  check('Q1e 排队 5 分钟 → 正常(排队不等于失败)', queued.ok === true && queued.oldestWaitMin === 5,
    JSON.stringify(queued));

  const isoQueued = verdict([{ path: 'vehicle_images/A/a.jpg', status: 'pending', at: new Date(now - 12 * 60000).toISOString() }], now);
  check('Q1f ISO 字符串时间也能算出等待分钟(旧版 Number() 恒 NaN)',
    isoQueued.ok === true && isoQueued.oldestWaitMin === 12, JSON.stringify(isoQueued));

  const staleEdge = verdict([{ path: 'vehicle_images/A/a.jpg', status: 'pending', at: now - (grace - 60000) }], now);
  check('Q1g 29 分钟 → 仍在宽限内, 判正常', staleEdge.ok === true, JSON.stringify(staleEdge));

  const stale = verdict([{ path: 'vehicle_images/A/a.jpg', status: 'pending', at: now - (grace + 60000) }], now);
  check('Q1h 31 分钟 → 判滞留异常并给出 Actions 指引',
    stale.ok === false && stale.stale === 1 && /滞留/.test(stale.detail) && /Media Hard Delete/.test(stale.detail),
    JSON.stringify(stale));

  const isoStale = verdict([{ path: 'vehicle_images/A/a.jpg', status: 'pending', at: new Date(now - 40 * 60000).toISOString(), processedAt: new Date(now - 40 * 60000).toISOString() }], now);
  check('Q1i processedAt 为 ISO 同时判滞留', isoStale.ok === false && isoStale.stale === 1 && isoStale.oldestWaitMin === 40,
    JSON.stringify(isoStale));

  const errored = verdict([{ path: 'vehicle_videos/B/b.mp4', status: 'error', at: now - 60000, tries: 3, result: 'HTTP 403' }], now);
  check('Q1j 真实失败 → 异常且给重试入口与错误摘要',
    errored.ok === false && errored.errored === 1 && /重试提交/.test(errored.detail) && /HTTP 403/.test(errored.detail),
    JSON.stringify(errored));

  /* 现场那条: COS 已删、飞书 403 的老 item 若仍以 pending 挂着, 不应把 App 打成"异常失败"
   * (它会在宽限期内被 Action 消费; 超时仍会报滞留, 属于该报的)。 */
  const live = verdict([{ path: 'vehicle_videos/零跑Leapmotor-B10/零跑零跑_零跑B10.mp4', status: 'pending', at: now - 3 * 60000 }], now);
  check('Q1k 现场 1 项排队(未超时) → 不再判异常', live.ok === true && live.pending === 1, JSON.stringify(live));

  check('Q1l 自检调用已切到三态函数, 不再用 qPending===0 硬判', /_diagDeleteQueue\(_ML\)/.test(SYNC_SRC) && !/add\('云端待清理删除队列',\s*qPending === 0/.test(SYNC_SRC));
  check('Q1m 媒体库未就绪时自检不抛错', /deleteQueueItems/.test(SYNC_SRC) && /typeof _ML/.test(SYNC_SRC));
})();

/* ============================================================
 * Q1b 云端消费脚本: 飞书副本失败不否决主删除
 * ========================================================== */
section('Q1b 云端媒体硬删脚本容错(飞书副本 403 不再卡死队列)');
(function () {
  const idxCos = PY_SRC.indexOf('# 1) COS');
  const idxFs = PY_SRC.indexOf('# 2) 飞书云盘');
  const idxGh = PY_SRC.indexOf('# 3) GitHub');
  check('Q1b1 段落顺序仍为 COS → 飞书 → GitHub', idxCos > -1 && idxFs > idxCos && idxGh > idxFs);

  const fsBlock = PY_SRC.slice(idxFs, idxGh);
  check('Q1b2 飞书删除被 try/except 包住(旧版裸调用直接冒泡)', /try:[\s\S]*feishu\.delete\([\s\S]*except Exception as e:/.test(fsBlock));
  check('Q1b3 失败降级为残余登记, 不 return False', /feishu_residual/.test(fsBlock) && /未删除/.test(fsBlock) && !/return False/.test(fsBlock));
  check('Q1b4 残余写回 item 供运维追踪', /item\['_feishuResidual'\]/.test(fsBlock));

  /* 真跑一次: COS 已不存在 + 飞书 DELETE 403 + 无 Release 资产 → 必须判 ok */
  const driver = `
import sys, json, types, os
sys.path.insert(0, os.path.join(os.getcwd(), 'scripts'))
import process_media_delete_queue as M

class Feishu403:
    def child(self, parent, name, kind):
        return {'token': 'tok-' + str(name)}
    def delete(self, token):
        raise RuntimeError('HTTP Error 403: Forbidden')

M.cos_head = lambda key: False
M.cos_delete = lambda key: None
M.cached_assets = lambda: {}
M.load_release_map = lambda: {'map': {}}
M.gh_api = lambda *a, **k: {}
M.log = lambda *a, **k: None

item = {'path': 'vehicle_videos/零跑Leapmotor-B10/零跑零跑_零跑B10.mp4'}
ok, msg = M.handle_item(item, Feishu403(), 'folder-token', {'map': {}}, False)
print(json.dumps({'ok': ok, 'msg': msg, 'residual': item.get('_feishuResidual') or ''}, ensure_ascii=False))
`;
  let out = null, err = '';
  try {
    out = execFileSync('python3', ['-c', driver], { cwd: ROOT, encoding: 'utf8' });
  } catch (e) {
    err = (e.stderr || e.message || '').toString();
  }
  let rec = null;
  if (out) { try { rec = JSON.parse(out.trim().split('\n').pop()); } catch (e) { err = 'JSON 解析失败: ' + out; } }
  check('Q1b5 真实执行: 飞书 403 时整条仍判成功(COS 主源已不存在)', !!rec && rec.ok === true, err || (out || ''));
  check('Q1b6 残余原因被记录下来', !!rec && /403/.test(rec.residual || ''), rec && rec.residual);
  check('Q1b7 消息里明确标注副本未删', !!rec && /飞书副本:未删除/.test(rec.msg || ''), rec && rec.msg);
})();

/* ============================================================
 * Q2 「我的」页回收站
 * ========================================================== */
section('Q2 「我的」页回收站入口');
(function () {
  const env = makeMediaEnv();
  const ML = env.ML;

  check('Q2a demo.html 我的页有回收站入口(内联 onclick 必须走 MediaLibrary 命名空间)',
    /id="menu-trash"/.test(DEMO_SRC) && /onclick="MediaLibrary\.openTrash\(\)"/.test(DEMO_SRC));
  check('Q2b 入口带角标与说明位', /id="trash-badge-my"/.test(DEMO_SRC) && /id="trash-hint-my"/.test(DEMO_SRC));
  check('Q2c 入口位于「我的」页屏幕内', (function () {
    const s = DEMO_SRC.indexOf('id="screen-my"');
    const e = DEMO_SRC.indexOf('id="menu-trash"');
    const next = DEMO_SRC.indexOf('id="screen-', s + 5);
    return s > -1 && e > s && (next === -1 || e < next);
  })());

  const apiNames = ['openTrash', 'closeTrash', 'exitTrash', 'myTrashCount', 'refreshBadges', 'openRecycleBin'];
  apiNames.forEach(function (n) {
    check('Q2d MediaLibrary.' + n + ' 已导出', typeof ML[n] === 'function', typeof ML[n]);
  });

  /* 幂等: 已在回收站态再点入口, 仍应停在回收站(不能 toggle 出去) */
  let screen = '';
  const sandbox = env.sandbox;
  sandbox.showScreen = function (id) { screen = id; };
  sandbox.canEdit = function () { return true; };
  sandbox._renderVehicleDetail = function () {};
  sandbox.updateMyInfo = function () {};

  ML.openTrash();
  const s1 = screen;
  ML.openTrash();
  const s2 = screen;
  check('Q2e 从「我的」页进入回收站(切到资源库页)', s1 === 'screen-media-library' && s2 === 'screen-media-library', s1 + '/' + s2);

  /* 退出: 来自「我的」页的回收站应回到我的页 */
  ML.exitTrash();
  check('Q2f 退出回收站回到「我的」页', screen === 'screen-my', screen);

  /* 资源库 Tab 应清掉回收站态, 不让人卡在回收站里 */
  check('Q2g open() 会退出回收站态', /_trashMode = false;[\s\S]{0,80}_trashBackToMy = false;/.test(MEDIA_SRC));
  check('Q2h toggleTrash 在回收站态走 exitTrash 而非原地取反', /if\(_trashMode\)\{[\s\S]{0,120}exitTrash\(\)/.test(MEDIA_SRC));

  /* 角标显示修复: .red-dot 默认 display:none, 必须加 .show */
  check('Q2i 角标用 .show 类(旧版 toggle hidden 逻辑反掉)', /classList\.toggle\('show'/.test(MEDIA_SRC));
  check('Q2j css 中 .red-dot 靠 .show 显示', /\.red-dot\.show/.test(fs.readFileSync(path.join(ROOT, 'css', 'app.css'), 'utf8')));

  /* 角标数字 = 媒体回收站 + 车型回收站 */
  const cnt = ML.myTrashCount();
  check('Q2k 回收站计数可计算(空库为 0)', typeof cnt === 'number' && cnt === 0, String(cnt));

  /* updateMyInfo 打开我的页时刷新角标 */
  const authSrc = fs.readFileSync(path.join(ROOT, 'js', '02-auth.js'), 'utf8');
  check('Q2l updateMyInfo 联动刷新回收站角标', /MediaLibrary\.refreshBadges\(\)/.test(authSrc));
})();

/* ============================================================
 * Q3 COS 改归属
 * ========================================================== */
section('Q3 COS 改归属车型');
(function () {
  const env = makeMediaEnv();
  const ML = env.ML;

  check('Q3a MediaLibrary.vehiclesList 已导出, 供 COS 下拉共用', typeof ML.vehiclesList === 'function');
  check('Q3b COS 车型下拉优先走台账数据源', /MediaLibrary\.vehiclesList/.test(COS_SRC));
  check('Q3c 失败提示展示 detail 而非裸 error', /r\.detail \|\| r\.error/.test(COS_SRC));

  const vs = [
    { id: 'A', display: '车型A', videoPaths: ['media-library/baseline/tcgv_aaaaaa11.mp4'], photoPaths: [] },
    { id: 'B', display: '车型B', videoPaths: [], photoPaths: [] },
    { id: 'C', display: '车型C', videoPaths: [], photoPaths: [], plate: '苏E12345' },
  ];
  env.window.VEHICLES = vs;

  const r1 = ML.onCosObjectReassigned('media-library/baseline/tcgv_aaaaaa11.mp4', 'B');
  check('Q3d 改归属成功', r1 && r1.ok === true, JSON.stringify(r1));
  check('Q3e 旧车型引用被摘除', vs[0].videoPaths.length === 0, JSON.stringify(vs[0].videoPaths));
  check('Q3f 新车型引用已挂上', vs[1].videoPaths.length === 1 && vs[1].videoPaths[0].indexOf('tcgv_aaaaaa11') > -1, JSON.stringify(vs[1].videoPaths));

  const r2 = ML.onCosObjectReassigned('media-library/baseline/tcgv_aaaaaa11.mp4', 'B');
  check('Q3g 重复改归同一车型不产生重复引用', r2 && r2.ok === true && vs[1].videoPaths.length === 1, JSON.stringify(vs[1].videoPaths));

  const r3 = ML.onCosObjectReassigned('media-library/baseline/tcgv_aaaaaa11.mp4', '不存在ID');
  check('Q3h 目标车型不在台账 → 返回可读 detail', r3 && r3.ok === false && r3.error === 'vehicle_not_found' && /不在当前台账/.test(r3.detail || ''), JSON.stringify(r3));

  const r4 = ML.onCosObjectReassigned('', 'B');
  check('Q3i 空 key 被前置拦下', r4 && r4.ok === false, JSON.stringify(r4));

  /* 照片改归属: 板块/标签下标必须与 photoPaths 对齐, 否则详情页照片分区错乱 */
  const vs2 = [
    { id: 'P1', display: '照片车1', photoPaths: ['vehicle_images/P1/x.jpg', 'vehicle_images/P1/y.jpg'], photoSections: ['exterior', 'interior'], photoLabels: ['正前', '中控'], videoPaths: [] },
    { id: 'P2', display: '照片车2', photoPaths: [], photoSections: [], photoLabels: [], videoPaths: [] },
  ];
  env.window.VEHICLES = vs2;
  const r5 = ML.onCosObjectReassigned('vehicle_images/P1/y.jpg', 'P2');
  check('Q3j 照片改归属成功', r5 && r5.ok === true, JSON.stringify(r5));
  check('Q3k 源车下标已同步收缩', vs2[0].photoPaths.length === 1 && vs2[0].photoSections.length === 1 && vs2[0].photoLabels.length === 1,
    JSON.stringify({ p: vs2[0].photoPaths, s: vs2[0].photoSections, l: vs2[0].photoLabels }));
  check('Q3l 目标车下标与路径等长', vs2[1].photoPaths.length === 1 && vs2[1].photoSections.length === vs2[1].photoPaths.length && vs2[1].photoLabels.length === vs2[1].photoPaths.length,
    JSON.stringify({ p: vs2[1].photoPaths, s: vs2[1].photoSections, l: vs2[1].photoLabels }));
})();

/* ============================================================
 * Q4 资产身份归一
 * ========================================================== */
section('Q4 视频资产身份归一(解决「一个云端一个待入库」)');
(function () {
  const env = makeMediaEnv();
  const ML = env.ML;
  const id = ML.assetIdentity;

  check('Q4a 哈希视频跨目录同身份',
    id('media-library/baseline/tcgv_abc123def.mp4') === id('vehicle_videos/某车/tcgv_abc123def.mp4') &&
    id('media-library/baseline/tcgv_abc123def.mp4') === id('tcgv_abc123def.mp4'), id('tcgv_abc123def.mp4'));
  check('Q4b 中文命名视频按完整路径区分(不误合不同车的同名视频)',
    id('vehicle_videos/C/零跑零跑_零跑B10.mp4') !== id('vehicle_videos/D/零跑零跑_零跑B10.mp4'));
  check('Q4c 照片一律按完整路径', id('vehicle_images/A/x.jpg') !== id('vehicle_images/B/x.jpg'));
  check('Q4d 空值安全', id('') === '' && id(null) === '');

  const vs = [
    { id: 'A', display: '车A', videoPaths: ['media-library/baseline/tcgv_abc123def.mp4'], photoPaths: [] },
    { id: 'B', display: '车B', videoPaths: ['vehicle_videos/车B/tcgv_abc123def.mp4'], photoPaths: [] },
  ];
  const live = ML.liveAssetsOf(vs);
  check('Q4e 两台车引用同一视频的两种形态 → 只出一条', live.length === 1, JSON.stringify(live.map(function (a) { return a.path; })));
  check('Q4f 归并后仍保留多车共享关系', live[0] && live[0].vehicles.length === 2, live[0] && JSON.stringify(live[0].vehicles));

  const staticList = [{ path: 'tcgv_abc123def.mp4', kind: 'video', sizeText: '1 MB', status: 'new', cloudState: 'absent', vehicles: [] }];
  const merged = ML.mergeAssets(staticList, live);
  check('Q4g 静态索引裸名 + 实时引用完整键 → 合成一条', merged.length === 1, JSON.stringify(merged.map(function (a) { return a.path; })));
  check('Q4h 合成后保留别名, 删改仍能落到真实 key', merged[0] && Array.isArray(merged[0].aliases) && merged[0].aliases.length >= 2,
    merged[0] && JSON.stringify(merged[0].aliases));

  /* 登记表形态与车型引用形态不同 → 不应被当成"未被引用"再出一条 */
  env.localStorage.setItem('tcg_media_registry_v1', JSON.stringify({
    'media-library/baseline/tcgv_abc123def.mp4': { path: 'media-library/baseline/tcgv_abc123def.mp4', kind: 'video', vehicleId: 'A', at: Date.now() },
  }));
  const env2 = makeMediaEnv({ 'tcg_media_registry_v1': JSON.stringify({
    'media-library/baseline/tcgv_abc123def.mp4': { path: 'media-library/baseline/tcgv_abc123def.mp4', kind: 'video', vehicleId: 'A', at: Date.now() },
  }) });
  const rows = env2.ML.registryRows();
  const reg = env2.ML.registryAssets(rows, vs);
  check('Q4i 已被车型引用(另一形态)的登记资产不再重复出行', reg.length === 0, JSON.stringify(reg.map(function (r) { return r.path; })));

  /* 云端状态: 云端记 baseline 形态, 资产按裸名进来, 也判 present, 且 new → ok */
  const env3 = makeMediaEnv();
  env3.ML._setCloudForTest({ at: Date.now(), checked: true, photos: 0, videos: 1, byPath: { 'media-library/baseline/tcgv_abc123def.mp4': { size: 100 } }, orphans: [] });
  const applied = env3.ML._applyKnownCloudState([{ path: 'tcgv_abc123def.mp4', kind: 'video', status: 'new', cloudState: 'absent' }]);
  check('Q4j 云端按身份命中 → 归一为 present', applied[0] && applied[0].cloudState === 'present', JSON.stringify(applied[0]));
  check('Q4k 已登记/在云端的新增资产不再标「待入库」', applied[0] && applied[0].status !== 'new', applied[0] && applied[0].status);
})();

/* ============================================================
 * Q5 三处统一广播
 * ========================================================== */
section('Q5 车辆详情 / 资源库 / COS 统一联动');
(function () {
  const env = makeMediaEnv();
  const ML = env.ML;
  check('Q5a notifyMediaChange 已导出', typeof ML.notifyMediaChange === 'function');
  check('Q5b TCG_LAST_MEDIA_CHANGE 可直接观察', (function () {
    ML.notifyMediaChange('unit-test');
    const m = env.window.TCG_LAST_MEDIA_CHANGE;
    return !!m && m.reason === 'unit-test' && typeof m.at === 'number';
  })(), JSON.stringify(env.window.TCG_LAST_MEDIA_CHANGE));

  let refreshedMedia = 0, refreshedCos = 0, detailHit = 0, badges = 0;
  ML.refresh = function () { refreshedMedia++; };
  ML.refreshBadges = function () { badges++; };
  env.window.CosBrowser = { refresh: function () { refreshedCos++; } };
  env.window._renderVehicleDetail = function () { detailHit++; };

  const origFn = env.window.showScreen;
  let current = 'screen-media-library';
  env.window.document = { querySelectorAll: function () { return []; }, getElementById: function () { return null; } };
  /* 让"当前页"可控: 通过被 stub 的 showScreen 记录 */
  env.window.showScreen = function (id) { current = id; if (origFn) origFn(id); };

  /* 媒体库渲染时能从 DOM 判定当前可见屏; 简化: 直接用 window.__TCG_CURRENT_SCREEN 兜底 */
  ML.notifyMediaChange('t');
  check('Q5c 广播不抛错(模块缺失也安全)', true);

  const callbacks = ['onCosObjectDeleted', 'onCosObjectRenamed', 'onCosObjectReassigned'];
  callbacks.forEach(function (n) {
    const src = MEDIA_SRC.slice(MEDIA_SRC.indexOf('function ' + n));
    const body = src.slice(0, src.indexOf('\n}'));
    check('Q5d ' + n + ' 内触发统一广播', /notifyMediaChange\(/.test(body));
  });
  check('Q5e _cosPersistChanged 内触发统一广播', (function () {
    const src = MEDIA_SRC.slice(MEDIA_SRC.indexOf('function _cosPersistChanged'));
    return /notifyMediaChange\(/.test(src.slice(0, src.indexOf('\n}')));
  })());
  check('Q5f 回收站恢复后也会广播', (function () {
    const src = MEDIA_SRC.slice(MEDIA_SRC.indexOf('function restoreFromTrash'));
    return /notifyMediaChange\('trash-restore'\)/.test(src.slice(0, src.indexOf('\n}')));
  })());
})();

/* ============================================================
 * Q6 问题反馈 AI 集中度
 * ========================================================== */
section('Q6 问题反馈 AI 智能化');
(function () {
  check('Q6a 前端有诊断上下文采集器', /function collectFeedbackDiagnostics/.test(FEEDBACK_SRC) &&
    /window\.TCGFeedbackDiag/.test(FEEDBACK_SRC));
  check('Q6b 采集覆盖现场关键状态', ['当前页面', '删除队列', '回收站', '媒体台账', 'COS'].every(function (k) {
    return FEEDBACK_SRC.indexOf(k) > -1;
  }));
  check('Q6c 提交对象携带诊断上下文', /diagnostics:\s*diagText/.test(FEEDBACK_SRC));
  check('Q6d 飞书问题描述拼入固定标记块', /\[诊断上下文\]/.test(FEEDBACK_SRC));
  check('Q6e 离线缓存重提也带当时的现场', /\[诊断上下文\][\s\S]{0,120}fb\.diagnostics/.test(FEEDBACK_SRC));
  check('Q6f 表单可展开展示现场诊断', /toggleFeedbackDiag/.test(FEEDBACK_SRC) && /id="fb-diag-full"/.test(FEEDBACK_SRC));

  const PF = require('../scripts/process_feedback.js');
  check('Q6g 服务端可作为纯函数模块 require', !!PF && typeof PF.composePlan === 'function');

  const sp = PF.splitDiagnostics('视频显示两个\n\n[诊断上下文]\n当前页面: screen-media-library\n删除队列: 1项排队');
  check('Q6h 描述与诊断可拆分', sp.issue === '视频显示两个' && /删除队列/.test(sp.diagnostics), JSON.stringify(sp));
  const sp2 = PF.splitDiagnostics('老反馈没有诊断块');
  check('Q6i 老反馈(无诊断块)兼容', sp2.issue === '老反馈没有诊断块' && sp2.diagnostics === '');

  check('Q6j 无现场 → 置信度最高只能到中', PF.clampConfidence('高', false) === '中');
  check('Q6k 有现场 → 允许高置信', PF.clampConfidence('高', true) === '高');

  const plan = PF.composePlan({
    classification: ['媒体', '资源库'],
    evidence: ['两台车引用同一视频'],
    rootCause: '路径形态未归一',
    solution: ['按资产身份归并'],
    verification: ['资源库只显示一条'],
    risks: ['中文同名视频误合并'],
    confidence: '高',
    needInfo: ['是否还有第二段视频'],
  }, true);
  check('Q6l 摘要含归类/根因/对策/置信度', ['【归类】', '【根因】', '【对策】', '【置信度】'].every(function (k) { return plan.summary.indexOf(k) > -1; }), plan.summary);
  check('Q6m 定位报告五层结构齐全', ['【证据层】', '【定位层】', '【方案层】', '【验证层】', '【风险层】'].every(function (k) { return plan.positionReport.indexOf(k) > -1; }), plan.positionReport);
  check('Q6n 待补信息单列', /【待补信息】/.test(plan.positionReport));
  check('Q6o 方案文本与定位报告都在', !!plan.solution && plan.solution.length > 0 && plan.hasDiagnostics === true);

  const rule = PF.ruleBasedAnalysis('媒体', '视频重复显示', 'android', '10.35.20', '当前页面: screen-media-library\n删除队列: 1项排队');
  check('Q6p 规则兜底也引用现场证据', /【现场证据】/.test(rule) && /screen-media-library/.test(rule), rule);
  check('Q6q AI 定位报告字段仍写入(键名不变)', /'AI定位报告'/.test(fs.readFileSync(path.join(ROOT, 'scripts', 'process_feedback.js'), 'utf8')));
})();

console.log('\n============================================');
console.log('  通过 ' + pass + ' / 失败 ' + fail);
if (fail) {
  console.log('  V10.35.20 七项修复回归存在失败项');
  process.exit(1);
}
console.log('  V10.35.20 七项修复 回归全部通过');
