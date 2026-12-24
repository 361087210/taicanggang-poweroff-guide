#!/usr/bin/env node
/**
 * 媒体引用目录归一化（门禁 A2 的自动修复器）
 *
 * 为什么存在:
 *   车型改名后，飞书表格（web-data/vehicle_sync_data.json 的上游）里仍残留
 *   "旧式目录名"写法的媒体引用，例如 id 21「长安深蓝S7/S5/S05」应落
 *   `vehicle_images/长安深蓝S7_S5_S05/`，却仍写着
 *   `vehicle_images/长安深蓝(S7_S5_S05)/...`。
 *   本地树里并不存在这个括号目录，文件实际按新目录名存放/上传，于是:
 *     ① `scripts/check_media_ownership.js` 的 A2(引用目录必须等于规范目录) 长期红灯;
 *     ② 引用与真实对象错位，App 侧解析到不存在的目录。
 *   由于该镜像由 cron 每 15 分钟从飞书重新同步，直接手改数据会被覆盖 —— 必须
 *   用本脚本在同步链路里做"每次同步后自动归一化"，从机制上消除漂移。
 *
 * 安全边界（宁可漏改，绝不误改）:
 *   只处理形如 `<顶层>/<车型目录>/<文件>` 的三段式路径；
 *   只在该"车型目录"与规范目录的**去噪指纹相同**时才重写 ——
 *   指纹 = 去掉所有非字母/数字/汉字后的归一化串，因此
 *   `长安深蓝(S7_S5_S05)` 与 `长安深蓝S7_S5_S05` 指纹相同（同一车型的两种写法），
 *   而任何真正不同的车型目录都不可能撞上（指纹不同则不碰）。
 *   `_共享` / `_未归类` / 两段式路径 / `media-library/baseline/` 等 COS 托管路径一律不动。
 *   本次不删除任何引用、不移动任何文件，只把目录段纠正为规范名。
 *
 * 用法:
 *   node scripts/normalize_media_refs.js           # dry-run: 只打印计划
 *   node scripts/normalize_media_refs.js --apply   # 写回镜像并同步重建 vehicles_data.js
 *   node scripts/normalize_media_refs.js --check   # 有待归一化项即退出码 1（CI/巡检用）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MIRROR = path.join(ROOT, 'web-data', 'vehicle_sync_data.json');
const APPLY = process.argv.includes('--apply');
const CHECK = process.argv.includes('--check');
/* V10.35.37: 桶内以中文原件名存在的历史视频对象白名单(逐个 HEAD 200 核验) */
const LEGACY_COS_OBJECTS = (function () {
  try {
    const f = path.join(ROOT, 'docs', 'media_cos_legacy_objects.json');
    return new Set(JSON.parse(fs.readFileSync(f, 'utf8')).objects || []);
  } catch (e) {
    return new Set();
  }
})();

let MP = null;
try { MP = require('../js/00-media-paths.js'); } catch (e) { MP = null; }
if (!MP || typeof MP.folderNameForVehicle !== 'function') {
  console.error('[FATAL] 缺少媒体路径单一真源 js/00-media-paths.js，无法归一化');
  process.exit(2);
}

const TOP_DIRS = new Set([MP.PHOTO_TOP, MP.VIDEO_TOP]);
const KEEP_DIRS = new Set([MP.SHARED_FOLDER, MP.ORPHAN_FOLDER]);
const FIELDS = ['photoPaths', 'videoPaths'];

/** 去噪指纹: 只保留字母/数字/汉字，用于判定"是否为同一车型目录的另一种写法" */
function fingerprint(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
}

/** 分析镜像，产出归一化计划 */
function buildPlan(data) {
  const plan = [];
  const conflicts = [];
  const seen = new Map();
  (data.vehicles || []).forEach(v => {
    const folder = MP.folderNameForVehicle(v);
    FIELDS.forEach(field => {
      (v[field] || []).forEach(p => {
        const parts = String(p == null ? '' : p).split('/');
        /* V10.35.36: 伪上云引用 —— media-library/baseline/ 下只有 tcgv_<hash>.mp4 才是
         * 真正上传到 COS 的对象名。若某人把中文原件名直接挂到该前缀(如
         * media-library/baseline/吉利-银河-E2(EX2).mp4), 云端并没有这个 key,
         * App 详情页必然 404。这类引用一律退回本地相对路径形态, 由上传流程重新接入。 */
        if (field === 'videoPaths' && parts.length === 3 && parts[0] === 'media-library' && parts[1] === 'baseline') {
          const bare = parts[2];
          if (/^tcgv_[0-9a-z]+(_\d+)?\.mp4$/i.test(bare)) return;   // 真上云, 不动
          /* V10.35.37: 桶内确有以中文原件名存在的历史视频对象(见
           * docs/media_cos_legacy_objects.json, 均已逐个 HEAD 200 核验)。
           * 这类键是合法的 COS 对象, 归一化会把它改回 vehicle_videos/...,
           * 反而让详情页失去唯一可播的公有读直链 —— 必须放行。 */
          if (LEGACY_COS_OBJECTS.has(bare)) return;
          const to = MP.VIDEO_TOP + '/' + MP.folderNameForVehicle(v) + '/' + bare;
          if (String(p) === to) return;
          plan.push({ id: v.id, display: v.display || '', field, from: String(p), to });
          return;
        }
        if (parts.length !== 3) return;                  // 两段式/裸资产名/COS 路径不动
        const top = parts[0], dir = parts[1], file = parts[2];
        if (!TOP_DIRS.has(top) || KEEP_DIRS.has(dir) || !file) return;
        if (dir === folder) return;                      // 已规范
        if (!fingerprint(dir) || fingerprint(dir) !== fingerprint(folder)) return;  // 不同车型，绝不碰
        const to = top + '/' + folder + '/' + file;
        const prev = seen.get(String(p));
        if (prev && prev !== to) { conflicts.push({ from: p, a: prev, b: to }); return; }
        seen.set(String(p), to);
        plan.push({ id: v.id, display: v.display || '', field, from: String(p), to });
      });
    });
  });
  return { plan, conflicts };
}

function main() {
  if (!fs.existsSync(MIRROR)) {
    console.error('[FATAL] 找不到镜像 ' + MIRROR);
    process.exit(2);
  }
  const text = fs.readFileSync(MIRROR, 'utf8');
  let data = null;
  try { data = JSON.parse(text); } catch (e) {
    console.error('[FATAL] 镜像 JSON 解析失败: ' + e.message);
    process.exit(2);
  }

  const { plan, conflicts } = buildPlan(data);

  if (conflicts.length) {
    console.error('[FATAL] 归一化冲突（同一路径映射到多个目录，拒绝执行）:');
    conflicts.forEach(c => console.error('  ' + c.from + ' -> ' + c.a + ' | ' + c.b));
    process.exit(3);
  }

  if (!plan.length) {
    console.log('媒体引用目录归一化: 无待处理项 ✓');
    return;
  }

  const byVehicle = {};
  plan.forEach(p => { byVehicle[p.id] = (byVehicle[p.id] || 0) + 1; });
  console.log('媒体引用目录归一化: 待处理 ' + plan.length + ' 条（车型 ' +
    Object.keys(byVehicle).length + ' 台）');
  plan.forEach(p => console.log('  #' + p.id + ' ' + p.display + '\n    - ' + p.from + '\n    + ' + p.to));

  if (CHECK) {
    console.error('检测到未归一化的媒体引用目录（应改由 sync 链路自动归一化）');
    process.exit(1);
  }
  if (!APPLY) {
    console.log('\n(dry-run) 加 --apply 写回镜像');
    return;
  }

  // 文本级替换: 保留原文件缩进与键序，避免整体 re-stringify 造成无关 diff
  let out = text;
  let changed = 0;
  plan.forEach(p => {
    const parts = out.split('"' + p.from + '"');
    if (parts.length > 1) { changed += parts.length - 1; out = parts.join('"' + p.to + '"'); }
  });
  if (changed !== plan.length) {
    console.error('[WARN] 文本替换命中 ' + changed + '/' + plan.length +
      ' 条（可能已被其他进程改写），镜像未写入');
    process.exit(4);
  }
  fs.writeFileSync(MIRROR, out);

  // 镜像变更后必须重建 App 内置源，保持两源同一份事实
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'gen_vehicles_data.js')], { cwd: ROOT, stdio: 'pipe' });
    console.log('已重建 vehicles_data.js');
  } catch (e) {
    console.error('[WARN] vehicles_data.js 重建失败: ' + String((e && e.stderr) || e.message).slice(0, 300));
  }
  console.log('已写回镜像: ' + path.relative(ROOT, MIRROR) + '（' + changed + ' 条）');
}

main();
