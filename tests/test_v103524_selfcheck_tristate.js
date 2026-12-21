#!/usr/bin/env node
/**
 * tests/test_v103524_selfcheck_tristate.js
 * V10.35.24 需求1: 同步自检三态口径回归。
 *
 * 现场（模拟器 com.taicanggang.poweroff V10.35.22, 2026-12-21）：
 *   数据同步中心显示「同步自检结果 共 9 项，5 项正常，4 项需处理」，
 *   且进度弹窗走 P.fail 标红，组长第一反应是"同步坏了"。
 *   实际逐项看：只有 1 项是真缺（飞书 AppSecret 未配置），
 *   另外 3 项都是它的下游连锁（token 取不到 → 数据目录/媒体目录/云端目录全"跳过"）。
 *
 * 另一处矛盾：同步页顶部文案「飞书账号已配置 ✓ / 已连接 · vX」只判 appId，
 *   而自检按 feishuCfgReady(appId && appSecret) 判——同一屏两句话互相打脸。
 *
 * 本测试锁定：
 *   T1 _diagCount 三态计数与播报文案（需处理只算真失败, 未检查单列）
 *   T2 自检两个"跳过"分支标记 skip、且不再计入异常
 *   T3 渲染/复制/自动收起/日志全部按三态口径
 *   T4 飞书状态文案三态（完整/仅AppID/未配置）
 *   T5 syncSelfCheck 走 _diagCount, 不存在第二套计数口径
 *
 * 运行: node tests/test_v103524_selfcheck_tristate.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const H = require('./e2e_harness.js');

const ROOT = path.resolve(__dirname, '..');
const SYNC_SRC = fs.readFileSync(path.join(ROOT, 'js', '05-sync.js'), 'utf8');
const BOOT_SRC = fs.readFileSync(path.join(ROOT, 'js', '00-bootstrap.js'), 'utf8');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const RUNNER = fs.readFileSync(path.join(ROOT, 'scripts', 'run_all_tests.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

/* ============================================================
 * T1 _diagCount 三态计数
 * ============================================================ */
section('T1 三态计数与播报文案');
(function () {
  const ctx = { console: { log() {} } };
  vm.createContext(ctx);
  vm.runInContext(H.extractNamedBlock(SYNC_SRC, '_diagCount'), ctx);
  const count = ctx._diagCount;
  check('T1-a _diagCount 已实现为可测函数', typeof count === 'function');

  /* 现场真实组合: 5 正常 + 2 未检查 + 2 真异常 */
  const scene = [
    { name: '飞书 AppID / AppSecret', ok: false, skip: false, detail: '缺失' },
    { name: '同步根目录 Token', ok: true, skip: false, detail: 'xxx' },
    { name: 'tenant_access_token 获取', ok: false, skip: true, detail: '未检查' },
    { name: '云端目录检查', ok: false, skip: true, detail: '未检查' },
    { name: 'A', ok: true }, { name: 'B', ok: true }, { name: 'C', ok: true },
    { name: 'D', ok: true }, { name: 'E', ok: true }
  ];
  const r = count(scene);
  check('T1-b 需处理只算真失败(1 项), 未检查不混入', r.bad.length === 1, { bad: r.bad.length });
  check('T1-c 未检查单独计数(2 项)', r.skipped.length === 2, { skipped: r.skipped.length });
  check('T1-d 正常计数正确(6 项)', r.ok.length === 6, { ok: r.ok.length });
  check('T1-e 文案含三态且顺序固定',
    /^共 9 项，6 项正常，1 项需处理，2 项未检查（缺前置凭据）$/.test(r.summary), r.summary);

  /* 只有"未检查"没有真异常时: 文案不得出现"需处理" */
  const onlySkip = count([
    { name: 'x', ok: false, skip: true },
    { name: 'y', ok: true },
    { name: 'z', ok: true }
  ]);
  check('T1-f 仅未检查时不播报"需处理"', !/需处理/.test(onlySkip.summary), onlySkip.summary);
  check('T1-g 仅未检查时 bad 为空(不触发失败弹窗)', onlySkip.bad.length === 0, onlySkip.bad.length);

  /* 全绿: 旧版文案就是这条, 必须保持"共 N 项，N 项正常"(不带多余尾巴) */
  const allOk = count([{ name: 'a', ok: true }, { name: 'b', ok: true }]);
  check('T1-h 全绿文案无尾巴', allOk.summary === '共 2 项，2 项正常', allOk.summary);

  /* 全异常 */
  const allBad = count([{ name: 'a', ok: false }, { name: 'b', ok: false, skip: false }]);
  check('T1-i 全异常文案', allBad.summary === '共 2 项，0 项正常，2 项需处理', allBad.summary);

  /* 脏入参不得抛错(自检 rows 可能被外部截断) */
  let threw = false;
  try { count(null); count(undefined); count([null, { ok: true }]); }
  catch (e) { threw = true; }
  check('T1-j 空/脏入参不抛错', threw === false);
})();

/* ============================================================
 * T2 跳过分支标记 skip
 * ============================================================ */
section('T2 自检"跳过"分支改为"未检查"');
(function () {
  check('T2-a tenant_access_token 分支标记 skip',
    /add\('tenant_access_token 获取',\s*false,\s*'未检查：飞书 AppSecret 未配置[^']*',\s*\{ skip: true \}\)/.test(SYNC_SRC));
  check('T2-b 云端目录检查分支标记 skip',
    /add\('云端目录检查',\s*false,\s*'未检查：未取得访问凭据[^']*',\s*\{ skip: true \}\)/.test(SYNC_SRC));
  check('T2-c 旧口径「跳过：」文案已清零', SYNC_SRC.indexOf("'跳过：") === -1);
  check('T2-d add 支持第 4 参 skip', /const add = function\(name, ok, detail, opts\)\{[^}]*skip: !!\(opts && opts\.skip\)/.test(SYNC_SRC));
  check('T2-e 凭据缺失本身仍判异常(不是 skip)',
    /add\('飞书 AppID \/ AppSecret', cfgOk,/.test(SYNC_SRC) && /add\('同步根目录 Token', !!\(cfg && cfg\.folder\)/.test(SYNC_SRC));
})();

/* ============================================================
 * T3 渲染 / 复制 / 收起 / 日志口径
 * ============================================================ */
section('T3 展示与副作用口径一致');
(function () {
  const renderBlock = H.extractNamedBlock(SYNC_SRC, '_renderDiag');
  check('T3-a 标题着色按 bad(不含 skip)', /const bad = rows\.filter\(function\(r\)\{ return !r\.ok && !r\.skip; \}\)/.test(renderBlock));
  check('T3-b 未检查条目用灰点', /r\.skip \? 'bg-gray-300'/.test(renderBlock));

  const copyBlock = H.extractNamedBlock(SYNC_SRC, '_diagCopy');
  check('T3-c 复制文本区分三态', /r\.skip \? '\[未检查\] ' : \(r\.ok \? '\[正常\] ' : '\[异常\] '\)/.test(copyBlock));

  /* finally 自动收起: 只有真异常才保持弹窗 */
  check('T3-d 自动收起按 bad(不含 skip)判定', /const _bad = \(rows \|\| \[\]\)\.filter\(function\(r\)\{ return !r\.ok && !r\.skip; \}\)\.length;/.test(SYNC_SRC));
  /* 同步日志: 未检查不该写成红色 */
  check('T3-e 同步日志颜色按 bad 计数',
    /addSyncLog\('同步自检 ' \+ summary, bad\.length \? 'red' : 'green'\)/.test(SYNC_SRC));
  /* 进度详情文本三态 */
  check('T3-f 进度详情用 [未检查] 标签',
    /r\.skip \? '\[未检查\] ' : \(r\.ok \? '\[正常\] ' : '\[异常\] '\)/.test(SYNC_SRC));
})();

/* ============================================================
 * T4 飞书状态文案三态
 * ============================================================ */
section('T4 飞书配置状态文案不再自相矛盾');
(function () {
  const ctx = { console: { log() {}, warn() {} }, window: {}, localStorage: { getItem() { return null; } } };
  vm.createContext(ctx);
  vm.runInContext(H.extractNamedBlock(BOOT_SRC, 'feishuCfgReady'), ctx);
  vm.runInContext(H.extractNamedBlock(SYNC_SRC, '_feishuStatusText'), ctx);
  const text = ctx._feishuStatusText;
  check('T4-a _feishuStatusText 已实现', typeof text === 'function');

  check('T4-b 凭据完整 → 已配置 ✓', /已配置 ✓/.test(text({ appId: 'cli_aaa', appSecret: 's3cr3t' })));
  const onlyId = text({ appId: 'cli_aaa' });
  check('T4-c 仅 AppID → 明确缺 App Secret', /缺 App Secret/.test(onlyId) && onlyId.indexOf('已配置 ✓') === -1, onlyId);
  check('T4-d 空配置 → 未配置', text(null) === '未配置飞书账号' && text({}) === '未配置飞书账号');

  check('T4-e 同步页状态行走三态函数', /if\(st\)st\.textContent=_feishuStatusText\(cfg\);/.test(SYNC_SRC));
  check('T4-f 保存后也走三态函数', /if\(st\)st\.textContent=_feishuStatusText\(getFeishuCfg\(\)\);/.test(SYNC_SRC));
  check('T4-g 云连接文案要求凭据完整(缺 Secret 不再显示已连接)',
    /if\(feishuCfgReady\(cfg,false\)\) cv\.textContent='已连接 · v'\+APP_VERSION;/.test(SYNC_SRC)
    && /else if\(cfg&&cfg\.appId\) cv\.textContent='未连接 · 缺 App Secret';/.test(SYNC_SRC));
})();

/* ============================================================
 * T5 单一计数口径 + 测试登记
 * ============================================================ */
section('T5 口径唯一性与测试登记');
(function () {
  check('T5-a syncSelfCheck 使用 _diagCount', /const _c = _diagCount\(rows\);\s*\n\s*const bad = _c\.bad;/.test(SYNC_SRC));
  /* 源码里除 _diagCount 内部外, 不应再有"共 N 项…项正常"的拼装 */
  const summaryBuilds = (SYNC_SRC.match(/'共 ' \+/g) || []).length;
  check('T5-b 汇总文案只在 _diagCount 里拼一次', summaryBuilds === 1, summaryBuilds);

  check('T5-c package.json 已登记本测试脚本',
    !!(PKG.scripts && PKG.scripts['test:v103524-selfcheck']), Object.keys(PKG.scripts || {}).length);
  check('T5-d iOS hook 隔离测试也已登记',
    !!(PKG.scripts && PKG.scripts['test:v103524-ios-hook']));
  check('T5-e runner 已收录本测试', /test:v103524-selfcheck/.test(RUNNER));
  check('T5-f runner 已收录 iOS hook 测试', /test:v103524-ios-hook/.test(RUNNER));
})();

console.log('\n----------------------------------------');
console.log('V10.35.24 自检三态: ' + pass + ' 通过 / ' + fail + ' 失败');
if (fail) { console.log('失败项已在上方标注'); process.exit(1); }
