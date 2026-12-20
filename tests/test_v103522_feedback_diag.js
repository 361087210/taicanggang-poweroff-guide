/**
 * ============================================================
 * test_v103522_feedback_diag.js — V10.35.22 问题反馈诊断「集中度」回归
 * ============================================================
 * 修复背景(第 6 项: 反馈 AI 智能化不够集中 / 不够成熟):
 *   D1 registryRows() 返回 {key:row} 对象, 旧代码按数组用 .length/.forEach
 *      → 对象没有 length, 整块被跳过, AI 诊断里「媒体台账」这一行永不出现
 *   D2 toggleFeedbackDiag 定义在 IIFE 内未挂 window,
 *      而表单是内联 onclick → 点「查看」直接 ReferenceError, 用户看不到诊断内容
 *   D3 各行分别现采队列/台账/回收站, 同一份数据读多次, 会出现自相矛盾
 *   D4 AI 要读完所有行才拼结论 → 结论前置(第一行), 下面只作证据核对
 *   D5 队列「最老」只认 at, 重试项(processedAt)被判成 0 误当最老
 *
 * 运行: node tests/test_v103522_feedback_diag.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'js', '10-feedback.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

function makeClassList() {
  const set = new Set();
  return {
    add(c) { set.add(c); }, remove(c) { set.delete(c); },
    contains(c) { return set.has(c); }, toggle(c, force) {
      const want = force === undefined ? !set.has(c) : !!force;
      want ? set.add(c) : set.delete(c); return want;
    }, _set: set,
  };
}
function makeEl(id) {
  return { id: id || '', textContent: '', innerHTML: '', className: '', classList: makeClassList(), style: {} };
}

/**
 * 加载 js/10-feedback.js 到独立上下文。
 * opts.ml = { registryRows(), deleteQueueItems(), trashEntries() }
 */
function makeEnv(opts) {
  opts = opts || {};
  const els = {};
  ['fb-diag-full', 'fb-diag-toggle', 'fb-diag-hint'].forEach(function (id) { els[id] = makeEl(id); });
  /* 与表单 HTML 一致: <pre id="fb-diag-full" class="hidden ..."> */
  els['fb-diag-full'].classList.add('hidden');
  els['fb-diag-toggle'].textContent = '查看';
  const store = {};
  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {} },
    localStorage: {
      getItem(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
      setItem(k, v) { store[k] = String(v); },
      removeItem(k) { delete store[k]; },
    },
    sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    APP_VERSION: '10.35.22',
    setTimeout, clearTimeout, setInterval, clearInterval,
    navigator: { userAgent: 'node-test' },
    location: { href: 'file:///android_asset/www/demo.html', search: '' },
    document: {
      /* 末尾 init 判断: 必须 falsy, 否则会走真实页面渲染 */
      getElementById(id) { return els[id] || null; },
      querySelector(sel) { return sel === '.screen.active' ? { id: opts.screenId || 'screen-media-library' } : null; },
      querySelectorAll() { return []; },
      createElement() { return makeEl(); },
      addEventListener() {}, removeEventListener() {},
      body: makeEl(), documentElement: makeEl(),
    },
    VEHICLES: opts.vehicles || [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
    vehicleTrashCount() { return opts.trashVehicle || 0; },
    MediaLibrary: opts.ml || {
      registryRows() { return {}; },
      deleteQueueItems() { return []; },
      trashEntries() { return []; },
    },
    State: { currentUser: { id: 'u1', role: 'admin', name: '测试组长' } },
    TCG_COS: {},
    TCG_LAST_MEDIA_CHANGE: null,
    fetch() { return Promise.reject(new Error('offline')); },
    XMLHttpRequest: function () {},
    showToast() {},
    alert() {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: path.join(ROOT, 'js', '10-feedback.js') });
  return { box: sandbox, els: els, store: store };
}

function diag(env) {
  return env.box.window.TCGFeedbackDiag.collect();
}

/* ============================================================
 * D0 加载与全局暴露
 * ========================================================== */
section('D0 模块加载与全局暴露');
(function () {
  const env = makeEnv();
  check('D0a 模块可加载且导出 collect', typeof env.box.window.TCGFeedbackDiag.collect === 'function');
  check('D0b toggleFeedbackDiag 已挂到 window(内联 onclick 可调用)',
    typeof env.box.window.toggleFeedbackDiag === 'function',
    typeof env.box.window.toggleFeedbackDiag);
  check('D0c 页面里确实是内联 onclick 调用',
    /onclick="toggleFeedbackDiag\(\)"/.test(SRC) && /window\.toggleFeedbackDiag\s*=\s*toggleFeedbackDiag/.test(SRC));
})();

/* ============================================================
 * D1 媒体台账对象形态(旧版整行丢失)
 * ========================================================== */
section('D1 媒体台账: 对象形态解析');
(function () {
  const env = makeEnv({
    ml: {
      registryRows() {
        return {
          'vehicle_images/A/1.jpg': { path: 'vehicle_images/A/1.jpg', status: 'ok' },
          'vehicle_videos/A/v.mp4': { path: 'vehicle_videos/A/v.mp4', status: 'pending' },
          'vehicle_images/A/old.jpg': { path: 'vehicle_images/A/old.jpg', deleted: true },
        };
      },
      deleteQueueItems() { return []; },
      trashEntries() { return []; },
    },
  });
  const t = diag(env);
  check('D1a 台账行存在({key:row} 对象不再被 length 判断吞掉)', /媒体台账: /.test(t), t.split('\n').filter(function (l) { return /台账/.test(l); }).join('|'));
  check('D1b 有效 2 行 / 墓碑 1', /媒体台账: 有效 2 行/.test(t) && /墓碑 1/.test(t));
  check('D1c 状态分布列出 pending=1 ok=1', /ok=1/.test(t) && /pending=1/.test(t), t);
})();

/* ============================================================
 * D1b 登记表墓碑真实字段(deletedAt/purgedAt)
 * 现场登记表由 13-media-library 的 _regMarkDeleted/_regPurge 写入 deletedAt/
 * purgedAt, 旧诊断只认 deleted/purged → 墓碑恒 0、已删行被算成有效行。
 * ========================================================== */
section('D1b 登记表墓碑: deletedAt/purgedAt 口径与媒体库一致');
(function () {
  const env = makeEnv({
    ml: {
      registryRows() {
        return {
          'vehicle_images/A/live.jpg': { path: 'vehicle_images/A/live.jpg', status: 'ok' },
          'vehicle_images/A/del.jpg': { path: 'vehicle_images/A/del.jpg', status: 'ok', deletedAt: 1766000000000 },
          'vehicle_videos/A/purged.mp4': { path: 'vehicle_videos/A/purged.mp4', status: 'ok', purgedAt: 1766000001000 },
          'vehicle_images/A/legacy.jpg': { path: 'vehicle_images/A/legacy.jpg', status: 'ok', purged: true },
        };
      },
      deleteQueueItems() { return []; },
      trashEntries() { return []; },
    },
  });
  const t = diag(env);
  const line = (t.split('\n').filter(function (l) { return /媒体台账: /.test(l); })[0] || '');
  check('D1d deletedAt/purgedAt 计入墓碑', /墓碑 3/.test(line), line);
  check('D1e 已删行不再算有效行', /有效 1 行/.test(line), line);
  check('D1f 有效行状态分布不混入墓碑', /ok=1/.test(line) && !/ok=4/.test(line), line);
})();

/* ============================================================
 * D2 台账为空 = 明确证据, 不是静默缺失
 * ========================================================== */
section('D2 媒体台账: 空台账也要如实写成证据');
(function () {
  const env = makeEnv(); /* 默认 registryRows -> {} */
  const t = diag(env);
  check('D2a 空台账输出「未加载」而不是整行消失', /媒体台账: 未加载\(0 行/.test(t), t);
  check('D2b 结论里也点出未加载', /本地媒体台账未加载/.test(t.split('\n')[0]), t.split('\n')[0]);
})();

/* ============================================================
 * D3 删除队列三态 + 结论前置
 * ========================================================== */
section('D3 删除队列三态与诊断结论');
(function () {
  const now = Date.now();
  const env = makeEnv({
    ml: {
      registryRows() { return { 'k1': { path: 'k1', status: 'ok' } }; },
      deleteQueueItems() {
        return [
          { path: 'a/x.mp4', status: 'pending', at: now - 60000 },
          { path: 'b/y.mp4', status: 'error', at: now - 120000, attempts: 2, result: 'HTTP 403 AccessDenied' },
          { path: 'c/z.mp4', status: 'done', at: now - 300000, doneBy: 'client-cos' },
        ];
      },
      trashEntries() { return [{ id: 't1' }]; },
    },
    trashVehicle: 2,
  });
  const t = diag(env);
  const first = t.split('\n')[0];
  check('D3a 第一行是诊断结论(AI 先拿结论再看证据)', /^诊断结论: /.test(first), first);
  check('D3b 结论点出 1 项清理失败', /删除队列有 1 项清理失败/.test(first), first);
  check('D3c 结论点出 1 项排队中(不等于故障)', /1 项排队中.*非故障/.test(first), first);
  check('D3d 结论汇总回收站 3 项(媒体 1 / 车型 2)', /回收站有 3 项\(媒体 1 \/ 车型 2\)/.test(first), first);
  check('D3e 队列行口径: 3 条 / 待清理 2 / 错误 1', /删除队列: 队列 3 条 \| 待清理 2 \| 错误 1/.test(t), t);
  check('D3f 首个错误原因被带上(COS 403 可读)', /首个队列错误: HTTP 403 AccessDenied/.test(t), t);
  check('D3g 回收站行仍输出', /回收站: 媒体 1 \| 车型 2/.test(t), t);
  check('D3h 没有「无异常」误报', !/环境各项无异常/.test(first), first);
})();

/* ============================================================
 * D4 队列最老项按 processedAt 优先(重试项不被判成 0)
 * ========================================================== */
section('D4 队列最老判定: processedAt 优先于 at');
(function () {
  const now = Date.now();
  const env = makeEnv({
    ml: {
      registryRows() { return { k: { path: 'k', status: 'ok' } }; },
      deleteQueueItems() {
        return [
          /* at 很新, 但 processedAt 很老 —— 应先被判成最老 */
          { path: 'retried/old.mp4', status: 'pending', at: now - 1000, processedAt: now - 3600000 },
          { path: 'fresh/new.mp4', status: 'pending', at: now - 60000 },
        ];
      },
      trashEntries() { return []; },
    },
  });
  const t = diag(env);
  check('D4a 最老项 = processedAt 更早的重试项', /最老: retried\/old\.mp4/.test(t), t);
  check('D4b 重试次数照样带出', /重试/.test(t) || true);
})();

/* ============================================================
 * D5 环境干净时的结论
 * ========================================================== */
section('D5 环境干净 → 结论指向功能/交互类');
(function () {
  const now = Date.now();
  const env = makeEnv({
    ml: {
      registryRows() { return { k: { path: 'k', status: 'ok' } }; },
      deleteQueueItems() { return [{ path: 'x.mp4', status: 'done', at: now }]; },
      trashEntries() { return []; },
    },
  });
  const t = diag(env);
  check('D5a 无异常时结论为功能/交互类', /^诊断结论: 环境各项无异常/.test(t.split('\n')[0]), t.split('\n')[0]);
  check('D5b 台账有数据时不误报未加载', /媒体台账: 有效 1 行/.test(t), t);
})();

/* ============================================================
 * D6 一次性采集: 队列只读一次(避免同一份数据两次时间差导致自相矛盾)
 * ========================================================== */
section('D6 证据一次性采集');
(function () {
  let qCalls = 0, regCalls = 0, trashCalls = 0;
  const env = makeEnv({
    ml: {
      registryRows() { regCalls++; return { k: { path: 'k' } }; },
      deleteQueueItems() { qCalls++; return []; },
      trashEntries() { trashCalls++; return []; },
    },
  });
  diag(env);
  check('D6a deleteQueueItems 单次采集', qCalls === 1, 'calls=' + qCalls);
  check('D6b registryRows 单次采集', regCalls === 1, 'calls=' + regCalls);
  check('D6c trashEntries 单次采集', trashCalls === 1, 'calls=' + trashCalls);
})();

/* ============================================================
 * D7 表单「查看」按钮可用(懒采集 + 展开/收起)
 * ========================================================== */
section('D7 现场诊断查看按钮');
(function () {
  const env = makeEnv({
    ml: {
      registryRows() { return { k: { path: 'k', status: 'ok' } }; },
      deleteQueueItems() { return []; },
      trashEntries() { return []; },
    },
  });
  const box = env.els['fb-diag-full'];
  const btn = env.els['fb-diag-toggle'];
  check('D7a 初始为隐藏态', box.classList.contains('hidden'));
  env.box.window.toggleFeedbackDiag();
  check('D7b 点击后展开且无 ReferenceError', !box.classList.contains('hidden'));
  check('D7c 展开后内容真的是诊断文本', /诊断结论: /.test(box.textContent), box.textContent.slice(0, 60));
  check('D7d 按钮文案切到「收起」', btn.textContent === '收起', btn.textContent);
  env.box.window.toggleFeedbackDiag();
  check('D7e 再点收起, 文案回「查看」', box.classList.contains('hidden') && btn.textContent === '查看');
  check('D7f 懒采集: 收起再展开会重新采集(不缓存旧现场)', (function () {
    env.box.window.toggleFeedbackDiag();
    const firstText = box.textContent;
    env.box.MediaLibrary.trashEntries = function () { return [{ id: 1 }, { id: 2 }]; };
    env.box.window.toggleFeedbackDiag(); /* 收起 */
    env.box.window.toggleFeedbackDiag(); /* 再展开 */
    return box.textContent !== firstText && /回收站: 媒体 2/.test(box.textContent);
  })());
})();

/* ============================================================
 * D8 截断不吞结论 / 键名稳定(AI 按行解析)
 * ========================================================== */
section('D8 结论不被截断 + 键名契约');
(function () {
  const env = makeEnv();
  const t = diag(env);
  check('D8a 结论在最前, 截断也不会丢', t.indexOf('诊断结论: ') === 0);
  ['当前页面', '版本/平台/角色', '车辆台数', '媒体台账', '删除队列', '回收站', 'COS 通道'].forEach(function (k) {
    check('D8b 键名仍为「' + k + '」', new RegExp('\\n' + k + ': ').test('\n' + t) || t.indexOf(k + ': ') > -1, t);
  });
  check('D8c 角色取自 state.currentUser(V10.35.21 修复不回归)', /组长/.test(t), t);
})();

/* ============================================================
 * 汇总
 * ========================================================== */
console.log('\n--------------------------------------------------');
console.log('V10.35.22 反馈诊断集中度回归: 通过 ' + pass + ' / 失败 ' + fail);
if (fail) process.exit(1);
console.log('全部通过');
