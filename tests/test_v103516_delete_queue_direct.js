/**
 * ============================================================
 * test_v103516_delete_queue_direct.js — 删除队列客户端直删 COS 回归
 * ============================================================
 * 背景(现场真问题): flushDeleteQueue 旧实现只把队列同步到飞书, 由 CI 消费后再物理删
 * COS。私有化/离线部署没有飞书 AppSecret → deleteQueueSync 恒失败 → 队列 100% 停在
 * pending, 用户看到"已排队", COS 对象却永远在。
 *
 * 覆盖:
 *   D1 无飞书接口时, flushDeleteQueue 仍会调用 COS 删除(直删路径存在)
 *   D2 直删成功且 HEAD 404 → 条目变 done, 带 doneBy=client-cos
 *   D3 直删返回失败(权限/中文 key) → 条目保持 pending, 不被误标 done
 *   D4 前缀白名单: 非 3 个媒体前缀不入直删
 *   D5 代码不再只依赖飞书(存在 _directCosDeletePending 接线)
 *
 * 运行: node tests/test_v103516_delete_queue_direct.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const MEDIA_SRC = fs.readFileSync(path.join(ROOT, 'js', '13-media-library.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

function makeEnv(cosImpl) {
  const store = {};
  const sandbox = {
    window: {},
    console: { log: function(){}, warn: function(){}, error: function(){} },
    setTimeout: function(fn){ return 0; },
    clearTimeout: function(){},
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
    Promise: Promise,
    JSON: JSON,
    Date: Date,
    fetch: function(){ return Promise.reject(new Error('no net')); },
  };
  sandbox.window.localStorage = sandbox.localStorage;
  sandbox.window.navigator = {};
  const CFG = {
    COS_PRIMARY_ENABLED: true,
    COS_STS_ENDPOINT: 'https://example.invalid/sts',
  };
  sandbox.TCG_CONFIG = CFG;
  sandbox.window.TCG_CONFIG = CFG;
  sandbox.window.TCG_COS = cosImpl || null;
  vm.createContext(sandbox);
  vm.runInContext(MEDIA_SRC, sandbox, { filename: path.join(ROOT, 'js/13-media-library.js') });
  return sandbox;
}

function cosStub(state) {
  return {
    hasLinkKey: function(){ return true; },
    getCredentials: function(){ return Promise.resolve({ credentials: {}, bucket: 'b', region: 'r' }); },
    removeObjects: function(keys){
      state.deleted = (state.deleted || []).concat(keys);
      const failed = (state.failKeys || []).filter(function(k){ return keys.indexOf(k) >= 0; });
      state.okKeys = (state.okKeys || []).concat(keys.filter(function(k){ return failed.indexOf(k) < 0; }));
      return Promise.resolve({
        ok: failed.length === 0,
        deleted: keys.filter(function(k){ return failed.indexOf(k) < 0; }),
        failed: failed.map(function(k){ return { key: k, message: 'forbidden' }; }),
      });
    },
    head: function(key){
      /* state.headLies:true 复现线上真问题 —— 中文目录 key 已删掉, 客户端临时
       * 密钥 head 仍返回 exists:true */
      if(state.headLies) return Promise.resolve({ exists: true, status: 200, size: 13413 });
      if((state.deleted || []).indexOf(key) >= 0) return Promise.resolve({ exists: false, status: 404 });
      return Promise.resolve({ exists: true, status: 200 });
    },
    serverHead: state.noServerHead ? undefined : function(key){
      const deleted = (state.deleted || []).indexOf(key) >= 0;
      return Promise.resolve({ ok: true, exists: !deleted, key: key });
    },
  };
}

(async function run() {
  section('D1/D2 直删成功 → done');
  const st = {};
  const env = makeEnv(cosStub(st));
  const ML = env.window.MediaLibrary;
  check('D1a MediaLibrary 已导出', !!ML && typeof ML.flushDeleteQueue === 'function');
  ML.enqueueHardDelete('vehicle_images/车型甲/a.jpg', 'photo', []);
  ML.enqueueHardDelete('media-library/baseline/v.mp4', 'video', []);
  const pendingBefore = ML.deleteQueuePending ? ML.deleteQueuePending().length : 2;
  check('D1b 入队 2 条待处理', pendingBefore === 2, pendingBefore);
  await ML.flushDeleteQueue();
  const q1 = JSON.parse(env.localStorage.getItem('tcg_media_delete_queue') || '[]');
  check('D2a 直删被真实调用', (st.deleted || []).length === 2, JSON.stringify(st.deleted));
  check('D2b 两条均置 done', q1.every(function(it){ return it.status === 'done'; }),
    JSON.stringify(q1.map(function(i){ return i.status; })));
  check('D2c 标记 doneBy=client-cos', q1.every(function(it){ return it.doneBy === 'client-cos'; }),
    JSON.stringify(q1.map(function(i){ return i.doneBy; })));

  section('D3 直删失败 → 保持 pending');
  const st2 = { failKeys: ['vehicle_images/车型乙/b.jpg'] };
  const env2 = makeEnv(cosStub(st2));
  const ML2 = env2.window.MediaLibrary;
  ML2.enqueueHardDelete('vehicle_images/车型乙/b.jpg', 'photo', []);
  await ML2.flushDeleteQueue();
  const q2 = JSON.parse(env2.localStorage.getItem('tcg_media_delete_queue') || '[]');
  const rec = q2.find(function(it){ return it.path === 'vehicle_images/车型乙/b.jpg'; });
  check('D3a 失败条目仍 pending', !!rec && rec.status !== 'done', rec && rec.status);
  check('D3b 未被伪造成 doneBy', !rec || !rec.doneBy, rec && rec.doneBy);

  section('D4 前缀白名单');
  const st3 = {};
  const env3 = makeEnv(cosStub(st3));
  const ML3 = env3.window.MediaLibrary;
  ML3.enqueueHardDelete('other/place/x.jpg', 'photo', []);
  await ML3.flushDeleteQueue();
  check('D4a 非媒体前缀不直删', (st3.deleted || []).length === 0, JSON.stringify(st3.deleted));

  section('D5 源码接线');
  check('D5a 存在 _directCosDeletePending', /function _directCosDeletePending/.test(MEDIA_SRC));
  check('D5b flushDeleteQueue 先直删再同步', /return _directCosDeletePending\(\)\.then/.test(MEDIA_SRC));

  section('D6 客户端 head 误报存在时, 以 serverHead 为准 → done');
  const st4 = { headLies: true };
  const env4 = makeEnv(cosStub(st4));
  const ML4 = env4.window.MediaLibrary;
  ML4.enqueueHardDelete('vehicle_images/三向闭环1219C/三向闭环1219C_p1_767412bb.jpeg', 'photo', []);
  await ML4.flushDeleteQueue();
  const q4 = JSON.parse(env4.localStorage.getItem('tcg_media_delete_queue') || '[]');
  const r4 = q4.find(function(it){ return /1219C_p1_767412bb/.test(it.path); });
  check('D6a 中文 key 直删后置 done(不被客户端 head 卡住)', !!r4 && r4.status === 'done', r4 && r4.status);
  check('D6b doneBy=client-cos', !!r4 && r4.doneBy === 'client-cos', r4 && r4.doneBy);

  section('D7 无 serverHead 时退回客户端 head');
  const st5 = { noServerHead: true };
  const env5 = makeEnv(cosStub(st5));
  const ML5 = env5.window.MediaLibrary;
  ML5.enqueueHardDelete('vehicle_images/车型丙/c.jpg', 'photo', []);
  await ML5.flushDeleteQueue();
  const q5 = JSON.parse(env5.localStorage.getItem('tcg_media_delete_queue') || '[]');
  check('D7a 客户端 head 报 404 → done', q5.every(function(it){ return it.status === 'done'; }),
    JSON.stringify(q5.map(function(i){ return i.status; })));

  section('D8 服务端 head 仍存在 → 保持 pending');
  const st6 = {};
  const env6 = makeEnv(cosStub(st6));
  const ML6 = env6.window.MediaLibrary;
  /* 让 removeObjects 假成功但对象仍在: serverHead 恒报 exists:true */
  env6.window.TCG_COS.serverHead = function(key){ return Promise.resolve({ ok: true, exists: true, key: key }); };
  ML6.enqueueHardDelete('vehicle_images/车型丁/d.jpg', 'photo', []);
  await ML6.flushDeleteQueue();
  const q6 = JSON.parse(env6.localStorage.getItem('tcg_media_delete_queue') || '[]');
  check('D8a 服务端确认存在则保持 pending', q6.every(function(it){ return it.status !== 'done'; }),
    JSON.stringify(q6.map(function(i){ return i.status; })));

  console.log('\n============================================');
  console.log('  通过 ' + pass + ' / 失败 ' + fail);
  if (fail) {
    console.log('  V10.35.16 删除队列直删回归存在失败项');
    process.exit(1);
  }
  console.log('  V10.35.16 删除队列直删 回归全部通过');
})();
