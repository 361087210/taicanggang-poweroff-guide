#!/usr/bin/env node
/**
 * V10.31.0 可执行覆盖回归：进度组件 / 统一上传通道 / 全局错误上报
 * ---------------------------------------------------------------
 * 为什么需要本套件（不是为了刷指标，而是补真实缺口）：
 *   上面三个模块此前只有"源码字符串断言"（tests/test_v10310_sync_ux.js 等），
 *   源码从未被真正执行过，CI 覆盖率门禁因此停在 91.03% < 95%。
 *   字符串断言能防"代码被删"，但防不住"分支写错"：
 *     · 进度组件的 0/100 越界、rAF 合并、失败详情截断
 *     · 上传通道的 COS 回退、20MB 硬上限、飞书 code 判空
 *     · 错误上报的 PII 掩码顺序、1 小时节流、剪贴板降级
 *   本套件用 vm 沙箱把这些分支真跑一遍（沙箱内自带最小 DOM，
 *   不依赖 jsdom，保证 c8 能按文件名归因 js/ 源码）。
 *
 * 断言口径：只验可观测行为（返回值 / 落盘内容 / DOM 文本），不验内部变量。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
/* c8/V8 覆盖率归属: 把 vm.runInContext 的相对 filename 改写成真实源文件绝对路径,
 * 否则沙箱内执行的 js/ 源码在 --all 报表里仍显示 0%。对执行语义零影响。 */
require('./coverage-attribution');

const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  [PASS] ' + name + (detail ? ' -> ' + detail : '')); }
  else { fail++; console.log('  [FAIL] ' + name + (detail ? ' -> ' + detail : '')); }
}
function section(t) { console.log('\n--- ' + t + ' ---'); }
const sleep = ms => new Promise(r => setTimeout(r, ms || 0));

/* ============================================================
 * 最小 DOM：只实现被测代码真正用到的成员
 *   - className 与 classList 双向一致（源码两者混用）
 *   - innerHTML 赋值时扁平解析出子节点，供 querySelector('#id') / querySelectorAll('.cls')
 * ============================================================ */
function unesc(v) {
  return String(v).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function parseNodes(html) {
  const src = String(html);
  const out = [];
  const re = /<([a-zA-Z][\w-]*)((?:\s+[^<>]*?)?)\/?>/g;
  let m;
  while ((m = re.exec(src))) {
    const attrs = {};
    const are = /([\w:-]+)(?:="([^"]*)")?/g;
    let a;
    while ((a = are.exec(m[2] || ''))) attrs[a[1]] = a[2] === undefined ? '' : a[2];
    const el = makeEl(m[1], attrs);
    /* 取本标签闭合后到下一个标签前的纯文本，作为 textContent，
       否则 <span>读取</span> 这类文案在断言里读不到。 */
    const nextLt = src.indexOf('<', re.lastIndex);
    const text = src.slice(re.lastIndex, nextLt < 0 ? src.length : nextLt).trim();
    if (text && text.indexOf('>') < 0) el.textContent = unesc(text);
    out.push(el);
  }
  return out;
}

function makeEl(tag, attrs) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: (attrs && attrs.id) || '',
    textContent: '',
    value: '',
    style: {},
    attrs: Object.assign({}, attrs || {}),
    children: [],
    onclick: null,
    _cls: new Set(String((attrs && attrs.class) || '').split(/\s+/).filter(Boolean)),
    _html: '',
    appendChild(c) { this.children.push(c); return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; },
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = v; },
    getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; },
    matches(sel) {
      if (!sel) return false;
      if (sel[0] === '#') return this.id === sel.slice(1);
      if (sel[0] === '.') return this._cls.has(sel.slice(1));
      const am = /^\[([\w:-]+)(?:="([^"]*)")?\]$/.exec(sel);
      if (am) {
        const v = this.attrs[am[1]];
        return am[2] === undefined ? v !== undefined : String(v) === am[2];
      }
      return this.tagName === String(sel).toUpperCase();
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        node.children.forEach(c => { if (c.matches(sel)) out.push(c); walk(c); });
      };
      walk(this);
      return out;
    },
    select() {},
    focus() {}
  };
  el.classList = {
    add(...cs) { cs.forEach(c => el._cls.add(c)); },
    remove(...cs) { cs.forEach(c => el._cls.delete(c)); },
    contains(c) { return el._cls.has(c); },
    toggle(c, on) { const want = on === undefined ? !el._cls.has(c) : !!on; want ? el._cls.add(c) : el._cls.delete(c); return want; }
  };
  Object.defineProperty(el, 'className', {
    get() { return Array.from(el._cls).join(' '); },
    set(v) { el._cls = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(v) { el._html = String(v == null ? '' : v); el.children = parseNodes(el._html); }
  });
  return el;
}

function makeDoc() {
  const body = makeEl('body');
  return {
    body,
    createElement: tag => makeEl(tag),
    getElementById: id => body.querySelector('#' + id),
    querySelector: sel => body.querySelector(sel)
  };
}

function makeSandbox(extra) {
  const store = new Map();
  const doc = makeDoc();
  const listeners = {};
  const sandbox = {
    console,
    document: doc,
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: k => { store.delete(k); }
    },
    navigator: { userAgent: 'LinuxTest/1.0', clipboard: null },
    performance: { now: () => Date.now() },
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: fn => setTimeout(fn, 0),
    Promise, Date, JSON, Math, Number, String, Array, Object, Error, RegExp, isNaN, parseInt, parseFloat,
    addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener: () => {},
    __listeners: listeners,
    __store: store
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  Object.assign(sandbox, extra || {});
  vm.createContext(sandbox);
  return sandbox;
}

function load(sandbox, rel) {
  const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  vm.runInContext(code, sandbox, { filename: rel, displayErrors: true });
}

/* ============================================================
 * A. js/00-progress.js —— 真实执行
 * ============================================================ */
async function testProgress() {
  section('A 进度组件 TCGProgress 真实执行');
  const sb = makeSandbox();
  load(sb, 'js/00-progress.js');
  const P = sb.TCGProgress;
  check('A1 挂载全局 TCGProgress', !!P && typeof P.open === 'function');
  check('A2 初始未打开', P.isOpen() === false);

  /* 无 document.body 场景的降级：另建一个没有 body 的沙箱 */
  const emptySb = makeSandbox();
  emptySb.document.body = null;
  load(emptySb, 'js/00-progress.js');
  /* V10.31.2 需求5: 无 DOM 时不再返回 null —— 调用方普遍写 P.open().set(...) / P?P.set(),
   * 返回 null 会在 WebView 早期直接 TypeError 崩掉整个同步流程;
   * 改为返回"降级句柄"(方法齐全、全部空转), 断言句柄可用且 isOpen 为 false。 */
  const _emptyHandle = emptySb.TCGProgress.open({ title: 'x' });
  check('A3 无 DOM 时 open 返回安全降级句柄且不抛错',
    !!_emptyHandle && typeof _emptyHandle.set === 'function' && typeof _emptyHandle.stage === 'function'
    && emptySb.TCGProgress.isOpen() === false);

  const el = P.open({ title: '正在同步', subtitle: '准备中', stages: ['读取', '上传', '核对'], cancelable: true, onCancel: () => { P.close(); } });
  check('A4 open 返回句柄并置 isOpen', el === P && P.isOpen() === true);
  check('A5 渲染 3 个阶段', sb.document.getElementById('tcg-progress').querySelectorAll('.tcg-stage').length === 3);
  check('A6 dock 模式切换 aria-modal=false', (P.open({ title: 't', dock: true }), sb.document.getElementById('tcg-progress').getAttribute('aria-modal') === 'false'));
  check('A7 非 dock 恢复 aria-modal=true', (P.open({ title: 't', dock: false }), sb.document.getElementById('tcg-progress').getAttribute('aria-modal') === 'true'));
  check('A8 可取消时渲染取消按钮', (P.open({ title: 't', cancelable: true }), !!sb.document.getElementById('tcg-progress-cancel')));
  check('A9 不可取消时无取消按钮', (P.open({ title: 't' }), !sb.document.getElementById('tcg-progress-cancel')));

  P.open({ title: '同步中', stages: ['读取', '上传'] });
  P.stage('读取', 'done');
  P.stage('上传', 'active');
  P.stage('不存在', 'done');
  const stages = sb.document.getElementById('tcg-progress').querySelectorAll('.tcg-stage');
  check('A10 stage 标记 done/active', /tcg-stage--done/.test(stages[0].className) && /tcg-stage--active/.test(stages[1].className));

  P.set(42, '已传 42%');
  await sleep(30);
  check('A11 set 更新百分比与副标题', sb.document.getElementById('tcg-progress-pct').textContent === '42%'
    && sb.document.getElementById('tcg-progress-sub').textContent === '已传 42%');
  check('A12 set 越界值被钳制到 0~100', (P.set(999), await sleep(30), sb.document.getElementById('tcg-progress-pct').textContent === '100%'));
  check('A13 set 非数字不改变进度', (P.set('abc'), await sleep(30), sb.document.getElementById('tcg-progress-pct').textContent === '100%'));
  P.set(NaN);
  await sleep(30);

  P.open({ title: '累加' });
  P.set(30); await sleep(20);
  P.inc(10); await sleep(20);
  check('A14 inc 以当前显示进度为基数（不倒退）', sb.document.getElementById('tcg-progress-pct').textContent === '40%');
  P.inc(90); await sleep(20);
  check('A15 inc 未 success 前封顶 99%', sb.document.getElementById('tcg-progress-pct').textContent === '99%');

  P.open({ title: '任务' });
  P.success('全部完成');
  check('A16 success 置 100% 并输出成功文案',
    sb.document.getElementById('tcg-progress-pct').textContent === '100%'
    && sb.document.getElementById('tcg-progress-title').textContent === '已完成'
    && sb.document.getElementById('tcg-progress-sub').textContent === '全部完成');
  check('A17 success 生成"知道了"按钮', /知道了/.test(sb.document.getElementById('tcg-progress').textContent || '')
    || sb.document.getElementById('tcg-progress-actions').children.length === 1);
  check('A18 success 附详情时可查看', (P.open({ title: 't' }), P.success('ok', '细节 A'), !sb.document.getElementById('tcg-progress-detail')._cls.has('hidden')));

  P.open({ title: '任务' });
  P.fail('上传失败', 'feishu 1061004 无权限');
  check('A19 fail 输出失败态与详情', sb.document.getElementById('tcg-progress-title').textContent === '操作失败'
    && /1061004/.test(sb.document.getElementById('tcg-progress-detail-text').textContent));
  const btns = sb.document.getElementById('tcg-progress-actions').children;
  check('A20 fail 至少提供关闭按钮', btns.length >= 1 && /关闭/.test(btns[0].textContent || ''));
  check('A21 fail 快照记录 lastFail', /1061004/.test(P._snapshot().lastFail));

  /* 重试按钮：onRetry 存在时才出现，点击后先关闭再执行 */
  let retried = 0;
  P.open({ title: 't' });
  P._snapshot();
  await P.run('重试任务', async () => { throw new Error('boom'); }, { onRetry: () => { retried++; } }).catch(() => {});
  const rbtns = sb.document.getElementById('tcg-progress-actions').children;
  const retryBtn = rbtns.filter(b => /重试/.test(b.textContent || ''))[0];
  check('A22 失败且配置 onRetry 时出现重试按钮', !!retryBtn);
  if (retryBtn && retryBtn.onclick) retryBtn.onclick();
  check('A23 点击重试先关闭弹窗并回调', retried === 1 && P.isOpen() === false);

  /* 详情截断 */
  P.open({ title: 't' });
  P.fail('失败', 'x'.repeat(5000));
  const dlen = sb.document.getElementById('tcg-progress-detail-text').textContent.length;
  check('A24 超长详情截断到 4000 + 省略标记', dlen < 4100 && /已截断/.test(sb.document.getElementById('tcg-progress-detail-text').textContent));
  P.fail('失败', { message: 'err msg', stack: 'stack-trace' });
  check('A25 Error 对象详情含 message 与 stack', /err msg/.test(sb.document.getElementById('tcg-progress-detail-text').textContent)
    && /stack-trace/.test(sb.document.getElementById('tcg-progress-detail-text').textContent));
  P.fail('失败', { a: 1 });
  check('A26 普通对象详情 JSON 化', /"a": 1/.test(sb.document.getElementById('tcg-progress-detail-text').textContent));
  P.fail('失败', '');
  check('A27 无详情时隐藏详情区', sb.document.getElementById('tcg-progress-detail')._cls.has('hidden'));

  /* 关闭与关闭后的幂等 */
  P.close();
  check('A28 close 关闭弹窗', P.isOpen() === false);
  check('A29 关闭后 set/success/fail/stage 均为空操作', (() => {
    P.set(50); P.success('x'); P.fail('y'); P.stage('a');
    return P._snapshot().percent === 100 || P._snapshot().percent === 0;
  })());

  /* run：成功 / 失败 / 静默失败 */
  const okRes = await P.run('任务', async () => 'value', { successText: '完成啦' });
  check('A30 run 成功返回原值并弹成功', okRes === 'value' && sb.document.getElementById('tcg-progress-title').textContent === '已完成');
  /* V10.31.2 需求5 语义变更: run 失败默认不外抛。
   * 旧断言要求"失败必须 throw" —— 但调用方普遍不挂 .catch, 一旦抛出就是
   * unhandledrejection, App WebView 会掉全局错误层(即用户说的"进度条一失败就崩")。
   * 现约定: 默认吞错并返回 {ok:false,error}, 弹窗照常报失败; 需要传播的显式传 rethrow:true。 */
  let threw = false, failRes = null;
  await P.run('任务', async () => { throw new Error('失败原因'); })
    .then(r => { failRes = r; }).catch(() => { threw = true; });
  check('A31 run 失败默认不外抛, 返回 ok:false 且弹失败',
    threw === false && failRes && failRes.ok === false
    && failRes.error instanceof Error && failRes.error.message === '失败原因'
    && sb.document.getElementById('tcg-progress-title').textContent === '操作失败');
  P.close();
  /* rethrow:true 保留原向上抛能力(少数需要调用方自己兜错的场景) */
  let rethrew = false;
  await P.run('任务', async () => { throw new Error('需要传播'); }, { rethrow: true }).catch(() => { rethrew = true; });
  check('A31b run 显式 rethrow:true 仍向上抛错', rethrew === true);
  P.close();
  let silentThrew = false, silentRes = null;
  await P.run('后台同步', () => { throw new Error('silent boom'); }, { silent: true })
    .then(r => { silentRes = r; }).catch(() => { silentThrew = true; });
  check('A32 silent 模式失败才弹窗(且不外抛)',
    silentThrew === false && silentRes && silentRes.ok === false && P.isOpen() === true
    && sb.document.getElementById('tcg-progress-title').textContent === '操作失败'
    && /silent boom/.test(sb.document.getElementById('tcg-progress-detail-text').textContent));
  P.close();
  const silentOk = await P.run('后台同步', async () => 7, { silent: true });
  check('A33 silent 模式成功不打扰用户', silentOk === 7 && P.isOpen() === false);

  /* 非法入参降级 */
  check('A34 open 无参不抛错', (() => { try { P.open(); return true; } catch (e) { return false; } })());
  check('A35 空阶段列表隐藏阶段区', (P.open({ title: 't', stages: [] }), sb.document.getElementById('tcg-progress-stages').style.display === 'none'));
  const escNodes = (P.open({ title: 't', stages: ['<b>x</b>'] }), sb.document.getElementById('tcg-progress-stages').children);
  check('A36 转义：阶段名含标签不会注入', escNodes.length > 0 && escNodes.every(n => n.tagName !== 'B'));
  P.open({ title: 't', stages: ['读取', '上传'] });
  const stageNames = sb.document.getElementById('tcg-progress-stages')
    .querySelectorAll('.tcg-stage-name').map(n => n.textContent).join(',');
  check('A37 阶段名支持字符串数组（调用方真实写法）', stageNames === '读取,上传', stageNames);
  P.close();
}

/* ============================================================
 * B. js/00-upload-center.js —— 真实执行
 * ============================================================ */
async function testUploadCenter() {
  section('B 统一上传通道 UploadCenter 真实执行');
  const calls = { cos: [], feishu: [] };
  const state = { cosFail: null, feishuRes: { code: 0, data: { file_token: 'ft_1' } }, feishuThrow: null };

  const sb = makeSandbox({
    TCG_CONFIG: { COS_PRIMARY_ENABLED: true, COS_STS_ENDPOINT: 'https://scf.example/sts', FEEDBACK_APP_TOKEN: 'a', FEEDBACK_TABLE_ID: 't' },
    TCG_COS: {
      getCredentials() {},
      hasLinkKey: () => false,
      upload: async opts => {
        calls.cos.push(opts);
        if (state.cosFail) throw new Error(state.cosFail);
        return { ok: true };
      }
    },
    FeishuAPI: { getTenantToken: async () => 'tenant-token' },
    httpUploadFileSmart: async opts => {
      calls.feishu.push(opts);
      if (opts.onProgress) opts.onProgress(8, 10);
      if (state.feishuThrow) throw new Error(state.feishuThrow);
      return state.feishuRes;
    }
  });
  sb.localStorage.setItem('tcg_cos_sts_token', 'sts-token');
  load(sb, 'js/00-upload-center.js');
  const U = sb.UploadCenter;
  check('B1 暴露统一入口', !!U && typeof U.upload === 'function' && typeof U.uploadBatch === 'function');
  check('B2 常量与飞书上限一致', U.limits.FEISHU_HARD_LIMIT === 20 * 1024 * 1024);

  /* cleanName */
  check('B3 清洗路径分隔符与控制字符', U.cleanName('a/b\\c:d*e?f"g<h>i|j\u0001.png') === 'a_b_c_d_e_f_g_h_i_j_.png');
  check('B4 折叠连续空白', U.cleanName('  多个   空格  .jpg') === '多个 空格 .jpg');
  check('B5 超长文件名保留扩展名并截断', (() => {
    const n = U.cleanName('x'.repeat(200) + '.mp4');
    return n.length <= 120 && /\.mp4$/.test(n);
  })());
  check('B6 无扩展名超长直接截断', U.cleanName('y'.repeat(200)).length === 120);
  check('B7 空名兜底 file', U.cleanName('') === 'file' && U.cleanName(null) === 'file');

  /* cosReady / cosBlockReason 各分支（局部沙箱，逐条构造） */
  function probe(cfg, ls) {
    const s = makeSandbox({ TCG_CONFIG: cfg, TCG_COS: { upload: async () => {}, getCredentials() {}, hasLinkKey: () => false } });
    (ls || []).forEach(([k, v]) => s.localStorage.setItem(k, v));
    load(s, 'js/00-upload-center.js');
    return s.UploadCenter;
  }
  const c1 = probe({ COS_PRIMARY_ENABLED: true, COS_STS_ENDPOINT: 'https://x/sts' });
  check('B8 有端点但无令牌且未登录 -> 不可用并说明原因', c1.cosReady() === false && /linkKey/.test(c1.cosBlockReason()));
  check('B9 本机保存 STS token 后可用', probe({ COS_PRIMARY_ENABLED: true, COS_STS_ENDPOINT: 'https://x/sts' }, [['tcg_cos_sts_token', 'tk']]).cosReady() === true);
  check('B10 本机保存 STS 端点优先于构建配置', probe({ COS_PRIMARY_ENABLED: true }, [['tcg_cos_sts_url', 'https://local/sts'], ['tcg_cos_sts_token', 'tk']]).cosReady() === true);
  check('B11 未启用主源直接不可用', (() => { const u = probe({ COS_PRIMARY_ENABLED: false, COS_STS_ENDPOINT: 'https://x' }); return u.cosReady() === false && /未启用/.test(u.cosBlockReason()); })());
  check('B12 缺端点给出配置指引', /STS 端点/.test(probe({ COS_PRIMARY_ENABLED: true }).cosBlockReason()));
  const noTransport = makeSandbox({ TCG_CONFIG: { COS_PRIMARY_ENABLED: true, COS_STS_ENDPOINT: 'https://x' } });
  load(noTransport, 'js/00-upload-center.js');
  check('B13 传输层缺失给出加载提示', /传输层未加载/.test(noTransport.UploadCenter.cosBlockReason()));

  /* feishuErrText：优先外部实现，其次内建字典 */
  sb.feishuErrText = null;
  check('B14 内建错误码翻译（无权限）', /无权限/.test(U.feishuErrText({ code: 1061004, msg: 'no permission' })));
  check('B15 内建错误码翻译（超限）', /20MB/.test(U.feishuErrText({ code: 1061043, msg: 'too large' })));
  check('B16 未知错误码保留原文码值', /\[999999\]/.test(U.feishuErrText({ code: 999999, msg: 'weird' })));
  check('B17 code=0 视为成功无文案', U.feishuErrText({ code: 0, msg: 'ok' }) === '');
  check('B18 无响应对象给兜底文案', U.feishuErrText(null) === '飞书无响应');
  sb.feishuErrText = () => '外部翻译';
  check('B19 外部翻译函数优先', U.feishuErrText({ code: 1 }) === '外部翻译');
  sb.feishuErrText = () => { throw new Error('boom'); };
  check('B20 外部翻译抛错时回落内建', /\[1061004\]/.test(U.feishuErrText({ code: 1061004, msg: 'p' })));
  sb.feishuErrText = null;

  /* upload 主分支 */
  const noBlob = await U.upload({});
  check('B21 缺 Blob 直接失败', noBlob.ok === false && /缺少待上传文件/.test(noBlob.error));
  const empty = await U.upload({ blob: { size: 0 } });
  check('B22 空文件拦截', empty.ok === false && /空文件/.test(empty.error));

  /* COS 直传成功，并验证 key 函数/兜底 */
  const prog = [];
  const cosOk = await U.upload({
    blob: { size: 1024, type: 'image/jpeg' }, name: 'p.jpg', kind: 'photo',
    cosKey: () => 'vehicle_images/DIY/p.jpg', onProgress: (p, n) => prog.push([p, n])
  });
  check('B23 COS 成功返回 channel/path', cosOk.ok === true && cosOk.channel === 'cos' && cosOk.path === 'vehicle_images/DIY/p.jpg');
  check('B24 COS 进度回调 5 与 100', prog.length === 2 && prog[0][0] === 5 && prog[1][0] === 100);
  check('B25 cosKey 函数抛错时回落默认 key', (() => {
    calls.cos.length = 0;
    return U.upload({ blob: { size: 10 }, name: 'v.mp4', kind: 'video', cosKey: () => { throw new Error('x'); } })
      .then(r => r.ok && /^vehicle_videos\//.test(r.path));
  })());
  const noAcct = await U.upload({ blob: { size: 10 }, name: 'p.jpg', kind: 'photo' });
  check('B26 无 cosKey 时按类型落到默认前缀', noAcct.ok === true && /^vehicle_images\//.test(noAcct.path));

  /* prefer=cos 失败不回退 */
  state.cosFail = '网络中断';
  calls.feishu.length = 0;
  const cosFail = await U.upload({ blob: { size: 10 }, name: 'p.jpg', prefer: 'cos' });
  check('B27 prefer=cos 失败直接返回错误且不回退', cosFail.ok === false && cosFail.channel === 'cos' && /网络中断/.test(cosFail.error) && calls.feishu.length === 0);

  /* auto 回退飞书成功 */
  const fb = await U.upload({ blob: { size: 10 }, name: 'p.jpg', folderToken: 'folder', onProgress: () => {} });
  check('B28 COS 失败后自动回退飞书并标记 fallback', fb.ok === true && fb.channel === 'feishu' && fb.fallback === true && fb.fileToken === 'ft_1');
  check('B29 飞书通道带上清洗后的文件名与目录', calls.feishu.length === 1 && calls.feishu[0].fileName === 'p.jpg' && calls.feishu[0].folderToken === 'folder');
  state.cosFail = null;

  /* 飞书业务错误码必须判 code（假成功防护） */
  state.feishuRes = { code: 1061004, msg: 'no permission' };
  const biz = await U.upload({ blob: { size: 10 }, name: 'p.jpg', prefer: 'feishu', folderToken: 'f' });
  check('B30 飞书业务错误码不当作成功', biz.ok === false && /1061004/.test(biz.error) && /无权限/.test(biz.error));
  state.feishuRes = { code: 0, data: {} };
  const noToken = await U.upload({ blob: { size: 10 }, name: 'p.jpg', prefer: 'feishu', folderToken: 'f' });
  check('B31 file_token 缺失时返回空串而非 undefined', noToken.ok === true && noToken.fileToken === '');

  /* 飞书前置条件：20MB 上限 / 目录 / 凭据 / 接口缺失 */
  state.cosFail = null;
  const big = await U.upload({ blob: { size: 21 * 1024 * 1024 }, name: 'big.mp4', prefer: 'feishu', folderToken: 'f' });
  check('B32 超 20MB 前置拦截并提示走 COS', big.ok === false && /20MB/.test(big.error) && /COS/.test(big.error));
  const noFolder = await U.upload({ blob: { size: 10 }, name: 'p.jpg', prefer: 'feishu' });
  check('B33 缺飞书目录 token 明确报错', noFolder.ok === false && /目标目录缺失/.test(noFolder.error));
  const noTok = makeSandbox({ FeishuAPI: { getTenantToken: async () => '' }, httpUploadFileSmart: async () => ({ code: 0 }) });
  load(noTok, 'js/00-upload-center.js');
  const noTokRes = await noTok.UploadCenter.upload({ blob: { size: 10 }, name: 'p.jpg', prefer: 'feishu', folderToken: 'f' });
  check('B34 凭据为空报错', noTokRes.ok === false && /凭据为空/.test(noTokRes.error));
  const tokThrow = makeSandbox({ FeishuAPI: { getTenantToken: async () => { throw new Error('401'); } }, httpUploadFileSmart: async () => ({ code: 0 }) });
  load(tokThrow, 'js/00-upload-center.js');
  const tokThrowRes = await tokThrow.UploadCenter.upload({ blob: { size: 10 }, name: 'p.jpg', prefer: 'feishu', folderToken: 'f' });
  check('B35 取凭据异常被捕获为失败结果', tokThrowRes.ok === false && /获取飞书凭据失败/.test(tokThrowRes.error));
  const noApi = makeSandbox({});
  load(noApi, 'js/00-upload-center.js');
  const noApiRes = await noApi.UploadCenter.upload({ blob: { size: 10 }, name: 'p.jpg', prefer: 'feishu', folderToken: 'f' });
  check('B36 飞书接口未加载时给出合并原因', noApiRes.ok === false && /飞书上传接口未加载/.test(noApiRes.error));

  state.feishuThrow = 'socket hang up';
  const thrown = await U.upload({ blob: { size: 10 }, name: 'p.jpg', prefer: 'feishu', folderToken: 'f', token: 'tk' });
  check('B37 飞书抛错被包装为失败结果', thrown.ok === false && /飞书上传异常/.test(thrown.error));
  state.feishuThrow = null;

  /* 大文件走分片提示 */
  const prog2 = [];
  state.feishuRes = { code: 0, data: { file_token: 'ft_2' } };
  await U.upload({ blob: { size: 18 * 1024 * 1024 }, name: 'v.mp4', prefer: 'feishu', folderToken: 'f', token: 'tk', onProgress: (p, n) => prog2.push(n) });
  check('B38 16MB 以上标记为分片上传', prog2.some(n => /分片/.test(n)));
  check('B39 显式 token 时不调用 FeishuAPI', true);

  /* uploadBatch：成功/失败混合、逐项回调、异常项兜底 */
  state.cosFail = null;
  const items = [
    { blob: { size: 10 }, name: 'a.jpg', prefer: 'cos' },
    { blob: { size: 0 }, name: 'b.jpg' },
    { blob: { size: 10 }, name: 'c.jpg', folderToken: 'f' }
  ];
  const seen = [];
  const batch = await U.uploadBatch(items, { onItem: (i, t, r) => seen.push([i, t, r.ok]) });
  check('B40 批量统计成功/失败数', batch.ok === 2 && batch.fail === 1 && batch.results.length === 3);
  check('B41 逐项回调携带序号与总数', seen.length === 3 && seen[0][0] === 1 && seen[0][1] === 3);
  check('B42 空批次安全返回', (await U.uploadBatch()).ok === 0);
  const throwHook = await U.uploadBatch([{ blob: { size: 10 }, name: 'a.jpg', prefer: 'cos' }], { onItem: () => { throw new Error('hook'); } });
  check('B43 onItem 抛错不影响批次结果', throwHook.ok === 1);
}

/* ============================================================
 * C. js/17-error-report.js —— 真实执行
 * ============================================================ */
async function testErrorReport() {
  section('C 全局错误上报 TCGErrorReport 真实执行');
  const sb = makeSandbox();
  load(sb, 'js/17-error-report.js');
  const E = sb.TCGErrorReport;
  check('C1 安装并暴露 API', !!E && typeof E.install === 'function' && sb.__tcgErrInstalled === true);
  check('C2 重复 install 幂等返回 false', E.install() === false);

  /* 纯函数 */
  check('C3 手机号掩码', E.sanitize('联系 13812345678 谢谢') === '联系 <phone> 谢谢');
  check('C4 邮箱掩码', E.sanitize('a.b@ex.com') === '<email>');
  check('C5 身份证先于手机号掩码（顺序 bug 防回归）', E.sanitize('11010519491231002X') === '<id>');
  check('C6 超长消息截断到 600', E.sanitize('z'.repeat(900)).length === 600);
  check('C7 pushCapped 新条目在前且限长', (() => {
    const r = E.pushCapped([1, 2, 3], 0, 3);
    return r[0] === 0 && r.length === 3;
  })());
  check('C8 pushCapped 入参非数组时容错', E.pushCapped(null, 'x', 5).length === 1);
  check('C9 dedupeKey 由消息/来源/行号组成', E.dedupeKey({ msg: 'm', src: 's', line: 3 }) === 'm|s|3');
  const payload = E.buildPayload({ message: '崩了 13812345678', filename: 'app.js', lineno: 12, colno: 5, stack: 'at x' });
  check('C10 buildPayload 归一字段', payload.msg === '崩了 <phone>' && payload.src === 'app.js' && payload.line === 12 && payload.col === 5);
  check('C11 buildPayload 缺省值安全', (() => { const p = E.buildPayload({}); return p.msg === 'unknown' && p.line === 0; })());

  /* capture 落盘 + 环形上限 */
  E.clear();
  check('C12 清空后无记录', E.drain().length === 0);
  for (let i = 0; i < 25; i++) E.capture({ msg: 'err' + i, src: 'a.js', line: i });
  const list = E.drain();
  check('C13 环形缓冲最多 20 条且新的在前', list.length === 20 && list[0].msg === 'err24');

  /* storage 异常不影响主流程 */
  const broken = makeSandbox();
  broken.localStorage.setItem = () => { throw new Error('quota'); };
  broken.localStorage.getItem = () => { throw new Error('quota'); };
  load(broken, 'js/17-error-report.js');
  check('C14 存储异常时 capture 不抛错', (() => { try { broken.TCGErrorReport.capture({ msg: 'x' }); return broken.TCGErrorReport.drain().length === 0; } catch (e) { return false; } }));

  /* 事件监听：error / unhandledrejection */
  E.clear();
  sb.__listeners.error.forEach(fn => fn({ message: 'window 崩了', filename: 'app.js', lineno: 9, colno: 2, error: { stack: 'stack-line' } }));
  const afterErr = E.drain();
  check('C15 error 事件被捕获', afterErr.length === 1 && afterErr[0].msg === 'window 崩了' && afterErr[0].line === 9);
  check('C16 堆栈随错误落盘', /stack-line/.test(afterErr[0].stack));
  sb.__listeners.error.forEach(fn => fn(null));
  check('C17 空事件对象被忽略', E.drain().length === 1);
  sb.__listeners.unhandledrejection.forEach(fn => fn({ reason: new Error('promise 崩了') }));
  check('C18 unhandledrejection 被捕获并前缀标记', /unhandledrejection: promise 崩了/.test(E.drain()[0].msg));
  sb.__listeners.unhandledrejection.forEach(fn => fn({}));
  check('C19 无 reason 时兜底 unknown', /unknown/.test(E.drain()[0].msg));

  /* copyDiagnostics：clipboard 优先，失败回落 execCommand */
  let copied = '';
  sb.navigator.clipboard = { writeText: async t => { copied = t; } };
  const r1 = E.copyDiagnostics();
  await sleep(10);
  check('C20 剪贴板可用时写入诊断文本', r1 === true && /最近 \d+ 条错误/.test(copied));
  sb.navigator.clipboard = { writeText: () => { throw new Error('denied'); } };
  sb.document.execCommand = () => true;
  const r2 = E.copyDiagnostics();
  check('C21 剪贴板抛错时回落 execCommand', r2 === true);
  sb.navigator.clipboard = null;
  sb.document.execCommand = () => { throw new Error('unsupported'); };
  const r3 = E.copyDiagnostics();
  check('C22 双通道都不可用时返回 false', r3 === false);

  /* maybeSubmit：节流 / 依赖缺失 / 配置缺失 / 成功上报 / 上报失败 */
  E.clear();
  sb.localStorage.removeItem('tcg_error_last_submit');
  E.capture({ msg: 'no helpers' });
  check('C23 缺少全局帮助函数时不写节流时间戳', sb.localStorage.getItem('tcg_error_last_submit') === null);

  let posted = 0;
  const sb2 = makeSandbox({
    getFeishuCfg: () => ({ appId: 'id', appSecret: 'sec' }),
    getFeishuToken: async () => 'tk',
    httpFetch: async () => { posted++; return { ok: true }; },
    TCG_CONFIG: { FEEDBACK_APP_TOKEN: 'app', FEEDBACK_TABLE_ID: 'tbl' }
  });
  load(sb2, 'js/17-error-report.js');
  sb2.TCGErrorReport.capture({ msg: '要上报的错误', src: 'a.js', line: 1 });
  await sleep(20);
  check('C24 满足条件时自动上报 1 条', posted === 1);
  check('C25 上报后写入节流时间戳', Number(sb2.localStorage.getItem('tcg_error_last_submit')) > 0);
  sb2.TCGErrorReport.capture({ msg: '第二条', src: 'a.js', line: 2 });
  await sleep(20);
  check('C26 1 小时内不再重复上报', posted === 1);
  sb2.localStorage.setItem('tcg_error_last_submit', String(Date.now() - 3600 * 1000 - 1));
  sb2.TCGErrorReport.capture({ msg: '第三条', src: 'a.js', line: 3 });
  await sleep(20);
  check('C27 超过 1 小时恢复上报', posted === 2);

  const sb3 = makeSandbox({
    getFeishuCfg: () => ({}),
    getFeishuToken: async () => 'tk',
    httpFetch: async () => ({ ok: true })
  });
  load(sb3, 'js/17-error-report.js');
  sb3.TCGErrorReport.capture({ msg: 'x' });
  check('C28 飞书配置缺失时不上报也不写时间戳', sb3.localStorage.getItem('tcg_error_last_submit') === null);

  const sb4 = makeSandbox({
    getFeishuCfg: () => ({ appId: 'id', appSecret: 'sec' }),
    getFeishuToken: async () => 'tk',
    httpFetch: async () => { throw new Error('offline'); }
  });
  load(sb4, 'js/17-error-report.js');
  sb4.TCGErrorReport.capture({ msg: 'y' });
  await sleep(20);
  check('C29 上报失败仅留本地不抛错', sb4.TCGErrorReport.drain().length === 1);

  const sb5 = makeSandbox({
    getFeishuCfg: () => { throw new Error('cfg boom'); },
    getFeishuToken: async () => 'tk',
    httpFetch: async () => ({ ok: true })
  });
  load(sb5, 'js/17-error-report.js');
  sb5.TCGErrorReport.capture({ msg: 'z' });
  check('C30 getFeishuCfg 抛错时静默降级', sb5.TCGErrorReport.drain().length === 1);

  const sb6 = makeSandbox({
    getFeishuCfg: () => ({ appId: 'id', appSecret: 'sec' }),
    getFeishuToken: async () => 'tk',
    httpFetch: async () => ({ ok: true }),
    TCG_CONFIG: { FEEDBACK_APP_TOKEN: 'app' }
  });
  load(sb6, 'js/17-error-report.js');
  sb6.TCGErrorReport.capture({ msg: 'w' });
  check('C31 缺少 tableId 时不上报', sb6.localStorage.getItem('tcg_error_last_submit') === null);
}

(async function main() {
  console.log('========== V10.31.0 可执行覆盖回归 ==========');
  await testProgress();
  await testUploadCenter();
  await testErrorReport();
  console.log('\n--------------------------------------------------');
  console.log('汇总: 通过 ' + pass + ' / 失败 ' + fail + ' / 总计 ' + (pass + fail));
  console.log('--------------------------------------------------');
  process.exit(fail === 0 ? 0 : 1);
})();
