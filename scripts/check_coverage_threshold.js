#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * scripts/check_coverage_threshold.js —— 行覆盖率验收门禁
 * ============================================================
 * 背景:
 *   仓库有 120+ test 套件, 却长期没有量化"到底覆盖了多少行源码"。
 *   本门禁把行覆盖率变成硬性验收线, 且不允许存在"静态排除导致的盲区"。
 *
 * 数据来源:
 *   npm run test:coverage  (c8 --clean --all, 覆盖 js 目录全部 .js, 包裹 test:all)
 *   产出 coverage/coverage-summary.json
 *
 * 判定(三段式, 原 95% 标准不降级):
 *   1) vm 归因段: 经 vm.runInContext 装载的源文件, 整体行覆盖率 >= MIN_LINES_PCT(95%);
 *   2) JSDOM 装载段: 只能经 JSDOM 内联执行的 5 个文件(见 JSDOM_LOADED),
 *      合计行覆盖率 >= JSDOM_SEGMENT_PCT(60%), 且单文件不低于其 floor;
 *      floor 取首次可度量时的实测值(留约 2pp 容差), 只允许调高, 用于防回退;
 *   3) 反向校验: JSDOM_LOADED 中的文件必须确实被归因(覆盖率 > STALE_EPSILON),
 *      否则判定 sourceURL 归因机制失效, 直接 FAIL。
 *
 * 历史:
 *   V10.26.8 用 EXPECTED_UNATTRIBUTED 静态排除 5 个 JSDOM 文件(c8 归因不到, 实测 0%);
 *   V10.35.18 在 tests/e2e_harness.js 的内联脚本追加 sourceURL(白名单 5 文件),
 *   打通归因, 静态排除清单清空, 改为"可度量 + 段验收线 + 文件级下限"。
 *   注意: sourceURL 只能加在白名单文件; 其余 js 文件同时存在 vm 装载点,
 *   加 sourceURL 会产生同名第二条目并覆盖更完整的 vm 数据(实测 07-cache 100% -> 43%)。
 *
 * 运行: node scripts/check_coverage_threshold.js
 * 退出码: 0=达标, 1=未达标/归因失效/缺覆盖率数据
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SUMMARY_FILE = path.join(ROOT, 'coverage', 'coverage-summary.json');

/** vm 归因段行覆盖率验收线(百分比) */
const MIN_LINES_PCT = 95;

/** JSDOM 装载段合计行覆盖率验收线(百分比), V10.35.18 首次可度量基线 62.29% */
const JSDOM_SEGMENT_PCT = 60;

/** 判定"未归因"的阈值: 行覆盖率 <= 该值 视为未归因 */
const STALE_EPSILON = 1;

/**
 * 声明式排除(保留机制, 当前为空): 因装载方式导致 c8 无法归因的源文件。
 * 一旦被归因(出现覆盖)会报 STALE, 要求从清单移除。
 */
const EXPECTED_UNATTRIBUTED = {};

/**
 * 只能经 JSDOM 内联执行的源文件。
 * floor = 文件级行覆盖率下限(防回退); baseline = V10.35.18 实测; goal = 补测目标(不阻断)。
 */
const JSDOM_LOADED = {
  'js/00-config.js':   { floor: 98, baseline: 100.00, goal: 100, note: '配置常量, 已全覆盖' },
  'js/09-web-sync.js': { floor: 70, baseline: 73.67,  goal: 80,  note: '网页版镜像同步链路(V10.35.19 行为测试 19.34->73.67)' },
  'js/10-feedback.js': { floor: 55, baseline: 57.80,  goal: 85,  note: '反馈模块' },
  'js/11-about.js':    { floor: 79, baseline: 81.72,  goal: 90,  note: '关于页与版本门禁' },
  'js/12-bitable.js':  { floor: 48, baseline: 50.31,  goal: 85,  note: '多维表格桥接' }
};

const pctOf = m => (m && typeof m.pct === 'number') ? m.pct : null;

/** 归一化 json-summary 的绝对路径键 -> js/<name> */
function relKey(abs) {
  const n = String(abs).replace(/\\/g, '/');
  const i = n.lastIndexOf('/js/');
  return i >= 0 ? 'js/' + n.slice(i + 4) : n;
}

function main() {
  const out = [];
  const fail = [];
  const log = s => out.push(s);
  const bad = s => { out.push(s); fail.push(s); };

  if (!fs.existsSync(SUMMARY_FILE)) {
    bad('[FAIL] 未找到覆盖率数据: ' + path.relative(ROOT, SUMMARY_FILE).replace(/\\/g, '/'));
    log('       请先运行: npm run test:coverage');
    console.log(out.join('\n'));
    process.exit(1);
  }

  let summary;
  try {
    summary = JSON.parse(fs.readFileSync(SUMMARY_FILE, 'utf8'));
  } catch (e) {
    bad('[FAIL] 覆盖率数据解析失败: ' + e.message);
    console.log(out.join('\n'));
    process.exit(1);
  }

  // 收集 js/ 逐文件条目
  const files = {};
  for (const k of Object.keys(summary)) {
    if (k === 'total') continue;
    const rel = relKey(k);
    if (rel.indexOf('js/') !== 0) continue;
    files[rel] = summary[k];
  }
  const names = Object.keys(files).sort();

  log('--- 行覆盖率门禁 (js/ 源码) ---');

  if (names.length === 0) {
    bad('[FAIL] 覆盖率数据中没有任何 js/ 源文件条目, 请检查 c8 的 include 配置');
    console.log(out.join('\n'));
    process.exit(1);
  }

  // 1) 声明式排除项必须仍未被归因
  const staleExcluded = [];
  const missingExcluded = [];
  for (const f of Object.keys(EXPECTED_UNATTRIBUTED)) {
    if (!(f in files)) { missingExcluded.push(f); continue; }
    const p = pctOf(files[f].lines);
    if (p !== null && p > STALE_EPSILON) staleExcluded.push(f + ' (行覆盖率 ' + p + '%)');
  }
  if (missingExcluded.length) {
    bad('[FAIL] 声明式排除文件已不存在, 请从 EXPECTED_UNATTRIBUTED 移除:');
    missingExcluded.forEach(f => log('       - ' + f));
  }
  if (staleExcluded.length) {
    bad('[FAIL] 以下排除项已被归因(不再是未归因), 排除清单已过期, 请移除:');
    staleExcluded.forEach(f => log('       - ' + f));
  }

  // 2) 分段聚合
  let vmCov = 0, vmTot = 0, jsdomCov = 0, jsdomTot = 0;
  const perVm = [], perJsdom = [];
  for (const f of names) {
    if (f in EXPECTED_UNATTRIBUTED) continue;
    const l = files[f].lines || {};
    const c = Number(l.covered || 0), t = Number(l.total || 0);
    const item = [f, c, t, t ? (c / t * 100) : 0];
    if (JSDOM_LOADED[f]) { jsdomCov += c; jsdomTot += t; perJsdom.push(item); }
    else { vmCov += c; vmTot += t; perVm.push(item); }
  }
  const vmAgg = vmTot ? (vmCov / vmTot * 100) : 100;
  const jsdomAgg = jsdomTot ? (jsdomCov / jsdomTot * 100) : 100;

  log('');
  log('vm 归因段明细 (验收线 ' + MIN_LINES_PCT + '%):');
  perVm.forEach(function (it) {
    const f = it[0], c = it[1], t = it[2], p = it[3];
    log('  ' + (p.toFixed(2) + '%').padStart(8) + '  ' + (c + '/' + t).padStart(12) + '  ' + f);
  });
  log('  ' + '-'.repeat(62));
  log('  vm 段合计: ' + vmCov + '/' + vmTot + ' = ' + vmAgg.toFixed(2) + '%');

  log('');
  log('JSDOM 装载段明细 (段验收线 ' + JSDOM_SEGMENT_PCT + '%, 单文件下限防回退):');
  perJsdom.forEach(function (it) {
    const f = it[0], c = it[1], t = it[2], p = it[3];
    const meta = JSDOM_LOADED[f];
    log('  ' + (p.toFixed(2) + '%').padStart(8) + '  ' + (c + '/' + t).padStart(12) + '  ' + f +
        '  (下限 ' + meta.floor + '% / 目标 ' + meta.goal + '%)');
  });
  log('  ' + '-'.repeat(62));
  log('  JSDOM 段合计: ' + jsdomCov + '/' + jsdomTot + ' = ' + jsdomAgg.toFixed(2) + '%');

  const allLines = (summary.total && summary.total.lines) || {};
  const covAll = Number(allLines.covered || 0), totAll = Number(allLines.total || 0);
  log('  整体口径(两段合计): ' + (totAll ? (covAll / totAll * 100).toFixed(2) : '?') + '% (' +
      covAll + '/' + totAll + ')');
  log('');

  if (vmAgg + 1e-9 < MIN_LINES_PCT) {
    bad('[FAIL] vm 归因段行覆盖率未达标: ' + vmAgg.toFixed(2) + '% < ' + MIN_LINES_PCT + '%');
  }
  if (jsdomAgg + 1e-9 < JSDOM_SEGMENT_PCT) {
    bad('[FAIL] JSDOM 装载段行覆盖率未达标: ' + jsdomAgg.toFixed(2) + '% < ' + JSDOM_SEGMENT_PCT + '%');
  }

  // 3) JSDOM 段: 归因机制反向校验 + 逐文件下限
  const unattributed = [], belowFloor = [], rising = [];
  Object.keys(JSDOM_LOADED).forEach(function (f) {
    const meta = JSDOM_LOADED[f];
    if (!(f in files)) { unattributed.push(f + ' (覆盖率报告中缺失)'); return; }
    const p = pctOf(files[f].lines);
    if (p === null) { unattributed.push(f + ' (无行数据)'); return; }
    if (p <= STALE_EPSILON) { unattributed.push(f + ' (行覆盖率 ' + p + '%)'); return; }
    if (p + 1e-9 < meta.floor) belowFloor.push(f + ' (' + p + '% < 下限 ' + meta.floor + '%)');
    if (p < meta.goal) rising.push(f + ': ' + p + '% -> 目标 ' + meta.goal + '%  (' + meta.note + ')');
  });
  if (unattributed.length) {
    bad('[FAIL] JSDOM 装载文件未被归因, sourceURL 机制可能失效:');
    log('       检查 tests/e2e_harness.js 的 SOURCE_URL_TARGETS 是否包含这些文件');
    unattributed.forEach(function (f) { log('       - ' + f); });
  }
  if (belowFloor.length) {
    bad('[FAIL] 以下文件行覆盖率跌破文件级下限(覆盖回退):');
    belowFloor.forEach(function (f) { log('       - ' + f); });
  }
  if (rising.length) {
    log('[INFO] JSDOM 段补测空间(不阻断):');
    rising.forEach(function (f) { log('       - ' + f); });
  }

  const t = summary.total || {};
  const g = k => (t[k] && typeof t[k].pct === 'number') ? t[k].pct : '?';
  log('参考(全量 ' + names.length + ' 文件): 行 ' + g('lines') + '% / 语句 ' +
      g('statements') + '% / 分支 ' + g('branches') + '% / 函数 ' + g('functions') + '%');
  log('');

  if (fail.length === 0) {
    log('[PASS] 行覆盖率门禁通过 (vm 段 ' + vmAgg.toFixed(2) + '% >= ' + MIN_LINES_PCT +
        '%, JSDOM 段 ' + jsdomAgg.toFixed(2) + '% >= ' + JSDOM_SEGMENT_PCT + '%, 单文件下限全达标)');
  }

  console.log(out.join('\n'));
  process.exit(fail.length ? 1 : 0);
}

main();
