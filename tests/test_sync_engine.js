#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * tests/test_sync_engine.js — 统一同步引擎回归 (19-sync-engine.js)
 * ============================================================
 * 覆盖:
 *   R1 组员越权: 上传/覆盖/云端删除/发布 在函数入口硬拒, 不产生队列记录
 *   R2 组员作用域: local_delete 不得带 cos/feishu 目标
 *   R3 幂等: 同语义操作重复提交只落一条, opId 相同
 *   R4 状态机: queued -> sending -> applied -> verified, revision 递增
 *   R5 失败退避: 抛异常 -> retry_wait + nextAt; 超上限 -> failed
 *   R6 冲突: baseRevision 落后时不覆盖, 双份内容进冲突表
 *   R7 裁决: keep_local 重新入队 / keep_remote 保留本地内容
 *   R8 持久化: 新实例从 localStorage 恢复队列
 *   R9 凭据: payload 内疑似密钥字段被 redacted
 *   R10 容量: 超上限优先裁终态记录
 *
 * 运行: node tests/test_sync_engine.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_PATH = path.join(ROOT, 'js', '19-sync-engine.js');
const SRC = fs.readFileSync(SRC_PATH, 'utf8');

let pass = 0;
const fails = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fails.push(name + (extra ? ' -> ' + extra : '')); console.log('  [FAIL] ' + name); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

function freshEngine(preloaded, extra) {
  const store = Object.assign({}, preloaded || {});
  const localStorage = {
    getItem: k => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: k => { delete store[k]; }
  };
  const sandbox = {
    window: {}, console, JSON, Date, Math, Object, String, Number, Array, RegExp, Promise,
    localStorage, setTimeout, clearTimeout
  };
  if (extra) Object.keys(extra).forEach(k => { sandbox[k] = extra[k]; });
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: SRC_PATH });
  return { E: sandbox.SyncEngine, store, sandbox };
}

(async function main() {
  section('R1 组员越权: 上传/覆盖/云端删除/发布全部硬拒');
  {
    const { E } = freshEngine();
    for (const action of ['upload', 'overwrite', 'cloud_delete', 'publish']) {
      const r = E.createOp({ entity: 'media', entityId: 'tcgv_a', action, actor: 'u_member', role: 'member', payload: { x: http() } });
      check('member ' + action + ' 被拒', r.ok === false && r.code === 'forbidden_member', JSON.stringify(r));
    }
    check('越权操作未写入队列', E.list().length === 0, 'len=' + E.list().length);
    check('admin upload 允许', E.createOp({ entity: 'media', entityId: 'tcgv_a', action: 'upload', actor: 'u_admin', role: 'admin', payload: { x: 1 } }).ok === true);
  }

  section('R2 组员作用域: 只能落本机');
  {
    const { E } = freshEngine();
    const bad = E.createOp({ entity: 'media', entityId: 'tcgv_b', action: 'local_delete', actor: 'u_member', role: 'member', targets: ['local', 'cos'], payload: {} });
    check('local_delete 带 cos 目标被拒', bad.ok === false && bad.code === 'forbidden_scope', JSON.stringify(bad));
    const ok = E.createOp({ entity: 'media', entityId: 'tcgv_b', action: 'local_delete', actor: 'u_member', role: 'member', targets: ['local'], payload: {} });
    check('local_delete 仅本机通过', ok.ok === true && ok.code === 'queued');
    const req = E.createOp({ entity: 'vehicle', entityId: 'V1', action: 'request', actor: 'u_member', role: 'member', payload: { desc: '补齐视频' } });
    check('组员可提交变更申请', req.ok === true);
  }

  section('R3 幂等: 同语义操作只落一条');
  {
    const { E } = freshEngine();
    const p = { b: 2, a: 1 };
    const r1 = E.createOp({ entity: 'vehicle', entityId: 'V9', action: 'upload', actor: 'a1', role: 'admin', payload: p });
    const r2 = E.createOp({ entity: 'vehicle', entityId: 'V9', action: 'upload', actor: 'a1', role: 'admin', payload: { a: 1, b: 2 } });
    check('opId 相同(键序无关)', r1.opId === r2.opId, r1.opId + ' vs ' + r2.opId);
    check('第二次标记 deduped', r2.deduped === true && r2.code === 'deduped');
    check('队列仅 1 条', E.list().length === 1, 'len=' + E.list().length);
  }

  section('R4 状态机: queued -> sending -> applied -> verified');
  {
    const { E } = freshEngine();
    const r = E.createOp({ entity: 'media', entityId: 'm1', action: 'upload', actor: 'admin', role: 'admin', payload: { file: 'a.jpg' } });
    const seen = [];
    const handler = op => { seen.push(op.status); return { ok: true, result: { etag: 'x' } }; };
    const out = await E.drain({ upload: handler });
    check('handler 执行时状态为 sending', seen.length === 1 && seen[0] === 'sending', JSON.stringify(seen));
    check('计数 applied/verified 各 1', out.applied === 1 && out.verified === 1, JSON.stringify(out));
    const op = E.get(r.opId);
    check('终态 verified', op.status === 'verified', op.status);
    check('newRevision 写入', op.newRevision === 1, String(op.newRevision));
    check('result 落库', op.result && op.result.etag === 'x');
    check('revision 递增到 1', E.revisionOf('media', 'm1') === 1);
  }

  section('R5 失败退避与上限');
  {
    const { E } = freshEngine();
    E.createOp({ entity: 'media', entityId: 'm2', action: 'upload', actor: 'admin', role: 'admin', payload: { n: 1 } });
    const boom = () => { throw new Error('network'); };
    const o1 = await E.drain({ upload: boom });
    check('首次失败进 retry_wait', o1.retry === 1 && o1.failed === 0, JSON.stringify(o1));
    const op1 = E.list()[0];
    check('attempts=1 且 nextAt 未来', op1.attempts === 1 && Date.parse(op1.nextAt) > Date.now(), JSON.stringify({ a: op1.attempts, n: op1.nextAt }));
    check('错误原因保留', op1.error === 'network', op1.error);
    const skipped = await E.drain({ upload: boom });
    check('未到时间不重试', skipped.processed === 0, JSON.stringify(skipped));
    for (let i = 0; i < 6; i++) await E.drain({ upload: boom }, { force: true });
    const op2 = E.list()[0];
    check('超上限转 failed', op2.status === 'failed', op2.status);
    check('attempts 不超过 MAX_ATTEMPTS', op2.attempts <= E.MAX_ATTEMPTS, String(op2.attempts));
    check('缺少 handler 的动作被安全跳过', await (async () => {
      const { E: Eskip } = freshEngine();
      Eskip.createOp({ entity: 'media', entityId: 'skip1', action: 'upload', actor: 'admin', role: 'admin', payload: {} });
      const o = await Eskip.drain({ pull: () => ({ ok: true }) });
      return o.skipped === 1 && Eskip.list()[0].status === 'queued' && Eskip.stats().pending === 1;
    })());
  }

  section('R6 冲突: 不覆盖, 双份保留');
  {
    const { E } = freshEngine();
    const r = E.createOp({ entity: 'vehicle', entityId: 'V5', action: 'overwrite', actor: 'admin', role: 'admin', baseRevision: 0, payload: { name: '本地名' } });
    E.bumpRevision('vehicle', 'V5');  // 别人先改了
    const out = await E.drain({ overwrite: () => ({ ok: true }) });
    check('检测到冲突计数', out.conflict === 1, JSON.stringify(out));
    const op = E.get(r.opId);
    check('操作状态 conflict 而非 verified', op.status === 'conflict', op.status);
    const cf = E.conflicts(true)[0];
    check('冲突表有记录', !!cf);
    check('本地内容保留', cf.local && cf.local.name === '本地名', JSON.stringify(cf.local));
    check('云端 payload 字段存在', Object.prototype.hasOwnProperty.call(cf, 'remote'));
    check('未写新 revision', E.revisionOf('vehicle', 'V5') === 1, String(E.revisionOf('vehicle', 'V5')));
    check('handler 未被执行(未被覆盖)', op.result === null);
  }

  section('R7 冲突裁决');
  {
    const { E } = freshEngine();
    const r = E.createOp({ entity: 'vehicle', entityId: 'V7', action: 'overwrite', actor: 'admin', role: 'admin', baseRevision: 0, payload: { name: 'L' } });
    E.bumpRevision('vehicle', 'V7');
    await E.drain({ overwrite: () => ({ ok: true }) });
    const cf = E.conflicts(true)[0];
    const bad = E.resolveConflict(cf.conflictId, 'random', 'admin');
    check('非法裁决被拒', bad.ok === false && bad.code === 'bad_resolution');
    const okRes = E.resolveConflict(cf.conflictId, 'keep_local', 'admin');
    check('keep_local 成功', okRes.ok === true);
    const after = E.get(r.opId);
    check('keep_local 重新入队且刷新 baseRevision', after.status === 'queued' && after.baseRevision === 1, after.status + '/' + after.baseRevision);
    check('已裁决不再出现在未决列表', E.conflicts(true).length === 0);

    const { E: E2 } = freshEngine();
    const r2 = E2.createOp({ entity: 'vehicle', entityId: 'V8', action: 'overwrite', actor: 'admin', role: 'admin', baseRevision: 0, payload: { name: 'LOCAL_KEEP' } });
    E2.bumpRevision('vehicle', 'V8');
    await E2.drain({ overwrite: () => ({ ok: true }) });
    const cf2 = E2.conflicts(true)[0];
    E2.resolveConflict(cf2.conflictId, 'keep_remote', 'admin');
    const kept = E2.conflicts(false)[0];
    check('keep_remote 仍保留本地内容', kept.local.name === 'LOCAL_KEEP');
    check('keep_remote 后操作标记 failed 不重放', E2.get(r2.opId).status === 'failed', E2.get(r2.opId).status);
  }

  section('R8 持久化: 新实例恢复');
  {
    const first = freshEngine();
    first.E.createOp({ entity: 'catalog', entityId: 'brand:问界', action: 'request', actor: 'u1', role: 'member', payload: { op: 'add' } });
    const raw = first.store['tcg_sync_op_queue'];
    const second = freshEngine({ tcg_sync_op_queue: raw });
    check('队列跨实例恢复', second.E.list().length === 1, 'len=' + second.E.list().length);
    check('恢复后字段完整', second.E.list()[0].actor === 'u1' && second.E.list()[0].status === 'queued');
  }

  section('R9 凭据不落库');
  {
    const { E } = freshEngine();
    E.createOp({
      entity: 'media', entityId: 'm9', action: 'upload', actor: 'admin', role: 'admin',
      payload: { file: 'a.jpg', app_secret: 'SECRET123', nested: { accessToken: 'T', keep: 'ok' }, cosSecretKey: 'K' }
    });
    const dump = JSON.stringify(E.list());
    check('app_secret 被 redacted', dump.indexOf('SECRET123') < 0 && dump.indexOf('[redacted]') > 0);
    check('accessToken 被 redacted', dump.indexOf('accessToken') > 0 && dump.indexOf('"T"') < 0);
    check('cosSecretKey 被 redacted', dump.indexOf('"K"') < 0);
    check('业务字段保留', dump.indexOf('a.jpg') > 0);
  }

  section('R10 容量裁剪: 优先裁终态');
  {
    const { E } = freshEngine();
    const total = E.MAX_QUEUE + 5;
    for (let i = 0; i < total; i++) {
      E.createOp({ entity: 'media', entityId: 'cap' + i, action: 'request', actor: 'u', role: 'member', payload: { i } });
    }
    // 把前 10 条标成 verified
    const q = E.list();
    for (let i = 0; i < 10; i++) { q[i].status = 'verified'; }
    E.createOp({ entity: 'media', entityId: 'trigger', action: 'request', actor: 'u', role: 'member', payload: {} });
    check('队列不超过上限', E.list().length <= E.MAX_QUEUE, 'len=' + E.list().length);
    const stillHasPending = E.list().some(o => o.status === 'queued');
    check('未处理项优先保留', stillHasPending);

    const { E: E3 } = freshEngine();
    E3.createOp({ entity: 'media', entityId: 'x', action: 'request', actor: 'u', role: 'member', payload: {} });
    check('stats.pending 正确', E3.stats().pending === 1, JSON.stringify(E3.stats()));
    check('clearTerminal 返回剩余数', typeof E3.clearTerminal() === 'number');
  }

  section('R11 入参校验');
  {
    const { E } = freshEngine();
    check('空入参被拒', E.createOp(null).ok === false);
    check('非法实体被拒', E.createOp({ entity: 'user', entityId: 'u1', action: 'upload', actor: 'a', role: 'admin' }).code === 'bad_entity');
    check('缺 entityId 被拒', E.createOp({ entity: 'media', entityId: '', action: 'upload', actor: 'a', role: 'admin' }).code === 'bad_entity_id');
    check('非法动作被拒', E.createOp({ entity: 'media', entityId: 'x', action: 'sync_all', actor: 'a', role: 'admin' }).code === 'bad_action');
    check('缺 actor 被拒', E.createOp({ entity: 'media', entityId: 'x', action: 'upload', actor: '', role: 'admin' }).code === 'bad_actor');
    check('未知角色被拒', E.createOp({ entity: 'media', entityId: 'x', action: 'pull', actor: 'a', role: 'guest' }).code === 'unknown_role');
  }

  section('R12 可选接线 bridge: 默认关闭 + 组员硬拒');
  {
    function mkML() {
      const calls = { hardDelete: 0, enqueue: 0, upload: 0 };
      return {
        calls,
        hardDelete(p) { calls.hardDelete++; return { ok: true, path: p }; },
        enqueueHardDelete(p) { calls.enqueue++; return true; },
        uploadFlow() { calls.upload++; return { ok: true }; },
        onUploadFiles() { calls.upload++; return { ok: true }; },
        deleteCloud() { return { ok: true }; }
      };
    }

    // 12a 开关关闭: 包装透明, 原逻辑与返回值不变
    {
      const ML = mkML();
      const { E } = freshEngine({}, { MediaLibrary: ML, state: { currentUser: { role: 'member', name: '组员A' } } });
      E.bridge.install();
      const r = ML.hardDelete('media-library/a.mp4');
      check('关闭时原函数被调用', ML.calls.hardDelete === 1);
      check('关闭时返回值不被改写', r && r.ok === true);
      check('关闭时不产生队列记录', E.list().length === 0);
      check('setEnabled 生效', E.bridge.setEnabled(true) === true);
      check('isEnabled 可读', E.bridge.isEnabled() === true);
    }

    // 12b 开关打开 + 组员: 云端删除硬拒, 原函数零调用
    {
      const ML = mkML();
      const { E } = freshEngine({ tcg_sync_engine_enabled: '1' }, { MediaLibrary: ML, state: { currentUser: { role: 'member', name: '组员B' } } });
      E.bridge.install();
      const r = ML.hardDelete('media-library/b.mp4');
      check('组员 hardDelete 被拒', r && r.code === 'forbidden_member', JSON.stringify(r));
      check('组员请求未触达真实删除', ML.calls.hardDelete === 0, String(ML.calls.hardDelete));
      check('组员 enqueueHardDelete 返回 false', ML.enqueueHardDelete('x.mp4') === false);
      check('组员 enqueue 未触达真实队列', ML.calls.enqueue === 0);
      const up = ML.uploadFlow();
      check('组员上传被拒', up && up.code === 'forbidden_member');
      check('组员上传未触达真实上传', ML.calls.upload === 0);
      check('被拒操作不写队列', E.list().length === 0);
    }

    // 12c 开关打开 + 管理员: 放行并记录 op
    {
      const ML = mkML();
      const { E } = freshEngine({ tcg_sync_engine_enabled: '1' }, { MediaLibrary: ML, state: { currentUser: { role: 'admin', name: '管理员C' } } });
      E.bridge.install();
      const r = ML.hardDelete('media-library/c.mp4');
      check('管理员 hardDelete 放行', r && r.ok === true && ML.calls.hardDelete === 1);
      const ops = E.list();
      check('管理员删除留下审计 op', ops.length === 1 && ops[0].action === 'cloud_delete', JSON.stringify(ops.map(o => o.action)));
      check('op 记录操作人', ops[0].actor === '管理员C', ops[0].actor);
      check('op 记录目标对象', ops[0].entityId === 'media-library/c.mp4', ops[0].entityId);
      check('op 不含明文凭据', JSON.stringify(ops).indexOf('secret') < 0);
    }

    // 12d 身份不可读: 按最小权限拒绝
    {
      const ML = mkML();
      const { E } = freshEngine({ tcg_sync_engine_enabled: '1' }, { MediaLibrary: ML });
      E.bridge.install();
      const r = ML.hardDelete('media-library/d.mp4');
      check('无法识别身份时按组员拒绝', r && r.code === 'forbidden_member', JSON.stringify(r));
      check('无法识别身份时不触达真实删除', ML.calls.hardDelete === 0);
    }

    // 12e uninstall 完整还原
    {
      const ML = mkML();
      const { E } = freshEngine({ tcg_sync_engine_enabled: '1' }, { MediaLibrary: ML, state: { currentUser: { role: 'member' } } });
      const origHard = ML.hardDelete;
      E.bridge.install();
      check('install 后引用已替换', ML.hardDelete !== origHard);
      const un = E.bridge.uninstall();
      check('uninstall 成功', un.ok === true);
      check('uninstall 还原原函数', ML.hardDelete === origHard);
      check('还原后组员可正常调用(不再拦截)', ML.hardDelete('z.mp4').ok === true);
    }

    // 12f 无 MediaLibrary 时不炸
    {
      const { E } = freshEngine();
      const r = E.bridge.install();
      check('缺少 MediaLibrary 返回明确错误', r.ok === false && r.code === 'no_media_library');
      check('uninstall 幂等', E.bridge.uninstall().ok === true);
    }
  }

  section('R13 边界补充: 存储降级 / 非法申请目标 / 过滤 / 身份来源');
  {
    // 13a 申请目标非法 -> forbidden_scope
    {
      const { E } = freshEngine();
      const r = E.createOp({ entity: 'media', entityId: 'm1', action: 'request', actor: '组员', role: 'member', targets: ['dropbox'] });
      check('非法申请目标被拒', r.ok === false && r.code === 'forbidden_scope', JSON.stringify(r));
      const ok = E.createOp({ entity: 'media', entityId: 'm2', action: 'request', actor: '组员', role: 'member', targets: ['feishu', 'cos'] });
      check('白名单申请目标通过', ok.ok === true && ok.op.status === 'queued', JSON.stringify(ok.ok === true ? ok.op.status : ok));
    }

    // 13b list(filter) 过滤
    {
      const { E } = freshEngine();
      E.createOp({ entity: 'media', entityId: 'a', action: 'request', actor: 'u', role: 'member' });
      E.createOp({ entity: 'vehicle', entityId: 'b', action: 'pull', actor: 'u', role: 'member' });
      check('无参返回全部', E.list().length === 2);
      check('按 entity 过滤', E.list({ entity: 'media' }).length === 1);
      check('过滤无命中返回空', E.list({ entity: 'catalog' }).length === 0);
      check('get 命中', E.list({ entity: 'vehicle' })[0] && !!E.get(E.list({ entity: 'vehicle' })[0].opId));
      check('get 未命中返回 null', E.get('nope') === null);
    }

    // 13c 无 localStorage: 走内存降级, 不抛异常
    {
      const store = {};
      const sandbox = {
        window: {}, console, JSON, Date, Math, Object, String, Number, Array, RegExp, Promise,
        setTimeout, clearTimeout
      };
      sandbox.window = sandbox; sandbox.globalThis = sandbox;
      vm.createContext(sandbox);
      vm.runInContext(SRC, sandbox, { filename: SRC_PATH });
      const E = sandbox.SyncEngine;
      const r = E.createOp({ entity: 'catalog', entityId: 'brand:测试', action: 'request', actor: 'u', role: 'member' });
      check('无 localStorage 时仍可入队', r.ok === true && E.list().length === 1);
      check('无 localStorage 时 isEnabled=false', E.bridge.isEnabled() === false);
      check('无 localStorage 时 setEnabled 不抛', E.bridge.setEnabled(true) === false);
    }

    // 13d 身份来源: 无 state 时回落到本地用户缓存
    {
      const ML = { hardDelete(p) { ML.hit = (ML.hit || 0) + 1; return { ok: true }; }, done() {} };
      const { E } = freshEngine(
        { tcg_sync_engine_enabled: '1', tcg_current_user: JSON.stringify({ role: 'admin', name: '缓存管理员' }) },
        { MediaLibrary: ML }
      );
      E.bridge.install();
      ML.hardDelete('media-library/e.mp4');
      check('无 state 时按本地缓存识别管理员', ML.hit === 1 && E.list().length === 1, String(ML.hit));
      check('actor 无 state 时为 unknown', E.list()[0] && E.list()[0].actor === 'unknown', E.list()[0] && E.list()[0].actor);
    }

    // 13e 本地用户缓存损坏 -> 按组员处理
    {
      const ML = { hardDelete(p) { ML.hit = (ML.hit || 0) + 1; return { ok: true }; } };
      const { E } = freshEngine(
        { tcg_sync_engine_enabled: '1', tcg_current_user: '{bad json' },
        { MediaLibrary: ML }
      );
      E.bridge.install();
      const r = ML.hardDelete('media-library/f.mp4');
      check('缓存损坏时按组员拒绝', r && r.code === 'forbidden_member' && !ML.hit);
    }

    // 13f handler 成功但无 result: result 落 null, 不写 undefined
    {
      const { E } = freshEngine();
      E.createOp({ entity: 'vehicle', entityId: 'v1', action: 'pull', actor: 'u', role: 'member' });
      const c = await E.drain({ pull: async () => ({ ok: true }) });
      const op = E.list()[0];
      check('成功计数正确', c.verified === 1, JSON.stringify(c));
      check('result 缺省为 null', op.result === null, JSON.stringify(op.result));
      check('verified 带时间戳', !!op.verifiedAt && op.nextAt === null);
    }
  }

  console.log('\n--------------------------------------------------------------');
  console.log('通过 ' + pass + ' / 失败 ' + fails.length);
  if (fails.length) {
    console.log('失败项:');
    fails.forEach(f => console.log('  - ' + f));
  }
  process.exit(fails.length ? 1 : 0);
})();

function http() { return 'https://x'; }
