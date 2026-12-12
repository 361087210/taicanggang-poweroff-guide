/* ===========================================================
 * 模块: 18-playback-qoe.js — 播放可观测性 / QoE 核心四件套 (V10.28.7)
 * ===========================================================
 * 为什么存在:
 *   播放源已有"故障侧"观测(源健康记忆 + 全局错误上报),但"用户看得卡不卡"
 *   一直靠现场反馈 —— 服务端全绿、用户喊卡时无从下手。本模块在**不改动播放
 *   主源逻辑**的前提下,只监听 <video> 事件,采集四个体验指标:
 *     ① 首帧时间 TTFF   ② 卡顿率   ③ 播放失败率   ④ 源切换次数
 *
 * 设计约束(硬性, 见 tests/test_v10287_playback_qoe.js E 组):
 *   - 非侵入: 不引用播放源注册表, 不改写 video.src, 不接管回退链;
 *   - 捕获阶段监听: <video> 的 play/playing/waiting 等事件不冒泡, 必须用 capture;
 *   - 零依赖: 只用 localStorage + 可选 window.TCGErrorReport.capture;
 *   - 复用上报: 摘要走 TCGErrorReport.capture → 飞书反馈表(文本/平台/APP版本),
 *     1 小时节流, 与崩溃上报共用通道但不共用节流键;
 *   - 不阻塞: 全程 fire-and-forget, 任何异常静默降级。
 * =========================================================== */
(function(){
'use strict';

const SESSION_KEY = 'tcg_qoe_sessions_v1';     // 本地会话环形缓冲
const LAST_SUBMIT_KEY = 'tcg_qoe_last_submit';  // 上报节流(独立于崩溃上报)
const MAX_SESSIONS = 50;
const SUBMIT_INTERVAL_MS = 60 * 60 * 1000;      // 1 小时

function nowMs(){ return Date.now(); }

/* ---------- 纯函数(供单测) ---------- */

/** 中位数: 排序后取中间; 空数组返回 null */
function median(values){
  const a = (Array.isArray(values) ? values : [])
    .filter(function(v){ return typeof v === 'number' && isFinite(v) && v >= 0; })
    .slice()
    .sort(function(x, y){ return x - y; });
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/** 百分比: 分母 <= 0 一律 0, 绝不产生 NaN/Infinity */
function pct(numerator, denominator){
  if (!denominator || denominator <= 0) return 0;
  return Math.round(numerator * 100 / denominator);
}

/**
 * 聚合会话 → 核心四件套。
 * 卡顿率口径: 卡顿总时长 / (播放总时长 + 卡顿总时长)。
 */
function aggregate(sessions){
  const list = (Array.isArray(sessions) ? sessions : []).filter(Boolean);
  if (!list.length) return null;
  let totalStall = 0, totalPlay = 0, failed = 0, switchCount = 0;
  const ttffs = [];
  list.forEach(function(s){
    if (typeof s.ttffMs === 'number' && s.ttffMs >= 0) ttffs.push(s.ttffMs);
    totalStall += Number(s.stallMs) || 0;
    totalPlay += Number(s.playMs) || 0;
    if (s.failed) failed++;
    switchCount += Number(s.sourceSwitches) || 0;
  });
  return {
    plays: list.length,
    ttffMedian: median(ttffs),
    stallRatePct: pct(totalStall, totalPlay + totalStall),
    failRatePct: pct(failed, list.length),
    sourceSwitchTotal: switchCount
  };
}

/** 摘要文案: 四件套 + 版本, 走飞书反馈表 '文本' 字段 */
function formatReport(metrics, appVersion){
  if (!metrics) return '';
  const t = metrics.ttffMedian == null ? '—' : Math.round(metrics.ttffMedian) + 'ms';
  return '[QoE] 播放' + metrics.plays + '次 | 首帧中位' + t
    + ' | 卡顿率' + metrics.stallRatePct + '%'
    + ' | 失败率' + metrics.failRatePct + '%'
    + ' | 源切换' + metrics.sourceSwitchTotal + '次'
    + ' | v' + (appVersion || '?');
}

/* ---------- 本地环形缓冲 ---------- */

function drain(){
  try { const a = JSON.parse(localStorage.getItem(SESSION_KEY) || '[]'); return Array.isArray(a) ? a : []; }
  catch (e) { return []; }
}
function save(list){
  try { localStorage.setItem(SESSION_KEY, JSON.stringify(list)); } catch (e) { /* 配额满不影响主流程 */ }
}
function pushSession(s){
  const list = drain();
  list.unshift(s);
  save(list.slice(0, MAX_SESSIONS));
}

/* ---------- 上报(复用错误通道, 独立节流) ---------- */

function maybeSubmit(session){
  const now = nowMs();
  let raw = null;
  try { raw = localStorage.getItem(LAST_SUBMIT_KEY); } catch (e) {}
  if (raw != null && (now - Number(raw)) < SUBMIT_INTERVAL_MS) return; // 无记录=从未上报, 允许首发
  if (typeof window === 'undefined' || !window.TCGErrorReport || typeof window.TCGErrorReport.capture !== 'function') return;
  try { localStorage.setItem(LAST_SUBMIT_KEY, String(now)); } catch (e) {}
  try {
    const appVersion = (typeof APP_VERSION !== 'undefined' && APP_VERSION) || '';
    window.TCGErrorReport.capture({ msg: formatReport(aggregate([session]), appVersion), src: 'playback-qoe' });
  } catch (e) { /* 上报失败静默 */ }
}

/* ---------- 事件状态机(每个 <video> 元素独立) ---------- */

/** WeakMap 不必强求: 用普通 Map, 会话数极少且随 ended 清理 */
const sessions = (typeof Map !== 'undefined') ? new Map() : Object.create(null);
function stateFor(video){
  if (!video) return null;
  let s = sessions.get ? sessions.get(video) : sessions[video];
  if (!s) {
    s = { t0: 0, playing: false, seeking: false, ttffMs: null,
          stallStart: 0, stallMs: 0, stallCount: 0, loadStarts: 0, failed: false };
    if (sessions.set) sessions.set(video, s); else sessions[video] = s;
  }
  return s;
}
function clearState(video){ if (sessions.delete) sessions.delete(video); else delete sessions[video]; }

function onPlay(e){
  const v = e && e.target;
  if (!v || String(v.tagName || '').toUpperCase() !== 'VIDEO') return;
  const s = stateFor(v);
  s.t0 = nowMs(); s.playing = false; s.seeking = false;
  s.ttffMs = null; s.stallStart = 0; s.stallMs = 0; s.stallCount = 0;
  s.loadStarts = 0; s.failed = false;
}
function onPlaying(e){
  const v = e && e.target;
  if (!v || String(v.tagName || '').toUpperCase() !== 'VIDEO') return;
  const s = stateFor(v);
  const t = nowMs();
  if (!s.playing) { s.playing = true; if (s.t0) s.ttffMs = t - s.t0; }
  if (s.stallStart) { s.stallMs += t - s.stallStart; s.stallStart = 0; }
}
function onWaiting(e){
  const v = e && e.target;
  if (!v || String(v.tagName || '').toUpperCase() !== 'VIDEO') return;
  const s = stateFor(v);
  if (s.seeking) return;                 // seek 造成的加载不算网络卡顿
  if (!s.stallStart) { s.stallStart = nowMs(); s.stallCount++; }
}
function onSeeking(e){
  const v = e && e.target;
  if (!v || String(v.tagName || '').toUpperCase() !== 'VIDEO') return;
  stateFor(v).seeking = true;
}
function onSeeked(e){
  const v = e && e.target;
  if (!v || String(v.tagName || '').toUpperCase() !== 'VIDEO') return;
  stateFor(v).seeking = false;
}
function onError(e){
  const v = e && e.target;
  if (!v || String(v.tagName || '').toUpperCase() !== 'VIDEO') return;
  stateFor(v).failed = true;
}
function onLoadStart(e){
  const v = e && e.target;
  if (!v || String(v.tagName || '').toUpperCase() !== 'VIDEO') return;
  stateFor(v).loadStarts++;
}
function onEnded(e){
  const v = e && e.target;
  if (!v || String(v.tagName || '').toUpperCase() !== 'VIDEO') return;
  const s = stateFor(v);
  const playMs = s.t0 ? Math.max(0, nowMs() - s.t0) : 0;
  const rec = {
    ts: nowMs(),
    ttffMs: s.ttffMs,
    stallMs: s.stallMs,
    stallCount: s.stallCount,
    playMs: playMs,
    failed: s.failed,
    sourceSwitches: Math.max(0, s.loadStarts - 1)
  };
  clearState(v);
  pushSession(rec);
  maybeSubmit(rec);
}

const LISTENERS = [
  ['play', onPlay], ['playing', onPlaying], ['waiting', onWaiting],
  ['seeking', onSeeking], ['seeked', onSeeked], ['error', onError],
  ['loadstart', onLoadStart], ['ended', onEnded]
];

function install(){
  if (typeof window === 'undefined' || window.__tcgQoEInstalled) return false;
  window.__tcgQoEInstalled = true;
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return true;
  LISTENERS.forEach(function(pair){ document.addEventListener(pair[0], pair[1], true); }); // 捕获阶段
  return true;
}
function reset(){
  try { localStorage.removeItem(SESSION_KEY); localStorage.removeItem(LAST_SUBMIT_KEY); } catch (e) {}
}

window.TCGPlaybackQoE = {
  install: install, reset: reset,
  sessions: drain, aggregate: aggregate, formatReport: formatReport,
  median: median, pct: pct,
  MAX_SESSIONS: MAX_SESSIONS, SUBMIT_INTERVAL_MS: SUBMIT_INTERVAL_MS
};
install();
})();
