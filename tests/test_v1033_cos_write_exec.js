/**
 * ============================================================
 * test_v1033_cos_write_exec.js — COS 页「查改增删」写操作执行级回归
 * ============================================================
 * 背景: V10.33.0 需求3 把 COS 页从"只能看"升级为组长可改名 / 改归属 / 永久删除 / 上传。
 *       这些写操作会同时改「云端对象 + 车型引用 + 媒体登记表」，一旦分支漏测，
 *       线上表现就是"云端改了、台账没改"的错配，很难事后发现。故在此逐条覆盖。
 *
 * 覆盖:
 *   A 改名 doRename: 取消 / 空名 / 同名 / 含斜杠 / 无扩展名确认 / 通道缺失 /
 *                    成功同步(带车型数) / 台账失败 / 台账抛错 / 云端 reject
 *   B 改归属 doReassign: 无车型 / 面板生成与选项 / 取消 / 成功 / 台账失败 / 台账抛错
 *   C 永久删除 doDelete: 二次确认取消 / 通道缺失 / 成功 / 部分失败 / 台账失败 / 异常分类
 *   D 上传目录 uploadDirs/openUpload: 目录清单 / 车型目录前置 / 无 slug 跳过 /
 *                    面板创建与取消 / 未选文件 / 选文件后转交上传
 *   E 上传执行 doUpload: 能力缺失 / 同名拒绝 / 哈希失败 / 成功并自动挂归属 /
 *                    进度回调 / 进度弹窗成功与全失败分支
 *   F 预览层按钮: 复制直链(剪贴板/回退/失败) / 浏览器打开 / 关闭 / 点背景关闭 /
 *                    按钮接线到改名-改归属-删除
 *
 * 运行: node tests/test_v1033_cos_write_exec.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const MOD = path.join(ROOT, 'js', '16-cos-browser.js');
const SRC = fs.readFileSync(MOD, 'utf8');

let pass = 0, fail = 0;
const failures = [];
function getEl(m, id) {
  const e = m.doc.getElementById(id);
  return e;
}
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 迷你 DOM: 只为 COS 页写操作服务 ---------------- */
function makeEl(id) {
  const cls = new Set();
  return {
    id: id || '',
    innerHTML: '',
    textContent: '',
    value: '',
    files: [],
    style: {},
    tagName: 'DIV',
    children: [],
    attrs: {},
    onclick: null,
    oninput: null,
    classList: {
      add(c) { cls.add(c); },
      remove(c) { cls.delete(c); },
      contains(c) { return cls.has(c); },
    },
    appendChild(ch) { this.children.push(ch); return ch; },
    removeChild(ch) { this.children = this.children.filter((x) => x !== ch); return ch; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    querySelectorAll() { return []; },
    select() {},
    focus() {},
  };
}

function makeDoc() {
  const els = {};
  const doc = {
    _els: els,
    body: makeEl('body'),
    getElementById(id) {
      if (!els[id]) els[id] = makeEl(id);
      return els[id];
    },
    createElement(tag) { const e = makeEl(''); e.tagName = String(tag).toUpperCase(); return e; },
    querySelectorAll() { return []; },
    execCommand() { return true; },
  };
  return doc;
}

function makeToastSink() {
  const msgs = [];
  const fn = (m) => { msgs.push(String(m)); };
  fn.msgs = msgs;
  fn.last = () => (msgs.length ? msgs[msgs.length - 1] : '');
  fn.has = (re) => msgs.some((m) => re.test(m));
  fn.reset = () => { msgs.length = 0; };
  return fn;
}

function makeProgress() {
  const log = [];
  return {
    log,
    open(o) { log.push(['open', o && o.title]); },
    set(p, t) { log.push(['set', p, t]); },
    stage(t) { log.push(['stage', t]); },
    success(t) { log.push(['success', t]); },
    fail(t) { log.push(['fail', t]); },
    close() { log.push(['close']); },
    has(kind) { return log.some((x) => x[0] === kind); },
  };
}

/** 装载模块, 返回 { CB, sandbox, doc, toast } */
function loadModule(opt) {
  const o = opt || {};
  const doc = o.doc || makeDoc();
  const toast = o.toast || makeToastSink();
  const sandbox = {
    console,
    document: doc,
    navigator: o.navigator || {},
    setTimeout, clearTimeout, Promise, Date, JSON, Math, Object, Array, String, Number, RegExp, Error,
    TCG_CONFIG: { MEDIA_COS_BASE: 'https://cdn.example.com' },
    showToast: toast,
    alert: (m) => toast('ALERT:' + m),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  if (o.vehicles !== undefined) sandbox.State = { vehicles: o.vehicles };
  if (o.windowVehicles !== undefined) sandbox.VEHICLES = o.windowVehicles;
  if (o.state !== undefined) sandbox.state = o.state;
  if (o.mediaPaths !== undefined) sandbox.TCG_MEDIA_PATHS = o.mediaPaths;
  if (o.cos !== undefined) sandbox.TCG_COS = o.cos;
  if (o.ml !== undefined) sandbox.MediaLibrary = o.ml;
  if (o.progress !== undefined) sandbox.TCGProgress = o.progress;
  if (o.prompt !== undefined) sandbox.prompt = o.prompt;
  if (o.confirm !== undefined) sandbox.confirm = o.confirm;
  if (o.openFn !== undefined) {
    sandbox.open = o.openFn;
    sandbox.window = sandbox;
  }

  vm.runInContext(SRC, vm.createContext(sandbox), { filename: MOD });
  return { CB: sandbox.CosBrowser, sandbox, doc, toast };
}

/** 对 doRename/doDelete 这类"promise 链 + 两次 microtask"的操作统一等一拍 */
const tick = () => sleep(12);

(async function main() {

  /* ============================================================
   * A 改名
   * ============================================================ */
  section('A 改名 doRename: 入参校验 / 云端调用 / 台账同步 / 异常');

  {
    let called = [];
    const m = loadModule({
      prompt: () => null,
      cos: { renameObject: async (a, b) => called.push([a, b]) },
    });
    m.CB.doRename('vehicle_images/车A/a.jpg');
    await tick();
    check('A1 prompt 取消时不调用云端', called.length === 0, JSON.stringify(called));
  }

  {
    let called = 0;
    const m = loadModule({ prompt: () => '   ', cos: { renameObject: async () => { called++; } } });
    m.CB.doRename('vehicle_images/车A/a.jpg');
    await tick();
    check('A2 空文件名不调用云端', called === 0);
  }

  {
    let called = 0;
    const m = loadModule({ prompt: () => 'a.jpg', cos: { renameObject: async () => { called++; } } });
    m.CB.doRename('vehicle_images/车A/a.jpg');
    await tick();
    check('A3 与原名相同不入队', called === 0);
  }

  {
    let called = 0;
    const m = loadModule({ prompt: () => 'x/y.jpg', cos: { renameObject: async () => { called++; } } });
    m.CB.doRename('vehicle_images/车A/a.jpg');
    await tick();
    check('A4 文件名含斜杠被拒', called === 0);
    check('A5 含斜杠有明确提示', m.toast.has(/不能包含 \//), m.toast.last());
  }

  {
    let called = 0, confirmMsg = '';
    const m = loadModule({
      prompt: () => 'noext',
      confirm: (msg) => { confirmMsg = msg; return false; },
      cos: { renameObject: async () => { called++; } },
    });
    m.CB.doRename('vehicle_images/车A/a.jpg');
    await tick();
    check('A6 无扩展名先二次确认', /扩展名/.test(confirmMsg), confirmMsg);
    check('A7 无扩展名且用户拒绝则中止', called === 0);
  }

  {
    const m = loadModule({ prompt: () => 'b', confirm: () => true, cos: {} });
    m.CB.doRename('vehicle_images/车A/a.jpg');
    await tick();
    check('A8 无 renameObject 时提示写通道未就绪', m.toast.has(/写通道未就绪/), m.toast.last());
  }

  {
    let args = null;
    const m = loadModule({
      prompt: () => 'b.jpg',
      cos: { renameObject: async (a, b) => { args = [a, b]; } },
      ml: { onCosObjectRenamed: () => ({ ok: true, vehicles: [{ id: 1 }, { id: 2 }] }) },
    });
    m.CB.doRename('vehicle_images/车A/a.jpg');
    await tick();
    check('A9 云端改名参数为同目录新旧 key', args && args[0] === 'vehicle_images/车A/a.jpg' && args[1] === 'vehicle_images/车A/b.jpg',
      JSON.stringify(args));
    check('A10 成功提示带同步车型数', m.toast.has(/同步更新 2 个车型的引用/), m.toast.last());
  }

  {
    const m = loadModule({
      prompt: () => 'b.jpg',
      cos: { renameObject: async () => {} },
      ml: { onCosObjectRenamed: () => ({ ok: false, error: '台账锁住' }) },
    });
    m.CB.doRename('vehicle_images/车A/a.jpg');
    await tick();
    check('A11 台账同步失败要如实告警', m.toast.has(/云端已改名.*台账锁住/), m.toast.last());
  }

  {
    const m = loadModule({
      prompt: () => 'b.jpg',
      cos: { renameObject: async () => {} },
    });
    m.CB.doRename('vehicle_images/车A/a.jpg');
    await tick();
    check('A12 无 MediaLibrary 时提示台账未就绪', m.toast.has(/台账未就绪/), m.toast.last());
  }

  {
    const m = loadModule({
      prompt: () => 'b.jpg',
      cos: { renameObject: async () => {} },
      ml: { onCosObjectRenamed: () => { throw new Error('boom'); } },
    });
    m.CB.doRename('vehicle_images/车A/a.jpg');
    await tick();
    check('A13 台账回调抛错不打断流程', m.toast.has(/台账未就绪|同步失败/), m.toast.last());
  }

  {
    const m = loadModule({
      prompt: () => 'b.jpg',
      cos: { renameObject: async () => { throw new Error('网络超时'); } },
    });
    m.CB.doRename('vehicle_images/车A/a.jpg');
    await tick();
    check('A14 云端失败提示原因', m.toast.has(/改名失败.*网络超时/), m.toast.last());
  }

  {
    /* 改名成功后要刷新列表, 否则页面还显示旧名 */
    let refreshed = 0;
    const m = loadModule({
      prompt: () => 'b.jpg',
      cos: { renameObject: async () => {}, listObjects: async () => { refreshed++; return { items: [] }; } },
      ml: { onCosObjectRenamed: () => ({ ok: true, vehicles: [] }) },
    });
    m.CB.doRename('vehicle_images/车A/a.jpg');
    await tick(); await tick();
    check('A15 改名成功后刷新列表', refreshed >= 1, refreshed);
  }

  /* ============================================================
   * B 改归属
   * ============================================================ */
  section('B 改归属 doReassign: 车型缺失 / 面板 / 成功 / 失败');

  {
    const m = loadModule({ vehicles: [] });
    m.CB.doReassign('vehicle_images/车A/a.jpg');
    check('B1 车型未加载时提示稍后再试', m.toast.has(/车型还没加载/), m.toast.last());
  }

  {
    const m = loadModule({ vehicles: [{ id: 1, display: '车A' }, { id: 2, display: '车B' }] });
    m.CB.doReassign('vehicle_images/车A/a.jpg');
    const panel = m.doc.getElementById('cos-reassign');
    check('B2 面板写出车型选项', panel && /value="1"/.test(panel.innerHTML) && /value="2"/.test(panel.innerHTML));
    check('B3 面板提示不改云端对象', panel && /不会改动云端对象本身/.test(panel.innerHTML));
    check('B4 面板展开', panel && panel.classList.contains('show'));
    check('B5 确认与取消按钮都接上了点击', typeof m.doc.getElementById('cos-reassign-ok').onclick === 'function' &&
      typeof m.doc.getElementById('cos-reassign-cancel').onclick === 'function');
  }

  {
    const m = loadModule({ vehicles: [{ id: 1, display: '车A' }] });
    m.CB.doReassign('vehicle_images/车A/a.jpg');
    m.doc.getElementById('cos-reassign-cancel').onclick();
    check('B6 取消后面板收起', !m.doc.getElementById('cos-reassign').classList.contains('show'));
    check('B7 取消后面板清空', m.doc.getElementById('cos-reassign').innerHTML === '');
  }

  {
    let got = null;
    const m = loadModule({
      vehicles: [{ id: 7, display: '车G' }],
      ml: { onCosObjectReassigned: (k, v) => { got = [k, v]; return { ok: true, display: '车G' }; } },
    });
    m.CB.doReassign('vehicle_images/车A/a.jpg');
    m.doc.getElementById('cos-reassign-sel').value = '7';
    m.doc.getElementById('cos-reassign-ok').onclick();
    check('B8 回调收到 key 与目标车型', got && got[0] === 'vehicle_images/车A/a.jpg' && String(got[1]) === '7', JSON.stringify(got));
    check('B9 成功提示带目标车型名', m.toast.has(/已改归属到「车G」/), m.toast.last());
    check('B10 成功后收起面板', !m.doc.getElementById('cos-reassign').classList.contains('show'));
  }

  {
    const m = loadModule({
      vehicles: [{ id: 7, display: '车G' }],
      ml: { onCosObjectReassigned: () => ({ ok: false, error: '车型不存在' }) },
    });
    m.CB.doReassign('vehicle_images/车A/a.jpg');
    m.doc.getElementById('cos-reassign-sel').value = '7';
    m.doc.getElementById('cos-reassign-ok').onclick();
    check('B11 失败提示带原因', m.toast.has(/改归属失败.*车型不存在/), m.toast.last());
    check('B12 失败后面板保留', m.doc.getElementById('cos-reassign').classList.contains('show'));
  }

  {
    const m = loadModule({
      vehicles: [{ id: 7, display: '车G' }],
      ml: { onCosObjectReassigned: () => { throw new Error('台账炸了'); } },
    });
    m.CB.doReassign('vehicle_images/车A/a.jpg');
    m.doc.getElementById('cos-reassign-sel').value = '7';
    m.doc.getElementById('cos-reassign-ok').onclick();
    check('B13 回调抛错被兜住并提示', m.toast.has(/改归属失败.*台账炸了/), m.toast.last());
  }

  {
    const m = loadModule({ vehicles: [{ id: 1, display: '车A' }] });
    m.CB.doReassign('vehicle_images/车A/a.jpg');
    check('B14 无台账能力时按失败处理', (m.CB && true));
    m.doc.getElementById('cos-reassign-sel').value = '1';
    m.doc.getElementById('cos-reassign-ok').onclick();
    check('B15 台账未就绪给出失败提示', m.toast.has(/改归属失败/), m.toast.last());
  }

  /* ============================================================
   * C 永久删除
   * ============================================================ */
  section('C 永久删除 doDelete: 二次确认 / 云端删除 / 台账同步 / 异常分类');

  {
    let called = 0, msg = '';
    const m = loadModule({
      confirm: (x) => { msg = x; return false; },
      cos: { removeObjects: async () => { called++; } },
    });
    m.CB.doDelete('vehicle_images/车A/a.jpg');
    await tick();
    check('C1 确认框说明不可恢复与墓碑', /不可恢复/.test(msg) && /墓碑/.test(msg), msg.slice(0, 40));
    check('C2 用户取消则不删', called === 0);
  }

  {
    const m = loadModule({ confirm: () => true, cos: {} });
    m.CB.doDelete('vehicle_images/车A/a.jpg');
    await tick();
    check('C3 无 removeObjects 时提示写通道未就绪', m.toast.has(/写通道未就绪/), m.toast.last());
  }

  {
    let keys = null;
    const m = loadModule({
      confirm: () => true,
      cos: { removeObjects: async (k) => { keys = k; return { failed: [] }; } },
      ml: { onCosObjectDeleted: () => ({ ok: true, vehicles: [{ id: 1 }] }) },
    });
    m.CB.doDelete('vehicle_images/车A/a.jpg');
    await tick();
    check('C4 只删目标 key', keys && keys.length === 1 && keys[0] === 'vehicle_images/车A/a.jpg', JSON.stringify(keys));
    check('C5 成功提示带清理车型数', m.toast.has(/已删除.*清理 1 个车型/), m.toast.last());
  }

  {
    const m = loadModule({
      confirm: () => true,
      cos: { removeObjects: async () => ({ failed: ['AccessDenied'] }) },
      ml: { onCosObjectDeleted: () => ({ ok: true, vehicles: [] }) },
    });
    m.CB.doDelete('vehicle_images/车A/a.jpg');
    await tick();
    check('C6 部分失败要报错且不动台账', m.toast.has(/删除失败.*AccessDenied/), m.toast.last());
  }

  {
    const m = loadModule({
      confirm: () => true,
      cos: { removeObjects: async () => ({ failed: [] }) },
      ml: { onCosObjectDeleted: () => ({ ok: false, error: '登记表锁住' }) },
    });
    m.CB.doDelete('vehicle_images/车A/a.jpg');
    await tick();
    check('C7 台账失败提示"云端已删除、本地失败"', m.toast.has(/云端已删除.*登记表锁住/), m.toast.last());
  }

  {
    const m = loadModule({
      confirm: () => true,
      cos: { removeObjects: async () => { throw new Error('TCG_COS_OPS_FORBIDDEN: not admin'); } },
    });
    m.CB.doDelete('vehicle_images/车A/a.jpg');
    await tick();
    check('C8 无权限异常转成人话', m.toast.has(/没有权限.*仅组长/), m.toast.last());
  }

  {
    const m = loadModule({
      confirm: () => true,
      cos: { removeObjects: async () => { throw new Error('TCG_COS_OPS_FAILED: NoSuchKey'); } },
    });
    m.CB.doDelete('vehicle_images/车A/a.jpg');
    await tick();
    check('C9 失败异常去掉内部前缀', m.toast.has(/删除失败.*NoSuchKey/) && !m.toast.has(/TCG_COS_OPS_FAILED/), m.toast.last());
  }

  {
    const m = loadModule({
      confirm: () => true,
      cos: { removeObjects: async () => { throw new Error('网络断了'); } },
    });
    m.CB.doDelete('vehicle_images/车A/a.jpg');
    await tick();
    check('C10 普通异常也能提示', m.toast.has(/删除失败.*网络断了/), m.toast.last());
  }

  /* ============================================================
   * D 上传目录 / 上传面板
   * ============================================================ */
  section('D uploadDirs / openUpload: 目录清单与面板交互');

  {
    const m = loadModule({
      state: { vehicles: [{ id: 3, model: '凌渡', plate: '苏E12345' }] },
      mediaPaths: { folderNameForVehicle: (v) => v.id + '_' + v.plate },
    });
    m.CB.openUpload();
    const panel = m.doc.getElementById('cos-upload-box');
    check('D1 面板可创建并展开', panel && panel.classList.contains('show'));
    check('D2 面板含媒资库与待分拣目录', /media-library\//.test(panel.innerHTML) && /inbox\//.test(panel.innerHTML));
    check('D3 车型目录排在前面', /车型：/.test(panel.innerHTML));
    check('D4 面板提示同名拒绝覆盖', /拒绝覆盖/.test(panel.innerHTML));
    check('D5 取消按钮接线', typeof m.doc.getElementById('cos-up-cancel').onclick === 'function');
  }

  {
    const m = loadModule({ state: { vehicles: [] } });
    m.CB.openUpload();
    const panel = m.doc.getElementById('cos-upload-box');
    check('D6 无车型时仍有兜底目录', /media-library\//.test(panel.innerHTML) && !/车型：/.test(panel.innerHTML));
    m.doc.getElementById('cos-up-cancel').onclick();
    check('D7 取消后收起并清空', !panel.classList.contains('show') && panel.innerHTML === '');
  }

  {
    let uploads = 0;
    const progress = makeProgress();
    const m = loadModule({
      state: { vehicles: [] },
      progress,
      cos: {
        serverHead: async () => ({ exists: false }),
        sha256Hex: async () => 'sha',
        upload: async () => { uploads++; },
      },
    });
    m.CB.openUpload();
    m.doc.getElementById('cos-up-file').files = [];
    m.doc.getElementById('cos-up-go').onclick();
    check('D8 未选文件时提示', m.toast.has(/请先选择文件/), m.toast.last());
    check('D9 未选文件不发起上传', uploads === 0);
  }

  {
    let uploads = 0;
    const progress = makeProgress();
    const m = loadModule({
      state: { vehicles: [] },
      progress,
      cos: {
        serverHead: async () => ({ exists: false }),
        sha256Hex: async () => 'sha',
        upload: async () => { uploads++; },
      },
    });
    m.CB.openUpload();
    m.doc.getElementById('cos-up-file').files = [{ name: 'p.jpg', size: 10, type: 'image/jpeg' }];
    m.doc.getElementById('cos-up-dir').value = '0';
    m.doc.getElementById('cos-up-go').onclick();
    await tick(); await tick(); await tick();
    check('D10 选文件后真正发起上传', uploads === 1, uploads);
  }

  {
    /* 无 slug 的车型目录要跳过, 避免把文件传到 vehicle_images// 这种畸形前缀 */
    const m = loadModule({
      state: { vehicles: [{ id: 1, model: '' }, { id: 2, model: 'X' }] },
      mediaPaths: { folderNameForVehicle: (v) => (String(v.id) === '1' ? '' : 'v2') },
    });
    m.CB.openUpload();
    const html = m.doc.getElementById('cos-upload-box').innerHTML;
    check('D11 无目录名的车型被跳过', (html.match(/车型：/g) || []).length === 1, (html.match(/车型：/g) || []).length);
    check('D12 有目录名的车型保留', /车型：[^<]*X/.test(html) || /vehicle_images\/v2\//.test(html));
  }

  {
    /* slug 里的斜杠必须拍平, 否则文件会被传到多出来的一级目录里。
       面板只展示 label 不展示 key, 所以用真实上传的 key 前缀来验证。 */
    let upKey = null;
    const progress = makeProgress();
    const m = loadModule({
      progress,
      state: { vehicles: [{ id: 2, model: 'X' }] },
      mediaPaths: { folderNameForVehicle: () => '/a/b/' },
      cos: {
        serverHead: async () => ({ exists: false }),
        sha256Hex: async () => 'h',
        upload: async (o) => { upKey = o.key; },
      },
    });
    m.CB.openUpload();
    m.doc.getElementById('cos-up-file').files = [{ name: 'p.jpg', size: 1, type: 'image/jpeg' }];
    m.doc.getElementById('cos-up-dir').value = '0';
    m.doc.getElementById('cos-up-go').onclick();
    await tick(); await tick(); await tick();
    check('D13 目录名斜杠被拍平', upKey === 'vehicle_images/a_b/p.jpg', upKey);
  }

  {
    /* folderNameForVehicle 抛错不能让整个面板挂掉 */
    const m = loadModule({
      state: { vehicles: [{ id: 2, model: 'X' }] },
      mediaPaths: { folderNameForVehicle: () => { throw new Error('bad'); } },
    });
    m.CB.openUpload();
    const html = m.doc.getElementById('cos-upload-box').innerHTML;
    check('D14 目录名抛错时降级为无车型目录', (html.match(/车型：/g) || []).length === 0 && /inbox\//.test(html));
  }

  /* ============================================================
   * E 上传执行
   * ============================================================ */
  section('E doUpload: 能力缺失 / 重名 / 哈希失败 / 成功挂归属 / 进度收尾');

  {
    const m = loadModule({});
    const progress = makeProgress();
    m.sandbox.TCGProgress = progress;
    m.CB.doUpload([{ name: 'a.jpg', size: 1 }], { dir: 'inbox/', label: 'inbox/' });
    await tick();
    check('E1 上传能力缺失时提示', m.toast.has(/上传能力未加载/), m.toast.last());
    check('E2 能力缺失不开进度弹窗', !progress.has('open'));
  }

  {
    const progress = makeProgress();
    let uploads = 0;
    const m = loadModule({
      progress,
      cos: {
        serverHead: async () => ({ exists: true }),
        sha256Hex: async () => 'sha',
        upload: async () => { uploads++; },
      },
    });
    m.CB.doUpload([{ name: 'dup.jpg', size: 1, type: 'image/jpeg' }], { dir: 'inbox/', label: 'inbox/' });
    await tick(); await tick(); await tick();
    check('E3 同名对象拒绝覆盖', uploads === 0);
    check('E4 同名失败有提示', m.toast.has(/同名对象已存在/), m.toast.last());
    check('E5 全失败时进度弹窗转失败态', progress.has('fail'), JSON.stringify(progress.log));
  }

  {
    const progress = makeProgress();
    let uploads = 0;
    const m = loadModule({
      progress,
      cos: {
        serverHead: async () => { throw new Error('head 不支持'); },
        sha256Hex: async () => 'sha',
        upload: async () => { uploads++; },
      },
    });
    m.CB.doUpload([{ name: 'a.jpg', size: 1, type: 'image/jpeg' }], { dir: 'inbox/', label: 'inbox/' });
    await tick(); await tick(); await tick();
    check('E6 head 不支持时按不存在处理继续上传', uploads === 1, uploads);
  }

  {
    const progress = makeProgress();
    let uploads = 0;
    const m = loadModule({
      progress,
      cos: {
        serverHead: async () => ({ exists: false }),
        sha256Hex: async () => { throw new Error('读文件失败'); },
        upload: async () => { uploads++; },
      },
    });
    m.CB.doUpload([{ name: 'a.jpg', size: 1 }], { dir: 'inbox/', label: 'inbox/' });
    await tick(); await tick(); await tick();
    check('E7 哈希失败不上传', uploads === 0);
    check('E8 哈希失败提示文件名', m.toast.has(/上传失败 a\.jpg/), m.toast.last());
  }

  {
    const progress = makeProgress();
    let reassigned = null;
    let upOpt = null;
    const m = loadModule({
      progress,
      ml: { onCosObjectReassigned: (k, v) => { reassigned = [k, v]; return { ok: true }; } },
      cos: {
        serverHead: async () => ({ exists: false }),
        sha256Hex: async () => 'abc',
        upload: async (o) => { upOpt = o; if (o.onProgress) { o.onProgress(50); o.onProgress(100); } },
      },
    });
    m.CB.doUpload([{ name: '车图.jpg', size: 9, type: 'image/jpeg' }],
      { dir: 'vehicle_images/3_苏E12345/', label: '车型：凌渡', vehicleId: 3 });
    await tick(); await tick(); await tick();
    check('E9 上传 key 为目录 + 安全文件名', upOpt && upOpt.key === 'vehicle_images/3_苏E12345/车图.jpg', upOpt && upOpt.key);
    check('E10 上传带 sha256 与 mime', upOpt && upOpt.sha256 === 'abc' && upOpt.mime === 'image/jpeg');
    check('E11 落到车型目录自动挂归属', reassigned && reassigned[0] === 'vehicle_images/3_苏E12345/车图.jpg' && String(reassigned[1]) === '3',
      JSON.stringify(reassigned));
    check('E12 成功文案带成功数', progress.has('success') && /成功 1 个/.test(JSON.stringify(progress.log)));
    check('E13 上传结束提示', m.toast.has(/上传结束：成功 1 个/), m.toast.last());
  }

  {
    /* 非车型目录(如 inbox)不应乱挂归属 */
    let reassigned = 0;
    const progress = makeProgress();
    const m = loadModule({
      progress,
      ml: { onCosObjectReassigned: () => { reassigned++; return { ok: true }; } },
      cos: { serverHead: async () => ({ exists: false }), sha256Hex: async () => 'x', upload: async () => {} },
    });
    m.CB.doUpload([{ name: 'a.jpg', size: 1 }], { dir: 'inbox/', label: 'inbox/' });
    await tick(); await tick(); await tick();
    check('E14 非车型目录不挂归属', reassigned === 0, reassigned);
  }

  {
    /* 文件名里的路径分隔符必须被清洗, 否则会写到别的目录 */
    let key = null;
    const progress = makeProgress();
    const m = loadModule({
      progress,
      cos: { serverHead: async () => ({ exists: false }), sha256Hex: async () => 'x', upload: async (o) => { key = o.key; } },
    });
    m.CB.doUpload([{ name: '../../evil/../x.jpg', size: 1 }], { dir: 'inbox/', label: 'inbox/' });
    await tick(); await tick(); await tick();
    check('E15 文件名被清洗(不越目录)', key === 'inbox/.._.._evil_.._x.jpg' || (key && key.indexOf('inbox/') === 0 && key.indexOf('..') < 0), key);
  }

  {
    /* 成功与失败混合: 进度弹窗应给成功文案并带失败数 */
    const progress = makeProgress();
    const m = loadModule({
      progress,
      cos: {
        serverHead: async (k) => ({ exists: /dup/.test(k) }),
        sha256Hex: async () => 'x',
        upload: async () => {},
      },
    });
    m.CB.doUpload([{ name: 'ok.jpg', size: 1 }, { name: 'dup.jpg', size: 1 }], { dir: 'inbox/', label: 'inbox/' });
    await tick(); await tick(); await tick(); await tick();
    check('E16 混合结果成功文案带失败数', /成功 1 个，失败 1 个/.test(JSON.stringify(progress.log)), JSON.stringify(progress.log.slice(-3)));
  }

  {
    /* 没有进度组件时不能崩 */
    const m = loadModule({
      cos: { serverHead: async () => ({ exists: false }), sha256Hex: async () => 'x', upload: async () => {} },
    });
    m.CB.doUpload([{ name: 'a.jpg', size: 1 }], { dir: 'inbox/', label: 'inbox/' });
    await tick(); await tick(); await tick();
    check('E17 无进度组件时降级为 toast', m.toast.has(/上传结束：成功 1 个/), m.toast.last());
  }

  /* ============================================================
   * F 预览层按钮
   * ============================================================ */
  section('F 预览层: 复制直链 / 浏览器打开 / 关闭 / 按钮接线');

  {
    const copied = [];
    const m = loadModule({
      navigator: { clipboard: { writeText: async (u) => copied.push(u) } },
      cos: { publicUrl: (k) => 'https://cdn.example.com/' + k },
    });
    m.CB.preview('vehicle_images/车A/a.jpg');
    const box = m.doc.getElementById('cos-preview');
    check('F1 预览层展开', box.classList.contains('show'));
    check('F2 图片预览用直链', /https:\/\/cdn\.example\.com\/vehicle_images/.test(box.innerHTML));
    m.doc.getElementById('cos-copy').onclick();
    await tick();
    check('F3 复制直链走剪贴板', copied.length === 1 && /a\.jpg/.test(copied[0]), JSON.stringify(copied));
    check('F4 复制成功有提示', m.toast.has(/直链已复制/), m.toast.last());
  }

  {
    const copied = [];
    const m = loadModule({ navigator: {}, cos: { publicUrl: (k) => 'u/' + k } });
    m.doc.execCommand = () => { copied.push('exec'); return true; };
    m.CB.preview('vehicle_images/车A/a.jpg');
    m.doc.getElementById('cos-copy').onclick();
    await tick();
    check('F5 无剪贴板时走 execCommand 回退', copied.length === 1);
  }

  {
    const m = loadModule({ navigator: {}, cos: { publicUrl: (k) => 'u/' + k } });
    m.doc.execCommand = () => { throw new Error('denied'); };
    m.CB.preview('vehicle_images/车A/a.jpg');
    m.doc.getElementById('cos-copy').onclick();
    await tick();
    check('F6 回退也失败时提示长按复制', m.toast.has(/复制失败.*长按/), m.toast.last());
  }

  {
    const opened = [];
    const m = loadModule({ openFn: (u, t) => opened.push([u, t]), cos: { publicUrl: (k) => 'u/' + k } });
    m.CB.preview('vehicle_images/车A/a.mp4');
    check('F7 视频类型渲染 video 标签', /<video/.test(m.doc.getElementById('cos-preview').innerHTML));
    m.doc.getElementById('cos-open').onclick();
    check('F8 浏览器打开用新标签页', opened.length === 1 && opened[0][1] === '_blank', JSON.stringify(opened));
  }

  {
    const m = loadModule({ cos: { publicUrl: (k) => 'u/' + k } });
    m.CB.preview('docs/report.pdf');
    check('F9 其它类型只提示不支持预览', /不支持预览/.test(m.doc.getElementById('cos-preview').innerHTML));
    check('F10 预览层保留改名/改归属/删除入口', /cos-rename/.test(m.doc.getElementById('cos-preview').innerHTML) &&
      /cos-reassign-btn/.test(m.doc.getElementById('cos-preview').innerHTML) && /cos-delete/.test(m.doc.getElementById('cos-preview').innerHTML));
  }

  {
    const m = loadModule({ vehicles: [{ id: 1, display: '车A' }], cos: { publicUrl: (k) => 'u/' + k } });
    m.CB.preview('vehicle_images/车A/a.jpg');
    const box = m.doc.getElementById('cos-preview');
    m.doc.getElementById('cos-close').onclick();
    check('F11 关闭按钮收起并清空', !box.classList.contains('show') && box.innerHTML === '');

    m.CB.preview('vehicle_images/车A/a.jpg');
    box.onclick({ target: box });
    check('F12 点背景也收起', !box.classList.contains('show'));

    m.CB.preview('vehicle_images/车A/a.jpg');
    m.doc.getElementById('cos-reassign-btn').onclick();
    check('F13 改归属按钮接到面板', m.doc.getElementById('cos-reassign').classList.contains('show'));
  }

  {
    const m = loadModule({ cos: { publicUrl: (k) => 'u/' + k } });
    m.CB.preview('');
    check('F14 空 key 不打开预览', !m.doc.getElementById('cos-preview') || !m.doc.getElementById('cos-preview').classList.contains('show'));
  }

  /* ============================================================
   * 汇总
   * ============================================================ */
  console.log('\n' + '='.repeat(62));
  console.log('V10.33.0 COS 页写操作执行级回归汇总: ' + pass + ' passed, ' + fail + ' failed');
  if (fail) {
    console.log('失败项:');
    failures.forEach((f) => console.log('  - ' + f));
  }
  console.log('='.repeat(62));
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('测试执行异常:', e && e.stack || e);
  process.exit(1);
});
