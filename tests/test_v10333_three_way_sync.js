#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * test_v10333_three_way_sync.js — V10.33.3「车型 ↔ 资源库 ↔ COS」三方打通回归
 * ============================================================
 * 本轮修复的四个断点(均为线上可见症状):
 *   G1 资源库/回收站「彻底删除」只写墓碑, 车型 payload 仍留路径
 *      → 新设备首装 404; photoSections/photoLabels 下标错位(后面的图顶着前一张的板块)
 *   G2 COS 页删对象只删对象本身, 不重建 media_library.json
 *      → 资源库留下"索引里有、点开 404"的幽灵项
 *   G3 CI 删除队列消费后不清理车型镜像 web-data/vehicle_sync_data.json
 *      → 每次硬删都累积死引用, 巡检 C7「真缺失」只增不减
 *   G4 巡检把"COS 有索引、仓库无文件"(合法 COS-only)判成"真缺失需补拍"
 *      → 现场被要求重拍一张能正常显示的图
 *
 * 运行: node tests/test_v10333_three_way_sync.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const rd = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const LIB = rd('js/13-media-library.js');
const AUDIT = rd('scripts/audit_media_consistency.js');
const PY = rd('scripts/process_media_delete_queue.py');

let pass = 0;
const fails = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fails.push(name + (extra ? ' -> ' + extra : '')); console.log('  [FAIL] ' + name); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

/* ---------------- T1 加载资源库模块(无 DOM 桩) ---------------- */
section('T1 模块加载');
let ML = null;
let sandbox = null;
try {
  const store = {};
  const dirty = [];
  sandbox = {
    window: {},
    console: console,
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
    fetch: function () { return Promise.reject(new Error('no net')); },
    /* 车型基线: 三台车, 其中 A/B 共享 shared.jpeg, A 独享 own.jpeg */
    VEHICLES: [
      {
        id: 1, display: 'A车', brand: 'B', series: 'S', config: 'C',
        photoPaths: ['vehicle_images/A/own.jpeg', 'vehicle_images/_共享/shared.jpeg', 'vehicle_images/A/tail.jpeg'],
        photoSections: ['exterior', 'interior', 'detail'],
        photoLabels: ['', '中控', ''],
        videoPaths: ['vehicle_videos/A/a.mp4'],
      },
      {
        id: 2, display: 'B车', brand: 'B', series: 'S', config: 'C',
        photoPaths: ['vehicle_images/_共享/shared.jpeg'],
        photoSections: ['exterior'],
        photoLabels: [''],
        videoPaths: [],
      },
      { id: 3, display: 'C车', brand: 'B', series: 'S', config: 'C', photoPaths: [], photoSections: [], photoLabels: [], videoPaths: [] },
    ],
    markLocalDirty: function (id, kind) { dirty.push([id, kind]); dirtyMarks.push([id, kind]); },
    persistVehicles: function () { return Promise.resolve(); },
    canEdit: function () { return true; },
  };
  sandbox.window.navigator = {};
  sandbox.window.localStorage = sandbox.localStorage;
  vm.createContext(sandbox);
  vm.runInContext(LIB, sandbox, { filename: path.join(ROOT, 'js', '13-media-library.js') });
  ML = sandbox.window.MediaLibrary;
  check('T1a 模块可在无 DOM 环境加载', !!ML);
  check('T1b 对外导出 detachVehicleRefs', !!(ML && typeof ML.detachVehicleRefs === 'function'));
} catch (e) {
  check('T1a 模块可在无 DOM 环境加载', false, e.message);
}

const V = () => sandbox.VEHICLES;
const dirtyMarks = [];

/* ---------------- T2 摘引用行为 ---------------- */
section('T2 彻底删除必须同时摘掉车型 payload 引用');
if (ML && typeof ML.detachVehicleRefs === 'function') {
  const hit = ML.detachVehicleRefs('vehicle_images/_共享/shared.jpeg');
  check('T2a 共享路径从所有引用它的车型中摘除', V()[0].photoPaths.indexOf('vehicle_images/_共享/shared.jpeg') === -1 && V()[1].photoPaths.length === 0);
  check('T2b 返回受影响车型(2 台)', Array.isArray(hit) && hit.length === 2, 'got=' + (hit && hit.length));
  check('T2c photoSections 同步删除(长度与 photoPaths 对齐)',
    V()[0].photoSections.length === V()[0].photoPaths.length,
    'paths=' + V()[0].photoPaths.length + ' sections=' + V()[0].photoSections.length);
  check('T2d photoLabels 同步删除(长度与 photoPaths 对齐)',
    V()[0].photoLabels.length === V()[0].photoPaths.length);
  check('T2e 下标对齐: 剩余第二张图仍带自己原本的板块标签',
    V()[0].photoPaths[1] === 'vehicle_images/A/tail.jpeg' && V()[0].photoSections[1] === 'detail',
    JSON.stringify({ p: V()[0].photoPaths, s: V()[0].photoSections }));

  const again = ML.detachVehicleRefs('vehicle_images/_共享/shared.jpeg');
  check('T2f 幂等: 重复摘除不抛错且不误改数据',
    Array.isArray(again) && again.length === 0 && V()[0].photoPaths.length === 2);

  const vhit = ML.detachVehicleRefs('vehicle_videos/A/a.mp4');
  check('T2g 视频路径从 videoPaths 摘除, 不影响照片板块',
    V()[0].videoPaths.length === 0 && V()[0].photoSections.length === 2 && vhit.length === 1);

  check('T2h 摘除后已逐车型标脏(不会只改内存不落盘)',
    dirtyMarks.length >= 2 && dirtyMarks.every(d => d[1] === 'edit'),
    JSON.stringify(dirtyMarks));
} else {
  check('T2 摘引用行为', false, 'detachVehicleRefs 不可用');
}

/* ---------------- T3 调用点接线 ---------------- */
section('T3 三条删除入口都接上');
check('T3a 资源库彻底删除(runHardDelete)摘引用',
  /function runHardDelete[\s\S]{0,1200}?detachVehicleRefs\(path\)/.test(LIB),
  'runHardDelete 内未见 detachVehicleRefs');
check('T3b 回收站彻底删除(purgeFromTrash)摘引用',
  /function purgeFromTrash[\s\S]{0,2000}?detachVehicleRefs\(path\)/.test(LIB),
  'purgeFromTrash 内未见 detachVehicleRefs');
check('T3c COS 页删除走 detachVehicleRefs(含板块对齐)',
  /function onCosObjectDeleted[\s\S]{0,600}?detachVehicleRefs\(key\)/.test(LIB));
check('T3d COS 页删除车辆目录对象后补投硬删队列(仓库资产/索引收敛)',
  /function onCosObjectDeleted[\s\S]{0,2600}?enqueueHardDelete\(key/.test(LIB) &&
  /function onCosObjectDeleted[\s\S]{0,2600}?media-library\\\/baseline/.test(LIB),
  '未见 vehicle_images/videos 或 media-library/baseline 前缀入队分支');
check('T3e 补投队列时顺带调度上云同步',
  /enqueueHardDelete\(key, kind, owners\);\s*_scheduleDeleteQueueSync\(\)/.test(LIB));

/* ---------------- T4 CI 消费端清理车型镜像 ---------------- */
section('T4 CI 删除落地后清理车型死引用');
check('T4a rebuild_indexes 接收成功删除路径',
  /def rebuild_indexes\(dry, deleted_paths=None\)/.test(PY));
check('T4b 调用 prune_vehicle_media_refs.js',
  /prune_vehicle_media_refs\.js/.test(PY));
check('T4c 只传删除成功的路径(失败项保留引用供重试)',
  /rebuild_indexes\(dry, \[p for p, \(ok, _msg\) in results\.items\(\) if ok\]\)/.test(PY));
check('T4d 索引重建包含车型镜像反写 gen_vehicles_data.js',
  /gen_vehicles_data\.js/.test(PY));
check('T4e prune 失败不阻断删除主流程',
  /不阻断删除流程/.test(PY));
check('T4f prune 脚本存在且可 require',
  fs.existsSync(path.join(ROOT, 'scripts/prune_vehicle_media_refs.js')));

/* ---------------- T5 prune 脚本行为 ---------------- */
section('T5 prune 脚本: 剔引用 + 板块对齐 + 幂等');
let pruneMod = null;
try { pruneMod = require(path.join(ROOT, 'scripts/prune_vehicle_media_refs.js')); } catch (e) { /* handled */ }
if (pruneMod) {
  const data = {
    vehicles: [
      { id: 1, photoPaths: ['a/p1.jpeg', 'a/p2.jpeg', 'a/p3.jpeg'], photoSections: ['s1', 's2', 's3'], photoLabels: ['l1', 'l2', 'l3'], videoPaths: ['v/x.mp4'] },
      { id: 2, photoPaths: ['a/p9.jpeg'], photoSections: ['s9'], photoLabels: ['l9'], videoPaths: [] },
    ],
  };
  const targets = new Set(['a/p2.jpeg', 'v/x.mp4', 'not/exist.jpeg']);
  const r = pruneMod.prune(data, targets);
  check('T5a 剔除了 2 处(照片+视频), 只影响 1 台车型', r.removed === 2 && r.hitVehicles === 1, JSON.stringify(r));
  check('T5b photoSections 与 photoPaths 同步对齐',
    data.vehicles[0].photoPaths.length === 2 && data.vehicles[0].photoSections.length === 2 &&
    data.vehicles[0].photoSections[1] === 's3', JSON.stringify(data.vehicles[0]));
  check('T5c photoLabels 同步对齐', data.vehicles[0].photoLabels[1] === 'l3');
  check('T5d 其它车型不受影响', data.vehicles[1].photoPaths.length === 1);
  const r2 = pruneMod.prune(data, targets);
  check('T5e 幂等: 二次调用 removed=0', r2.removed === 0);
  check('T5f countResidual 残留统计正确',
    pruneMod.countResidual({ vehicles: [{ photoPaths: ['a/p1.jpeg'], videoPaths: [] }] }, new Set(['a/p1.jpeg'])) === 1);
} else {
  check('T5 prune 脚本可加载', false);
}

/* ---------------- T6 巡检口径: COS-only 不再算真缺失 ---------------- */
section('T6 巡检不再把 COS-only 误报为"需补拍"');
check('T6a 读 media_library.json 建 COS 索引', /media_library\.json/.test(AUDIT) && /COS_INDEX/.test(AUDIT));
check('T6b threeWay 增加 cosOnly 分桶', /cosOnly:\s*\[\]/.test(AUDIT) && /out\.cosOnly\.push/.test(AUDIT));
check('T6c 仅存 COS 单独告警(现场可显示)',
  /C7 照片仅存 COS/.test(AUDIT));
check('T6d 真缺失定义已收紧为"仓库与 COS 索引均无"',
  /C7 照片真缺失\(仓库与 COS 索引均无/.test(AUDIT));

/* ---------------- T7 汇总 ---------------- */
console.log('\n============================================');
console.log(`结果: ${pass} 通过 / ${fails.length} 失败`);
if (fails.length) {
  fails.forEach((f) => console.log('  [FAIL] ' + f));
  process.exit(1);
}
process.exit(0);
