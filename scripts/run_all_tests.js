#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * scripts/run_all_tests.js —— test:all 的可靠执行器(修复 CI 结构问题 1)
 * ============================================================
 * 问题背景:
 *   原 package.json 的 test:all 是一长串 `npm run test:X && npm run test:Y && ...`
 *   (共 48 个子套件)。`&&` 串联的致命缺陷: 任一子套件失败会让整条链硬中断,
 *   后续十几个套件完全不执行, 使"test:all 全绿"这条验收线长期不可信(红灯被
 *   静默吞掉, 无人察觉)。
 *
 * 本脚本的做法:
 *   逐个执行 test:all 引用到的每个子脚本, 不因失败提前退出, 收集每个套件的退出码,
 *   最后打印"通过/失败"汇总表, 并按"是否有任一失败"决定 process.exit 码。
 *
 * 设计要点:
 *   - TEST_SUITES 即原 test:all 的子脚本清单(单一真源)。scripts/check_ci_coverage.js
 *     复用它来推导 CI 可达性闭包 —— 否则改为本 runner 后子套件会全部"不可达"而误报。
 *   - 每个子脚本通过 `npm run <script>` 执行, 严格沿用 package.json 中的定义。
 *   - 本文件被 check_ci_coverage.js require 时只导出 TEST_SUITES, 不会触发 main(),
 *     避免门禁脚本误把全部测试跑一遍。
 *
 * 运行: node scripts/run_all_tests.js
 * 退出码: 0 = 全部通过; 1 = 任一子套件失败
 */

const { execSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

/**
 * 子套件清单 —— 原 test:all 串联的 52 个套件(单一真源)。
 * 注意: 仅复刻原 test:all 引用的子脚本, 不增不减; 新增套件须同步加入此处
 * 并登记到 package.json 的对应 test:* 脚本(否则 check_ci_coverage 门禁会拦截)。
 */
const TEST_SUITES = [
  'test:sync-engine',
  'test:feishu-proxy',
  'test:v10254-deep',
  'test:v10254',
  'test:v10251-gc',
  'test:v10251',
  'test:version',
  'check:cos-env',
  'test:release-split',
  'check:two-end',
  'test:two-end-gate',
  'test:logic',
  'test:runtime',
  'test:v103',
  'test:v103538-cache-guard',
  'test:v103539-library-play', 'test:v103539-referrer-guard', 'test:v103539-library-ui-cover',
  'test:v104',
  'test:v105',
  'test:v106',
  'test:v107',
  'test:v108',
  'test:v109',
  'test:v1010',
  'test:v1011',
  'test:v1013',
  'test:v1014',
  'test:v1015',
  'test:v110-bitable',
  'test:v110-audit',
  'test:v1016',
  'test:refactor',
  'test:registration',
  'test:video',
  'test:v1019-addvehicle',
  'test:v1020-crud',
  'test:v1021-guard',
  'test:v1019-gate',
  'test:v1019-hygiene',
  'test:linkkey',
  'test:backup',
  'test:web-account',
  'test:manifest',
  'test:remove-guard',
  'test:audit',
  'test:export-photo',
  'test:vehicles-sync',
  'test:validate-web',
  'test:docx-sheets',
  'test:video-sync',
  'test:v1033',
  'test:feedback-version',
  'test:feedback-status',
  'test:process-feedback',
  'test:crypto-capability',
  'test:nav-guard',
  'test:vehicle-integrity',
  'test:v10195',
  'test:v1035',
  'test:zero-guard',
  'test:sync-idempotent',
  'test:photo-sync',
  'test:honest-empty',
  'test:v1038',
  'test:v1039',
  'test:v1025-media-paths',
  'test:v1025-media-paths-e2e',
  'test:mirror-diag',
  'test:v10256-decode',
  'test:v10257-media-library',
  'test:v10260-lazy-export',
  'test:v10261-tailwind',
  'test:v10262-alias',
  'test:v10263-shared-refs',
  'test:v10264-video-fp',
  'test:v10265-binding',
  'test:v10266-independence',
  'test:v10267-error-report',
  'test:v10268-governance',
  'test:v10272-ci-pr-secrets',
  'test:v10273-media-link',
  'test:v10275-playback',
  'test:v10276-pages-retry',
  'test:v10277-feishu-dedupe',
  'test:v10278-feishu-upload-retry',
  'test:v10280-media-trash',
  'test:v10281-cos',
  'test:v10282-single-source',
  'test:v10283-package-photo-budget',
  'test:v10284-media-hard-delete',
  'test:v10285-update-prompt',
  'test:v10286-rollback',
  'test:cos',
  'test:cos-runtime',
  'test:v10292-media-cos-wiring',
  'test:v10293-sts-identity',
  'test:v10294-media-cos-only',
  'test:v10301-sts-refresh',
  'test:v10302-multipart',
  'test:v10310-scroll-x',
  'test:v10310-sync-ux',
  'test:v10310-exec-coverage',
  'test:v10310-feishu-overwrite',
  'test:v10311-feishu-limit',
  'test:v10311-progress',
  'test:v103512-toast',
  'test:v103513-trash', 'test:v103515-restore', 'test:v103516-delete-queue',
  'test:v10312-five',
  'test:v10320-cos-sync',
  'test:deadcode',
  'test:v10320-cos-browser',
  'test:v1033-loop',
  'test:v1033-media-exec',
  'test:v10334',
  'test:v10335',
  'test:v10336',
  'test:v10351-library-baseline',
  'test:v103510-tri-way',
  'test:v10360-trash-edge',
  'test:v10361-cos-channels',
  'test:v103517-three-way',
  'test:v103518-proguard',
  'test:v103518-web-mirror',
  'test:v103520-seven-fixes',
  'test:v103521-media-unify',
  'test:v103522-feedback-diag',
  'test:v103523-release-workflow',
  'test:v103524-ios-hook',
  'test:v103524-selfcheck',
  'test:v103524-ui-clarity',
  'test:v103524-feedback-ai',
    'test:v103525-legend-entry',
  'test:v103526-media-clarity',
  'test:v103527-tag-explain',
  'test:v103528-scope-stats',
  'test:v103529-variant-clarity',
  'test:v103530-media-identity',
  'test:v103530-media-replace',
  'test:v103530-ui-design-system',
  'test:v103524-shared-ref',
  'test:v103522-feedback-coverage',
  'test:v1033-catalog-exec',
  'test:v1033-cos-write',
  'test:media-source-bench',
  'test:cross',
  'test:v10332',
  'test:v10333',
];

/**
 * 执行单个子套件, 返回 { name, ok, code, secs }。
 * 失败(非 0 退出)被捕获, 不向上抛出 —— 这是修复的核心: 不让单套件失败中断全流程。
 * @param {string} name
 * @return {{ name: string, ok: boolean, code: number, secs: string }}
 */
function runSuite(name) {
  const start = Date.now();
  let ok = true;
  let code = 0;
  let out = '';
  try {
    out = execSync('npm run ' + name, {
      cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    }) || '';
    process.stdout.write(out);
  } catch (e) {
    code = (e && typeof e.status === 'number') ? e.status : 1;
    const so = (e && e.stdout) ? String(e.stdout) : '';
    const se = (e && e.stderr) ? String(e.stderr) : '';
    out = so + se;
    process.stdout.write(so);
    process.stderr.write(se);
    /* V10.25.4: exit 2 是仓库约定的 SKIP(如 check:two-end 在无 tag 的浅克隆/PR 分支上
     * 主动跳过), 不是失败。此前一律按失败处理 —— 导致"任何 PR 都必然红"。
     * V10.32.2: 但"崩溃 exit(2)"会被这条规则一并放行:
     *   test:video 曾因沙箱 ReferenceError 崩成 exit 2 被当成 SKIP,
     *   汇总长期显示"104/0"却从未真跑 —— 假绿。
     * 现在 SKIP 必须有显式标记(输出含 SKIP: / [SKIP] / 跳过原因), 否则按失败处理。 */
    const looksSkipped = code === 2 && /(^|\n)\s*(SKIP:|\[SKIP\])|主动跳过|环境缺失.*跳过/i.test(out);
    ok = looksSkipped;
    if (code === 2 && !looksSkipped) {
      console.log('  [ERROR] ' + name + ' exit=2 但无 SKIP 标记 → 判为失败(疑似测试崩溃冒充跳过)');
    }
  }
  const secs = ((Date.now() - start) / 1000).toFixed(1);
  return { name: name, ok: ok, code: code, secs: secs };
}

function main() {
  const results = [];
  console.log('==============================================================');
  console.log(' test:all runner  (scripts/run_all_tests.js)');
  console.log(' 共 ' + TEST_SUITES.length + ' 个子套件, 逐个执行, 失败不中断');
  console.log('==============================================================');

  for (const name of TEST_SUITES) {
    const r = runSuite(name);
    results.push(r);
    const tag = r.code === 2 ? '  [SKIP] ' : (r.ok ? '  [PASS] ' : '  [FAIL] ');
    console.log(tag + name + '  (exit=' + r.code + ', ' + r.secs + 's)');
  }

  const passed = results.filter(r => r.ok).map(r => r.name);
  const failed = results.filter(r => !r.ok).map(r => r.name);

  console.log('--------------------------------------------------------------');
  console.log('汇总: 通过 ' + passed.length + ' / 失败 ' + failed.length + ' / 总计 ' + results.length);
  if (failed.length) {
    console.log('失败套件(' + failed.length + '):');
    failed.forEach(n => console.log('   - ' + n));
  }
  console.log('--------------------------------------------------------------');
  process.exit(failed.length ? 1 : 0);
}

// 仅直接运行时执行; 被 check_ci_coverage.js 引用时只导出 TEST_SUITES 清单。
if (require.main === module) {
  main();
}

module.exports = { TEST_SUITES };
