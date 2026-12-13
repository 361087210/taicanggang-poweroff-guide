#!/usr/bin/env node
/**
 * 生成迁移 manifest —— 第一步的起点
 * ------------------------------------------------------------------
 * 扫描本地仓库的 vehicle_images/ 目录（照片）+ 可选视频清单，生成 manifest.json，
 * 供 migrate-media-to-cos.js 消费。
 *
 * 照片 key = 相对 vehicle_images/ 的路径原样（含车型目录），source = GitHub raw URL。
 *   → 与项目现有 COS 照片契约 (vehicle_images/<车型目录>/<文件>) 完全一致。
 *
 * 视频：从 MEDIA_DIRECT_ASSETS / media-videos Release 清单派生，
 *   key = media-library/baseline/<asset>，source = Release 免鉴权直链。
 *   （视频清单可传 --video-list 提供 asset 名数组 JSON，避免依赖 GitHub API）
 *
 * 用法：
 *   node scripts/gen_migration_manifest.js --repo <本地仓库根> [--video-list assets.json] [--out manifest.json]
 *
 * assets.json 示例（Release 资产名数组）：
 *   ["tcgv_3a91fe72c0.mp4", "tcgv_...mp4"]
 */
'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ARG = process.argv.indexOf('--repo');
const VIDEO_ARG = process.argv.indexOf('--video-list');
const OUT_ARG = process.argv.indexOf('--out');

if (REPO_ARG < 0) {
  console.error('用法: node gen_migration_manifest.js --repo <本地仓库根> [--video-list assets.json] [--out manifest.json]');
  process.exit(2);
}

const REPO = path.resolve(process.argv[REPO_ARG + 1]);
const RELEASE_BASE = 'https://github.com/361087210/taicanggang-poweroff-guide/releases/download/media-videos';
const RAW_BASE = 'https://raw.githubusercontent.com/361087210/taicanggang-poweroff-guide/main';
const IMG_EXT = /\.(jpg|jpeg|png|gif|webp|bmp)$/i;

const items = [];

// ---------- 照片 ----------
function walk(dir, relBase) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      walk(full, relBase);
    } else if (IMG_EXT.test(name)) {
      const absRel = path.relative(REPO, full).split(path.sep).join('/'); // vehicle_images/<车型>/<文件>
      const key = absRel; // 原样，与现有契约一致
      const source = RAW_BASE + '/' + absRel.split('/').map(encodeURIComponent).join('/');
      items.push({ key, source, size: st.size, kind: 'photo' });
    }
  }
}

const imagesDir = path.join(REPO, 'vehicle_images');
if (fs.existsSync(imagesDir)) {
  walk(imagesDir, 'vehicle_images');
} else {
  console.warn('[warn] 未找到 vehicle_images/ 目录，照片清单为空');
}

// ---------- 视频 ----------
if (VIDEO_ARG >= 0) {
  const listPath = path.resolve(process.argv[VIDEO_ARG + 1]);
  const assets = JSON.parse(fs.readFileSync(listPath, 'utf8'));
  if (!Array.isArray(assets)) throw new Error('--video-list 必须是资产名数组');
  for (const asset of assets) {
    const a = String(asset).replace(/[^A-Za-z0-9._-]/g, '');
    items.push({
      key: 'media-library/baseline/' + a,
      source: RELEASE_BASE + '/' + encodeURIComponent(a),
      kind: 'video',
    });
  }
}

const out = OUT_ARG >= 0 ? path.resolve(process.argv[OUT_ARG + 1]) : 'manifest.json';
fs.writeFileSync(out, JSON.stringify(items, null, 2));
const photos = items.filter(i => i.kind === 'photo').length;
const videos = items.filter(i => i.kind === 'video').length;
console.log(`[manifest] ${out}`);
console.log(`[counts] photos=${photos} videos=${videos} total=${items.length}`);
console.log('[next] 先跑 dry-run: node scripts/migrate-media-to-cos.js --manifest ' + path.basename(out));
