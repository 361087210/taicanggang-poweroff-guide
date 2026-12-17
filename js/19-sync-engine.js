/* ===========================================================
 * 模块: 19-sync-engine.js  —  统一同步引擎 (P0-b)
 * -----------------------------------------------------------
 * 目标(用户需求 2、3、12):
 *   五方(车型数据 / 媒体库 / COS / GitHub / 飞书) 的变动必须可追溯、
 *   可重试、可冲突隔离, 并且"组员只读"要在**函数层**硬拒, 不能只靠隐藏按钮。
 *
 * 本模块只做"同步语义层", 不做任何网络 I/O:
 *   - createOp / enqueue     生成并校验 OpRecord(唯一 opId + 幂等键)
 *   - drain(handlers)        按状态机推进, 调用外部传进来的 handler 执行真实动作
 *   - retry                  指数退避, 超上限转 failed, 不静默丢弃
 *   - conflict               版本冲突不进队列覆盖, 双份内容进冲突表等管理员裁决
 *   - guard                  组员越权(上传/云端删除/发布)在函数入口直接拒绝
 *
 * 设计约束:
 *   1) 不修改任何现有模块的写入路径, 属于新增层; 接入 05-sync/13-media 由后续步骤做。
 *   2) 纯 ES5 + 无外部依赖, 兼容老 Android WebView; 无 localStorage 时降级内存。
 *   3) 不记录任何凭据: OpRecord 只存业务字段, 由 _sanitize 剔除疑似密钥键。
 * =========================================================== */
(function (global) {
  'use strict';

  var VERSION = '1.0.0';
  var OP_KEY = 'tcg_sync_op_queue';
  var CF_KEY = 'tcg_sync_conflicts';
  var REV_KEY = 'tcg_sync_revisions';
  var MAX_QUEUE = 2000;
  var MAX_ATTEMPTS = 5;
  var BASE_BACKOFF_MS = 5000;

  var ENTITIES = { vehicle: 1, media: 1, catalog: 1 };
  var ACTIONS = {
    pull: 1,          // 云端 -> 本地(组员可用)
    local_delete: 1,  // 仅删本机缓存(组员可用)
    request: 1,       // 组员提交云端变更申请(管理员审批后执行)
    upload: 1,        // 本地 -> 云端新增
    overwrite: 1,     // 覆盖已有云端内容
    cloud_delete: 1,  // 删除云端对象
    publish: 1        // 发版/打 tag
  };
  var ADMIN_ONLY = { upload: 1, overwrite: 1, cloud_delete: 1, publish: 1 };
  var ACTION_TARGETS = {
    pull: ['local'], local_delete: ['local'], request: ['feishu', 'cos', 'github'],
    upload: ['feishu', 'cos', 'github'], overwrite: ['feishu', 'cos', 'github'],
    cloud_delete: ['feishu', 'cos', 'github'], publish: ['github']
  };
  var STATUS = {
    queued: 1, sending: 1, applied: 1, verified: 1,
    retry_wait: 1, failed: 1, conflict: 1
  };
  var SECRET_KEY_RE = /(secret|token|passw|credential|authoriz|api_?key|app_?key|private_?key|access_?key|_key$|^ak$|^sk$)/i;

  /* ---------------- 存储(可降级) ---------------- */
  var _mem = {};
  function _ls() {
    try { if (global.localStorage) { global.localStorage.getItem(OP_KEY); return global.localStorage; } } catch (e) {}
    return null;
  }
  function _get(key, dflt) {
    var ls = _ls();
    var raw = ls ? ls.getItem(key) : _mem[key];
    if (!raw) return dflt;
    try { return JSON.parse(raw); } catch (e) { return dflt; }
  }
  function _set(key, val) {
    var raw = JSON.stringify(val);
    var ls = _ls();
    if (ls) { try { ls.setItem(key, raw); return; } catch (e) {} }
    _mem[key] = raw;
  }

  function _now() { return new Date().toISOString(); }
  function _trim(v) { return String(v == null ? '' : v).replace(/^\s+|\s+$/g, ''); }

  /** 稳定序列化: key 排序, 保证同语义 payload 得到同 opId(幂等) */
  function _canon(v) {
    if (v == null) return 'null';
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (typeof v === 'string') return '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    if (Object.prototype.toString.call(v) === '[object Array]') {
      var arr = [];
      for (var i = 0; i < v.length; i++) arr.push(_canon(v[i]));
      return '[' + arr.join(',') + ']';
    }
    var keys = Object.keys(v).sort(), out = [];
    for (var j = 0; j < keys.length; j++) out.push(_canon(keys[j]) + ':' + _canon(v[keys[j]]));
    return '{' + out.join(',') + '}';
  }
  function _hash(s) {
    var h = 5381;
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36) + '-' + s.length.toString(36);
  }

  /** 剔除疑似凭据字段, 防止同步队列把密钥带进 localStorage/日志 */
  function _sanitize(obj, depth) {
    depth = depth || 0;
    if (depth > 6 || obj == null || typeof obj !== 'object') return obj;
    if (Object.prototype.toString.call(obj) === '[object Array]') {
      var a = [];
      for (var i = 0; i < obj.length; i++) a.push(_sanitize(obj[i], depth + 1));
      return a;
    }
    var o = {};
    Object.keys(obj).forEach(function (k) {
      if (SECRET_KEY_RE.test(k)) { o[k] = '[redacted]'; return; }
      o[k] = _sanitize(obj[k], depth + 1);
    });
    return o;
  }

  function _queue() { return _get(OP_KEY, []); }
  function _saveQueue(q) {
    // 超上限: 优先裁掉已终态(verified/failed)的最老记录, 保留未处理项
    if (q.length > MAX_QUEUE) {
      var keep = [], drop = q.length - MAX_QUEUE, i;
      for (i = 0; i < q.length; i++) {
        var t = q[i].status;
        if (drop > 0 && (t === 'verified' || t === 'failed')) { drop--; continue; }
        keep.push(q[i]);
      }
      q = keep.slice(-MAX_QUEUE);
    }
    _set(OP_KEY, q);
    return q;
  }
  function _conflicts() { return _get(CF_KEY, []); }

  /* ---------------- 权限门禁(服务层, 非 UI 层) ---------------- */
  /**
   * guard(role, action, targets) -> { ok, code, reason }
   *   admin  : 全部允许
   *   member : 仅 pull / local_delete / request, 且 targets 不得含 cos|feishu|github 写目标
   * 任何越权返回 ok:false, 调用方必须据此中断, 不得"先执行再提示"。
   */
  function guard(role, action, targets) {
    if (!ACTIONS[action]) return { ok: false, code: 'unknown_action', reason: '未知动作: ' + action };
    var tg = targets && targets.length ? targets.slice() : (ACTION_TARGETS[action] || []);
    if (role === 'admin') return { ok: true, code: 'ok', targets: tg };
    if (role !== 'member') return { ok: false, code: 'unknown_role', reason: '未知角色: ' + role };
    if (ADMIN_ONLY[action]) {
      return {
        ok: false, code: 'forbidden_member',
        reason: '组员无权限执行 ' + action + ', 请提交申请由管理员审批'
      };
    }
    // request 是"申请单": 组员可以声明希望改动的云端目标, 但不是直接写入,
    // 因此 targets 只做白名单校验, 不要求落本机。
    if (action === 'request') {
      var allowed = ['local', 'feishu', 'cos', 'github'];
      for (var j = 0; j < tg.length; j++) {
        if (allowed.indexOf(tg[j]) < 0) {
          return { ok: false, code: 'forbidden_scope', reason: '申请目标非法: ' + tg[j] };
        }
      }
      return { ok: true, code: 'ok', targets: tg };
    }
    // 其余组员动作只允许落本机
    for (var i = 0; i < tg.length; i++) {
      if (tg[i] !== 'local') {
        return {
          ok: false, code: 'forbidden_scope',
          reason: '组员操作只能作用于本机, 不允许写 ' + tg[i]
        };
      }
    }
    return { ok: true, code: 'ok', targets: tg };
  }

  /* ---------------- 版本与冲突 ---------------- */
  function revisions() { return _get(REV_KEY, {}); }
  function revisionOf(entity, entityId) {
    var r = revisions()[entity + ':' + entityId];
    return typeof r === 'number' ? r : 0;
  }
  function bumpRevision(entity, entityId) {
    var all = revisions();
    var k = entity + ':' + entityId;
    all[k] = (typeof all[k] === 'number' ? all[k] : 0) + 1;
    // 只保留最近 500 个键, 避免无限增长
    var keys = Object.keys(all);
    if (keys.length > 500) keys.slice(0, keys.length - 500).forEach(function (x) { delete all[x]; });
    _set(REV_KEY, all);
    return all[k];
  }

  /* ---------------- OpRecord ---------------- */
  /**
   * 字段(对齐用户要求"唯一ID/版本号/操作人/时间/变更内容/同步目标/执行结果/失败原因"):
   *   opId, entity, entityId, action, baseRevision, newRevision, payload,
   *   actor, role, at, targets, status, attempts, nextAt, result, error, verifiedAt
   */
  function createOp(input) {
    if (!input || typeof input !== 'object') return { ok: false, code: 'bad_input' };
    var entity = _trim(input.entity), entityId = _trim(input.entityId), action = _trim(input.action);
    if (!ENTITIES[entity]) return { ok: false, code: 'bad_entity', reason: '不支持的实体: ' + entity };
    if (!entityId) return { ok: false, code: 'bad_entity_id', reason: 'entityId 必填' };
    if (!ACTIONS[action]) return { ok: false, code: 'bad_action', reason: '不支持的动作: ' + action };
    var actor = _trim(input.actor);
    if (!actor) return { ok: false, code: 'bad_actor', reason: 'actor(操作人)必填' };

    var role = _trim(input.role) || 'member';
    // 角色必须显式合法: 未知角色直接拒绝, 绝不默认降级/提权
    if (role !== 'admin' && role !== 'member') {
      return { ok: false, code: 'unknown_role', reason: '未知角色: ' + role };
    }
    var targets = (input.targets && input.targets.length) ? input.targets.slice() : (ACTION_TARGETS[action] || []).slice();
    var g = guard(role, action, targets);
    if (!g.ok) return g;

    var payload = _sanitize(input.payload == null ? {} : input.payload);
    var baseRev = typeof input.baseRevision === 'number' ? input.baseRevision : revisionOf(entity, entityId);
    var idem = [entity, entityId, action, String(baseRev), _canon(payload), role].join('|');
    var opId = 'op-' + _hash(idem);

    var existing = _queue().filter(function (o) { return o.opId === opId; })[0];
    if (existing) {
      return { ok: true, opId: opId, deduped: true, op: existing, code: 'deduped' };
    }

    var op = {
      opId: opId, entity: entity, entityId: entityId, action: action,
      baseRevision: baseRev, newRevision: null, payload: payload,
      actor: actor, role: role, at: _now(), targets: g.targets,
      status: 'queued', attempts: 0, nextAt: null, result: null, error: '', verifiedAt: null
    };
    var q = _queue();
    q.push(op);
    _saveQueue(q);
    return { ok: true, opId: opId, deduped: false, op: op, code: 'queued' };
  }

  function list(filter) {
    var q = _queue();
    if (!filter) return q;
    return q.filter(function (o) {
      for (var k in filter) {
        if (Object.prototype.hasOwnProperty.call(filter, k) && o[k] !== filter[k]) return false;
      }
      return true;
    });
  }

  function get(opId) { return _queue().filter(function (o) { return o.opId === opId; })[0] || null; }

  function stats() {
    var q = _queue(), out = { total: q.length, byStatus: {}, pending: 0 };
    q.forEach(function (o) {
      out.byStatus[o.status] = (out.byStatus[o.status] || 0) + 1;
      if (o.status === 'queued' || o.status === 'sending' || o.status === 'retry_wait') out.pending++;
    });
    out.conflicts = _conflicts().filter(function (c) { return !c.resolution; }).length;
    return out;
  }

  function _update(opId, patch) {
    var q = _queue(), hit = null;
    for (var i = 0; i < q.length; i++) {
      if (q[i].opId === opId) { for (var k in patch) q[i][k] = patch[k]; hit = q[i]; break; }
    }
    if (hit) _saveQueue(q);
    return hit;
  }

  /* ---------------- 冲突表(双份保留) ---------------- */
  function markConflict(op, remotePayload, opts) {
    opts = opts || {};
    var list_ = _conflicts();
    var cf = {
      conflictId: 'cf-' + _hash(op.opId + '|' + _canon(remotePayload) + '|' + _now()),
      opId: op.opId, entity: op.entity, entityId: op.entityId, action: op.action,
      baseRevision: op.baseRevision, currentRevision: opts.currentRevision == null ? revisionOf(op.entity, op.entityId) : opts.currentRevision,
      local: _sanitize(op.payload), remote: _sanitize(remotePayload),
      actor: op.actor, at: _now(), resolution: null, resolvedBy: null, resolvedAt: null
    };
    // 同 opId 已有未裁决冲突则不重复插入
    var dup = list_.filter(function (c) { return c.opId === op.opId && !c.resolution; })[0];
    if (dup) return { ok: true, conflictId: dup.conflictId, deduped: true };
    list_.push(cf);
    _set(CF_KEY, list_);
    _update(op.opId, { status: 'conflict', error: 'revision_conflict' });
    return { ok: true, conflictId: cf.conflictId, deduped: false, conflict: cf };
  }

  function conflicts(unresolvedOnly) {
    var l = _conflicts();
    return unresolvedOnly ? l.filter(function (c) { return !c.resolution; }) : l;
  }

  /**
   * 裁决: 'keep_local' 本地覆盖云端(重新入队) / 'keep_remote' 放弃本地 / 'keep_both' 只留冲突记录
   * 无论哪种都不静默丢数据: keep_remote 也会把本地内容留在冲突记录里。
   */
  function resolveConflict(conflictId, resolution, actor) {
    var l = _conflicts(), hit = null;
    for (var i = 0; i < l.length; i++) {
      if (l[i].conflictId === conflictId) { hit = l[i]; break; }
    }
    if (!hit) return { ok: false, code: 'not_found' };
    if (['keep_local', 'keep_remote', 'keep_both'].indexOf(resolution) < 0) {
      return { ok: false, code: 'bad_resolution' };
    }
    if (!_trim(actor)) return { ok: false, code: 'bad_actor' };
    hit.resolution = resolution;
    hit.resolvedBy = actor;
    hit.resolvedAt = _now();
    _set(CF_KEY, l);

    var op = get(hit.opId);
    if (resolution === 'keep_local' && op) {
      _update(op.opId, { status: 'queued', attempts: 0, nextAt: null, error: '', baseRevision: revisionOf(op.entity, op.entityId) });
    } else if (op) {
      _update(op.opId, { status: 'failed', error: 'conflict_resolved_keep_' + resolution });
    }
    return { ok: true, conflictId: conflictId, resolution: resolution };
  }

  /* ---------------- 状态机推进 ---------------- */
  function _backoff(attempts) {
    return Math.min(BASE_BACKOFF_MS * Math.pow(2, Math.max(0, attempts - 1)), 30 * 60 * 1000);
  }

  /**
   * drain(handlers, opts)
   *   handlers: { upload: fn(op) -> {ok, result} | Promise, ... }
   *   逐条: queued -> sending -> handler -> applied -> verified
   *   失败: attempts++ -> retry_wait(nextAt) ; 超 MAX_ATTEMPTS -> failed
   *   版本冲突: baseRevision < 当前 revision -> conflict(不覆盖)
   */
  async function drain(handlers, opts) {
    opts = opts || {};
    if (_draining) return { ok: false, code: 'busy', reason: '已有 drain 在执行' };
    _draining = true;
    var counters = { processed: 0, applied: 0, verified: 0, retry: 0, failed: 0, conflict: 0, skipped: 0 };
    try {
      var now = Date.now();
      var q = _queue().filter(function (o) {
        if (o.status !== 'queued' && o.status !== 'retry_wait') return false;
        if (o.status === 'retry_wait' && o.nextAt && Date.parse(o.nextAt) > now && !opts.force) return false;
        return true;
      });
      for (var i = 0; i < q.length; i++) {
        var op = q[i];
        var fn = handlers && handlers[op.action];
        if (typeof fn !== 'function') { counters.skipped++; continue; }

        // 版本冲突检查: 目标已被别人推进过
        var cur = revisionOf(op.entity, op.entityId);
        if (typeof op.baseRevision === 'number' && op.baseRevision < cur) {
          markConflict(op, opts.remotePayloadOf ? opts.remotePayloadOf(op) : null, { currentRevision: cur });
          counters.conflict++;
          continue;
        }

        var sending = _update(op.opId, { status: 'sending', attempts: (op.attempts || 0) + 1 });
        counters.processed++;
        var res;
        try {
          res = await fn(sending || op);
        } catch (e) {
          res = { ok: false, error: (e && e.message) ? e.message : String(e) };
        }

        var attempts = (op.attempts || 0) + 1;
        if (res && res.ok) {
          var newRev = bumpRevision(op.entity, op.entityId);
          _update(op.opId, {
            status: 'verified', newRevision: newRev, result: _sanitize(res.result || null),
            error: '', verifiedAt: _now(), nextAt: null
          });
          counters.applied++; counters.verified++;
        } else if (res && res.conflict) {
          markConflict(op, res.remote || null);
          counters.conflict++;
        } else {
          var msg = (res && (res.error || res.reason)) ? String(res.error || res.reason) : '未知失败';
          if (attempts >= MAX_ATTEMPTS) {
            _update(op.opId, { status: 'failed', error: msg, attempts: attempts, nextAt: null, result: _sanitize((res && res.result) || null) });
            counters.failed++;
          } else {
            _update(op.opId, {
              status: 'retry_wait', error: msg, attempts: attempts,
              nextAt: new Date(Date.now() + _backoff(attempts)).toISOString()
            });
            counters.retry++;
          }
        }
      }
    } finally {
      _draining = false;
    }
    counters.ok = counters.failed === 0;
    counters.stats = stats();
    return counters;
  }
  var _draining = false;

  function clearTerminal() {
    var q = _queue().filter(function (o) { return o.status !== 'verified' && o.status !== 'failed'; });
    _set(OP_KEY, q);
    return q.length;
  }

  /* ---------------- 与现有模块的可选接线(默认关闭) ---------------- */
  /**
   * bridge: 把现有 MediaLibrary 的写入口接到同步引擎上。
   *   开关: localStorage tcg_sync_engine_enabled = '1' 才生效;
   *   关闭时 install 不做任何包装 —— 现有行为 100% 不变, 回滚只需关开关。
   * 不做源码侵入: 只包装引用, uninstall 可完整还原。
   */
  var FLAG_KEY = 'tcg_sync_engine_enabled';
  var _orig = {};

  function _currentRole() {
    try {
      var st = global.state;
      if (st && st.currentUser) return st.currentUser.role === 'admin' ? 'admin' : 'member';
    } catch (e) {}
    try {
      var raw = global.localStorage && global.localStorage.getItem('tcg_current_user');
      if (raw) {
        var u = JSON.parse(raw);
        if (u && u.role) return u.role === 'admin' ? 'admin' : 'member';
      }
    } catch (e2) {}
    // 读不到身份时按最小权限处理, 绝不默认提权
    return 'member';
  }
  function _currentActor() {
    try {
      var st = global.state;
      if (st && st.currentUser) return _trim(st.currentUser.name || st.currentUser.id || 'unknown');
    } catch (e) {}
    return 'unknown';
  }

  function isEnabled() {
    try { return global.localStorage ? global.localStorage.getItem(FLAG_KEY) === '1' : false; } catch (e) { return false; }
  }
  function setEnabled(on) {
    try { if (global.localStorage) global.localStorage.setItem(FLAG_KEY, on ? '1' : '0'); } catch (e) {}
    return isEnabled();
  }

  function _record(entity, entityId, action, payload) {
    try {
      return createOp({
        entity: entity, entityId: entityId, action: action,
        actor: _currentActor(), role: _currentRole(), payload: payload
      });
    } catch (e) { return { ok: false, code: 'record_failed' }; }
  }

  function install() {
    var ML = global.MediaLibrary;
    if (!ML) return { ok: false, code: 'no_media_library' };
    if (_orig.installed) return { ok: true, code: 'already' };

    // 1) 云端彻底删除: 组员硬拒, 管理员入队 cloud_delete
    if (typeof ML.hardDelete === 'function') {
      _orig.hardDelete = ML.hardDelete;
      ML.hardDelete = function (p) {
        if (!isEnabled()) return _orig.hardDelete.apply(ML, arguments);
        if (_currentRole() !== 'admin') {
          return { ok: false, code: 'forbidden_member', reason: '仅管理员可删除云端对象' };
        }
        _record('media', String(p || ''), 'cloud_delete', { path: String(p || '') });
        return _orig.hardDelete.apply(ML, arguments);
      };
    }
    // 2) 删除入队: 同样只允许管理员触发云端删除队列
    if (typeof ML.enqueueHardDelete === 'function') {
      _orig.enqueueHardDelete = ML.enqueueHardDelete;
      ML.enqueueHardDelete = function (p, kind, owners) {
        if (!isEnabled()) return _orig.enqueueHardDelete.apply(ML, arguments);
        if (_currentRole() !== 'admin') return false;
        _record('media', String(p || ''), 'cloud_delete', { path: String(p || ''), kind: kind });
        return _orig.enqueueHardDelete.apply(ML, arguments);
      };
    }
    // 3) 上传: 组员不得直传云端, 只能走申请
    ['uploadFlow', 'onUploadFiles'].forEach(function (name) {
      if (typeof ML[name] !== 'function') return;
      _orig[name] = ML[name];
      ML[name] = function () {
        if (!isEnabled()) return _orig[name].apply(ML, arguments);
        if (_currentRole() !== 'admin') {
          return { ok: false, code: 'forbidden_member', reason: '组员不能直接上传, 请提交申请' };
        }
        _record('media', 'batch:' + name + ':' + Date.now(), 'upload', { entry: name, count: (arguments[0] && arguments[0].length) || 1 });
        return _orig[name].apply(ML, arguments);
      };
    });

    _orig.installed = true;
    return { ok: true, code: 'installed' };
  }

  function uninstall() {
    var ML = global.MediaLibrary;
    if (!ML || !_orig.installed) return { ok: true, code: 'not_installed' };
    ['hardDelete', 'enqueueHardDelete', 'uploadFlow', 'onUploadFiles'].forEach(function (n) {
      if (_orig[n]) ML[n] = _orig[n];
    });
    _orig = {};
    return { ok: true, code: 'uninstalled' };
  }

  /* ---------------- 导出 ---------------- */
  global.SyncEngine = {
    VERSION: VERSION, MAX_ATTEMPTS: MAX_ATTEMPTS, MAX_QUEUE: MAX_QUEUE,
    ACTIONS: ACTIONS, ADMIN_ONLY: ADMIN_ONLY, STATUS: STATUS,
    guard: guard,
    createOp: createOp, enqueue: createOp,
    list: list, get: get, stats: stats,
    revisionOf: revisionOf, bumpRevision: bumpRevision,
    conflicts: conflicts, markConflict: markConflict, resolveConflict: resolveConflict,
    drain: drain, clearTerminal: clearTerminal,
    bridge: { install: install, uninstall: uninstall, isEnabled: isEnabled, setEnabled: setEnabled, FLAG_KEY: FLAG_KEY },
    _canon: _canon, _sanitize: _sanitize, _backoff: _backoff
  };

  // 自举: 仅当开关显式打开时才接线, 默认零行为变化
  try {
    if (isEnabled()) setTimeout(function () { try { install(); } catch (e) {} }, 0);
  } catch (e) {}
})(typeof window !== 'undefined' ? window : globalThis);
