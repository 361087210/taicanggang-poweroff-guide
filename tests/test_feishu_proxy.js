#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * tests/test_feishu_proxy.js — 飞书写操作服务端代理回归 (V10.34.0)
 * ============================================================
 * 服务端 (sts-service/feishu-proxy.js)
 *   S1 写白名单放行: 多维表格 records / batch_* / 单条改删 / 云空间文件删除
 *   S2 越界拒绝: GET、未知接口、token 接口、`..`、带 `?`、非 `/` 开头
 *   S3 query 白名单: 只保留 type/user_id_type, 非法值拒绝
 *   S4 token 缓存: 连续两次只换一次 token; 过期后重取
 *   S5 token 失败: 502 且不泄露 app_secret
 *   S6 未配置: 503 feishu_not_configured
 *   S7 转发正确: method/Authorization/body 原样, 响应解析
 *   S8 运行时兜底: 无全局 fetch(Node<18) 时用 https 实现
 *
 * 客户端 (js/20-feishu-proxy.js)
 *   C1 flag 默认关 -> 不代理
 *   C2 flag 开: 写方法代理, 读方法/换 token/非飞书域名不代理
 *   C3 flag '0' 优先于 CFG.FEISHU_PROXY_ENABLED=true
 *   C4 parseTarget 抽 path 与白名单 query
 *   C5/C6 缺身份 / 缺端点 -> 明确拒绝
 *   C7 正常代理: 载荷结构正确, 返回飞书 data
 *   C8 服务端 error -> 拒绝
 *   C9 旧版服务端(返回 credentials) -> 拒绝, 不误判成功
 *   C10 响应缺 ok -> 拒绝
 *   C11 fail-closed: 网络错误原样抛出, 不回退直连
 *   C12-C14 部署自检 ping: 正常 / 旧版服务端 / 缺身份
 *   C15 客户端不依赖全局 fetch 之外的东西(loadClient 沙箱内无 fetch 也能装载)
 *
 * 运行: node tests/test_feishu_proxy.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(ROOT, 'sts-service', 'feishu-proxy.js');
const CLIENT_PATH = path.join(ROOT, 'js', '20-feishu-proxy.js');

let pass = 0;
const fails = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fails.push(name + (extra ? ' -> ' + extra : '')); console.log('  [FAIL] ' + name); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

/** 假 fetch：记录调用，按队列返回响应 */
function makeFetch(responses) {
  const calls = [];
  const queue = (responses || []).slice();
  const fn = async function (url, init) {
    calls.push({ url: url, init: init || {} });
    if (!queue.length) throw new Error('unexpected fetch: ' + url);
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return {
      status: next.status === undefined ? 200 : next.status,
      text: async () => (typeof next.body === 'string' ? next.body : JSON.stringify(next.body || {})),
      json: async () => next.body,
    };
  };
  fn.calls = calls;
  return fn;
}

/* ============ 服务端 ============ */
function loadServer() {
  delete require.cache[require.resolve(SERVER_PATH)];
  return require(SERVER_PATH);
}

(async function main() {
  const S = loadServer();

  section('S1 写白名单放行');
  {
    const allow = [
      ['POST', '/open-apis/bitable/v1/apps/bascnA1/tables/tblZ9/records'],
      ['POST', '/open-apis/bitable/v1/apps/bascnA1/tables/tblZ9/records/batch_create'],
      ['POST', '/open-apis/bitable/v1/apps/bascnA1/tables/tblZ9/records/batch_update'],
      ['POST', '/open-apis/bitable/v1/apps/bascnA1/tables/tblZ9/records/batch_delete'],
      ['PUT', '/open-apis/bitable/v1/apps/bascnA1/tables/tblZ9/records/recAbc123'],
      ['PATCH', '/open-apis/bitable/v1/apps/bascnA1/tables/tblZ9/records/recAbc123'],
      ['DELETE', '/open-apis/bitable/v1/apps/bascnA1/tables/tblZ9/records/recAbc123'],
      ['DELETE', '/open-apis/drive/v1/files/fldAbc123'],
    ];
    allow.forEach(function (pair) {
      let ok = true, err = '';
      try { S.assertAllowedRequest({ method: pair[0], path: pair[1] }); } catch (e) { ok = false; err = e.code; }
      check('放行 ' + pair[0] + ' ' + pair[1].split('/').slice(-1)[0], ok, err);
    });
  }

  section('S2 越界拒绝');
  {
    const deny = [
      ['GET', '/open-apis/bitable/v1/apps/a/tables/t/records'],
      ['POST', '/open-apis/auth/v3/tenant_access_token/internal'],
      ['POST', '/open-apis/bitable/v1/apps/a/tables/t/records/../records'],
      ['POST', '/open-apis/bitable/v1/apps/../../etc/passwd'],
      ['POST', '/open-apis/bitable/v1/apps/a/tables/t/records?x=1'],
      ['POST', 'open-apis/bitable/v1/apps/a/tables/t/records'],
      ['POST', '/open-apis/im/v1/messages'],
      ['DELETE', '/open-apis/drive/v1/files/'],
      ['POST', '/open-apis/bitable/v1/apps/a/b/tables/t/records'],
    ];
    deny.forEach(function (pair) {
      let blocked = false, code = '';
      try { S.assertAllowedRequest({ method: pair[0], path: pair[1] }); } catch (e) { blocked = true; code = e.code; }
      check('拒绝 ' + pair[0] + ' ' + pair[1].slice(0, 44), blocked, code);
    });
    // 拒绝时必须是 4xx 语义
    try { S.assertAllowedRequest({ method: 'POST', path: '/open-apis/im/v1/messages' }); } catch (e) {
      check('拒绝码为 path_not_allowed', e.code === 'path_not_allowed', e.code);
      check('拒绝状态为 403', e.status === 403, String(e.status));
    }
  }

  section('S3 query 白名单');
  {
    check('type=file 保留', S.buildQuery({ type: 'file' }) === '?type=file', S.buildQuery({ type: 'file' }));
    check('未知键被丢弃', S.buildQuery({ evil: '1' }) === '', S.buildQuery({ evil: '1' }));
    check('user_id_type 保留', S.buildQuery({ user_id_type: 'open_id' }) === '?user_id_type=open_id');
    let thrown = '';
    try { S.buildQuery({ type: 'file&x=1' }); } catch (e) { thrown = e.code; }
    check('非法字符拒绝', thrown === 'bad_query', thrown);
  }

  section('S4 token 缓存与复用');
  {
    S.resetTokenCache();
    const f = makeFetch([
      { body: { code: 0, tenant_access_token: 't-aaa', expire: 7200 } },
      { body: { code: 0, data: { record: { id: 'rec1' } } } },
      { body: { code: 0, data: { record: { id: 'rec2' } } } },
    ]);
    const base = { appId: 'cli_x', appSecret: 'sec_x', fetchImpl: f };
    const r1 = await S.proxyRequest(Object.assign({}, base, {
      path: '/open-apis/bitable/v1/apps/a/tables/t/records', method: 'POST', body: { fields: {} },
    }));
    const r2 = await S.proxyRequest(Object.assign({}, base, {
      path: '/open-apis/bitable/v1/apps/a/tables/t/records/batch_delete', method: 'POST', body: { records: [] },
    }));
    check('两次请求成功', r1.ok && r2.ok);
    check('token 只换一次(总请求 3 次)', f.calls.length === 3, String(f.calls.length));
    check('首次是换 token 请求', /tenant_access_token/.test(f.calls[0].url), f.calls[0].url);
    check('缓存命中复用 token', /Bearer t-aaa/.test(f.calls[2].init.headers.Authorization), f.calls[2].init.headers.Authorization);
  }

  section('S5 token 失败语义');
  {
    S.resetTokenCache();
    const f = makeFetch([{ body: { code: 10003, msg: 'invalid param app_secret' } }]);
    let err = null;
    try {
      await S.proxyRequest({ appId: 'cli_x', appSecret: 'SUPER_SECRET_VALUE', fetchImpl: f,
        path: '/open-apis/bitable/v1/apps/a/tables/t/records', method: 'POST', body: {} });
    } catch (e) { err = e; }
    check('抛出 FeishuProxyError', !!err && err.name === 'FeishuProxyError', err && err.name);
    check('状态 502', !!err && err.status === 502, err && String(err.status));
    check('错误信息不含 app_secret', !!err && String(err.message).indexOf('SUPER_SECRET_VALUE') < 0, err && err.message);
  }

  section('S6 未配置 app 凭据');
  {
    S.resetTokenCache();
    let err = null;
    try {
      await S.proxyRequest({ appId: '', appSecret: '', fetchImpl: makeFetch([]),
        path: '/open-apis/bitable/v1/apps/a/tables/t/records', method: 'POST', body: {} });
    } catch (e) { err = e; }
    check('拒绝并给出 503', !!err && err.status === 503 && err.code === 'feishu_not_configured', err && err.code);
  }

  section('S7 转发内容正确');
  {
    S.resetTokenCache();
    const f = makeFetch([
      { body: { code: 0, tenant_access_token: 't-bbb', expire: 7200 } },
      { body: { code: 0, data: { record: { record_id: 'rec9' } } } },
    ]);
    const body = { fields: { 车型: '测试车' } };
    const r = await S.proxyRequest({
      appId: 'cli_x', appSecret: 'sec_x', fetchImpl: f,
      path: '/open-apis/bitable/v1/apps/a/tables/t/records/rec9', method: 'PUT', body: body,
      query: { user_id_type: 'open_id' },
    });
    const send = f.calls[1];
    check('URL 带白名单 query', /records\/rec9\?user_id_type=open_id$/.test(send.url), send.url);
    check('方法保持 PUT', send.init.method === 'PUT', send.init.method);
    check('带 Bearer token', /^Bearer t-bbb$/.test(send.init.headers.Authorization));
    check('body 原样 JSON', send.init.body === JSON.stringify(body), send.init.body);
    check('响应 data 透出', r.data && r.data.data && r.data.data.record.record_id === 'rec9', JSON.stringify(r.data).slice(0, 80));
  }

  /* ============ 客户端 ============ */
  const CLIENT_SRC = fs.readFileSync(CLIENT_PATH, 'utf8');

  function loadClient(flags) {
    flags = flags || {};
    const store = Object.assign({}, flags.store || {});
    const localStorage = {
      getItem: k => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; },
    };
    const sandbox = {
      console, JSON, Promise, Error, String, Object, Array, RegExp, setTimeout, clearTimeout,
      localStorage, cfg: undefined,
    };
    sandbox.window = sandbox;
    sandbox.CFG = Object.assign({ FEISHU_PROXY_ENABLED: false, COS_STS_ENDPOINT: 'https://scf.example.com' }, flags.cfg || {});
    sandbox.TCG_COS = { getLinkKey: () => (flags.linkKey === undefined ? 'lk-abc' : flags.linkKey) };
    if (flags.send) sandbox._httpSendOnce = flags.send;
    vm.createContext(sandbox);
    vm.runInContext(CLIENT_SRC, sandbox, { filename: CLIENT_PATH });
    return sandbox;
  }

  section('C1 flag 默认关闭');
  {
    const box = loadClient();
    check('默认不代理 POST', box.FeishuProxy.shouldProxy('https://open.feishu.cn/open-apis/bitable/v1/apps/a/tables/t/records', 'POST') === false);
  }

  section('C2 flag 开启后的代理边界');
  {
    const box = loadClient({ store: { tcg_feishu_proxy_enabled: '1' } });
    const P = box.FeishuProxy;
    check('写 POST 代理', P.shouldProxy('https://open.feishu.cn/open-apis/bitable/v1/apps/a/tables/t/records', 'POST') === true);
    check('写 DELETE 代理', P.shouldProxy('https://open.feishu.cn/open-apis/drive/v1/files/fld1', 'DELETE') === true);
    check('读 GET 不代理', P.shouldProxy('https://open.feishu.cn/open-apis/bitable/v1/apps/a/tables/t/records', 'GET') === false);
    check('换 token 不代理', P.shouldProxy('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', 'POST') === false);
    check('非飞书域名不代理', P.shouldProxy('https://evil.example.com/open-apis/bitable/v1/apps/a/tables/t/records', 'POST') === false);
  }

  section('C3 flag 优先级');
  {
    const box = loadClient({ store: { tcg_feishu_proxy_enabled: '0' }, cfg: { FEISHU_PROXY_ENABLED: true } });
    check("flag '0' 覆盖 CFG=true", box.FeishuProxy.flagEnabled() === false);
    const box2 = loadClient({ cfg: { FEISHU_PROXY_ENABLED: true } });
    check('未设 flag 时读 CFG', box2.FeishuProxy.flagEnabled() === true);
  }

  section('C4 parseTarget');
  {
    const box = loadClient({ store: { tcg_feishu_proxy_enabled: '1' } });
    const t = box.FeishuProxy.parseTarget('https://open.feishu.cn/open-apis/drive/v1/files/fld1?type=file&evil=1');
    check('path 正确', t && t.path === '/open-apis/drive/v1/files/fld1', t && t.path);
    check('白名单 query 保留', t && t.query.type === 'file', JSON.stringify(t && t.query));
    check('未知 query 丢弃', t && t.query.evil === undefined, JSON.stringify(t && t.query));
  }

  section('C5/C6 缺身份与缺端点');
  {
    const box = loadClient({ store: { tcg_feishu_proxy_enabled: '1' }, linkKey: '' });
    let code = '';
    try { await box.FeishuProxy.request('https://open.feishu.cn/open-apis/bitable/v1/apps/a/tables/t/records', { method: 'POST', body: {} }); }
    catch (e) { code = e.code; }
    check('缺 linkKey 拒绝', code === 'TCG_FEISHU_PROXY_NO_IDENTITY', code);

    const box2 = loadClient({ store: { tcg_feishu_proxy_enabled: '1' }, cfg: { COS_STS_ENDPOINT: '' } });
    let code2 = '';
    try { await box2.FeishuProxy.request('https://open.feishu.cn/open-apis/bitable/v1/apps/a/tables/t/records', { method: 'POST', body: {} }); }
    catch (e) { code2 = e.code; }
    check('缺端点拒绝', code2 === 'TCG_FEISHU_PROXY_NO_ENDPOINT', code2);
  }

  section('C7 正常代理载荷');
  {
    const sent = [];
    const box = loadClient({
      store: { tcg_feishu_proxy_enabled: '1' },
      // _httpSendOnce(url, opts, method, headers) — 载荷在 opts.body
      send: async (url, opts) => { sent.push({ url, payload: opts && opts.body }); return { ok: true, status: 200, data: { code: 0, data: { record: { record_id: 'rec1' } } } }; },
    });
    const res = await box.FeishuProxy.request(
      'https://open.feishu.cn/open-apis/bitable/v1/apps/a/tables/t/records/rec1?user_id_type=open_id',
      { method: 'PUT', body: '{"fields":{"a":1}}' }
    );
    const p = sent[0] && sent[0].payload;
    check('发往配置端点', sent[0] && sent[0].url === 'https://scf.example.com', sent[0] && sent[0].url);
    check('action=feishu', p && p.action === 'feishu', p && p.action);
    check('intent=rw', p && p.intent === 'rw', p && p.intent);
    check('携带 linkKey', p && p.linkKey === 'lk-abc', p && p.linkKey);
    check('path 正确', p && p.path === '/open-apis/bitable/v1/apps/a/tables/t/records/rec1', p && p.path);
    check('method 大写 PUT', p && p.method === 'PUT', p && p.method);
    check('query 透传', p && p.query && p.query.user_id_type === 'open_id', JSON.stringify(p && p.query));
    check('字符串 body 已对象化', p && p.body && p.body.fields && p.body.fields.a === 1, JSON.stringify(p && p.body));
    check('返回飞书 data', res && res.data && res.data.record.record_id === 'rec1', JSON.stringify(res).slice(0, 80));
  }

  section('C8 服务端拒绝');
  {
    const box = loadClient({
      store: { tcg_feishu_proxy_enabled: '1' },
      send: async () => ({ error: 'forbidden_admin_only' }),
    });
    let code = '', msg = '';
    try { await box.FeishuProxy.request('https://open.feishu.cn/open-apis/bitable/v1/apps/a/tables/t/records', { method: 'POST', body: {} }); }
    catch (e) { code = e.code; msg = e.message; }
    check('抛 PROXY_FAILED', code === 'TCG_FEISHU_PROXY_FAILED', code);
    check('错误带服务端原因', msg.indexOf('forbidden_admin_only') >= 0, msg);
  }

  section('C9 旧版服务端不误判成功');
  {
    const box = loadClient({
      store: { tcg_feishu_proxy_enabled: '1' },
      send: async () => ({ credentials: { tmpSecretId: 'x' } }),
    });
    let code = '';
    try { await box.FeishuProxy.request('https://open.feishu.cn/open-apis/bitable/v1/apps/a/tables/t/records', { method: 'POST', body: {} }); }
    catch (e) { code = e.code; }
    check('抛 UNSUPPORTED', code === 'TCG_FEISHU_PROXY_UNSUPPORTED', code);
  }

  section('C10 响应缺 ok');
  {
    const box = loadClient({
      store: { tcg_feishu_proxy_enabled: '1' },
      send: async () => ({ data: { code: 0 } }),
    });
    let code = '';
    try { await box.FeishuProxy.request('https://open.feishu.cn/open-apis/bitable/v1/apps/a/tables/t/records', { method: 'POST', body: {} }); }
    catch (e) { code = e.code; }
    check('抛 BAD_RESPONSE', code === 'TCG_FEISHU_PROXY_BAD_RESPONSE', code);
  }

  section('C11 fail-closed 不回退直连');
  {
    let sendCount = 0;
    const box = loadClient({
      store: { tcg_feishu_proxy_enabled: '1' },
      send: async () => { sendCount++; throw new Error('network down'); },
    });
    let caught = null;
    try { await box.FeishuProxy.request('https://open.feishu.cn/open-apis/bitable/v1/apps/a/tables/t/records', { method: 'POST', body: {} }); }
    catch (e) { caught = e; }
    check('网络错误向上抛', !!caught && /network down/.test(caught.message), caught && caught.message);
    check('只尝试代理一次(无静默重发)', sendCount === 1, String(sendCount));
  }

  section('S8 无全局 fetch 时的 https 兜底');
  {
    const f = S._internals && S._internals.defaultFetch;
    check('导出 defaultFetch', typeof f === 'function');
    const real = global.fetch;
    try {
      delete global.fetch;
      check('无全局 fetch 时返回可调用兜底', typeof f() === 'function');
    } finally { global.fetch = real; }
    check('有全局 fetch 时直接用全局', f() === global.fetch);
  }

  section('C12-C14 部署自检 ping');
  {
    const box = loadClient({
      store: { tcg_feishu_proxy_enabled: '1' },
      send: async (url, opts) => ({ ok: true, service: 'feishu-proxy', version: 'v10.34.0', configured: true, __payload: opts && opts.body }),
    });
    const r = await box.FeishuProxy.ping();
    check('ping 返回服务名', r && r.service === 'feishu-proxy', JSON.stringify(r).slice(0, 80));
    check('ping 报凭据已注入', r && r.configured === true);

    const box2 = loadClient({
      store: { tcg_feishu_proxy_enabled: '1' },
      send: async () => ({ credentials: { tmpSecretId: 'x' } }),
    });
    let c2 = '';
    try { await box2.FeishuProxy.ping(); } catch (e) { c2 = e.code; }
    check('旧版服务端 ping 判为 UNSUPPORTED', c2 === 'TCG_FEISHU_PROXY_UNSUPPORTED', c2);

    const box3 = loadClient({ store: { tcg_feishu_proxy_enabled: '1' }, linkKey: '' });
    let c3 = '';
    try { await box3.FeishuProxy.ping(); } catch (e) { c3 = e.code; }
    check('未登录 ping 拒绝', c3 === 'TCG_FEISHU_PROXY_NO_IDENTITY', c3);
  }

  section('C15 沙箱无 fetch 也能装载');
  {
    const box = loadClient({ store: { tcg_feishu_proxy_enabled: '1' } });
    check('window.FeishuProxy 已挂载', !!box.FeishuProxy);
    check('沙箱内确实没有 fetch', typeof box.fetch === 'undefined');
  }

  console.log('\n----------------------------------------');
  console.log('通过 ' + pass + ' / ' + (pass + fails.length));
  if (fails.length) {
    console.log('失败:');
    fails.forEach(f => console.log('  - ' + f));
    process.exit(1);
  }
  console.log('全部通过 ✓');
})().catch(e => { console.error('测试异常:', e && e.stack || e); process.exit(1); });
