#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * test_v103517_three_way_fix.js — 三向闭环四个删除/改名断点的回归
 * ============================================================
 * 实测来源：车型信息 / 资源库 / COS 三方互为写入源的 43 项端到端检查。
 * 修复前暴露 4 红：
 *   F1 COS 页改名后旧 key 不入硬删队列 → 仓库/索引残留幽灵项
 *   F2 回收站彻底删除只删 COS + 写墓碑，不入硬删队列 → 其它设备复活
 *   F3 COS 改名到已存在的 key 会在车型 payload 里留下重复 path
 *   F4 COS 页删除 baseline 视频不入硬删队列 → mapping/Release 资产残留
 * 运行：node tests/test_v103517_three_way_fix.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const MOD = path.join(ROOT, 'js', '13-media-library.js');
let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

const store = {};
const localStorage = {
  getItem: k => Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null,
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; }
};
const PHOTO = 'vehicle_images/三向验证T4-1220/a.jpg';
const PHOTO2 = 'vehicle_images/三向验证T4-1220/b.jpg';
const VIDEO = 'media-library/baseline/tcgv_t4a1b2c3.mp4';
const VEHICLES = [{ id: 9001, display: '三向验证T4-1220', photoPaths: [PHOTO], photoSections: ['exterior'], photoLabels: ['车头'], videoPaths: [] }];
const sandbox = {
  window: {}, console, localStorage, setTimeout, clearTimeout, Date,
  fetch: () => Promise.reject(new Error('no net')),
  VEHICLES,
  TCG_CONFIG: { COS_PRIMARY_ENABLED: true, COS_STS_ENDPOINT: 'https://sts.example.com' },
  canEdit: () => true,
  markLocalDirty: () => {},
  persistVehicles: () => Promise.resolve(),
  showToast: () => {},
  showConfirm: (t, m, f) => f(),
  TCG_COS: {
    upload: async () => ({}),
    getCredentials: async () => ({}),
    hasLinkKey: () => true,
    head: async k => ({ exists: store['__exists__'] === k }),
    serverHead: async k => ({ exists: store['__exists__'] === k }),
    remove: async () => { delete store['__exists__']; return { ok: true }; },
    removeObjects: async () => { delete store['__exists__']; return { ok: true }; },
    buildKey: o => o.relPath || o.name,
    sha256Hex: async () => 'abc'
  },
  downloadJsonFromDataFeishu: async () => null,
  uploadJsonToDataFeishu: async () => {}
};
sandbox.window.localStorage = localStorage;
sandbox.window.TCG_CONFIG = sandbox.TCG_CONFIG;
sandbox.window.TCG_COS = sandbox.TCG_COS;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(MOD, 'utf8'), sandbox, { filename: path.join(ROOT, 'js/13-media-library.js') });
const ML = sandbox.window.MediaLibrary;
function queue() {
  const d = JSON.parse(store['tcg_media_delete_queue'] || '[]');
  return Array.isArray(d) ? d : (d.items || []);
}
function reset() {
  store['tcg_media_delete_queue'] = '[]';
  store['tcg_media_registry'] = JSON.stringify({ version: 1, updatedAt: 1, rows: {} });
  store['tcg_media_trash'] = JSON.stringify([]);
  VEHICLES[0].photoPaths = [PHOTO]; VEHICLES[0].photoSections = ['exterior']; VEHICLES[0].photoLabels = ['车头']; VEHICLES[0].videoPaths = [];
}

section('T0 模块可用');
check('T0a MediaLibrary 加载', !!ML);
check('T0b COS 就绪', ML._cosReady());

section('T1 COS 改名：去重 + 旧 key 入队 + 板块对齐');
reset();
ML.registryAdd({ path: PHOTO, kind: 'photo', vehicleId: 9001, display: '三向验证T4-1220', source: 'upload-cos' });
// 目标 key 已同车引用（模拟重复改名），再加一条不同板块的照片
VEHICLES[0].photoPaths.push(PHOTO2); VEHICLES[0].photoSections.push('interior'); VEHICLES[0].photoLabels.push('中控');
ML.registryAdd({ path: PHOTO2, kind: 'photo', vehicleId: 9001, display: '三向验证T4-1220', source: 'upload-cos' });
const r1 = ML.onCosObjectRenamed(PHOTO, PHOTO2);
check('T1a 改名返回成功', r1.ok, JSON.stringify(r1));
check('T1b 车型 path 不重复', VEHICLES[0].photoPaths.length === 1 && VEHICLES[0].photoPaths[0] === PHOTO2, JSON.stringify(VEHICLES[0].photoPaths));
check('T1c 板块/标签与 path 长度一致', VEHICLES[0].photoSections.length === 1 && VEHICLES[0].photoLabels.length === 1, JSON.stringify(VEHICLES[0]));
check('T1d 旧 key 入硬删队列', queue().some(i => i.path === PHOTO), JSON.stringify(queue()));

section('T2 COS 删除 baseline 视频：必须入队');
reset();
store['__exists__'] = VIDEO;
ML.registryAdd({ path: VIDEO, kind: 'video', vehicleId: 9001, display: '三向验证T4-1220', source: 'upload-cos' });
VEHICLES[0].videoPaths.push(VIDEO);
const r2 = ML.onCosObjectDeleted(VIDEO);
check('T2a 删除返回成功', r2.ok, JSON.stringify(r2));
check('T2b 视频引用已摘除', VEHICLES[0].videoPaths.length === 0);
check('T2c baseline key 入硬删队列', queue().some(i => i.path === VIDEO && i.kind === 'video'), JSON.stringify(queue()));

section('T3 回收站彻底删除：必须入队');
reset();
store['__exists__'] = PHOTO;
ML.registryAdd({ path: PHOTO, kind: 'photo', vehicleId: 9001, display: '三向验证T4-1220', source: 'upload-cos' });
ML.moveToTrash(PHOTO, 'user', 'photo', [{ id: 9001, display: '三向验证T4-1220' }]);
ML.purgeFromTrash(PHOTO);
setTimeout(function () {
  check('T3a 回收站彻底删除已入硬删队列', queue().some(i => i.path === PHOTO), JSON.stringify(queue()));
  check('T3b 车型引用已摘除', VEHICLES[0].photoPaths.length === 0, JSON.stringify(VEHICLES[0].photoPaths));
  check('T3c 登记表墓碑已写', !!(ML.registryRow(PHOTO) && ML.registryRow(PHOTO).purgedAt));

  console.log('\n==============================================');
  console.log('三向闭环删除/改名修复回归: ' + pass + ' passed, ' + fail + ' failed');
  if (fail) { console.log('失败项: ' + failures.join(' / ')); process.exit(1); }
  console.log('全部通过 OK');
}, 300);
