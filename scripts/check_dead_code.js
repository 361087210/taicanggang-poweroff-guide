#!/usr/bin/env node
/**
 * V10.32.2 无效代码守卫
 * ------------------------------------------------------------
 * 用户要求「优化整体代码，清理无效代码」。人工翻 700 个函数定义不现实，
 * 这里把"定义了但没人调用"的检测固化成脚本，纳入 test:all：
 *   - 统计 js/*.js 里所有 function 定义
 *   - 引用来源 = js/*.js + demo.html（含 inline onclick）+ config.xml，
 *     不含 tests/ 与 docs/（测试里提到函数名不等于运行时真的调用它）
 *   - 只报"全仓库 0 次引用"的硬死代码，宁缺毋滥；允许清单放已知的对外出口
 *
 * 退出码：发现硬死代码 = 1，CI 会拦住"又加了一个没人用的函数"。
 * 用法：node scripts/check_dead_code.js [--list]
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const JS_FILES = fs.readdirSync(path.join(ROOT, 'js'))
  .filter(function (f) { return f.endsWith('.js'); })
  .sort()
  .map(function (f) { return 'js/' + f; });

/** 允许清单：这些函数是外部约定入口（控制台调试 / 未来插件 / HTML 动态拼接），
 *  静态扫描看不到引用，不能当死代码删。新增条目必须写清原因。 */
const ALLOW = {
  // 运维排查时在控制台手动调用
  tcgDiag: '控制台诊断入口',
  tcgDumpSyncState: '控制台排查同步状态',
  // 以下 4 个业务运行时没有调用点, 但是测试与模块契约的对外出口, 删除会破坏契约:
  mediaDirectUrlAlias: '视频播放基准测试直接调用, 校验直链别名等价性',
  navTop: '导航栈对外 API(测试与模块拆分清单依赖)',
  autoApproveLegacyPendingUsers: 'V10.8 有意保留的空实现, 防止旧逻辑复活自动审批用户',
  assertFeedbackFields: '反馈字段校验工具, 测试直接调用验证抛错码'
};

function readSrc(rel) {
  try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch (e) { return ''; }
}

const srcMap = {};
JS_FILES.forEach(function (f) { srcMap[f] = readSrc(f); });

// 引用语料：js 源码 + demo.html + config.xml（HTML 里的 inline onclick 也算真实调用）
const corpus = Object.keys(srcMap).map(function (f) { return srcMap[f]; })
  .concat([readSrc('demo.html'), readSrc('config.xml')])
  .join('\n');

const defs = [];
Object.keys(srcMap).forEach(function (f) {
  const re = /^[ \t]*(?:async[ \t]+)?function[ \t]+([A-Za-z_$][\w$]*)[ \t]*\(/gm;
  let m;
  while ((m = re.exec(srcMap[f])) !== null) defs.push({ name: m[1], file: f });
});

function refCount(name) {
  const re = new RegExp('(?<![\\w$.])' + name.replace(/\$/g, '\\$') + '(?![\\w$])', 'g');
  const hit = corpus.match(re);
  return hit ? hit.length : 0;
}

const dead = defs.filter(function (d) {
  if (ALLOW[d.name]) return false;
  return refCount(d.name) <= 1; // 定义本身算 1 次
});

const listOnly = process.argv.indexOf('--list') >= 0;
console.log('[dead-code] 函数定义 ' + defs.length + ' 个，硬死代码 ' + dead.length + ' 个' +
  (listOnly ? '' : ''));
if (dead.length) {
  dead.forEach(function (d) { console.log('  - ' + d.file + ' :: ' + d.name); });
  console.log('\n处理方式：删除该函数，或在 scripts/check_dead_code.js 的 ALLOW 里登记原因。');
  if (!listOnly) process.exit(1);
} else {
  console.log('✓ 没有无人调用的函数');
}
