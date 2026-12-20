#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * test_v103518_web_mirror_behavior.js — 网页镜像桥(09-web-sync.js)行为回归
 * ============================================================
 * 收口 CONCERNS.md「验收仍部分依赖源码文本断言 / JSDOM 段 09-web-sync.js
 * 仅 19.34% 属真实缺口」：把原本只做正则文本断言的网页镜像通道，改为
 * **真实执行** IIFE + mock fetch 的行为断言。
 *
 * 覆盖矩阵:
 *  B1 探测式激活: meta.json 无 syncedAt / 404 / 有 syncedAt 三态
 *  B2 下行原语覆盖: downloadJsonFromDataFeishu / downloadJsonFromFolder 路由
 *  B3 pullApprovedStatusFromFeishu: 空表 / 未命中 / id 命中状态传播 /
 *     rejected 转移 / linkKey 换设备重建 / 墓碑拦截 / 无密码 / 改密采纳 / fullMerge / 异常
 *  B4 checkMemberAccountAlive: 非组员 / 忙锁 / 空镜像 / active / 停用 / 删除 / 异常
 *  B5 上行封堵: doSyncUpload / changePassword / doForgotPassword / pushApprovedUsersToFeishu
 *  B6 FeedbackBase 镜像桥: 读 items / 写入拒绝
 *  B7 webAutoSync + webApplyMirror: 无更新 / 新数据对齐 / 0车拒镜像 / 60秒节流 / 未登录
 *  B8 doRegister: 校验链 / 限流 / 通道未配置 / 成功投递 / 投递失败
 *
 * 运行: node tests/test_v103518_web_mirror_behavior.js
 * 说明: 装载 filename 使用仓库绝对路径(与 e2e_harness 的 sourceURL 同一字符串),
 *       保证 c8 把本测试与 JSDOM 装载归因到同一脚本条目, 不产生覆盖率污染。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const WEB_SYNC_ABS = path.join(ROOT, 'js/09-web-sync.js');
const WEB_SYNC_SRC = fs.readFileSync(WEB_SYNC_ABS, 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra){
  if(cond){ pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (extra?' → '+extra:'')); }
}
function section(t){ console.log('\n========== ' + t + ' =========='); }

/* ---------- 基础桩 ---------- */
function createLocalStorage(seed){
  const map = new Map(Object.entries(seed || {}));
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: k => map.delete(k),
    clear: () => map.clear(),
    _dump: () => Object.fromEntries(map),
  };
}

function jsonResp(data, status){
  const st = status === undefined ? 200 : status;
  return {
    ok: st >= 200 && st < 300,
    status: st,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

/** 同源镜像 fetch 桩: 按 web-data/<name> 路由, 未登记文件视为 404 */
function mirrorFetch(files, log){
  return async function(url, init){
    const u = String(url);
    if(log) log.push({ url: u, method: (init && init.method) || 'GET' });
    const method = ((init && init.method) || 'GET').toUpperCase();
    /* 收集箱投递(GitHub Contents PUT): 一律成功, 具体失败路径由专用桩覆盖 */
    if(method === 'PUT') return jsonResp({ content: { path: 'mock' } }, 201);
    const pathname = u.split('?')[0];
    const name = pathname.replace(/^.*web-data\//, '');
    if(Object.prototype.hasOwnProperty.call(files, name)){
      const v = files[name];
      if(v instanceof Error) throw v;
      return jsonResp(v);
    }
    return jsonResp({ error: 'not found' }, 404);
  };
}

const silentConsole = {
  log(){}, info(){}, warn(){}, error(){}, debug(){},
};

/**
 * 构造可执行 09-web-sync.js 的沙箱
 * @param {Object} opts {files, fetch, users, vehicles, currentUser, linkKey, tombstoned,
 *                       buildSecrets, regLock, els, localStorage}
 */
function createSandbox(opts){
  opts = opts || {};
  const stubs = {
    toasts: [], logs: [], addUser: [], replaced: [], forceLogout: [], rejection: [],
    screens: [], dots: [], cleared: [], persistCount: 0, renderCount: 0, saveUsers: 0,
    navReset: 0, fetchLog: [], timeouts: [], intervals: 0,
  };
  const localStorage = opts.localStorage || createLocalStorage(opts.regLock ? { tcg_reg_lock: opts.regLock } : null);
  const els = opts.els || {};
  const sandbox = {
    console: silentConsole,
    localStorage,
    fetch: opts.fetch === null ? undefined : (opts.fetch || mirrorFetch(opts.files || {}, stubs.fetchLog)),
    document: {
      documentElement: { classList: { add(){ stubs.webEnv = true; } } },
      getElementById: id => (els[id] || null),
      addEventListener(){},
      hidden: false,
    },
    location: { protocol: opts.protocol || 'https:' },
    btoa: s => Buffer.from(String(s), 'binary').toString('base64'),
    atob: s => Buffer.from(String(s), 'base64').toString('binary'),
    Date, JSON, Math, Promise, Set, Map, Object, Array, String, Number, Boolean,
    Error, RegExp, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    escape: global.escape,
    setTimeout: (cb, ms) => { stubs.timeouts.push({ cb, ms }); return stubs.timeouts.length; },
    clearTimeout(){},
    setInterval: () => { stubs.intervals++; return stubs.intervals; },
    clearInterval(){},
    TCG_CONFIG: { WEB_MIRROR_BASE: 'web-data/' },
    __BUILD_SECRETS__: opts.buildSecrets || {},
    APP_VERSION: '10.35.18',
    state: { currentUser: opts.currentUser === undefined ? { id: 1, role: 'leader' } : opts.currentUser },
    USERS: opts.users || [],
    VEHICLES: opts.vehicles || [],
    showToast: m => stubs.toasts.push(String(m)),
    addSyncLog: (m, c) => stubs.logs.push({ m, c }),
    getPinyin: s => 'py:' + s,
    persistVehicles: () => { stubs.persistCount++; },
    renderVehicleList: () => { stubs.renderCount++; },
    renderBrandTags(){},
    _setSyncNewDot: v => stubs.dots.push(v),
    saveUsers: () => { stubs.saveUsers++; },
    genSalt: () => 'SALT',
    hashPassword: async (p) => 'H(' + p + ')',
    deriveLinkKey: async (phone, p) => (opts.linkKey !== undefined ? opts.linkKey : 'LK:' + phone + ':' + p),
    isPhoneTombstoned: phone => !!(opts.tombstoned && opts.tombstoned.indexOf(String(phone)) > -1),
    clearTombstone: phone => { stubs.cleared.push(phone); },
    pushRegistrationRejectionNotice: u => { stubs.rejection.push(u); },
    forceLogoutAsDeleted: async r => { stubs.forceLogout.push(String(r)); },
    showScreen: s => { stubs.screens.push(s); },
    navReset: () => { stubs.navReset++; },
    fetchSignalSafe: opts.fetchSignalSafe,
  };
  sandbox.State = {
    addUser: u => { stubs.addUser.push(u); sandbox.USERS.push(u); },
    replaceVehicles: v => { stubs.replaced.push(v); sandbox.VEHICLES = v; },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  if(opts.cordova) sandbox.cordova = opts.cordova;
  if(typeof opts.beforeLoad === 'function') opts.beforeLoad(sandbox);
  const ctx = vm.createContext(sandbox);
  vm.runInContext(WEB_SYNC_SRC, ctx, { filename: WEB_SYNC_ABS });
  return { ctx, sandbox, stubs, localStorage, els };
}

const flush = () => new Promise(r => setImmediate(r));
async function boot(opts){
  const box = createSandbox(opts);
  await flush(); await flush();
  return box;
}

(async function main(){

/* ============================================================
 * B1 探测式激活三态
 * ============================================================ */
section('B1 探测式激活(meta.json 三态)');
{
  // 无 syncedAt: 保持原生行为
  const box = await boot({ files: { 'meta.json': {} }, currentUser: null, users: [] });
  check('B1a meta.json 无 syncedAt → feishuCfgReady 未被覆盖',
    typeof box.sandbox.feishuCfgReady === 'undefined');
  check('B1b 未激活时不下行覆盖 doSyncUpload', typeof box.sandbox.doSyncUpload === 'undefined');
}
{
  // 404: fetch 返回 404 → _fetchMirror 抛错被 catch, 静默保持原生
  const box = await boot({ files: {}, currentUser: null, users: [] });
  check('B1c meta.json 404 → 静默不激活', typeof box.sandbox.feishuCfgReady === 'undefined');
  check('B1d 未激活时无 webAutoSync 暴露', typeof box.sandbox.webAutoSync === 'undefined');
}
{
  // 无 fetch 环境(老浏览器 / 受限沙箱)
  const box = createSandbox({ files: {}, currentUser: null, fetch: undefined });
  await flush();
  check('B1e 无 fetch → 直接返回不激活', typeof box.sandbox.feishuCfgReady === 'undefined');
}
{
  // cordova 环境: 直接退出, 绝不覆盖原生链路
  const box = await boot({
    files: { 'meta.json': { syncedAt: '2026-01-01T00:00:00Z' } },
    currentUser: null, cordova: { platformId: 'android' },
  });
  check('B1f Cordova 环境 → 不安装覆盖', typeof box.sandbox.feishuCfgReady === 'undefined');
  check('B1f2 Cordova 环境 → 不注册轮询', box.stubs.intervals === 0, String(box.stubs.intervals));
}
{
  // file:// 预览(无 HTTP 服务, fetch 镜像无意义)
  const box = await boot({
    files: { 'meta.json': { syncedAt: 'x' } },
    currentUser: null, protocol: 'file:',
  });
  check('B1g file:// 预览 → 不安装覆盖', typeof box.sandbox.feishuCfgReady === 'undefined');
  check('B1g2 file:// 预览 → 不注册轮询', box.stubs.intervals === 0, String(box.stubs.intervals));
}

/* ============================================================
 * B2 下行原语覆盖
 * ============================================================ */
section('B2 下行原语覆盖(同源镜像路由)');
const mirrorFiles = {
  'meta.json': { syncedAt: '2026-12-01T00:00:00Z', version: 'v9' },
  'vehicle_sync_data.json': { version: 'v9', timestamp: '2026-12-01T00:00:00Z', vehicles: [{ id: '1', display: 'A' }] },
  'data_update_notice.json': { version: 'v9', timestamp: '2026-12-01T00:00:00Z' },
  'approved_users.web.json': { users: [] },
  'feedback_data.json': { items: [{ id: 'f1' }] },
};
{
  const box = await boot({ files: mirrorFiles, currentUser: null, users: [] });
  const s = box.sandbox;
  check('B2a 激活后 feishuCfgReady() === true', s.feishuCfgReady() === true);
  check('B2b getFeishuToken 返回 web-mirror', (await s.getFeishuToken()) === 'web-mirror');
  check('B2c 激活后 documentElement 打 web-env 标记', box.stubs.webEnv === true);
  const v = await s.downloadJsonFromDataFeishu('t', 'vehicle_sync_data.json');
  check('B2d downloadJsonFromDataFeishu → 镜像车型数据', v && v.version === 'v9');
  const n = await s.downloadJsonFromDataFeishu('t', 'data_update_notice.json');
  check('B2e downloadJsonFromDataFeishu → 更新通知', n && n.timestamp === '2026-12-01T00:00:00Z');
  check('B2f downloadJsonFromDataFeishu(approved_users.json) → null(镜像无明文账号表)',
    (await s.downloadJsonFromDataFeishu('t', 'approved_users.json')) === null);
  check('B2g downloadJsonFromDataFeishu(未知文件) → null',
    (await s.downloadJsonFromDataFeishu('t', 'other.json')) === null);
  const f = await s.downloadJsonFromFolder('t', 'folder', 'vehicle_sync_data.json');
  check('B2h downloadJsonFromFolder → 统一并入镜像', f && f.version === 'v9');
  check('B2i downloadJsonFromFolder(其它文件) → null',
    (await s.downloadJsonFromFolder('t', 'folder', 'x.json')) === null);
  check('B2j fetch 使用 no-store 与时间戳防缓存',
    box.stubs.fetchLog.some(x => /\?t=\d+$/.test(x.url)), JSON.stringify(box.stubs.fetchLog[0]));
  // fetchSignalSafe 垫片存在时走垫片分支
  const box2 = await boot({
    files: mirrorFiles, currentUser: null, users: [],
    fetchSignalSafe: async (url) => (String(url).indexOf('meta.json') > -1
      ? jsonResp({ syncedAt: '2026-12-01T00:00:00Z' })
      : jsonResp({ version: 'via-pad' })),
  });
  const viaPad = await box2.sandbox.downloadJsonFromDataFeishu('t', 'vehicle_sync_data.json');
  check('B2k 存在 fetchSignalSafe 时走垫片', viaPad && viaPad.version === 'via-pad');
}

/* ============================================================
 * B3 pullApprovedStatusFromFeishu
 * ============================================================ */
section('B3 登录云端账号核对(linkKey 匹配)');
{
  // 空账号表
  const box = await boot({ files: Object.assign({}, mirrorFiles, { 'approved_users.web.json': { users: [] } }), users: [], currentUser: null });
  check('B3a 镜像账号表为空 → false', (await box.sandbox.pullApprovedStatusFromFeishu({ id: 1 }, false)) === false);

  // 无 userParam 且非 fullMerge → 提前返回
  check('B3b 无入参且非 fullMerge → false', (await box.sandbox.pullApprovedStatusFromFeishu(null, false)) === false);

  // fullMerge 但未命中 → false
  check('B3c fullMerge 未命中 → false', (await box.sandbox.pullApprovedStatusFromFeishu({ id: '404' }, true)) === false);

  // 未命中且无任何可区分信号(隐私: 不泄露账号存在性)
  const miss = await box.sandbox.pullApprovedStatusFromFeishu({ id: '404', phone: '13800000000' }, false);
  check('B3d 未命中连接键 → false(不区分未注册/未升级)', miss === false);
}
{
  // id 命中: 状态归一 approved→active, role 强制 user, 姓名/linkKey 传播
  const localUser = { id: '1', name: '旧名', phone: '13800000000', password: 'H(old)', role: 'admin', status: 'pending' };
  const box = await boot({
    files: Object.assign({}, mirrorFiles, {
      'approved_users.web.json': { users: [{ id: '1', name: '新名', status: 'approved', linkKey: 'LK1' }] },
    }),
    users: [localUser], currentUser: { id: '1', role: 'admin' },
  });
  const ok = await box.sandbox.pullApprovedStatusFromFeishu({ id: '1' }, false);
  check('B3e id 命中 → status 归一为 active', localUser.status === 'active', localUser.status);
  check('B3f 网页端 role 强制为 user', localUser.role === 'user', localUser.role);
  check('B3g 云端姓名传播到本地', localUser.name === '新名', localUser.name);
  check('B3h linkKey 传播到本地', localUser.linkKey === 'LK1', localUser.linkKey);
  check('B3i 变更后落库 saveUsers', box.stubs.saveUsers === 1, String(box.stubs.saveUsers));
  check('B3j active 命中 → 返回 true', ok === true);
  check('B3k 已 active 且无变更时不重复落库', box.stubs.saveUsers === 1);
}
{
  // rejected 转移: 复用推送拒绝通知, 返回 false
  const localUser = { id: '2', name: '甲', phone: '13800000001', role: 'user', status: 'active' };
  const box = await boot({
    files: Object.assign({}, mirrorFiles, {
      'approved_users.web.json': { users: [{ id: '2', name: '甲', status: 'rejected' }] },
    }),
    users: [localUser], currentUser: { id: '2', role: 'user' },
  });
  const ok = await box.sandbox.pullApprovedStatusFromFeishu({ id: '2' }, false);
  check('B3l rejected 状态传播到本地', localUser.status === 'rejected', localUser.status);
  check('B3m rejected → 触发推送拒绝通知', box.stubs.rejection.length === 1, String(box.stubs.rejection.length));
  check('B3n rejected → 返回 false', ok === false);
}
{
  // linkKey 换设备重建: 本地无账号, 用手机号+明文密码派生 linkKey 命中
  const box = await boot({
    files: Object.assign({}, mirrorFiles, {
      'approved_users.web.json': { users: [{ id: '9', name: '张三', linkKey: 'LK-FIXED', status: 'normal' }] },
    }),
    users: [], currentUser: null, linkKey: 'LK-FIXED',
  });
  const ok = await box.sandbox.pullApprovedStatusFromFeishu({ phone: '13800000002', password: 'abc123' }, false);
  const created = box.stubs.addUser[0];
  check('B3o linkKey 命中 → 重建本地账号', !!created);
  check('B3p 重建账号 id 取镜像 id', created && String(created.id) === '9', created && String(created.id));
  check('B3q 重建账号 role 恒为 user(网页端只读)', created && created.role === 'user');
  check('B3r 重建账号本地密码为新盐重哈希', created && created.password === 'H(abc123)', created && created.password);
  check('B3s 重建后 status 归一 active', created && created.status === 'active', created && created.status);
  check('B3t 重建后返回 true(已 active)', ok === true);
}
{
  // 墓碑拦截: 本人已注销 → 拒绝从镜像复活
  const box = await boot({
    files: Object.assign({}, mirrorFiles, {
      'approved_users.web.json': { users: [{ id: '9', name: '张三', linkKey: 'LK-FIXED', status: 'active' }] },
    }),
    users: [], currentUser: null, linkKey: 'LK-FIXED', tombstoned: ['13800000002'],
  });
  const ok = await box.sandbox.pullApprovedStatusFromFeishu({ phone: '13800000002', password: 'abc123' }, false);
  check('B3u 墓碑号码 → 拒绝复活(不建本地账号)', box.stubs.addUser.length === 0 && ok === false);
}
{
  // 无明文密码 → 无法重建本地账号
  const box = await boot({
    files: Object.assign({}, mirrorFiles, {
      'approved_users.web.json': { users: [{ id: '9', name: '张三', linkKey: 'LK-FIXED', status: 'active' }] },
    }),
    users: [], currentUser: null, linkKey: 'LK-FIXED',
  });
  const ok = await box.sandbox.pullApprovedStatusFromFeishu({ phone: '13800000002' }, false);
  check('B3v 无明文密码 → 不重建账号且返回 false', box.stubs.addUser.length === 0 && ok === false);
}
{
  // 改密采纳: id 不匹配但 linkKey 命中 → 用明文重哈希本地密码
  const localUser = { id: '9', name: '张三', phone: '13800000002', password: 'H(old)', role: 'user', status: 'active', linkKey: 'LK-FIXED' };
  const box = await boot({
    files: Object.assign({}, mirrorFiles, {
      'approved_users.web.json': { users: [{ id: '9', name: '张三', linkKey: 'LK-FIXED', status: 'active' }] },
    }),
    users: [localUser], currentUser: { id: '999', role: 'user' }, linkKey: 'LK-FIXED',
  });
  await box.sandbox.pullApprovedStatusFromFeishu({ id: '999', phone: '13800000002', password: 'newpass1' }, false);
  check('B3w linkKey 命中即密码验真 → 采纳安卓改密后的新密码', localUser.password === 'H(newpass1)', localUser.password);
  check('B3x 采纳新密码后 pw_ts 归零(强制重新派生)', localUser.pw_ts === 0, String(localUser.pw_ts));
}
{
  // fullMerge=true 命中 → 返回 true(由 doLogin 重新查找)
  const localUser = { id: '1', name: '甲', phone: '13800000000', password: 'H(x)', role: 'user', status: 'active' };
  const box = await boot({
    files: Object.assign({}, mirrorFiles, {
      'approved_users.web.json': { users: [{ id: '1', name: '甲', status: 'active' }] },
    }),
    users: [localUser], currentUser: { id: '1', role: 'user' },
  });
  check('B3y fullMerge=true 命中 → true', (await box.sandbox.pullApprovedStatusFromFeishu({ id: '1' }, true)) === true);
}
{
  // 异常: 镜像拉取失败 → 静默降级 false
  const box = await boot({
    files: { 'meta.json': { syncedAt: 'x' }, 'approved_users.web.json': new Error('network down') },
    users: [], currentUser: { id: '1' },
  });
  check('B3z 拉取异常 → false(不中断登录)', (await box.sandbox.pullApprovedStatusFromFeishu({ id: '1' }, false)) === false);
}

/* ============================================================
 * B4 checkMemberAccountAlive
 * ============================================================ */
section('B4 组员账号存活守卫');
{
  const alive = { users: [{ id: '7', status: 'active' }] };
  const base = Object.assign({}, mirrorFiles, { 'approved_users.web.json': alive });
  const b1 = await boot({ files: base, users: [], currentUser: { id: '7', role: 'leader' } });
  check('B4a 非组员角色 → 直接放行 true', (await b1.sandbox.checkMemberAccountAlive()) === true);

  const b2 = await boot({ files: base, users: [], currentUser: { id: '7', role: 'user' } });
  b2.sandbox.__webGuardBusy = true;
  check('B4b 忙锁 → 跳过本轮 true', (await b2.sandbox.checkMemberAccountAlive()) === true);

  const b3 = await boot({
    files: Object.assign({}, mirrorFiles, { 'approved_users.web.json': { users: [] } }),
    users: [], currentUser: { id: '7', role: 'user' },
  });
  check('B4c 镜像空 → 不误踢 true', (await b3.sandbox.checkMemberAccountAlive()) === true);

  const b4 = await boot({ files: base, users: [], currentUser: { id: '7', role: 'user' } });
  check('B4d id 命中 active → true', (await b4.sandbox.checkMemberAccountAlive()) === true);
  check('B4e 正常核查后释放忙锁', b4.sandbox.__webGuardBusy === false);

  const b5 = await boot({
    files: Object.assign({}, mirrorFiles, { 'approved_users.web.json': { users: [{ id: '7', status: 'suspended' }] } }),
    users: [], currentUser: { id: '7', role: 'user' },
  });
  check('B4f 命中非 active → false', (await b5.sandbox.checkMemberAccountAlive()) === false);
  check('B4g 停用文案区分「停用」', b5.stubs.forceLogout[0] === '您的账号已被组长停用', b5.stubs.forceLogout[0]);

  const b6 = await boot({
    files: Object.assign({}, mirrorFiles, { 'approved_users.web.json': { users: [{ id: '8', status: 'active' }] } }),
    users: [], currentUser: { id: '7', role: 'user' },
  });
  check('B4h id 未命中 → false', (await b6.sandbox.checkMemberAccountAlive()) === false);
  check('B4i 未命中文案区分「删除」', b6.stubs.forceLogout[0] === '您的账号已被组长删除', b6.stubs.forceLogout[0]);

  const b7 = await boot({
    files: { 'meta.json': { syncedAt: 'x' }, 'approved_users.web.json': new Error('boom') },
    users: [], currentUser: { id: '7', role: 'user' },
  });
  check('B4j 网络异常 → 跳过本轮 true', (await b7.sandbox.checkMemberAccountAlive()) === true);
  check('B4k 异常也释放忙锁', b7.sandbox.__webGuardBusy === false);
}

/* ============================================================
 * B5 上行封堵
 * ============================================================ */
section('B5 上行链路封堵(网页只读)');
{
  const box = await boot({ files: mirrorFiles, users: [], currentUser: { id: '1', role: 'user' } });
  const s = box.sandbox;
  await s.doSyncUpload();
  check('B5a doSyncUpload → 提示只读镜像', box.stubs.toasts.some(t => t.indexOf('只读数据镜像') > -1), JSON.stringify(box.stubs.toasts));
  check('B5b doSyncUpload → 写入同步日志(红色)', box.stubs.logs.some(l => l.c === 'red'));
  await s.changePassword();
  check('B5c changePassword → 引导去安卓端', box.stubs.toasts.some(t => t.indexOf('不支持修改密码') > -1));
  await s.doForgotPassword();
  check('B5d doForgotPassword → 引导去安卓端', box.stubs.toasts.some(t => t.indexOf('不支持重置密码') > -1));
  await s.pushApprovedUsersToFeishu();
  check('B5e pushApprovedUsersToFeishu → 提示去安卓端操作', box.stubs.toasts.some(t => t.indexOf('云端') > -1 && t.indexOf('安卓端') > -1));
  check('B5f pullPendingFromFeishu → 恒 false(不拉待审)', (await s.pullPendingFromFeishu()) === false);
  await s.syncPendingToFeishu();
  check('B5g syncPendingToFeishu → 静默封堵(不报错)', true);
}

/* ============================================================
 * B6 FeedbackBase 镜像桥
 * ============================================================ */
section('B6 反馈镜像桥');
{
  const box = await boot({ files: mirrorFiles, users: [], currentUser: { id: '1', role: 'user' } });
  const fb = box.sandbox.FeedbackBase;
  check('B6a isAvailable → true(读能力可用)', fb.isAvailable() === true);
  const items = await fb.listFeedbackRecords();
  check('B6b listFeedbackRecords → 读镜像 items', Array.isArray(items) && items[0].id === 'f1');
  let addErr = null;
  try { await fb.addFeedbackRecord(); } catch(e){ addErr = e; }
  check('B6c addFeedbackRecord → 明确拒绝', !!addErr && /不支持反馈写入/.test(addErr.message));
  let updErr = null;
  try { await fb.updateFeedbackStatus(); } catch(e){ updErr = e; }
  check('B6d updateFeedbackStatus → 明确拒绝', !!updErr && /不支持状态审核/.test(updErr.message));
  let upErr = null;
  try { await fb.uploadScreenshot(); } catch(e){ upErr = e; }
  check('B6e uploadScreenshot → 明确拒绝', !!upErr && /不支持截图上传/.test(upErr.message));
  check('B6f 全局镜像标志 __TCG_WEB_MIRROR__=true', box.sandbox.__TCG_WEB_MIRROR__ === true);
}

/* ============================================================
 * B7 webAutoSync / webApplyMirror
 * ============================================================ */
section('B7 即时同步引擎(60秒轮询对齐)');
{
  // 未登录: 直接返回
  const b0 = await boot({ files: mirrorFiles, users: [], currentUser: null, vehicles: [{ id: '1' }] });
  await b0.sandbox.webAutoSync(true);
  check('B7a 未登录 → 不做任何镜像对齐', b0.stubs.replaced.length === 0);
}
{
  // 通知时间戳不新: 仅刷新版本文案
  const els = { 'sync-cloud-ver': { textContent: '' }, 'sync-status-text': { className: '', innerHTML: '' } };
  const files = Object.assign({}, mirrorFiles, {
    'data_update_notice.json': { version: 'v9', timestamp: '2026-01-01T00:00:00Z' },
  });
  const b1 = await boot({
    files, users: [], currentUser: { id: '1', role: 'user' }, vehicles: [{ id: '1' }],
    els, localStorage: createLocalStorage({ feishu_sync_data: JSON.stringify({ timestamp: '2026-06-01T00:00:00Z', version: 'v8' }) }),
  });
  await b1.sandbox.webAutoSync(true);
  check('B7b 通知不新 → 不对齐数据', b1.stubs.replaced.length === 0);
  check('B7c 通知不新 → 清掉新数据红点', b1.stubs.dots.indexOf(false) > -1);
  check('B7d 通知不新 → 同步版本文案更新', els['sync-cloud-ver'].textContent.indexOf('v9') > -1, els['sync-cloud-ver'].textContent);
}
{
  // 新数据: 正向覆盖 + 反向删除
  const els = { 'sync-cloud-ver': { textContent: '' }, 'sync-status-text': { className: '', innerHTML: '' } };
  const files = Object.assign({}, mirrorFiles, {
    'data_update_notice.json': { version: 'v9', timestamp: '2026-06-02T00:00:00Z' },
    'vehicle_sync_data.json': {
      version: 'v9', timestamp: '2026-06-02T00:00:00Z', vehicleCount: 2,
      vehicles: [{ id: '1', display: 'A2' }, { id: '3', display: 'C' }],
    },
  });
  const b2 = await boot({
    files, users: [], currentUser: { id: '1', role: 'user' },
    vehicles: [{ id: '1', display: 'A' }, { id: '2', display: 'B' }],
    els, localStorage: createLocalStorage({ feishu_sync_data: JSON.stringify({ timestamp: '2026-01-01T00:00:00Z' }) }),
  });
  await b2.sandbox.webAutoSync(true);
  const next = b2.stubs.replaced[0];
  check('B7e 新数据 → 触发镜像对齐', !!next);
  check('B7f 对齐后车辆=云端 2 台(增 1/删 1)', next && next.length === 2, next && String(next.length));
  check('B7g 对齐后 pinyin 重新计算', next && next[1].pinyin === 'py:C', next && next[1].pinyin);
  check('B7h 对齐后立即持久化', b2.stubs.persistCount === 1, String(b2.stubs.persistCount));
  check('B7i 对齐后重渲染列表', b2.stubs.renderCount === 1, String(b2.stubs.renderCount));
  check('B7j 自动同步 toast 带版本与条数',
    b2.stubs.toasts.some(t => t.indexOf('已自动同步最新数据') > -1 && t.indexOf('v9') > -1), JSON.stringify(b2.stubs.toasts));
  check('B7k 写入同步日志(绿色)', b2.stubs.logs.some(l => l.c === 'green'));
  const saved = JSON.parse(b2.localStorage.getItem('feishu_sync_data'));
  check('B7l 同步水位写入 localStorage', saved.version === 'v9' && saved.timestamp === '2026-06-02T00:00:00Z', JSON.stringify(saved));
  check('B7m 同步完成后状态文案置「已同步」', els['sync-status-text'].innerHTML.indexOf('已同步') > -1);
  check('B7n 同步完成后云端版本文案更新', els['sync-cloud-ver'].textContent.indexOf('网页镜像 v9') > -1, els['sync-cloud-ver'].textContent);
}
{
  // 云端 0 车但本地有数据: 拒绝镜像(异常保护)
  const files = Object.assign({}, mirrorFiles, {
    'data_update_notice.json': { version: 'v10', timestamp: '2026-07-01T00:00:00Z' },
    'vehicle_sync_data.json': { version: 'v10', timestamp: '2026-07-01T00:00:00Z', vehicles: [] },
  });
  const b3 = await boot({
    files, users: [], currentUser: { id: '1', role: 'user' }, vehicles: [{ id: '1' }, { id: '2' }],
    localStorage: createLocalStorage({ feishu_sync_data: JSON.stringify({ timestamp: '2026-01-01T00:00:00Z' }) }),
  });
  await b3.sandbox.webAutoSync(true);
  check('B7o 云端 0 车 → 拒绝镜像覆盖本地数据', b3.stubs.replaced.length === 0);
}
{
  // 时间戳与 ID 集合都未变: 无更新早退
  const files = Object.assign({}, mirrorFiles, {
    'data_update_notice.json': { version: 'v9', timestamp: '2026-09-01T00:00:00Z' },
    'vehicle_sync_data.json': { version: 'v9', timestamp: '2026-09-01T00:00:00Z', vehicles: [{ id: '1', display: 'A' }] },
  });
  const b4 = await boot({
    files, users: [], currentUser: { id: '1', role: 'user' }, vehicles: [{ id: '1', display: 'A' }],
    localStorage: createLocalStorage({ feishu_sync_data: JSON.stringify({ timestamp: '2026-09-01T00:00:00Z', version: 'v9' }) }),
  });
  await b4.sandbox.webAutoSync(true);
  check('B7p 水位与 ID 集合均未变 → 无操作', b4.stubs.replaced.length === 0 && b4.stubs.persistCount === 0);
}
{
  // 60 秒节流: force=false 第二轮直接跳过
  const b5 = await boot({ files: mirrorFiles, users: [], currentUser: { id: '1', role: 'user' }, vehicles: [{ id: '1' }] });
  await b5.sandbox.webAutoSync(false);
  const callsAfterFirst = b5.stubs.fetchLog.length;
  await b5.sandbox.webAutoSync(false);
  check('B7q 60 秒内重复触发被节流', b5.stubs.fetchLog.length === callsAfterFirst,
    callsAfterFirst + ' → ' + b5.stubs.fetchLog.length);
  await b5.sandbox.webAutoSync(true);
  check('B7r force=true 可绕过节流', b5.stubs.fetchLog.length > callsAfterFirst);
}
{
  // 通知/镜像拉取异常: 静默, 下轮重试
  const b6 = await boot({
    files: { 'meta.json': { syncedAt: 'x' }, 'data_update_notice.json': new Error('offline') },
    users: [], currentUser: { id: '1', role: 'user' }, vehicles: [{ id: '1' }],
  });
  await b6.sandbox.webAutoSync(true);
  check('B7s 通知拉取异常 → 静默不抛错', b6.stubs.replaced.length === 0);
  const callsBefore = b6.stubs.fetchLog.length;
  await b6.sandbox.webAutoSync(true);
  check('B7t 异常后释放自动同步忙锁(下轮仍可重试)', b6.stubs.fetchLog.length > callsBefore,
    callsBefore + ' → ' + b6.stubs.fetchLog.length);
}

/* ============================================================
 * B8 doRegister 校验链与投递
 * ============================================================ */
section('B8 网页端注册(投递收集箱)');
function regEls(vals){
  const mk = v => ({ value: v });
  return {
    'reg-name': mk(vals.name === undefined ? '张三' : vals.name),
    'reg-phone': mk(vals.phone === undefined ? '13800000003' : vals.phone),
    'reg-pass': mk(vals.pass === undefined ? 'abc123' : vals.pass),
    'reg-pass2': mk(vals.pass2 === undefined ? 'abc123' : vals.pass2),
    'screen-register': { id: 'screen-register' },
  };
}
{
  // 无写库令牌: 明确引导, 不产生"假成功"
  const box = await boot({ files: mirrorFiles, users: [], currentUser: null, els: regEls({}) });
  await box.sandbox.doRegister();
  check('B8a 令牌未注入 → 引导去手机 App 端',
    box.stubs.toasts.some(t => t.indexOf('网页登记通道未配置') > -1), JSON.stringify(box.stubs.toasts));
}
{
  const box = await boot({ files: mirrorFiles, users: [], currentUser: null, els: regEls({ name: '' }), buildSecrets: { registerToken: 'T' } });
  await box.sandbox.doRegister();
  check('B8b 字段缺失 → 提示填写完整',
    box.stubs.toasts.some(t => t.indexOf('请填写完整信息') > -1), JSON.stringify(box.stubs.toasts));
}
{
  const box = await boot({ files: mirrorFiles, users: [], currentUser: null, els: regEls({ phone: '138' }), buildSecrets: { registerToken: 'T' } });
  await box.sandbox.doRegister();
  check('B8c 手机号非 11 位 → 提示',
    box.stubs.toasts.some(t => t.indexOf('请输入11位手机号') > -1));
}
{
  const box = await boot({
    files: mirrorFiles, users: [], currentUser: null, els: regEls({}),
    buildSecrets: { registerToken: 'T' },
    regLock: JSON.stringify([Date.now(), Date.now(), Date.now()]),
  });
  await box.sandbox.doRegister();
  check('B8d 1 小时内超 3 次 → 限流',
    box.stubs.toasts.some(t => t.indexOf('注册过于频繁') > -1), JSON.stringify(box.stubs.toasts));
}
{
  const mk = async (vals, users) => boot({
    files: mirrorFiles, users: users || [], currentUser: null, els: regEls(vals), buildSecrets: { registerToken: 'T' },
  });
  const b1 = await mk({ pass: 'abc', pass2: 'abc' });
  await b1.sandbox.doRegister();
  check('B8e 密码短于 6 位 → 提示', b1.stubs.toasts.some(t => t.indexOf('密码至少6位') > -1));

  const b2 = await mk({ pass: 'abcdef', pass2: 'abcdef' });
  await b2.sandbox.doRegister();
  check('B8f 密码缺数字 → 提示', b2.stubs.toasts.some(t => t.indexOf('须包含数字和字母') > -1));

  const b3 = await mk({ pass: 'abc123', pass2: 'abc124' });
  await b3.sandbox.doRegister();
  check('B8g 两次密码不一致 → 提示', b3.stubs.toasts.some(t => t.indexOf('两次密码不一致') > -1));

  const b4 = await mk({}, [{ id: '1', phone: '13800000003' }]);
  await b4.sandbox.doRegister();
  check('B8h 手机号已注册 → 提示', b4.stubs.toasts.some(t => t.indexOf('该手机号已注册') > -1));
}
{
  // 成功投递: PUT 收集箱 + 清空表单 + 回登录页 + 写限流水位
  const els = regEls({ name: '李四' });
  const box = await boot({
    files: mirrorFiles, users: [], currentUser: null, els,
    buildSecrets: { registerToken: 'T' }, tombstoned: ['13800000003'],
  });
  await box.sandbox.doRegister();
  const calls = box.stubs.fetchLog.filter(x => x.method === 'PUT');
  check('B8i 成功路径 → 向收集箱 PUT 一次', calls.length === 1, String(calls.length));
  check('B8j PUT 目标为 pending_reg_<phone>.json',
    calls[0] && calls[0].url.indexOf('/contents/registrations/pending_reg_13800000003.json') > -1, calls[0] && calls[0].url);
  check('B8k 注册成功 → 提示等待审核',
    box.stubs.toasts.some(t => t.indexOf('注册申请已提交') > -1), JSON.stringify(box.stubs.toasts));
  check('B8l 成功 → 清空表单', els['reg-name'].value === '' && els['reg-pass'].value === '');
  check('B8m 成功 → 回到登录页', box.stubs.screens.indexOf('screen-login') > -1);
  check('B8n 成功 → 重置导航栈', box.stubs.navReset === 1);
  check('B8o 成功 → 清除注销墓碑(允许新账号)',
    box.stubs.cleared.indexOf('13800000003') > -1);
  check('B8p 成功 → 写注册限流水位',
    JSON.parse(box.localStorage.getItem('tcg_reg_lock') || '[]').length === 1);
}
{
  // 投递失败: 明确失败原因, 不伪装成功
  const putLog = [];
  const box = await boot({
    files: mirrorFiles, users: [], currentUser: null, els: regEls({}),
    buildSecrets: { registerToken: 'T' },
    fetch: async (url, init) => {
      const method = ((init && init.method) || 'GET').toUpperCase();
      putLog.push({ url: String(url), method });
      if(method === 'PUT') return jsonResp({ message: 'bad credentials' }, 401);
      return jsonResp({ syncedAt: 'x' });
    },
  });
  await box.sandbox.doRegister();
  check('B8q 投递失败 → 提示具体原因',
    box.stubs.toasts.some(t => t.indexOf('提交失败(bad credentials)') > -1), JSON.stringify(box.stubs.toasts));
  check('B8q2 投递失败 → 不写限流水位(可立即重试)', box.localStorage.getItem('tcg_reg_lock') === null);
}
{
  // 成功但无 linkKey: 账号不带 linkKey 字段(不阻断注册)
  const box = await boot({
    files: mirrorFiles, users: [], currentUser: null, els: regEls({}),
    buildSecrets: { registerToken: 'T' }, linkKey: null,
  });
  await box.sandbox.doRegister();
  check('B8r linkKey 派生失败 → 仍可提交(不阻断)', box.stubs.toasts.some(t => t.indexOf('注册申请已提交') > -1));
}
{
  // 令牌解密分支: __BUILD_SECRETS__.registerTokenEnc + _decryptBuildSecret
  const box = await boot({
    files: mirrorFiles, users: [], currentUser: null, els: regEls({}),
    buildSecrets: { registerTokenEnc: 'enc' },
    beforeLoad: sb => { sb._decryptBuildSecret = () => 'DEC'; },
  });
  await box.sandbox.doRegister();
  check('B8s 加密令牌可解密用于投递', box.stubs.toasts.some(t => t.indexOf('注册申请已提交') > -1),
    JSON.stringify(box.stubs.toasts));
}

/* ============================================================
 * B9 生命周期钩子(load / visibilitychange / 轮询)
 * ============================================================ */
section('B9 生命周期钩子与轮询注册');
{
  const loadHandlers = [];
  const visHandlers = [];
  const els = { 'sync-upload-title': { textContent: '' }, 'sync-upload-desc': { textContent: '' } };
  const box = await boot({
    files: mirrorFiles, users: [], currentUser: { id: '1', role: 'user' },
    beforeLoad: sb => {
      sb.window.addEventListener = (n, cb) => { if(n === 'load') loadHandlers.push(cb); };
      sb.document.addEventListener = (n, cb) => { if(n === 'visibilitychange') visHandlers.push(cb); };
      sb.document.hidden = false;
      sb.document.getElementById = id => els[id] || null;
    },
  });
  check('B9a 装载后注册 60 秒轮询', box.stubs.intervals === 1, String(box.stubs.intervals));
  check('B9b 装载后注册 load 钩子(2 个)', loadHandlers.length === 2, String(loadHandlers.length));
  check('B9c 装载后注册 visibilitychange 钩子', visHandlers.length === 1, String(visHandlers.length));
  loadHandlers[0]();
  check('B9d load 钩子首查使用 3 秒延迟', box.stubs.timeouts.some(t => t.ms === 3000), JSON.stringify(box.stubs.timeouts.map(t => t.ms)));
  loadHandlers[1]();
  const copyTimer = box.stubs.timeouts.filter(t => t.ms === 1000).pop();
  if(copyTimer) copyTimer.cb();
  check('B9e 同步中心文案适配为「云端镜像」',
    els['sync-upload-title'].textContent.indexOf('云端镜像') > -1, els['sync-upload-title'].textContent);
  visHandlers[0]();
  check('B9f 切回前台触发即时核查(不抛错)', true);
}

/* ============================================================
 * B10 注释-实现一致性门禁(防文档漂移复发)
 * ============================================================
 * 背景: V10.19.3 注释声称"网页端自助注册已整体下线、投递常量已删除",
 * 而 doRegister 的 GitHub Contents PUT 投递链路仍在, 形成"审计以为无上行
 * 写通道、实际代码仍在"的安全姿态误判。以下断言把注释与实现强制绑定。
 */
section('B10 注释-实现一致性(防漂移)');
{
  const cfgSrc = fs.readFileSync(path.join(ROOT, 'js/00-config.js'), 'utf8');
  const injectorSrc = fs.readFileSync(path.join(ROOT, 'scripts/inject_build_secrets.js'), 'utf8');
  const regEls2 = vals => ({
    'reg-name': { value: vals.name }, 'reg-phone': { value: vals.phone },
    'reg-pass': { value: vals.pass }, 'reg-pass2': { value: vals.pass },
  });

  check('B10a 09-web-sync 仍存在上行投递代码(api.github.com/repos)',
    WEB_SYNC_SRC.indexOf('api.github.com/repos/') > -1);
  check('B10b 该事实已在文件头注释如实声明(未再称"已整体下线")',
    /doRegister → GitHub Contents PUT/.test(WEB_SYNC_SRC) &&
    !/自助注册\(GitHub登记通道\)已整体下线/.test(WEB_SYNC_SRC));
  check('B10c 文件头注释指向 CONCERNS 遗留条目',
    WEB_SYNC_SRC.indexOf('网页端注册上行通道遗留') > -1);
  check('B10d 00-config 保留 REGISTER_REPO 时不得声明"已一并移除"',
    !/GITHUB_REGISTER_REPO\)已随"网页端自助注册"下线一并移除/.test(cfgSrc));
  check('B10e 00-config 的 REGISTER_* 与投递实现一致(三常量齐备)',
    /REGISTER_REPO:/.test(cfgSrc) && /REGISTER_BRANCH:/.test(cfgSrc) && /REGISTER_DIR:/.test(cfgSrc));
  check('B10f 构建脚本仍支持 TCG_REGISTER_TOKEN 注入(与代码能力一致)',
    injectorSrc.indexOf('TCG_REGISTER_TOKEN') > -1);

  // 强不变式: 无令牌 => 零上行请求
  const box = await boot({
    files: mirrorFiles, users: [], currentUser: null,
    els: regEls2({ name: '张三', phone: '13800000009', pass: 'abc123' }),
  });
  await box.sandbox.doRegister();
  check('B10g 无令牌 => 不发任何上行 PUT(强不变式)',
    box.stubs.fetchLog.filter(x => x.method === 'PUT').length === 0,
    JSON.stringify(box.stubs.fetchLog));
  check('B10h 无令牌 => 不写限流水位(不污染后续真实重试)',
    box.localStorage.getItem('tcg_reg_lock') === null);
  check('B10i 无令牌 => 提示指向手机 App 端',
    box.stubs.toasts.some(t => t.indexOf('手机 App 端添加成员') > -1));
}

/* ---------- 汇总 ---------- */
console.log('\n========== 汇总 ==========');
console.log('通过 ' + pass + ' / 失败 ' + fail + ' / 总计 ' + (pass + fail));
if(fail){
  console.log('\n失败项:');
  failures.forEach(f => console.log('  - ' + f));
}
process.exit(fail ? 1 : 0);

})();
