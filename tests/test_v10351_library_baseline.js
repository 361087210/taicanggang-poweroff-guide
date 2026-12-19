/**
 * ============================================================
 * test_v10351_library_baseline.js — 资源库展示口径回归
 * ============================================================
 * 背景（真机三向实测发现）:
 *   车型详情上传视频后, COS 托管形态把 videoPaths 写回
 *   media-library/baseline/tcgv_<hash>.mp4; 而资源库 liveAssetsOf/registryAssets
 *   只认 ^vehicle_(images|videos)/, 于是“车型详情传了视频 → 资源库搜不到”，
 *   三向一致性在“资源库侧”断开。
 *
 * 覆盖:
 *   L1 基线托管视频进入 liveAssetsOf, 且 kind=video
 *   L2 车型目录照片/视频口径不变
 *   L3 dataURL / 空值 / 非媒体路径仍被排除
 *   L4 registryAssets 收录未 owned 的基线视频行
 *   L5 owned 的基线视频不重复出(由 liveAssetsOf 负责)
 *   L6 baseline 非视频扩展名不收录(防止把任意对象当资源)
 *   L7 _cosKeyFor 对 baseline 键保持幂等
 *
 * 运行: node tests/test_v10351_library_baseline.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

const sandbox = { window: {}, console: console, fetch: function(){ return Promise.reject(new Error('no net')); } };
sandbox.window.navigator = {};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', '13-media-library.js'), 'utf8'), sandbox, { filename: path.join(ROOT, 'js/13-media-library.js') });
const ML = sandbox.window.MediaLibrary;

section('L0 模块可用');
check('L0a MediaLibrary 加载', !!ML);
check('L0b 导出 liveAssetsOf/registryAssets/cosKeyFor',
  !!(ML && ML.liveAssetsOf && ML.registryAssets && ML.cosKeyFor));

const BASE = 'media-library/baseline/tcgv_b20cf165.mp4';
const V = [{
  id: 9527, display: '测试同步T1-1219',
  photoPaths: ['vehicle_images/测试同步T1-1219/p1.jpeg'],
  videoPaths: [BASE, 'vehicle_videos/测试同步T1-1219/v1.mp4', 'data:video/mp4;base64,AAAA', '']
}];

section('L1 基线托管视频进入实时引用');
const live = (ML && ML.liveAssetsOf) ? ML.liveAssetsOf(V) : [];
const livePaths = live.map(function(a){ return a.path; });
check('L1a baseline 视频被收录', livePaths.indexOf(BASE) >= 0, JSON.stringify(livePaths));
const baseRow = live.filter(function(a){ return a.path === BASE; })[0];
check('L1b kind 判为 video', !!baseRow && baseRow.kind === 'video', baseRow && baseRow.kind);
check('L1c kindLabel 为「视频」', !!baseRow && baseRow.kindLabel === '视频', baseRow && baseRow.kindLabel);
check('L1d 归属车型名可见(资源库可按车型搜到)', !!baseRow && baseRow.vehicles.some(function(x){ return String(x.id) === '9527'; }));
check('L1e vehicleText 带车型名', !!baseRow && String(baseRow.vehicleText).indexOf('测试同步T1-1219') >= 0, baseRow && baseRow.vehicleText);

section('L2 车型目录口径不变');
check('L2a 车型目录照片收录', livePaths.indexOf('vehicle_images/测试同步T1-1219/p1.jpeg') >= 0);
check('L2b 车型目录视频收录', livePaths.indexOf('vehicle_videos/测试同步T1-1219/v1.mp4') >= 0);
const v1 = live.filter(function(a){ return a.path === 'vehicle_videos/测试同步T1-1219/v1.mp4'; })[0];
check('L2c 车型目录视频 kind=video', !!v1 && v1.kind === 'video');

section('L3 非法/本地路径仍排除');
check('L3a dataURL 不收录', !livePaths.some(function(p){ return p.indexOf('data:') === 0; }));
check('L3b 空字符串不收录', livePaths.indexOf('') < 0);
check('L3c 任意 COS 键不收录', !livePaths.some(function(p){ return p.indexOf('media-library/other/') === 0; }));

section('L4 登记表新增行收录基线视频');
const rows = {};
rows[BASE] = { path: BASE, kind: 'video', vehicleId: 9527, display: '测试同步T1-1219', source: 'upload-cos', at: 1 };
rows['media-library/baseline/tcgv_deadbeef.mp4'] = { path: 'media-library/baseline/tcgv_deadbeef.mp4', kind: 'video', vehicleId: 9527, source: 'upload-cos', at: 1 };
rows['media-library/baseline/tcgv_trashed.mp4'] = { path: 'media-library/baseline/tcgv_trashed.mp4', kind: 'video', vehicleId: 9527, deletedAt: 2 };
const reg = ML.registryAssets(rows, V);
const regPaths = reg.map(function(a){ return a.path; });
check('L4a owned 基线视频不重复出', regPaths.indexOf(BASE) < 0, JSON.stringify(regPaths));
check('L4b 未 owned 的基线视频收录', regPaths.indexOf('media-library/baseline/tcgv_deadbeef.mp4') >= 0, JSON.stringify(regPaths));
check('L4c 墓碑行不收录', regPaths.indexOf('media-library/baseline/tcgv_trashed.mp4') < 0);
const regRow = reg.filter(function(a){ return a.path === 'media-library/baseline/tcgv_deadbeef.mp4'; })[0];
check('L4d 登记行 kind=video 且带车型归属', !!regRow && regRow.kind === 'video' && regRow.vehicles.length === 1);
check('L4e 登记行 cloudState=present(可直链播放)', !!regRow && regRow.cloudState === 'present');

section('L5 baseline 非视频扩展名不收录');
const V2 = [{ id: 1, display: 'x', photoPaths: [], videoPaths: ['media-library/baseline/readme.txt'] }];
const live2 = ML.liveAssetsOf(V2).map(function(a){ return a.path; });
check('L5a .txt 不进资源库', live2.indexOf('media-library/baseline/readme.txt') < 0, JSON.stringify(live2));

section('L6 COS 键换算幂等');
check('L6a baseline 键原样返回', ML.cosKeyFor(BASE) === BASE, ML.cosKeyFor(BASE));
check('L6b 裸资产名映射到 baseline', ML.cosKeyFor('tcgv_b20cf165.mp4') === BASE, ML.cosKeyFor('tcgv_b20cf165.mp4'));

console.log('\n==============================================================');
console.log('资源库基线展示口径回归汇总: ' + pass + ' passed, ' + fail + ' failed');
if (fail) { console.log('失败项: ' + failures.join(' / ')); process.exit(1); }
console.log('全部通过 OK');
