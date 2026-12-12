#!/usr/bin/env node
/**
 * ============================================================
 * test_v10287_playback_qoe.js — 播放可观测性(QoE)核心四件套
 * ============================================================
 * 为什么要有这一版测试:
 *   视频已有 COS 主源 + 候选链回退 + 源健康记忆(偏"故障"观测),
 *   但"用户到底看得卡不卡"没有任何数据 —— 服务端全绿、用户喊卡时无从下手。
 *   本版补一个**非侵入式** QoE 模块: 只监听 <video> 事件, 不改播放主源逻辑,
 *   采集首帧 TTFF / 卡顿率 / 播放失败率 / 源切换次数, 复用飞书反馈表上报。
 *
 * 设计约束(沿用 test_v10275 的做法):
 *   - 零依赖: node:vm + 假 window/document/localStorage, 直接跑真实源码;
 *   - 断言行为而非文本: 用假时间轴真跑事件序列, 看聚合结果对不对;
 *   - 密钥红线: 不读不写任何 secret。
 *
 * 先红后绿: 模块 js/18-playback-qoe.js 尚未创建时, S0 与后续用例全部失败(红);
 * 实现后应全绿。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; failures.push(name); console.log('  ❌ ' + name + (extra ? ' — ' + extra : '')); }
}
function section(t) { console.log('\n=== ' + t + ' ==='); }

let SRC = '';
try { SRC = fs.readFileSync(path.join(ROOT, 'js/18-playback-qoe.js'), 'utf8'); }
catch (e) { SRC = ''; }
check('S0 模块文件存在 (js/18-playback-qoe.js)', SRC.length > 0, '文件缺失 → 后续用例将失败(红)');

/** 搭一个可控时间轴 + 假 document 的运行环境 */
function loadCtx(opts) {
  opts = opts || {};
  const store = Object.assign({}, opts.localStorage || {});
  let clock = typeof opts.now === 'number' ? opts.now : 1000;
  const listeners = {};
  const captured = opts.captured || [];
  const report = {
    capture: (p) => { captured.push(p); }
  };
  const theVideo = { tagName: 'VIDEO' }; // 同一播放器元素, 事件序列共享它
  const ctx = {
    window: { TCG_CONFIG: {}, TCGErrorReport: opts.noReport ? undefined : report },
    document: {
      addEventListener: (t, fn, capture) => { (listeners[t] = listeners[t] || []).push({ fn, capture }); }
    },
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
    Date: { now: () => clock },
    console, JSON, Math, Object, String, Array, Number,
    Map,
    __store: store,
    __captured: captured,
    __setClock: (v) => { clock = v; },
    __fire: (t, target) => { (listeners[t] || []).forEach((l) => l.fn({ target: target || theVideo })); },
    __listeners: listeners,
  };
  vm.createContext(ctx);
  if (SRC) vm.runInContext(SRC, ctx);
  return ctx;
}

const api = (ctx) => ctx.window.TCGPlaybackQoE;

/* ---------------- A. 聚合纯函数 ---------------- */
section('A. aggregate() 聚合核心四件套');

if (SRC) {
  {
    const ctx = loadCtx();
    check('A1 空会话返回 null', api(ctx).aggregate([]) === null);
    check('A2 null 输入返回 null', api(ctx).aggregate(null) === null);
  }
  {
    const ctx = loadCtx();
    const m = api(ctx).aggregate([
      { ttffMs: 400, stallMs: 100, playMs: 700, stallCount: 1, failed: false, sourceSwitches: 0 },
      { ttffMs: 800, stallMs: 300, playMs: 900, stallCount: 2, failed: true, sourceSwitches: 1 },
    ]);
    check('A3 首帧 TTFF 取中位数', m.ttffMedian === 600, '实际 ' + m.ttffMedian);
    check('A4 卡顿率 = 卡顿时长/(播放+卡顿)', m.stallRatePct === 20, '实际 ' + m.stallRatePct);
    check('A5 播放失败率 = 失败次数/总次数', m.failRatePct === 50, '实际 ' + m.failRatePct);
    check('A6 源切换次数求和', m.sourceSwitchTotal === 1, '实际 ' + m.sourceSwitchTotal);
    check('A7 播放次数计数', m.plays === 2, '实际 ' + m.plays);
  }
  {
    const ctx = loadCtx();
    const m = api(ctx).aggregate([{ ttffMs: null, stallMs: 0, playMs: 100, failed: false, sourceSwitches: 0 }]);
    check('A8 无首帧的会话不污染 TTFF 中位数', m.ttffMedian === null, '实际 ' + m.ttffMedian);
    check('A9 零播放时长不产生 NaN/除零', m.stallRatePct === 0, '实际 ' + m.stallRatePct);
  }
} else {
  check('A1-A9 跳过（模块缺失）', false);
}

/* ---------------- B. 上报文案 ---------------- */
section('B. formatReport() 摘要文案');

if (SRC) {
  const ctx = loadCtx();
  const m = api(ctx).aggregate([
    { ttffMs: 400, stallMs: 100, playMs: 900, stallCount: 1, failed: false, sourceSwitches: 0 },
  ]);
  const s = api(ctx).formatReport(m, '10.28.7');
  check('B1 含 QoE 标记', /\[QoE\]/.test(s), s);
  check('B2 含首帧/卡顿率/失败率/源切换四项',
    /首帧/.test(s) && /卡顿率/.test(s) && /失败率/.test(s) && /源切换/.test(s), s);
  check('B3 含版本号', /10\.28\.7/.test(s), s);
  check('B4 空指标返回空串', api(ctx).formatReport(null) === '');
} else {
  check('B1-B4 跳过（模块缺失）', false);
}

/* ---------------- C. 事件状态机（真跑时间轴） ---------------- */
section('C. 事件采集：首帧 / 卡顿 / 失败 / 源切换');

if (SRC) {
  {
    const ctx = loadCtx();
    ctx.__fire('play');                       // t0=1000
    ctx.__setClock(1400); ctx.__fire('playing');   // 首帧 400ms
    ctx.__setClock(2000); ctx.__fire('waiting');   // 卡顿开始
    ctx.__setClock(2300); ctx.__fire('playing');   // 卡顿 300ms
    ctx.__setClock(3500); ctx.__fire('ended');     // 收尾
    const sessions = api(ctx).sessions();
    check('C1 首帧 TTFF = playing - play', sessions[0].ttffMs === 400, JSON.stringify(sessions[0]));
    check('C2 卡顿时长累计正确', sessions[0].stallMs === 300, JSON.stringify(sessions[0]));
    check('C3 卡顿次数计数正确', sessions[0].stallCount === 1, JSON.stringify(sessions[0]));
  }
  {
    // seek 引起的 waiting 不应算网络卡顿
    const ctx = loadCtx();
    ctx.__fire('play');
    ctx.__setClock(1200); ctx.__fire('playing');
    ctx.__setClock(1500); ctx.__fire('seeking');
    ctx.__setClock(1600); ctx.__fire('waiting');   // seek 期间 → 跳过
    ctx.__setClock(1700); ctx.__fire('seeked');
    ctx.__setClock(1800); ctx.__fire('playing');
    ctx.__setClock(2000); ctx.__fire('ended');
    const s = api(ctx).sessions()[0];
    check('C4 seek 引起的 waiting 不计入卡顿', s.stallCount === 0 && s.stallMs === 0, JSON.stringify(s));
  }
  {
    // error → 失败；loadstart 多次 → 源切换
    const ctx = loadCtx();
    ctx.__fire('play');
    ctx.__fire('loadstart');                       // 第一次加载
    ctx.__setClock(1100); ctx.__fire('loadstart'); // 源切换
    ctx.__setClock(1200); ctx.__fire('loadstart'); // 又一次源切换
    ctx.__setClock(1300); ctx.__fire('error');
    ctx.__setClock(1400); ctx.__fire('ended');
    const s = api(ctx).sessions()[0];
    check('C5 error 标记播放失败', s.failed === true, JSON.stringify(s));
    check('C6 多次 loadstart 记为源切换 2 次', s.sourceSwitches === 2, JSON.stringify(s));
  }
  {
    // 非 video 元素事件应被忽略
    const ctx = loadCtx();
    ctx.__fire('play', { tagName: 'DIV' });
    ctx.__setClock(1200); ctx.__fire('playing', { tagName: 'DIV' });
    ctx.__setClock(1300); ctx.__fire('ended', { tagName: 'DIV' });
    check('C7 非 video 元素事件被忽略', api(ctx).sessions().length === 0, JSON.stringify(api(ctx).sessions()));
  }
  {
    // 监听必须在捕获阶段（video 事件不冒泡）
    const ctx = loadCtx();
    const playLs = ctx.__listeners.play || [];
    check('C8 事件监听挂在捕获阶段', playLs.length > 0 && playLs.every((l) => l.capture === true), JSON.stringify(playLs));
  }
} else {
  check('C1-C8 跳过（模块缺失）', false);
}

/* ---------------- D. 上报与节流 ---------------- */
section('D. 上报复用飞书反馈表 + 节流');

if (SRC) {
  {
    const ctx = loadCtx();
    ctx.__fire('play');
    ctx.__setClock(1400); ctx.__fire('playing');
    ctx.__setClock(3500); ctx.__fire('ended');
    check('D1 会话结束时触发一次上报', ctx.__captured.length === 1, '实际 ' + ctx.__captured.length);
    check('D2 上报文案含 [QoE]', /\[QoE\]/.test(String(ctx.__captured[0] && ctx.__captured[0].msg)),
      JSON.stringify(ctx.__captured[0]));
  }
  {
    // 1 小时内第二次播放不再上报（节流）
    const ctx = loadCtx();
    ctx.__fire('play'); ctx.__setClock(1400); ctx.__fire('playing'); ctx.__setClock(2000); ctx.__fire('ended');
    ctx.__setClock(3000); ctx.__fire('play'); ctx.__setClock(4000); ctx.__fire('playing'); ctx.__setClock(5000); ctx.__fire('ended');
    check('D3 1 小时内只上报一次', ctx.__captured.length === 1, '实际 ' + ctx.__captured.length);
    check('D4 节流时间戳已落 localStorage', typeof ctx.__store.tcg_qoe_last_submit === 'string');
  }
  {
    // 超过 1 小时允许再上报
    const ctx = loadCtx({ now: 1000 });
    ctx.__fire('play'); ctx.__setClock(1400); ctx.__fire('playing'); ctx.__setClock(2000); ctx.__fire('ended');
    ctx.__setClock(1000 + 3600 * 1000 + 2000); ctx.__fire('play');
    ctx.__setClock(1000 + 3600 * 1000 + 2500); ctx.__fire('playing');
    ctx.__setClock(1000 + 3600 * 1000 + 3000); ctx.__fire('ended');
    check('D5 超过 1 小时后允许再次上报', ctx.__captured.length === 2, '实际 ' + ctx.__captured.length);
  }
  {
    // 无上报通道时静默降级
    const ctx = loadCtx({ noReport: true });
    let threw = false;
    try {
      ctx.__fire('play'); ctx.__setClock(1400); ctx.__fire('playing'); ctx.__setClock(2000); ctx.__fire('ended');
    } catch (e) { threw = true; }
    check('D6 无飞书通道时静默降级不抛错', !threw);
  }
  {
    // 本地保留上限
    const ctx = loadCtx();
    for (let i = 0; i < 60; i++) {
      ctx.__fire('play'); ctx.__setClock(1000 + i * 100 + 50); ctx.__fire('ended');
    }
    check('D7 本地会话环形缓冲不超上限', api(ctx).sessions().length <= 50, '实际 ' + api(ctx).sessions().length);
  }
} else {
  check('D1-D7 跳过（模块缺失）', false);
}

/* ---------------- E. 非侵入性 ---------------- */
section('E. 非侵入：不改播放主源逻辑');

if (SRC) {
  check('E1 不引用 00-bootstrap 的播放源注册表',
    !/MEDIA_PLAYBACK_SOURCES|mediaDirectUrls|MEDIA_SOURCE_HEALTH/.test(SRC));
  check('E2 不改写 video.src（只读事件，不接管播放）',
    !/\.src\s*=/.test(SRC));
  check('E3 暴露 window.TCGPlaybackQoE', /window\.TCGPlaybackQoE\s*=/.test(SRC));
} else {
  check('E1-E3 跳过（模块缺失）', false);
}

console.log('\n  结果: ' + pass + ' 通过, ' + fail + ' 失败');
if (fail) { console.log('  失败项: ' + failures.join(' | ')); }
process.exit(fail ? 1 : 0);
