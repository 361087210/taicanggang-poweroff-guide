/**
 * ============================================================
 * test_v103512_toast_ui.js — 提示条/弹窗尺寸·位置·时长回归（V10.35.12）
 * ============================================================
 * 现场问题: 提示条"还没看清就没了"、连续操作时后一条把前一条盖掉、
 *           多行长提示被挤成细条；居中弹窗贴死在屏幕最底部、按钮紧贴手势条。
 *
 * 防线:
 *   S1  时长按字数自适应（短句 1.8s 起 / 长句封顶 5s / 错误 2.2s 起、封顶 6.5s）
 *   S2  单条提示：文字与语义类正确落到 #toast，计时器使用的就是判定出的时长
 *   S3  连续 showToast 不再互相覆盖，按顺序串行播放（旧版直接覆盖，信息丢失）
 *   S4  队列上限 3 条，超出丢弃最早的一条，避免堆积成"弹幕"
 *   S5  CSS 尺寸/位置: 宽度 min(88vw,420px)、12px 圆角、10px/16px 内边距、行高 1.5
 *   S6  CSS 语义色 + 弹窗位置: toast-error/success 存在，modal-center 抬离手势条，sheet 82vh
 *   S7  页面存在 #toast 挂载点，旧 1500ms 硬编码已移除
 *
 * 运行: node tests/test_v103512_toast_ui.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

const cache = src('js/07-cache.js');
const css = src('css/app.css');
const demo = src('demo.html');

/* ---------- 从 07-cache.js 抽取 TOAST 实现，放进假 DOM 里跑 ---------- */
const start = cache.indexOf('function toastDuration');
const end = cache.indexOf('/* ===== V5.3.6 通知与安装工具 ===== */');
const toastSrc = cache.slice(start, end);
check('S0 TOAST 实现片段可提取', start > 0 && end > start, `start=${start} end=${end}`);

function makeHarness() {
  let now = 0;
  const timers = [];
  const el = {
    id: 'toast',
    textContent: '',
    className: 'toast',
    _timer: null,
    _queue: [],
    _busy: false,
    classList: {
      add(c) { if (!new RegExp('(^|\\s)' + c + '(\\s|$)').test(el.className)) el.className += ' ' + c; },
      remove(c) { el.className = el.className.replace(new RegExp('(^|\\s)' + c + '(\\s|$)', 'g'), ' ').trim(); },
      contains(c) { return new RegExp('(^|\\s)' + c + '(\\s|$)').test(el.className); }
    }
  };
  const ctx = {
    document: { getElementById: (id) => (id === 'toast' ? el : null) },
    setTimeout: (fn, ms) => { now += ms; const t = { fn: fn, at: now, dead: false }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.dead = true; },
    console: { log() {}, info() {}, warn() {}, error() {} },
    Math: Math, String: String, Number: Number
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(toastSrc, ctx);
  // 依时间顺序推进，最多 200 次，防止死循环
  function drain() {
    let guard = 0;
    while (guard++ < 200) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers.shift();
      if (!t) break;
      if (t.dead) { guard--; continue; }
      t.fn();
    }
  }
  return { ctx: ctx, el: el, timers: timers, drain: drain };
}

/* ---------- S1 时长自适应 ---------- */
section('S1 时长按字数自适应');
{
  const h = makeHarness();
  const d = h.ctx.toastDuration;
  check('S1.1 短句(4 字) 1.8s 起', d('已保存', '') === 1800, d('已保存'));
  check('S1.2 中句(20 字) 明显长于 1.5s 旧值', d('已跳过 3 个空文件,请重新选择', '') > 1500, d('已跳过 3 个空文件,请重新选择'));
  check('S1.3 长句封顶 5000ms', d('x'.repeat(400), '') === 5000, d('x'.repeat(400)));
  check('S1.4 错误提示 2.2s 起', d('上传失败', 'error') === 2200, d('上传失败', 'error'));
  check('S1.5 长错误封顶 6500ms', d('x'.repeat(400), 'error') === 6500, d('x'.repeat(400), 'error'));
  check('S1.6 错误提示严格长于同长度普通提示', d('x'.repeat(40), 'error') > d('x'.repeat(40), ''), [d('x'.repeat(40), 'error'), d('x'.repeat(40), '')]);
}

/* ---------- S2 单条提示 ---------- */
section('S2 单条提示落到 #toast');
{
  const h = makeHarness();
  h.ctx.showToast('已保存 3 项', { type: 'success' });
  check('S2.1 文案写入', h.el.textContent === '已保存 3 项', h.el.textContent);
  check('S2.2 带 show 类', h.el.classList.contains('show'));
  check('S2.3 语义类 toast-success', h.el.classList.contains('toast-success'), h.el.className);
  check('S2.4 计时器时长 = 自适应时长', h.timers[0] && h.timers[0].at === h.ctx.toastDuration('已保存 3 项', 'success'), h.timers[0] && h.timers[0].at);
  const hb = makeHarness();
  hb.ctx.showToast('自定义时长', { duration: 900 });
  check('S2.5 opts.duration 可覆盖', hb.timers[0].at === 900, hb.timers[0].at);
  check('S2.6 缺 #toast 节点不抛错', (() => {
    const c = { document: { getElementById: () => null }, setTimeout: setTimeout, clearTimeout: clearTimeout, console: console };
    c.window = c; vm.createContext(c); vm.runInContext(toastSrc, c);
    try { c.showToast('x'); return true; } catch (e) { return false; }
  })());
}

/* ---------- S3/S4 串行队列 ---------- */
section('S3/S4 连续提示串行播放');
{
  const h = makeHarness();
  h.ctx.showToast('第一条');
  h.ctx.showToast('第二条');
  h.ctx.showToast('第三条');
  check('S3.1 第一条展示中不被覆盖', h.el.textContent === '第一条', h.el.textContent);
  check('S3.2 已排队 2 条', h.el._queue.length === 2, h.el._queue.length);
  const seen = [];
  const el = h.el;
  const push = () => { if (el.textContent !== seen[seen.length - 1]) seen.push(el.textContent); };
  push();
  // 逐步推进：每步跑掉当前最早的定时器
  let guard = 0;
  while (h.timers.length && guard++ < 50) {
    h.timers.sort((a, b) => a.at - b.at);
    const t = h.timers.shift();
    if (t.dead) continue;
    t.fn();
    push();
  }
  check('S3.3 三条按提交顺序依次出现', JSON.stringify(seen) === JSON.stringify(['第一条', '第二条', '第三条']), JSON.stringify(seen));
  check('S3.4 队列排空后 _busy 复位', el._busy === false, el._busy);
  check('S3.5 结束后无残留 show 类', !el.classList.contains('show'), el.className);

  const h2 = makeHarness();
  h2.ctx.showToast('A');
  ['B', 'C', 'D', 'E'].forEach((m) => h2.ctx.showToast(m));
  check('S4.1 队列上限 3 条', h2.el._queue.length === 3, h2.el._queue.length);
  check('S4.2 超限丢弃最早的一条(B)', h2.el._queue[0].msg === 'C', h2.el._queue.map((x) => x.msg).join(','));
}

/* ---------- S5/S6 样式 ---------- */
section('S5/S6 CSS 尺寸·位置·语义');
const toastRule = (css.match(/\.toast\{[^}]*\}/) || [''])[0];
check('S5.1 .toast 基础规则存在', !!toastRule);
check('S5.2 宽度封顶 min(88vw,420px)', /max-width:min\(88vw,420px\)/.test(toastRule), toastRule);
check('S5.3 圆角 12px(非胶囊)', /border-radius:12px/.test(toastRule), toastRule);
check('S5.4 内边距 10px 16px', /padding:10px 16px/.test(toastRule), toastRule);
check('S5.5 行高 1.5 支持多行', /line-height:1\.5/.test(toastRule), toastRule);
check('S5.6 长句换行不裁切', /white-space:normal/.test(toastRule) && /word-break:break-word/.test(toastRule), toastRule);
check('S5.7 居中且带安全区上浮动效', /left:50%/.test(toastRule) && /translateY\(8px\)/.test(toastRule), toastRule);
const showRule = (css.match(/\.toast\.show\{[^}]*\}/) || [''])[0];
check('S5.8 .toast.show 归位 translateY(0)', /translateY\(0\)/.test(showRule), showRule);
check('S6.1 错误语义色存在', /\.toast\.toast-error\{/.test(css));
check('S6.2 成功语义色存在', /\.toast\.toast-success\{/.test(css));
const centerRule = (css.match(/\.modal-center\{[^}]*\}/) || [''])[0];
check('S6.3 居中弹窗抬离底部手势条', /margin-bottom:calc\(20px \+ var\(--safe-bottom\)\)/.test(centerRule), centerRule);
const sheetRule = (css.match(/\.modal-sheet\{[^}]*\}/) || [''])[0];
check('S6.4 底部弹层 82vh + 安全区内边距', /max-height:82vh/.test(sheetRule) && /padding-bottom:var\(--safe-bottom\)/.test(sheetRule), sheetRule);

/* ---------- S7 挂载点与旧硬编码 ---------- */
section('S7 挂载点与旧逻辑清理');
check('S7.1 demo.html 存在 #toast 节点', /id="toast"/.test(demo));
check('S7.2 showToast 不再硬编码 1500ms', !/classList\.remove\('show'\),1500\)/.test(cache));
check('S7.3 安全封装 showToastSafe 仍可调用全局实现', /typeof global\.showToast === 'function'/.test(src('js/00-progress.js')));

/* ---------- 汇总 ---------- */
console.log('\n========== RESULT ==========');
console.log(`pass=${pass} fail=${fail}`);
if (fail) { console.log('failed: ' + failures.join(' | ')); process.exit(1); }
