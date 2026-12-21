/**
 * V10.35.29 回归：同源多版本视频可读性 + 云端标记不再重复
 *
 * 需求4 现场形态（AVD dsh_pixel, V10.35.28）：
 *   车辆详情 → 资源库，上汽名爵这台车的视频行显示
 *     「tcgv_104bb1ef84.mp4 ... 云端 云端」
 *   两个都是"云端"意思 —— 一个来自 status=remote 的标签，一个来自 cloudState=present 的 meta，
 *   组长看不出差别，只会认为"到底在云端还是不在云端"。
 *   另外同一段素材多次上传会在桶里留下 tcgv_x.mp4 / tcgv_x_2.mp4 两个真实对象，
 *   旧版不给任何提示，现场当成"重复显示"。
 *
 * 本测试锁定：
 *  1. _videoStem 只认哈希视频名，_2/_3 归一同一 stem，非哈希名返回空；
 *  2. _markVideoVariants 只对同 stem 且 >=2 的分组打标，单条不打，排序按版本号；
 *  3. allAssets 的结果统一过 _markVideoVariants 打标（列表/筛选/统计同源）；
 *  4. rowHtml 对 status=remote 不再重复输出「云端✓」；
 *  5. rowHtml 对多版本输出「同源第N版」，且 explainTag('variant') 有可读文案；
 *  6. reloadRegistry 能丢弃内存缓存并从 localStorage 重读。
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

function section(title) { console.log('\n--- ' + title + ' ---'); }

function sliceBetween(src, startMark, endMark) {
  const i = src.indexOf(startMark);
  if (i < 0) return '';
  const j = endMark ? src.indexOf(endMark, i + startMark.length) : -1;
  if (j < 0) return src.slice(i);
  return src.slice(i, j);
}

/* ================= 1. _videoStem 口径 ================= */
section('1. _videoStem 只认哈希视频名');

const stemSrc = sliceBetween(LIB_SRC, 'const _VIDEO_STEM_RE =', '\n/** 给同一 stem');
const markerSrc = sliceBetween(LIB_SRC, 'function _markVideoVariants(list){', '\n/* ====');
check('S1 抽到 stem 与 marker', stemSrc.length > 80 && markerSrc.length > 200,
  stemSrc.length + '/' + markerSrc.length);

const ctx = {
  _VIDEO_EXT_ALT: '(mp4|mov|m4v|webm|avi|mkv|3gp)',
  _videoLike: function (p) { return /\.(mp4|mov|m4v|webm|avi|mkv|3gp)$/i.test(String(p || '')); },
  console: console
};
vm.createContext(ctx);
vm.runInContext(stemSrc + '\n' + markerSrc + '\nthis.__stem = _videoStem; this.__mark = _markVideoVariants;', ctx);
const videoStem = ctx.__stem;
const markVariants = ctx.__mark;

check('S1a 主版本', videoStem('media-library/baseline/tcgv_ec0bb6fa76.mp4') === 'tcgv_ec0bb6fa76',
  String(videoStem('media-library/baseline/tcgv_ec0bb6fa76.mp4')));
check('S1b _2 版本归一到同一 stem', videoStem('media-library/baseline/tcgv_ec0bb6fa76_2.mp4') === 'tcgv_ec0bb6fa76',
  String(videoStem('media-library/baseline/tcgv_ec0bb6fa76_2.mp4')));
check('S1c 裸哈希名同样可识别', videoStem('tcgv_7dce3e43e5.mp4') === 'tcgv_7dce3e43e5');
check('S1d 中文人类命名视频不参与(避免误合并)', videoStem('media-library/baseline/吉利-银河-E2(EX2).mp4') === '',
  String(videoStem('media-library/baseline/吉利-银河-E2(EX2).mp4')));
check('S1e 照片返回空', videoStem('vehicle_images/_共享/image1.jpeg') === '');
check('S1f 大小写不敏感', videoStem('media-library/baseline/TCGV_ABC123.MP4') === 'tcgv_abc123',
  String(videoStem('media-library/baseline/TCGV_ABC123.MP4')));

/* ================= 2. _markVideoVariants 打标 ================= */
section('2. 多版本打标');

const list = [
  { path: 'media-library/baseline/tcgv_ec0bb6fa76_2.mp4', kind: 'video' },
  { path: 'media-library/baseline/tcgv_ec0bb6fa76.mp4', kind: 'video' },
  { path: 'media-library/baseline/tcgv_104bb1ef84.mp4', kind: 'video' },
  { path: 'vehicle_images/_共享/image1.jpeg', kind: 'photo' }
];
const marked = markVariants(list.map(function (x) { return Object.assign({}, x); }));

const main = marked.find(function (a) { return /ec0bb6fa76\.mp4$/.test(a.path); });
const second = marked.find(function (a) { return /ec0bb6fa76_2\.mp4$/.test(a.path); });
const solo = marked.find(function (a) { return /104bb1ef84/.test(a.path); });
const photo = marked.find(function (a) { return /image1\.jpeg$/.test(a.path); });

check('S2a 主版本标为第1版', main && main.variantIndex === 1 && main.variantTotal === 2,
  JSON.stringify(main && [main.variantIndex, main.variantTotal]));
check('S2b _2 版本标为第2版', second && second.variantIndex === 2 && second.variantTotal === 2,
  JSON.stringify(second && [second.variantIndex, second.variantTotal]));
check('S2c 同 stem 共享 stem 字段', main && second && main.variantStem === second.variantStem &&
  main.variantStem === 'tcgv_ec0bb6fa76');
check('S2d 单版本不打标', solo && solo.variantTotal === undefined);
check('S2e 照片不打标', photo && photo.variantTotal === undefined);
check('S2f 原数组长度不变(只标记不合并)', marked.length === 4, String(marked.length));

/* ================= 3. allAssets 统一打标 ================= */
section('3. allAssets 结果统一打标');

const allSrc = sliceBetween(LIB_SRC, 'function allAssets(){', '\n/* ============================================================\n * V10.35.29 需求4');
check('S3 抽到 allAssets', allSrc.length > 200, String(allSrc.length));
check('S3a 返回前过 _markVideoVariants', /return _markVideoVariants\(_applyKnownCloudState\(list\)\)/.test(allSrc));

/* ================= 4. rowHtml 云端标记不重复 ================= */
section('4. remote 行不再重复「云端」');

const rowHtml = sliceBetween(LIB_SRC, 'function rowHtml(a){', '\n/* 静态索引');
check('S4 抽到 rowHtml', rowHtml.length > 500, String(rowHtml.length));
check('S4a present 分支排除 remote', /a\.status !== 'remote' && a\.cloudState === 'present'/.test(rowHtml));
check('S4b 仍保留 absent 分支', /a\.cloudState === 'absent'/.test(rowHtml));
check('S4c remote 行云端字样只来自 STATUS_META', !/status === 'remote'[\s\S]{0,200}云端✓/.test(rowHtml));

/* ================= 5. 同源版本可读 ================= */
section('5. 同源第N版 + 解释文案');

check('S5a 输出同源第N版标签', /同源第' \+ a\.variantIndex \+ '版/.test(rowHtml));
check('S5b 标签可点解释', /MediaLibrary\.explainTag\(\\'variant\\'\)/.test(rowHtml));
check('S5c 仅多版本才渲染', /a\.variantTotal > 1/.test(rowHtml));

const hints = sliceBetween(LIB_SRC, 'const CLOUD_HINTS = {', '\nfunction tagHint(');
check('S5d CLOUD_HINTS 含 variant', /['"]variant['"]:\s*'[^']{10,}'/.test(hints));
check('S5e variant 文案说明"不是重复显示"', /不是列表重复显示|不是重复/.test(hints));
check('S5f tagHint 先查 CLOUD_HINTS', /if\(CLOUD_HINTS\[key\]\) return CLOUD_HINTS\[key\]/.test(
  sliceBetween(LIB_SRC, 'function tagHint(key){', '\nfunction explainTag(')));

/* ================= 6. reloadRegistry ================= */
section('6. reloadRegistry 丢弃内存缓存');

const reloadSrc = sliceBetween(LIB_SRC, 'function reloadRegistry(){', '\nfunction _regSave(');
check('S6 抽到 reloadRegistry', reloadSrc.length > 40, String(reloadSrc.length));
check('S6a 复位 _regCache', /_regCache\s*=\s*null/.test(reloadSrc));
check('S6b 返回重读结果', /return _regStore\(\)/.test(reloadSrc));
check('S6c 已导出', /reloadRegistry:\s*reloadRegistry/.test(LIB_SRC));

/* 运行时行为：写 localStorage 后用 reloadRegistry 能读到新值 */
const reloadCtx = {
  localStorage: (function () {
    const m = {};
    return {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null; },
      setItem: function (k, v) { m[k] = String(v); },
      removeItem: function (k) { delete m[k]; }
    };
  })(),
  REGISTRY_KEY: 'tcg_media_registry',
  _regCache: null,
  console: console
};
vm.createContext(reloadCtx);
vm.runInContext(
  'let _regCache = null;\n' +
  'function _regStore(){ if(_regCache) return _regCache; let rows={}; try{ const raw=localStorage.getItem(REGISTRY_KEY); const o=raw?JSON.parse(raw):null; if(o&&o.rows) rows=o.rows; }catch(e){ rows={}; } _regCache=rows; return _regCache; }\n' +
  reloadSrc + '\nthis.__reload = reloadRegistry; this.__store = _regStore;', reloadCtx);

reloadCtx.localStorage.setItem('tcg_media_registry', JSON.stringify({ version: 1, rows: { 'a.jpg': { path: 'a.jpg' } } }));
check('S6d 首次读取拿到 1 行', Object.keys(reloadCtx.__store()).length === 1);
reloadCtx.localStorage.setItem('tcg_media_registry', JSON.stringify({ version: 1, rows: { 'a.jpg': {}, 'b.mp4': {} } }));
check('S6e 缓存未复位前仍是旧值(旧版缺陷复现)', Object.keys(reloadCtx.__store()).length === 1);
const afterReload = reloadCtx.__reload();
check('S6f reloadRegistry 后读到 2 行', Object.keys(afterReload).length === 2, String(Object.keys(afterReload).length));

/* ================= 7. 汇总 ================= */
console.log('\n============================================');
if (fail) {
  console.log('失败用例:');
  failures.forEach(function (f) { console.log(' - ' + f); });
}
console.log('结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
