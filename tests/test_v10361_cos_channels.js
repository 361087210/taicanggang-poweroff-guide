/**
 * ============================================================
 * test_v10361_cos_channels.js — COS STS 三条通道回归（V10.35.60）
 * ============================================================
 * 背景:
 *   js/14-cos-transport.js 里 STS 换密钥有三条通道, 顺序是
 *     表单 POST(简单请求) → text/plain JSON(无预检) → GET + 自定义头
 *   tcg 令牌协议还有一条 GET 通道。这些通道只在"线上网关预检被短路"
 *   这类真机环境才走到, 单测此前只覆盖了 fetch 分支, XHR 分支近乎裸奔。
 *
 * 防线:
 *   C1 tcg 令牌通道: 表单 401 → GET + x-tcg-token 成功
 *   C2 tcg 通道异常: 非 JSON / code!=0 / HTTP 5xx / 超时 都要如实上报
 *   C3 linkKey 通道: 表单直通成功(旧服务端可解析表单)
 *   C4 linkKey 通道: 三级降级链全部失败后必须落到 header 通道并成功
 *   C5 缺 linkKey / 缺端点 必须有明确错误, 不能静默挂起
 *   C6 凭证缓存: TTL 内复用, 不重复打 STS
 *
 * 运行: node tests/test_v10361_cos_channels.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_FILE = path.join(ROOT, 'js/14-cos-transport.js');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name + (extra ? ' | ' + extra : '')); console.log('  [FAIL] ' + name + (extra ? ' | ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

const STD_BODY = JSON.stringify({
  code: 0, tmpSecretId: 'id-1', tmpSecretKey: 'key-1', sessionToken: 'tok-1',
  startTime: 1760000000, expiredTime: 1760003600, bucket: 'bkt-1', region: 'ap-shanghai'
});

/**
 * 可编程 XHR 桩: steps 是"第 n 次请求该怎么响应"的脚本。
 * step 形如 { status, body } 或 { error:true } 或 { timeout:true }。
 */
function makeXhrFactory(steps, trace) {
  let i = 0;
  return function XMLHttpRequest() {
    const idx = i++;
    const x = {
      readyState: 0, status: 0, responseText: '', timeout: 0,
      method: '', url: '', headers: {}, body: null,
      onreadystatechange: null, onerror: null, ontimeout: null,
      open(m, u) { x.method = m; x.url = u; },
      setRequestHeader(k, v) { x.headers[String(k).toLowerCase()] = v; },
      send(b) {
        x.body = b === undefined ? null : b;
        if (trace) trace.push({ idx, method: x.method, url: x.url, headers: x.headers, body: x.body });
        const st = (steps[idx] || steps[steps.length - 1] || { status: 500, body: '' });
        if (st.error) { if (x.onerror) x.onerror(); return; }
        if (st.timeout) { if (x.ontimeout) x.ontimeout(); return; }
        x.readyState = 4;
        x.status = st.status;
        x.responseText = st.body || '';
        if (x.onreadystatechange) x.onreadystatechange();
      }
    };
    return x;
  };
}

function build(opts) {
  const o = opts || {};
  const trace = [];
  const warns = [];
  const fetchCalls = [];
  const ctx = {
    console: { warn(m) { warns.push(String(m)); }, log() {}, error() {} },
    Promise, JSON, Date, Math, String, Number, Object, Array, Error, RegExp,
    setTimeout, clearTimeout, encodeURIComponent, encodeURI, parseInt,
    TCG_CONFIG: o.noEndpoint ? {} : { COS_STS_ENDPOINT: o.endpoint || 'https://sts.example.com/cos-sts', COS_BUCKET: 'bkt-cfg', COS_REGION: 'ap-cfg' }
  };
  if (o.xhr !== false) ctx.XMLHttpRequest = makeXhrFactory(o.steps || [{ status: 500, body: '' }], trace);
  ctx.fetch = function (url, init) {
    fetchCalls.push({ url, init });
    if (o.fetchImpl) return o.fetchImpl(url, init);
    return Promise.reject(new Error('no fetch impl'));
  };
  if (o.noFetch) delete ctx.fetch;
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(SRC_FILE, 'utf8'), ctx, { filename: SRC_FILE });
  return { ctx, cos: ctx.TCG_COS, trace, warns, fetchCalls };
}

function run(p) { return p.then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, error: e })); }

(async function main() {
  /* ---------------- C1 tcg 通道成功 ---------------- */
  section('C1 tcg 令牌通道: 表单 401 → GET + x-tcg-token 成功');
  {
    const h = build({ steps: [{ status: 401, body: 'unauthorized' }, { status: 200, body: STD_BODY }] });
    h.cos.setStsOverride({ url: 'https://sts.example.com/cos-sts', token: 'token-abc' });
    const r = await run(h.cos.getCredentials('rw'));
    check('C1.1 取到凭证', r.ok === true, r.error && r.error.message);
    check('C1.2 表单通道先行', h.trace[0] && h.trace[0].method === 'POST', h.trace[0] && h.trace[0].method);
    check('C1.3 表单为简单请求不触发预检', /application\/x-www-form-urlencoded/.test(h.trace[0].headers['content-type'] || ''));
    check('C1.4 令牌走 body 不落 URL', /t=token-abc/.test(h.trace[0].body || '') && !/token-abc/.test(h.trace[0].url));
    check('C1.5 降级到 GET 且带自定义头', h.trace[1] && h.trace[1].method === 'GET' && h.trace[1].headers['x-tcg-token'] === 'token-abc');
    check('C1.6 凭据字段完整', r.ok && r.value.credentials.tmpSecretId === 'id-1' && r.value.credentials.securityToken === 'tok-1');
    check('C1.7 bucket/region 回落生效', r.ok && r.value.bucket === 'bkt-1' && r.value.region === 'ap-shanghai');
    check('C1.8 服务端时间差已记录', r.ok && typeof r.value.timeOffset === 'number' && r.value.timeOffset === 1760000000 - Math.floor(Date.now() / 1000));
    check('C1.9 tcg 表单失败静默降级(不刷屏告警)', h.warns.length === 0, JSON.stringify(h.warns));
  }

  /* ---------------- C2 tcg 通道异常 ---------------- */
  section('C2 tcg 通道异常必须如实上报');
  {
    const h = build({ steps: [{ status: 401, body: '' }, { status: 200, body: 'not-json' }] });
    h.cos.setStsOverride({ url: 'https://s/cos-sts', token: 't' });
    const r = await run(h.cos.getCredentials());
    check('C2.1 非 JSON 报错', r.ok === false && /响应非 JSON/.test(r.error.message), r.ok ? '' : r.error.message);
  }
  {
    const h = build({ steps: [{ status: 401, body: '' }, { status: 200, body: JSON.stringify({ code: 500, msg: 'bad' }) }] });
    h.cos.setStsOverride({ url: 'https://s/cos-sts', token: 't' });
    const r = await run(h.cos.getCredentials());
    check('C2.2 code!=0 报签发失败', r.ok === false && /签发失败/.test(r.error.message), r.ok ? '' : r.error.message);
  }
  {
    const h = build({ steps: [{ status: 401, body: '' }, { status: 502, body: '' }] });
    h.cos.setStsOverride({ url: 'https://s/cos-sts', token: 't' });
    const r = await run(h.cos.getCredentials());
    check('C2.3 HTTP 5xx 带状态码', r.ok === false && /STS\(tcg\) HTTP 502/.test(r.error.message), r.ok ? '' : r.error.message);
  }
  {
    const h = build({ steps: [{ status: 401, body: '' }, { timeout: true }] });
    h.cos.setStsOverride({ url: 'https://s/cos-sts', token: 't' });
    const r = await run(h.cos.getCredentials());
    check('C2.4 超时给出超时错误', r.ok === false && /超时/.test(r.error.message), r.ok ? '' : r.error.message);
  }
  {
    const h = build({ steps: [{ status: 401, body: '' }, { error: true }] });
    h.cos.setStsOverride({ url: 'https://s/cos-sts', token: 't' });
    const r = await run(h.cos.getCredentials());
    check('C2.5 网络错误给出网络错误', r.ok === false && /网络错误/.test(r.error.message), r.ok ? '' : r.error.message);
  }

  /* ---------------- C3 linkKey 表单直通 ---------------- */
  section('C3 linkKey 通道: 表单直通成功');
  {
    const body = JSON.stringify({ code: 0, credentials: { tmpSecretId: 'i2', tmpSecretKey: 'k2', securityToken: 's2', expiredTime: 1760003600 } });
    const h = build({ steps: [{ status: 200, body }] });
    h.cos.setLinkKey('LK-1');
    check('C3.0 hasLinkKey 为真', h.cos.hasLinkKey() === true);
    const r = await run(h.cos.getCredentials('ro'));
    check('C3.1 嵌套 credentials 形态被归一', r.ok && r.value.credentials.tmpSecretId === 'i2');
    check('C3.2 intent 被接受', r.ok && r.value.intent === 'ro');
    check('C3.3 只发了一次请求', h.trace.length === 1, 'n=' + h.trace.length);
    check('C3.4 linkKey 走 body', /lk=LK-1/.test(h.trace[0].body || ''), h.trace[0].body);
    check('C3.5 缺 bucket 回落配置', r.ok && r.value.bucket === 'bkt-cfg');
  }

  /* ---------------- C4 linkKey 三级降级 ---------------- */
  section('C4 linkKey 通道: 三级降级后落 header 通道');
  {
    const fetchBody = JSON.stringify({ code: 0, tmpSecretId: 'i3', tmpSecretKey: 'k3', sessionToken: 's3', expiredTime: 1760003600 });
    const h = build({
      steps: [{ status: 401, body: '' }, { status: 401, body: '' }, { status: 401, body: '' }],
      fetchImpl: () => Promise.resolve({ status: 200, text: () => Promise.resolve(fetchBody) })
    });
    h.cos.setLinkKey('LK-2');
    const r = await run(h.cos.getCredentials());
    check('C4.1 最终成功', r.ok === true, r.error && r.error.message);
    check('C4.2 表单 → 无预检 JSON → header 三跳', h.trace.length === 3 && h.trace[1].method === 'POST' && h.trace[2].method === 'GET', 'n=' + h.trace.length);
    check('C4.3 无预检通道用 text/plain', /text\/plain/.test(h.trace[1].headers['content-type'] || ''), JSON.stringify(h.trace[1].headers));
    check('C4.4 header 通道带 X-Link-Key', h.trace[2].headers['x-link-key'] === 'LK-2');
    check('C4.5 两次降级都有告警', h.warns.filter((w) => /失败, 改走/.test(w)).length >= 2, JSON.stringify(h.warns));
    check('C4.6 401 后补一次 POST JSON', h.fetchCalls.length === 1 && /application\/json/.test(h.fetchCalls[0].init.headers['Content-Type']));
  }

  /* ---------------- C5 前置条件缺失 ---------------- */
  section('C5 缺 linkKey / 缺端点 必须明确报错');
  {
    const h = build({ steps: [{ status: 200, body: STD_BODY }] });
    h.cos.setLinkKey('');
    const r = await run(h.cos.getCredentials());
    check('C5.1 缺 linkKey 明确提示', r.ok === false && /缺 linkKey/.test(r.error.message), r.ok ? '' : r.error.message);
    check('C5.2 缺身份时不发请求', h.trace.length === 0);
    check('C5.3 hasLinkKey 为假', h.cos.hasLinkKey() === false);
  }
  {
    const h = build({ noEndpoint: true });
    h.cos.setLinkKey('LK');
    const r = await run(h.cos.getCredentials());
    check('C5.4 缺端点明确提示', r.ok === false && /未配置 COS_STS_ENDPOINT/.test(r.error.message), r.ok ? '' : r.error.message);
  }
  {
    const h = build({ noEndpoint: true });
    h.cos.setStsOverride({ url: 'https://override/cos-sts', token: 't' });
    const cfg = h.cos.getStsConfig();
    check('C5.5 覆盖端点优先于配置', cfg.url === 'https://override/cos-sts' && cfg.mode === 'tcg', JSON.stringify(cfg));
  }

  /* ---------------- C6 缓存与清除 ---------------- */
  section('C6 凭证缓存 TTL 内复用');
  {
    const h = build({ steps: [{ status: 200, body: JSON.stringify({ code: 0, tmpSecretId: 'i', tmpSecretKey: 'k', sessionToken: 's', expiredTime: Math.floor(Date.now() / 1000) + 3600 }) }] });
    h.cos.setLinkKey('LK-3');
    const r1 = await run(h.cos.getCredentials('rw'));
    const r2 = await run(h.cos.getCredentials('rw'));
    check('C6.1 首次取到凭证', r1.ok === true);
    check('C6.2 二次直接命中缓存', r2.ok === true && r2.value === r1.value);
    check('C6.3 只发一次请求', h.trace.length === 1, 'n=' + h.trace.length);
    h.cos.clearCredentials();
    const r3 = await run(h.cos.getCredentials('rw'));
    check('C6.4 清除后重新换密钥', r3.ok === true && h.trace.length === 2, 'n=' + h.trace.length);
  }
  {
    // 过期前 60s 内必须刷新, 不能拿快过期的密钥去签名
    const soon = Math.floor(Date.now() / 1000) + 30;
    const h = build({ steps: [{ status: 200, body: JSON.stringify({ code: 0, tmpSecretId: 'i', tmpSecretKey: 'k', sessionToken: 's', expiredTime: soon }) }] });
    h.cos.setLinkKey('LK-4');
    await run(h.cos.getCredentials('rw'));
    await run(h.cos.getCredentials('rw'));
    check('C6.5 临期凭证不复用', h.trace.length === 2, 'n=' + h.trace.length);
  }

  /* ---------------- 汇总 ---------------- */
  section('汇总');
  console.log('  通过 ' + pass + ' / 失败 ' + fail + ' / 总计 ' + (pass + fail));
  if (fail) {
    console.log('  失败项:');
    failures.forEach((f) => console.log('   - ' + f));
    process.exit(1);
  }
})();
