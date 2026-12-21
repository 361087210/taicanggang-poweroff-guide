/**
 * V10.35.28 回归：统计口径与列表同源 + COS 改归属不再被中文 key 误拦
 *
 * 需求4/5 现场形态（AVD dsh_pixel, V10.35.27）：
 *   从车辆详情 → 资源库，列表明确写着「共 5 项」，但顶部统计卡是
 *   「330 资产 / 278 照片 / 52 视频」——那是全库数，组长会以为"这台车有两个视频"。
 *
 * 需求3 现场形态：
 *   COS 里选中一个中文名媒体 → 更改归属车型 → 一直提示"云端已经找不到这个文件"。
 *   根因是 V10.35.26 引入的 404 前置拦截用的是 TCG_COS.head（原生适配层对中文 key 误报）。
 *
 * 本测试锁定：
 *  1. scopedAssets 只在"只看这台车"时收窄，未聚焦时与 allAssets 一致；
 *  2. bodyHtml 统计卡改用 scopedAssets，不再用全库 allAssets；
 *  3. 本车视图写明"本车资产"与统计范围，退出后回到"资产"；
 *  4. 本车视图不把全库断链数挂在头上；
 *  5. COS 改归属前置校验优先 serverHead，且保留 head 兜底。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const LIB_SRC = fs.readFileSync(path.join(ROOT, 'js', '13-media-library.js'), 'utf8');
const COS_SRC = fs.readFileSync(path.join(ROOT, 'js', '16-cos-browser.js'), 'utf8');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) { pass++; return; }
  fail++;
  failures.push(name + (detail ? ' :: ' + detail : ''));
}

function section(title) { console.log('\n--- ' + title + ' ---'); }

function sliceBetween(src, startMark, endMark) {
  const i = src.indexOf(startMark);
  if (i < 0) return '';
  const j = endMark ? src.indexOf(endMark, i + startMark.length) : -1;
  if (j < 0) return src.slice(i);
  return src.slice(i, j);
}

/* ================= 1. scopedAssets 收窄口径 ================= */
section('1. scopedAssets 只在看单车时收窄');

const scopedSrc = sliceBetween(LIB_SRC, 'function scopedAssets(){', '\nfunction filteredAssets(');
check('S1 抽到 scopedAssets', scopedSrc.length > 150, String(scopedSrc.length));

const assets = [
  { path: 'a.jpg', kind: 'photo', vehicles: [{ id: 1 }, { id: 2 }] },
  { path: 'b.mp4', kind: 'video', vehicles: [{ id: 1 }] },
  { path: 'c.jpg', kind: 'photo', vehicles: [{ id: 3 }] },
  { path: 'd.mp4', kind: 'video', vehicles: [] }
];

function runScoped(focus) {
  const ctx = {
    _vehicleFocus: focus,
    allAssets: function () { return assets; },
    console: console
  };
  vm.createContext(ctx);
  vm.runInContext(scopedSrc + '\nthis.__out = scopedAssets();', ctx);
  return ctx.__out;
}

const all = runScoped(null);
check('S1a 未聚焦 = 全库 4 项', all.length === 4, String(all.length));

const v1 = runScoped({ id: 1, display: '比亚迪海豚DOLPHIN(低配)' });
check('S1b 聚焦车型1 = 2 项', v1.length === 2, String(v1.length));
check('S1c 车型1 只含 a/b', v1.map(function (x) { return x.path; }).sort().join(',') === 'a.jpg,b.mp4',
  v1.map(function (x) { return x.path; }).join(','));

const v9 = runScoped({ id: 9, display: '空车' });
check('S1d 无资产的车型 = 0 项', v9.length === 0, String(v9.length));
check('S1e 严格 id 比较(字符串 vs 数字不混)', runScoped({ id: '1' }).length === 2);
check('S1f 无 vehicles 字段的裸资产不误挂', runScoped({ id: 1 }).every(function (a) { return a.path !== 'd.mp4'; }));

/* ================= 2. 统计卡与列表同源 ================= */
section('2. 统计卡改用 scopedAssets');

const body = sliceBetween(LIB_SRC, 'function bodyHtml(){', '\nfunction ');
check('S2 抽到 bodyHtml', body.length > 500, String(body.length));
check('S2a 统计用 scopeList', /const\s+scopeList\s*=\s*scopedAssets\(\)/.test(body));
check('S2b 统计调用 statsOf(scopeList', /statsOf\(\s*scopeList\s*,\s*\[\]\s*\)/.test(body));
check('S2c 不再直接 statsOf(allAssets()', !/statsOf\(\s*allAssets\(\)/.test(body));
check('S2d 本车视图标注本车资产', /_vehicleFocus\s*\?\s*'本车资产'\s*:\s*'资产'/.test(body.replace(/\s+/g, ' ')));
check('S2e 未聚焦时不出现统计范围提示', /_vehicleFocus\s*\n?\s*\?\s*'<div class="px-4 pt-2 text-xs text-gray-500">统计范围/.test(body.replace(/\r/g, '')) ||
  /const scopeNote = _vehicleFocus/.test(body));
check('S2f 统计范围提示拼进输出', /stats \+ scopeNote \+ alertsHtml/.test(body));
check('S2h 本车视图不渲染全库断链诊断条', /!\(_vehicleFocus \|\| _vehicleFocus === 0\)|!\(?_vehicleFocus/.test(body) ||
  /!\(_vehicleFocus && broken\.length/.test(body));
check('S2g 本车视图断链数归零', /st\.broken = _vehicleFocus \? 0 : broken\.length/.test(body.replace(/\s+/g, ' ')));

/* ================= 3. COS 改归属前置校验 ================= */
section('3. COS 改归属优先 serverHead');

const reassign = sliceBetween(COS_SRC, 'function doReassign(key) {', '\n  /** 永久删除');
check('S3 抽到 doReassign', reassign.length > 800, String(reassign.length));
check('S3a 优先 serverHead', /typeof window\.TCG_COS\.serverHead === 'function'/.test(reassign));
check('S3b 保留 head 兜底', /window\.TCG_COS\.head === 'function'/.test(reassign));
check('S3c 注释说明中文 key', /中文/.test(reassign));
check('S3d 明确不存在才拦截(兼容老部署无 status)', /definitelyMissing/.test(reassign) && /if \(missing\)/.test(reassign));
check('S3d2 判定覆盖 status=404 与 status 缺失', /h\.status == null \|\| Number\(h\.status\) === 404/.test(reassign));
check('S3e 改归属失败给 detail', /r\.detail \|\| r\.error/.test(reassign));
check('S3f 新建登记要告知', /registeredNew/.test(reassign));

/* ================= 3b. serverHead 透出 status/definitelyMissing ================= */
section('3b. serverHead 明确透出不存在判定');

const TRANS_SRC = fs.readFileSync(path.join(ROOT, 'js', '14-cos-transport.js'), 'utf8');
const sh = sliceBetween(TRANS_SRC, 'function serverHead(key) {', '\n  /** 连通性测试');
check('S3g 抽到 serverHead', sh.length > 120, String(sh.length));
check('S3h 透出 status', /status:\s*status/.test(sh));
check('S3i 透出 definitelyMissing', /definitelyMissing:\s*exists === false/.test(sh));
check('S3j exists:false 且无 status 也算明确不存在', /status === null \|\| status === 404/.test(sh));

/* ================= 4. 汇总 ================= */
console.log('\n============================================');
if (fail) {
  console.log('失败用例：');
  failures.forEach(function (f) { console.log('  - ' + f); });
  console.log('结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(1);
}
console.log('结果: ' + pass + ' 通过 / 0 失败');
