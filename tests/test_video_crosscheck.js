/**
 * test_video_crosscheck.js — 跨仓视频资产一致性常驻断言
 *
 * 防复发对象（V10.28.4 走查发现，见 docs/dev/22-tcg-poweroff-复刻评估与引进方案.md）：
 *   1) 3 个视频的 Release 映射指向不存在的 `tcgv_*.mp4` 规范名（播放必 404）；
 *   2) docs/video_fingerprints.json 只覆盖 46/49；
 *   3) media_library.json 对应 3 条视频 sha256 为空；
 *   4) 源仓 tcg-poweroff 与主仓 media-videos Release 的视频不再逐字节同源。
 *
 * 断言主体在 scripts/check_video_crosscheck.js（离线、只读、不联网）。
 * 运行: node tests/test_video_crosscheck.js
 */
'use strict';

const { execFileSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

try {
  const out = execFileSync(process.execPath,
    [path.join(ROOT, 'scripts', 'check_video_crosscheck.js')],
    { cwd: ROOT, encoding: 'utf8' });
  console.log('[PASS] ' + String(out).trim());
} catch (e) {
  console.error('[FAIL] 跨仓视频一致性门禁未通过:');
  console.error(String((e.stdout || '') + (e.stderr || '')));
  process.exit(1);
}
