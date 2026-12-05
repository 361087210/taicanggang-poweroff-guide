#!/usr/bin/env node
/**
 * check_video_crosscheck.js — 跨仓视频资产一致性门禁（离线 / 只读）
 *
 * 背景：源仓 361087210/tcg-poweroff（私有）保存了 49 个教学视频原片及其 MD5 清单，
 *   主仓 media-videos Release 已存有同一批文件（git blob SHA-1 已实测逐字节一致），
 *   因此**不需要搬运 449 MB**。但走查发现三个真实缺口：
 *     1) 3 个 `tcgv_*.mp4` 规范资产名在 Release 中并不存在（只有 default.tmp_* 原始名）；
 *     2) docs/video_fingerprints.json 只覆盖 46/49；
 *     3) media_library.json 对应 3 条视频 sha256 为空。
 *   本门禁把这三件事钉成常驻断言，防止回潮。
 *
 * 数据：docs/video_crosscheck_tcg.json（只读基准，不参与运行时）。
 * 用法：node scripts/check_video_crosscheck.js   # CI / npm run test:video-crosscheck
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const errs = [];
const check = (cond, msg) => { if (!cond) errs.push(msg); };
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const cross = readJson('docs/video_crosscheck_tcg.json');
const fp = readJson('docs/video_fingerprints.json');
const map = readJson('docs/media_release_map.json');
const lib = readJson('media_library.json');
const boot = fs.readFileSync(path.join(ROOT, 'js', '00-bootstrap.js'), 'utf8');
const assets = cross.assets || {};
const keys = Object.keys(assets);

/* A. 基准自洽：49 条、资产名格式、同源证明 */
check(keys.length === 49, `A1 跨仓基准应为 49 条，实际 ${keys.length} 条`);
for (const [k, v] of Object.entries(assets)) {
  check(/^(?:tcgv_[0-9a-f]{10}(?:_\d+)?|default\.tmp_[^/]+)\.mp4$/.test(k), `A2 资产名格式非法: ${k}`);
  check(Number.isInteger(v.bytes) && v.bytes > 0, `A3 缺字节数: ${k}`);
  check(typeof v.sha256 === 'string' && /^[0-9a-f]{64}$/.test(v.sha256), `A4 缺完整 sha256: ${k}`);
  check(!v.md5 || /^[0-9a-f]{32}$/.test(v.md5), `A5 MD5 格式非法: ${k}`);
  check(typeof v.releaseAsset === 'string' && v.releaseAsset.endsWith('.mp4'), `A6 缺 Release 实际资产名: ${k}`);
  if (v.sourceTreeSha1) {
    check(v.gitBlobSha1 === v.sourceTreeSha1, `A7 源仓实体与主仓 Release 不同源: ${k}`);
  }
}

/* B. 与主仓视频引用一一对应，且每条都有指纹 */
const videos = (lib.assets || []).filter((a) => a.kind === 'video');
check(videos.length === 49, `B1 资源库视频应为 49 条，实际 ${videos.length} 条`);
for (const a of videos) {
  const n = path.basename(a.path);
  check(!!assets[n], `B2 跨仓基准缺视频: ${n}`);
  check(!!a.sha256, `B3 资源库视频 sha256 为空: ${n}`);
  if (assets[n] && a.sha256) {
    check(a.sha256 === assets[n].sha256, `B4 资源库 sha256 与基准不一致: ${n}`);
  }
}

/* C. 指纹文件覆盖 49/49 且字节数一致 */
for (const [k, v] of Object.entries(assets)) {
  const r = (fp.videos || {})[k];
  check(!!(r && r.sha256), `C1 指纹文件缺资产: ${k}`);
  if (r) {
    check(r.sha256 === v.sha256, `C2 指纹 sha256 与基准不一致: ${k}`);
    check(r.size === v.bytes, `C3 指纹 size 与基准不一致: ${k} (${r.size} vs ${v.bytes})`);
  }
}

/* D. 映射表 / 运行时资产表必须指向基准 key（= Release 中真实存在的资产名）
 *    这是 3 条断链的根因：原来指向 `tcgv_ac4b41ffc4.mp4` 等规范名，
 *    Release 里只有 default.tmp_* 原始名，播放必然 404。 */
for (const [k, v] of Object.entries(assets)) {
  check(v.releaseAsset === k, `D1 基准 key 与 Release 实际资产名不一致: ${k} / ${v.releaseAsset}`);
  for (const orig of v.originalNames || []) {
    check(map.map[orig] === k,
      `D2 映射表断链: ${orig} -> ${map.map[orig]}，应为 ${k}`);
    const re = new RegExp("'" + esc(orig) + "'\\s*:\\s*'" + esc(k) + "'");
    check(re.test(boot), `D3 MEDIA_DIRECT_ASSETS 未同步为实际资产名: ${orig}`);
  }
}

if (errs.length) {
  console.error(`[video-crosscheck] 失败 ${errs.length} 项:`);
  errs.slice(0, 30).forEach((e) => console.error('  ✗ ' + e));
  if (errs.length > 30) console.error(`  ... 另有 ${errs.length - 30} 项`);
  process.exit(1);
}
console.log(`[video-crosscheck] 通过: ${keys.length} 个视频 / 指纹 49/49 / Release 映射无断链 / 源仓同源`);
