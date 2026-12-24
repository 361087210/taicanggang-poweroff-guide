#!/usr/bin/env node
/**
 * 媒体一致性巡检脚本(需求3第一阶段) —— 对比 manifest 唯一真源与本地/GitHub 源
 *
 * 职责: 用 docs/vehicle_media_manifest.json(唯一真源) 与 vehicles_data.js +
 *       vehicle_images/ 本地资产三方对账, 揪出三类风险:
 *   C1 数量对齐  : manifest.stats 与 vehicles_data.js 实际 photo/video 引用数一致
 *   C2 引用缺失  : 车型引用了本地不存在、又无 Release 映射的照片/视频 → fail
 *   C3 张冠李戴  : 同 fileName 被多车引用却未在 assets.vehicleIds 显式声明 → fail
 *   C4 孤儿文件  : vehicle_images/ 里有文件但无任何车型引用 → warn(不阻断)
 *
 * 用法:
 *   node scripts/audit_media_consistency.js                 # 巡检(默认读 docs/vehicle_media_manifest.json)
 *   node scripts/audit_media_consistency.js --manifest <p>  # 指定 manifest 路径(测试用)
 *
 * 退出码: 0=通过, 1=存在 fail 项
 */
'use strict';

const fs = require('fs');
const path = require('path');

// V10.25.0: 媒体路径约定单一真源(递归枚举子目录布局)
// ★必须有 try/catch 守卫: test_v1035_zero_guard.js 会把本脚本源码复刻到
//   临时目录的 scripts/ 下运行, 此时相对路径 require 目标不存在, 不能让脚本崩溃。
let MP = null;
try { MP = require('../js/00-media-paths.js'); } catch (e) { MP = null; }

const ROOT = path.resolve(__dirname, '..');
const MANIFEST_PATH = (() => {
  const i = process.argv.indexOf('--manifest');
  return i > -1 ? path.resolve(ROOT, process.argv[i + 1]) : path.join(ROOT, 'docs', 'vehicle_media_manifest.json');
})();

const fails = [];
const warns = [];

/**
 * V10.33.3: 仓库媒体索引(media_library.json)里的路径集合。
 * 为什么需要它: 本项目自 V10.29.2 起支持"媒体 COS-only"(资源库直传, 本地树/Release
 * 都没有对应文件), 加载链是 本地→COS→飞书→空态。旧 C7 只查本地文件树, 会把
 * "COS 里有、仓库里没有"的照片判成"真缺失, 需补传/补拍" —— 现场按这条去重拍
 * 明明能正常显示的图, 白白消耗信任。现在单列"仅存 COS", 只有两处都没有才算真缺失。
 */
const COS_INDEX = (function () {
  const out = new Set();
  try {
    const lib = JSON.parse(fs.readFileSync(path.join(ROOT, 'media_library.json'), 'utf8'));
    (function walk(o) {
      if (!o) return;
      if (Array.isArray(o)) return o.forEach(walk);
      if (typeof o === 'object') {
        if (typeof o.path === 'string') out.add(o.path);
        Object.values(o).forEach(walk);
      }
    })(lib);
  } catch (e) { /* 索引缺失时退化为旧行为 */ }
  return out;
})();

function loadVehicles() {
  const src = fs.readFileSync(path.join(ROOT, 'vehicles_data.js'), 'utf8');
  const declMatch = src.match(/(?:const\s+VEHICLES\s*=|window\.VEHICLES\s*=)/);
  if (!declMatch) throw new Error('vehicles_data.js 未找到 VEHICLES 声明');
  const start = src.indexOf('[', declMatch.index);
  const end = src.lastIndexOf(']');
  return new Function('return (' + src.slice(start, end + 1) + ')')();
}

function basename(p) { return String(p == null ? '' : p).split('/').pop(); }

function main() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error('[FAIL] manifest 不存在: ' + MANIFEST_PATH + ' (请先运行 node scripts/gen_media_mapping.js)');
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const vehicles = loadVehicles();

  // ---- C1 数量对齐 ----
  /* V10.35.36: 与 gen_media_mapping 的 alive 过滤保持同口径 ——
   * 已被墓碑标记(云端真删)的媒体不进 manifest, 若这里仍按原始引用计数,
   * 会把"正确地排除了一条已删资产"误判成 manifest 数量漂移。 */
  const TOMB = (function () {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'media_tombstones.json'), 'utf8'));
      const assets = new Set();
      (d.items || []).forEach(i => (i.assets || []).forEach(a => assets.add(a)));
      return { paths: new Set(d.paths || []), assets };
    } catch (e) { return { paths: new Set(), assets: new Set() }; }
  })();
  const tombstoned = p => {
    const rel = String(p || '');
    return TOMB.paths.has(rel) || TOMB.assets.has(basename(rel));
  };
  const photoRefs = vehicles.reduce((s, v) => s + (Array.isArray(v.photoPaths) ? v.photoPaths.filter(p => !tombstoned(p)).length : 0), 0);
  const videoRefs = vehicles.reduce((s, v) => s + (Array.isArray(v.videoPaths) ? v.videoPaths.filter(p => !tombstoned(p)).length : 0), 0);
  if (manifest.stats.vehicleCount !== vehicles.length) fails.push(`C1 车型数量漂移: manifest=${manifest.stats.vehicleCount} 实际=${vehicles.length}`);
  if (manifest.stats.photoCount !== photoRefs) fails.push(`C1 照片引用数漂移: manifest=${manifest.stats.photoCount} 实际=${photoRefs}`);
  if (manifest.stats.videoCount !== videoRefs) fails.push(`C1 视频引用数漂移: manifest=${manifest.stats.videoCount} 实际=${videoRefs}`);

  // 本地照片清单 + 车型引用索引
  // V10.25.0: 递归枚举(兼容 vehicle_images/<车型名>/* 子目录布局)
  const imgDir = path.join(ROOT, 'vehicle_images');
  const localFiles = (MP && typeof MP.listMediaFiles === 'function')
    ? MP.listMediaFiles(ROOT, MP.PHOTO_TOP)
    : (fs.existsSync(imgDir) ? fs.readdirSync(imgDir).map(f => ({ fileName: f, relPath: 'vehicle_images/' + f })) : []);
  const localImages = new Set(localFiles.map(f => f.fileName));
  const referenced = new Set();
  vehicles.forEach(v => (Array.isArray(v.photoPaths) ? v.photoPaths : []).forEach(p => referenced.add(basename(p))));

  // ---- C2 引用缺失 ----
  for (const mv of manifest.vehicles || []) {
    for (const ph of mv.photos || []) {
      if (/^(data:|https?:)/.test(ph.fileName)) continue; // 云端/base64 引用, 非本地资产
      const sha = ph.sha256 || '';
      const size = Number(ph.size) || 0;
      const qiniuKey = ph.qiniuKey || '';
      // 是否"声称已上传": 指纹 / 大小 / 七牛键任有一真值即视为已上传。
      const declaredUploaded = Boolean(sha) || size > 0 || Boolean(qiniuKey);
      if (!declaredUploaded) {
        // 声明了照片但从未上传(指纹/大小/七牛键皆空): 文件待补, 属对事实的描述而
        // 非损坏(元PRO 两图即此情形, 飞书表声明但未传文件)。降级为 WARN, 使 test:all
        // 不被"待补文件"硬中断, 同时告警仍可见, 不掩盖该待办。
        warns.push(`C2 车型 ${mv.id} 照片声明未上传(待补文件): ${ph.fileName}`);
      } else if (!localImages.has(ph.fileName)) {
        // 声称已上传(指纹/大小/七牛键任一为真)却本地找不到文件: 真损坏, 必须 FAIL,
        // 绝不可降级 —— 防未来有人把真缺失也一并降成 WARN。
        fails.push(`C2 车型 ${mv.id} 照片本地文件缺失(声称为已上传): ${ph.fileName}`);
      }
    }
    for (const vd of mv.videos || []) {
      if (!vd.releaseAsset) warns.push(`C2 车型 ${mv.id} 视频无 Release 资产映射: ${vd.fileName}`);
    }
  }

  // ---- C3 张冠李戴(共享须显式声明) ----
  const owners = {}; // fileName -> Set(vehicleId)
  const kindByName = {}; // fileName -> '图片' | '视频' | '图片+视频'(同名跨类型, 视为异常)
  const markKind = (n, k) => {
    if (!kindByName[n]) kindByName[n] = k;
    else if (kindByName[n] !== k) kindByName[n] = '图片+视频';
  };
  for (const mv of manifest.vehicles || []) {
    const names = [];
    (mv.photos || []).forEach(p => { if (p && p.fileName) { names.push(p.fileName); markKind(p.fileName, '图片'); } });
    (mv.videos || []).forEach(v => { if (v && v.fileName) { names.push(v.fileName); markKind(v.fileName, '视频'); } });
    names.forEach(n => { (owners[n] = owners[n] || new Set()).add(mv.id); });
  }
  // sha256 -> fileName(反向查找, 用于 assets 校验)
  const shaByName = {};
  for (const mv of manifest.vehicles || []) {
    (mv.photos || []).forEach(p => { if (p && p.sha256 && p.fileName) shaByName[p.fileName] = p.sha256; });
  }
  for (const [name, ids] of Object.entries(owners)) {
    if (ids.size <= 1) continue;
    const sha = shaByName[name];
    const kind = kindByName[name] || '媒体';
    if (kind === '图片+视频') fails.push(`C3 同名跨类型: ${name} 同时被当作图片与视频引用, 必须改名`);
    if (!sha) { warns.push(`C3 ${kind}跨车共用(无内容指纹, 无法证明内容一致): ${name} -> [${[...ids].join(',')}]`); continue; }
    const asset = manifest.assets && manifest.assets[sha];
    if (!asset || !Array.isArray(asset.vehicleIds) || asset.vehicleIds.length <= 1) {
      fails.push(`C3 张冠李戴风险: ${name} 被多车引用但未在 assets.vehicleIds 显式声明 [${[...ids].join(',')}]`);
    } else {
      const missing = [...ids].filter(id => !asset.vehicleIds.includes(id));
      if (missing.length) fails.push(`C3 共享声明不完整: ${name} 缺失 vehicleIds [${missing.join(',')}]`);
    }
  }

  // ---- C4 孤儿文件 ----
  // V10.25.0: 输出真实相对路径(含子目录), 便于人工定位/删除
  for (const f of localFiles) {
    if (!referenced.has(f.fileName)) warns.push(`C4 孤儿文件(无车型引用): ${f.relPath}`);
  }

  // ---- C5 数据源对账: vehicles_data.js vs web-data 镜像(P1 防复发) ----
  const mirrorPath = path.join(ROOT, 'web-data', 'vehicle_sync_data.json');
  if (!fs.existsSync(mirrorPath)) {
    warns.push('C5 web-data/vehicle_sync_data.json 不存在, 跳过数据源对账');
  } else {
    try {
      const mirror = JSON.parse(fs.readFileSync(mirrorPath, 'utf8'));
      let mv = Array.isArray(mirror.vehicles) ? mirror.vehicles : [];
      // 镜像侧已知编码损坏归一: 复用生成器(gen_vehicles_data.js)的 KNOWN_CORRUPTIONS
      // 校正表。否则"已校正的 vehicles_data.js" 会与本就损坏的飞书镜像 C5 假漂移
      // (真实案例: 奇瑞捷途JETOUR 视频名)。归一后两侧 apples-to-apples, C5 仅报真实漂移。
      try {
        const gen = require('./gen_vehicles_data.js');
        if (typeof gen.correctVehicle === 'function') mv = mv.map(gen.correctVehicle);
      } catch (e) {
        warns.push('C5 未能加载编码校正表(gen_vehicles_data.js), 按原始镜像对账: ' + e.message);
      }
      if (vehicles.length !== mv.length) {
        fails.push(`C5 车型数量漂移: vehicles_data.js=${vehicles.length} web-data=${mv.length}`);
      }
      const mById = {};
      mv.forEach(v => { mById[v.id] = v; });
      const nameDrifts = [];
      for (const v of vehicles) {
        const m = mById[v.id];
        if (m && String(m.display) !== String(v.display)) nameDrifts.push(`id=${v.id}:「${v.display}」vs「${m.display}」`);
      }
      if (nameDrifts.length) fails.push(`C5 display 名漂移 ${nameDrifts.length} 车: ${nameDrifts.slice(0, 5).join(' | ')}`);
      const vVids = new Set(vehicles.flatMap(v => (v.videoPaths || []).map(p => String(p).split('/').pop())));
      const mVids = new Set(mv.flatMap(v => (v.videoPaths || []).map(p => String(p).split('/').pop())));
      const onlyV = [...vVids].filter(x => !mVids.has(x));
      const onlyM = [...mVids].filter(x => !vVids.has(x));
      if (onlyV.length || onlyM.length) {
        fails.push(`C5 视频名集合漂移: 仅vehicles_data=[${onlyV.join(',')}] 仅web-data=[${onlyM.join(',')}]`);
      }
    } catch (e) {
      fails.push('C5 web-data 镜像解析失败: ' + e.message);
    }
  }

  // ---- C6 零条熔断(P0 防复发): manifest 车型数为 0 = 同步链被清空, 禁止放行 ----
  // 兜底第 3 道: 前两道(sync_web_data 写盘前 / gen_vehicles_data 覆盖前)若被绕过,
  // 这里仍要在 CI 可见处报红。可达链路: audit fail -> tests/test_v1027_audit.js A3a
  // -> test:audit -> test:all -> ci.yml 红, 无需额外接线。
  //
  // ★ 有意不加 --force 逃生口(与前两道不对称, 这是刻意的):
  //   前两道的 --force 是给"飞书侧确实已清空、人工确认要同步清零"留的操作口子;
  //   而审计层的职责是如实报告"0 车 = 异常", 若同一个开关能一并绕过最后一道,
  //   纵深防御就退化了。若将来真需合法清零, 正确做法是同时修正 manifest 并留痕,
  //   而不是给审计加静音开关。
  if (!manifest.stats || manifest.stats.vehicleCount === 0) {
    fails.push('C6 零条熔断: manifest 车型数为 0, 疑似同步链被清空(禁止放行)');
  }

  // ---- C7 三层对账(区分"路径失配"与"真缺失") ----
  // 背景: 迁移脚本把多重引用文件搬进 _共享/ 后未回写引用, 导致"云盘/仓库里有文件但应用 404"。
  // 旧报表只报一个"缺失总数", 现场看到"比我报的多", 信任被消耗。此处拆成三列:
  //   ① 存在        : 引用路径可直接命中本地文件
  //   ② 引用失配    : 路径不命中, 但同名文件在别处(多为 _共享/), 可由回写脚本自动修
  //   ③ 真缺失      : 全树无同名文件, 只能补传/补拍
  function threeWay(list, topDir) {
    const out = { ok: 0, misplaced: [], cosOnly: [], missing: [] };
    for (const ref of list) {
      if (/^(data:|https?:)/.test(String(ref))) continue;
      let hit = '';
      if (MP && typeof MP.resolveLocalFile === 'function') hit = MP.resolveLocalFile(ROOT, topDir, ref);
      if (hit) { out.ok++; continue; }
      const bn = basename(ref);
      if (localImages.has(bn)) out.misplaced.push(String(ref));
      else if (COS_INDEX.has(String(ref))) out.cosOnly.push(String(ref));
      else out.missing.push(String(ref));
    }
    return out;
  }
  const photoRefList = vehicles.flatMap(v => (v.photoPaths || []));
  const pSplit = threeWay(photoRefList, MP ? MP.PHOTO_TOP : 'vehicle_images');
  if (pSplit.misplaced.length) {
    warns.push(`C7 照片引用失配(文件在别处, 可回写修复) ${pSplit.misplaced.length} 条, 例: ${pSplit.misplaced.slice(0, 3).join(' | ')}`);
  }
  if (pSplit.cosOnly.length) {
    warns.push(`C7 照片仅存 COS(COS 索引有、仓库无文件, 现场可显示, 建议回补仓库备份) ${pSplit.cosOnly.length} 条, 例: ${pSplit.cosOnly.slice(0, 3).join(' | ')}`);
  }
  if (pSplit.missing.length) {
    warns.push(`C7 照片真缺失(仓库与 COS 索引均无, 需补传/补拍) ${pSplit.missing.length} 条`);
  }

  // ---- C8 视频内容指纹覆盖率 ----
  // 共享视频(如"通用断电视频")必须能用 sha256 证明"确实是同一个片", 否则只是约定。
  const vids = (manifest.vehicles || []).flatMap(mv => mv.videos || []);
  const vWithSha = vids.filter(v => v.sha256).length;
  const vSharedNoSha = [];
  for (const [name, ids] of Object.entries(owners)) {
    if (ids.size <= 1 || kindByName[name] === '图片') continue;
    const rec = vids.find(v => v.fileName === name);
    if (!rec || !rec.sha256) vSharedNoSha.push(name);
  }
  if (vSharedNoSha.length) {
    warns.push(`C8 共享视频无内容指纹 ${vSharedNoSha.length} 个(无法证明内容一致): ${vSharedNoSha.slice(0, 5).join(', ')}`);
  }

  // ---- 汇总 ----
  warns.forEach(w => console.warn('[WARN] ' + w));
  if (fails.length) {
    fails.forEach(f => console.error('[FAIL] ' + f));
    console.error(`\n[audit:media] 巡检失败: ${fails.length} 个错误, ${warns.length} 个警告`);
    process.exit(1);
  }
  console.log(`[audit:media] 巡检通过: ${manifest.stats.vehicleCount} 车型 / ${manifest.stats.photoCount} 照片 / ${manifest.stats.videoCount} 视频 / assets ${Object.keys(manifest.assets || {}).length} 项 / ${warns.length} 个警告`);
  console.log(`[audit:media] 照片对账: 存在 ${pSplit.ok} | 引用失配(可自动修) ${pSplit.misplaced.length} | 仅存COS ${pSplit.cosOnly.length} | 真缺失 ${pSplit.missing.length}`);
  console.log(`[audit:media] 视频指纹: ${vWithSha}/${vids.length} 已有 sha256`);
}

main();
