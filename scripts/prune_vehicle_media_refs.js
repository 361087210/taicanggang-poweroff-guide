#!/usr/bin/env node
/**
 * ============================================================
 * prune_vehicle_media_refs.js — V10.33.3 三方打通: 清理车型对已删媒体的死引用
 * ============================================================
 * 背景(踩坑):
 *   媒体硬删链路是「App 投递删除队列 → CI 每 15 分钟消费 → 删 COS/飞书/GitHub
 *   → 重建 media_library.json + manifest」。这条链只清了**文件与索引**, 没有动
 *   web-data/vehicle_sync_data.json(车型镜像) 里的 photoPaths/videoPaths。
 *   于是每次硬删都会在车型数据里留下一行"指向已不存在文件"的死引用:
 *     · 现场表现: 车型页偶发空图/COS 回退变慢, 新设备首装直接 404;
 *     · 巡检表现: audit:media 的 C7「真缺失」条数只增不减, 现场被要求"补拍"
 *       一张刚被组长删掉的图;
 *     · 数据表现: manifest/media_library 与车型镜像三方口径永久不一致。
 *
 * 本脚本做一件很窄的事: 从车型镜像里剔除指定路径, 并同步 photoSections/
 * photoLabels 的下标(三者按下标一一对齐, 只删 photoPaths 会让后面每张图都
 * 顶着前一张的板块标签)。幂等: 路径不存在时不写文件。
 *
 * 用法:
 *   node scripts/prune_vehicle_media_refs.js --paths vehicle_images/a.jpeg vehicle_videos/b.mp4
 *   node scripts/prune_vehicle_media_refs.js --queue media_delete_queue.json   # 读 {"items":[{"path":...}]}
 *   node scripts/prune_vehicle_media_refs.js --check --paths ...               # 有残留则退出码 1(CI/测试用)
 *   node scripts/prune_vehicle_media_refs.js --mirror <p> --dry-run            # 指定镜像 + 只统计
 *
 * 退出码: 0=无残留(或已清理), 1=--check 时仍有残留 / 参数错误
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function argOf(name, def) {
  const i = process.argv.indexOf(name);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
function has(name) { return process.argv.indexOf(name) > -1; }

const MIRROR = path.resolve(ROOT, argOf('--mirror', path.join('web-data', 'vehicle_sync_data.json')));
const DRY = has('--dry-run');
const CHECK = has('--check');

/** 收集待删路径: --paths 直接给, --queue 读删除队列 JSON */
function collectTargets() {
  const out = new Set();
  const i = process.argv.indexOf('--paths');
  if (i > -1) {
    for (let k = i + 1; k < process.argv.length; k++) {
      const v = process.argv[k];
      if (v.startsWith('--')) break;
      out.add(String(v).trim().replace(/^\/+/, ''));
    }
  }
  const q = argOf('--queue', '');
  if (q) {
    const abs = path.resolve(ROOT, q);
    if (!fs.existsSync(abs)) throw new Error('队列文件不存在: ' + abs);
    const data = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const items = Array.isArray(data) ? data : (data.items || []);
    items.forEach(it => { if (it && it.path) out.add(String(it.path).trim().replace(/^\/+/, '')); });
  }
  return out;
}

/**
 * 从车型镜像里摘除路径, 返回受影响车型数(原地修改 data)。
 * 说明: photoPaths 与 photoSections/photoLabels 严格同下标, 必须一起 splice。
 */
function prune(data, targets) {
  const vehicles = (data && data.vehicles) || [];
  let hitVehicles = 0;
  let removed = 0;
  vehicles.forEach(v => {
    let touched = false;
    ['photoPaths', 'videoPaths'].forEach(field => {
      const arr = v[field];
      if (!Array.isArray(arr)) return;
      for (let idx = arr.length - 1; idx >= 0; idx--) {
        if (!targets.has(String(arr[idx]).trim().replace(/^\/+/, ''))) continue;
        arr.splice(idx, 1);
        if (field === 'photoPaths') {
          if (Array.isArray(v.photoSections) && v.photoSections.length > idx) v.photoSections.splice(idx, 1);
          if (Array.isArray(v.photoLabels) && v.photoLabels.length > idx) v.photoLabels.splice(idx, 1);
        }
        removed++;
        touched = true;
      }
    });
    if (touched) hitVehicles++;
  });
  return { hitVehicles, removed };
}

/** 统计残留(不修改): --check 用 */
function countResidual(data, targets) {
  let n = 0;
  ((data && data.vehicles) || []).forEach(v => {
    ['photoPaths', 'videoPaths'].forEach(f => {
      (v[f] || []).forEach(p => { if (targets.has(String(p).trim().replace(/^\/+/, ''))) n++; });
    });
  });
  return n;
}

function main() {
  let targets;
  try { targets = collectTargets(); } catch (e) { console.error('[prune] ' + e.message); process.exit(1); }
  if (!targets.size) {
    console.log('[prune] 没有传入待清理路径(--paths/--queue), 无事可做');
    return 0;
  }
  if (!fs.existsSync(MIRROR)) {
    console.log('[prune] 镜像不存在, 跳过: ' + MIRROR);
    return 0;
  }
  const raw = fs.readFileSync(MIRROR, 'utf8');
  let data;
  try { data = JSON.parse(raw); } catch (e) { console.error('[prune] 镜像 JSON 解析失败: ' + e.message); process.exit(1); }

  if (CHECK) {
    const left = countResidual(data, targets);
    console.log(left ? `[prune] FAIL 仍有 ${left} 处死引用` : '[prune] OK 无死引用');
    return left ? 1 : 0;
  }

  const before = cloneJson(data);
  const r = prune(data, targets);
  if (!r.removed) {
    console.log('[prune] 镜像内无对应引用(幂等), 未写文件: ' + path.relative(ROOT, MIRROR));
    return 0;
  }
  /* 对齐字段: 车型媒体数变了, vehicleCount 不变; 时间戳只在真写时更新 */
  data.timestamp = new Date().toISOString();
  data.prunedAt = data.timestamp;
  if (DRY) {
    console.log(`[prune][dry] 将清理 ${r.removed} 处引用, 涉及 ${r.hitVehicles} 台车型: ` + path.relative(ROOT, MIRROR));
    return 0;
  }
  if (JSON.stringify(data) === JSON.stringify(before)) {
    console.log('[prune] 内容无变化, 跳过写入');
    return 0;
  }
  fs.writeFileSync(MIRROR, JSON.stringify(data, null, 2) + '\n', 'utf8');
  console.log(`[prune] 已清理 ${r.removed} 处死引用, 涉及 ${r.hitVehicles} 台车型: ` + path.relative(ROOT, MIRROR));
  return 0;
}

function cloneJson(o) { return JSON.parse(JSON.stringify(o)); }

if (require.main === module) process.exit(main());

module.exports = { prune, countResidual, collectTargets };
