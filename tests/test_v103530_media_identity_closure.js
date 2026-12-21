/**
 * V10.35.30 回归：媒体口径闭环（C1/R1）—— 规范化产物必须是"可删除路径"，墓碑与去重按资产身份
 *
 * 审查结论（V10.35.29 之前）：
 *   C1 _canonicalVideoRef/normalizeMediaRefs 把 vehicle_videos/x.mp4 改写成裸名 tcgv_ab12cd.mp4，
 *      而 _isLibraryPath 只认 vehicle_(images|videos)/ 与 media-library/baseline/*.mp4，
 *      于是被规范化的引用落入"资源库自己都不管理"的形态。
 *   R1 mediaPathsFor 用完整 path 字符串查墓碑、去重，台账按 _assetIdentity 归并，
 *      结果台账说 1 条、视图显示 2 条（一云端 / 一待入库），删除后引用仍显示。
 *
 * 用户决策：引用目标形态取后者 media-library/baseline/tcgv_x.mp4。
 * 本测试锁定行为（非源码字符串）：
 *   T1 规范化产出 baseline 托管形态，且该形态通过 _isLibraryPath；
 *   T2 已托管形态再规范化 = 幂等；
 *   T3 映射不到的（中文人类命名且无映射）不动；
 *   T4 墓碑打在 baseline 形态上，中文原件名引用同样被剔除；
 *   T5 同一资产的两种形态在视图里只出一条；
 *   T6 照片身份仍按完整路径，不同目录同名不合并；
 *   T7 历史裸名（tcgv_x.mp4）引用同样被 baseline 墓碑剔除（跨形态墓碑）；
 *   T8 未删项不受影响，顺序保持稳定（base 优先）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const LIB_SRC = fs.readFileSync(path.join(ROOT, 'js', '13-media-library.js'), 'utf8');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) { pass++; return; }
  fail++;
  failures.push(name + (detail ? ' :: ' + detail : ''));
}
function section(t) { console.log('\n--- ' + t + ' ---'); }

function sliceBetween(src, startMark, endMark) {
  const i = src.indexOf(startMark);
  if (i < 0) return '';
  const j = endMark ? src.indexOf(endMark, i + startMark.length) : -1;
  if (j < 0) return src.slice(i);
  return src.slice(i, j);
}

/* ---------- 抽取被测函数 ---------- */
const reSrc = sliceBetween(LIB_SRC, 'const _VIDEO_EXT_ALT =', 'function _assetIdentity(path){');
const identitySrc = sliceBetween(LIB_SRC, 'function _assetIdentity(path){', '\n/** V10.35.21 需求3/4/5');
const canonicalSrc = sliceBetween(LIB_SRC, 'function _canonicalVideoRef(p){', '\nfunction normalizeMediaRefs');
const pathsSrc = sliceBetween(LIB_SRC, 'function mediaPathsFor(v, kind, rows){', '\n/**\n * 车型照片/视频视图');
const isLibSrc = sliceBetween(LIB_SRC, 'function _isLibraryPath(p){', '\n/* V10.35.20 需求4: 状态归一专用');

check('S0 四处源码均抽到',
  reSrc.length > 100 && identitySrc.length > 300 && canonicalSrc.length > 150 && pathsSrc.length > 400 && isLibSrc.length > 80,
  [reSrc.length, identitySrc.length, canonicalSrc.length, pathsSrc.length, isLibSrc.length].join('/'));

/* 中文原件名 → 云端哈希资产的映射表（模拟 MEDIA_DIRECT_ASSETS 的既有口径） */
const MAP = {
  'vehicle_videos/上汽名爵/名爵MG4_低配.mp4': 'media-library/baseline/tcgv_31d9a7e1f6.mp4',
  'vehicle_videos/吉利/银河E5.mp4': 'media-library/baseline/tcgv_104bb1ef84.mp4'
};

const ctx = {
  console: console,
  _videoLike: function (p) { return /\.(mp4|mov|m4v|webm|avi|mkv|3gp)$/i.test(String(p || '')); },
  _cosKeyFor: function (p) { return MAP[String(p || '')] || ''; },
  _vehicles: function () { return []; },
  _regStore: function () { return {}; }
};
vm.createContext(ctx);
vm.runInContext(
  reSrc + '\n' + identitySrc + '\n' + canonicalSrc + '\n' + pathsSrc + '\n' + isLibSrc +
  '\nthis.__canonical = _canonicalVideoRef; this.__identity = _assetIdentity;' +
  ' this.__paths = mediaPathsFor; this.__isLib = _isLibraryPath;',
  ctx
);
const canonical = ctx.__canonical;
const identity = ctx.__identity;
const pathsFor = ctx.__paths;
const isLib = ctx.__isLib;

/* ================= T1 规范化产物 ================= */
section('T1 规范化产出 baseline 托管形态');
const out1 = canonical('vehicle_videos/上汽名爵/名爵MG4_低配.mp4');
check('T1a 带 media-library/baseline 前缀', out1 === 'media-library/baseline/tcgv_31d9a7e1f6.mp4', out1);
check('T1b 产物通过 _isLibraryPath（可删除/可迁移）', isLib(out1) === true, out1);
check('T1c 产物不再是裸名', !/^tcgv_/.test(out1), out1);

/* ================= T2 幂等 ================= */
section('T2 幂等');
check('T2a 已托管形态不变', canonical('media-library/baseline/tcgv_31d9a7e1f6.mp4') === 'media-library/baseline/tcgv_31d9a7e1f6.mp4');
check('T2b _2 版本保留后缀', canonical('media-library/baseline/tcgv_31d9a7e1f6_2.mp4') === 'media-library/baseline/tcgv_31d9a7e1f6_2.mp4');
check('T2c 二次规范化稳定', canonical(canonical('vehicle_videos/上汽名爵/名爵MG4_低配.mp4')) === 'media-library/baseline/tcgv_31d9a7e1f6.mp4');

/* ================= T3 映射不到的不动 ================= */
section('T3 猜不到的一律不改');
const unknown = 'vehicle_videos/上汽名爵/零跑B10.mp4';
check('T3a 无映射保持原路径', canonical(unknown) === unknown, canonical(unknown));
check('T3b 照片不参与规范化', canonical('vehicle_images/上汽名爵/a.jpeg') === 'vehicle_images/上汽名爵/a.jpeg');

/* ================= T4 跨形态墓碑 ================= */
section('T4 墓碑按身份剔除（删除后不再显示）');
const rows1 = {
  'media-library/baseline/tcgv_31d9a7e1f6.mp4': {
    path: 'media-library/baseline/tcgv_31d9a7e1f6.mp4', kind: 'video', vehicleId: 'v1', deletedAt: 1766400000000
  }
};
const v1 = { id: 'v1', videoPaths: ['vehicle_videos/上汽名爵/名爵MG4_低配.mp4'] };
check('T4a 中文原件名引用被剔除', pathsFor(v1, 'video', rows1).length === 0,
  JSON.stringify(pathsFor(v1, 'video', rows1)));

/* V10.35.29 之前的行为基线：同一份数据在旧口径下会残留 1 条 —— 这里显式记录差异 */
const legacyDeadByName = (function () {
  const dead = {}; Object.keys(rows1).forEach(function (p) { if (rows1[p].deletedAt) dead[p] = true; });
  return v1.videoPaths.filter(function (p) { return !dead[p]; }).length;
})();
check('T4b 与旧口径确有差异（旧口径残留 1 条）', legacyDeadByName === 1, String(legacyDeadByName));

/* ================= T5 同身份只出一条 ================= */
section('T5 一云端一待入库收敛');
const v2 = { id: 'v2', videoPaths: ['vehicle_videos/吉利/银河E5.mp4', 'media-library/baseline/tcgv_104bb1ef84.mp4'] };
const r2 = pathsFor(v2, 'video', {});
check('T5a 两种形态合计 1 条', r2.length === 1, JSON.stringify(r2));
check('T5b 保留 base 原形态（不改写现场数据）', r2[0] === 'vehicle_videos/吉利/银河E5.mp4', r2[0]);
check('T5c 身份判定一致', identity('vehicle_videos/吉利/银河E5.mp4') === identity('media-library/baseline/tcgv_104bb1ef84.mp4'),
  identity('vehicle_videos/吉利/银河E5.mp4') + ' vs ' + identity('media-library/baseline/tcgv_104bb1ef84.mp4'));

/* ================= T6 照片仍按路径 ================= */
section('T6 照片不按名合并');
const v3 = { id: 'v3', photoPaths: ['vehicle_images/车型A/同一张.jpeg', 'vehicle_images/车型B/同一张.jpeg'], videoPaths: [] };
check('T6a 不同车型同名照片 2 条', pathsFor(v3, 'photo', {}).length === 2, String(pathsFor(v3, 'photo', {}).length));
const rows3 = { 'vehicle_images/车型A/同一张.jpeg': { path: 'vehicle_images/车型A/同一张.jpeg', kind: 'photo', vehicleId: 'v3', purgedAt: 1 } };
check('T6b 只删其中一张，另一张保留', pathsFor(v3, 'photo', rows3).length === 1, JSON.stringify(pathsFor(v3, 'photo', rows3)));

/* ================= T7 历史裸名跨形态墓碑 ================= */
section('T7 历史裸名引用同样受墓碑约束');
const v4 = { id: 'v4', videoPaths: ['tcgv_31d9a7e1f6.mp4'] };
check('T7a 裸名引用被 baseline 墓碑剔除', pathsFor(v4, 'video', rows1).length === 0, JSON.stringify(pathsFor(v4, 'video', rows1)));
const rows5 = { 'tcgv_31d9a7e1f6.mp4': { path: 'tcgv_31d9a7e1f6.mp4', kind: 'video', vehicleId: 'v5', purgedAt: 1 } };
const v5 = { id: 'v5', videoPaths: ['media-library/baseline/tcgv_31d9a7e1f6.mp4'] };
check('T7b 反向：裸名墓碑剔除托管形态引用', pathsFor(v5, 'video', rows5).length === 0, JSON.stringify(pathsFor(v5, 'video', rows5)));

/* ================= T8 未删项与顺序 ================= */
section('T8 未删项不受影响');
const v6 = {
  id: 'v6',
  videoPaths: ['media-library/baseline/tcgv_aaaaaaaaaa.mp4', 'media-library/baseline/tcgv_bbbbbbbbbb.mp4']
};
const r6 = pathsFor(v6, 'video', {});
check('T8a 两条都在', r6.length === 2, JSON.stringify(r6));
check('T8b 顺序稳定', r6[0].indexOf('aaaaaaaaaa') > 0 && r6[1].indexOf('bbbbbbbbbb') > 0, JSON.stringify(r6));
const rows6 = {
  'media-library/baseline/tcgv_aaaaaaaaaa.mp4': { path: 'media-library/baseline/tcgv_aaaaaaaaaa.mp4', kind: 'video', vehicleId: 'v6', deletedAt: 1 }
};
check('T8c 只剔除被删那条', pathsFor(v6, 'video', rows6).length === 1, JSON.stringify(pathsFor(v6, 'video', rows6)));
check('T8d 其它车登记的额外资产仍并入', pathsFor(v6, 'video', Object.assign({}, rows6, {
  'media-library/baseline/tcgv_cccccccccc.mp4': { path: 'media-library/baseline/tcgv_cccccccccc.mp4', kind: 'video', vehicleId: 'v6' }
})).length === 2);

/* ================= 汇总 ================= */
console.log('\n' + '='.repeat(60));
console.log('V10.35.30 媒体口径闭环汇总: ' + pass + ' passed, ' + fail + ' failed');
if (fail) {
  console.log('失败项:');
  failures.forEach(function (f) { console.log('  - ' + f); });
  process.exit(1);
}
console.log('全部通过 OK');
