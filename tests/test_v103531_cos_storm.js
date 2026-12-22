/**
 * ============================================================
 * test_v103531_cos_storm.js — 换密钥请求风暴回归（V10.35.31）
 * ============================================================
 * 背景（模拟器回归实测）:
 *   服务端列举失败后 COS 页回退本地索引, 对最多 300 个 key 并发 head();
 *   旧的 getCredentials「失败不缓存」让每个 head 各自走完三通道换密钥,
 *   一次进页面 4.3 秒内打出 600 条 [TCG_COS] STS HTTP 401。
 *
 * 防线:
 *   S1 single-flight: 同一 intent 的并发展密钥只发一轮请求
 *   S2 失败负缓存: 15 秒窗口内复用同一错误, 不再打网络
 *   S3 不同 intent 互不污染
 *   S4 clearCredentials / setLinkKey 必须清空负缓存(重登后立即可用)
 *   S5 成功路径仍只发一次请求并命中缓存
 *   S6 本地配置类错误(缺 linkKey / 缺端点)不打网络、也不做负缓存
 *   S7 COS 页本地兜底: 300 个 key 的 head 校验改为 8 路并发, 且校验数量不变
 *
 * 运行: node tests/test_v103531_cos_storm.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const TRANSPORT = path.join(ROOT, 'js/14-cos-transport.js');
const BROWSER = path.join(ROOT, 'js/16-cos-browser.js');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name + (extra ? ' | ' + extra : '')); console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 14-cos-transport.js 沙箱 ---------------- */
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
        trace.push({ idx, method: x.method, url: x.url });
        const st = steps[idx] || steps[steps.length - 1] || { status: 500, body: '' };
        if (st.error) { if (x.onerror) x.onerror(); return; }
        if (st.timeout) { if (x.ontimeout) x.ontimeout(); return; }
        // 异步回调: 让并发展密钥真的同时"在途"
        setTimeout(() => {
          x.readyState = 4; x.status = st.status; x.responseText = st.body || '';
          if (x.onreadystatechange) x.onreadystatechange();
        }, 1);
      }
    };
    return x;
  };
}

function buildTransport(opts) {
  const o = opts || {};
  const trace = [];
  const ctx = {
    console: { warn() {}, log() {}, error() {} },
    Promise, JSON, Date, Math, String, Number, Object, Array, Error, RegExp,
    setTimeout, clearTimeout, encodeURIComponent, encodeURI, parseInt,
    TCG_CONFIG: o.noEndpoint ? {} : { COS_STS_ENDPOINT: 'https://sts.example.com/cos-sts', COS_BUCKET: 'bkt', COS_REGION: 'ap-shanghai' }
  };
  ctx.XMLHttpRequest = makeXhrFactory(o.steps || [{ status: 401, body: '' }], trace);
  ctx.fetch = function () { return Promise.reject(new Error('[TCG_COS] STS HTTP 401')); };
  ctx.window = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(TRANSPORT, 'utf8'), ctx, { filename: TRANSPORT });
  return { cos: ctx.TCG_COS, trace };
}

const run = (p) => p.then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, error: e }));

const OK_BODY = JSON.stringify({
  code: 0, tmpSecretId: 'id', tmpSecretKey: 'key', sessionToken: 'tok',
  startTime: 1760000000, expiredTime: Math.floor(Date.now() / 1000) + 3600,
  bucket: 'bkt', region: 'ap-shanghai'
});

(async function main() {

  /* ---------------- S1/S2 失败风暴 ---------------- */
  section('S1/S2 并发改密钥失败：只发一轮请求 + 失败负缓存');
  {
    const h = buildTransport();  // 默认全 401
    h.cos.setLinkKey('LK-1');
    // 30 个 head 同时换密钥(模拟 COS 页一次性拉起整批校验)
    const rs = await Promise.all(Array.from({ length: 30 }, () => run(h.cos.getCredentials('ro'))));
    check('S1.1 30 个并发全部失败', rs.every((r) => r.ok === false));
    check('S1.2 错误信息如实上报 STS 401', rs.every((r) => /STS HTTP 401/.test(r.error.message)), rs[0].error && rs[0].error.message);
    check('S1.3 只走一轮降级链(3 次请求), 不是 30 轮', h.trace.length === 3, 'n=' + h.trace.length);

    const after = h.trace.length;
    const again = await Promise.all(Array.from({ length: 10 }, () => run(h.cos.getCredentials('ro'))));
    check('S2.1 负缓存窗口内继续如实失败', again.every((r) => r.ok === false && /STS HTTP 401/.test(r.error.message)));
    check('S2.2 负缓存窗口内零新增网络请求', h.trace.length === after, 'n=' + h.trace.length);
  }

  /* ---------------- S3 不同 intent 互不污染 ---------------- */
  section('S3 不同 intent 的失败互不污染');
  {
    const h = buildTransport();
    h.cos.setLinkKey('LK-2');
    await run(h.cos.getCredentials('ro'));
    const base = h.trace.length;
    await run(h.cos.getCredentials('rw'));
    check('S3.1 ro 失败不影响 rw 独立换密钥', h.trace.length > base, 'base=' + base + ' now=' + h.trace.length);
  }

  /* ---------------- S4 清缓存后可立即重试 ---------------- */
  section('S4 clearCredentials / setLinkKey 清空负缓存');
  {
    const hFailedThenOk = (body) => {
      let n = 0;
      const steps = [];
      for (let i = 0; i < 3; i++) steps.push({ status: 401, body: '' });
      steps.push({ status: 200, body });
      const ctxTrace = [];
      const h = (function () {
        const trace = ctxTrace;
        const ctx = {
          console: { warn() {}, log() {} },
          Promise, JSON, Date, Math, String, Number, Object, Array, Error, RegExp,
          setTimeout, clearTimeout, encodeURIComponent, encodeURI, parseInt,
          TCG_CONFIG: { COS_STS_ENDPOINT: 'https://sts.example.com/cos-sts', COS_BUCKET: 'b', COS_REGION: 'r' }
        };
        ctx.XMLHttpRequest = (function () {
          let i = 0;
          return function () {
            const idx = i++;
            const x = {
              readyState: 0, status: 0, responseText: '', headers: {}, timeout: 0,
              open(m, u) { x.method = m; x.url = u; },
              setRequestHeader() {}, onreadystatechange: null,
              send() {
                trace.push(idx);
                const st = steps[Math.min(idx, steps.length - 1)];
                setTimeout(() => {
                  x.readyState = 4; x.status = st.status; x.responseText = st.body;
                  if (x.onreadystatechange) x.onreadystatechange();
                }, 1);
              }
            };
            return x;
          };
        })();
        ctx.fetch = () => Promise.reject(new Error('[TCG_COS] STS HTTP 401'));
        ctx.window = ctx; ctx.self = ctx;
        vm.createContext(ctx);
        vm.runInContext(fs.readFileSync(TRANSPORT, 'utf8'), ctx, { filename: TRANSPORT });
        return { cos: ctx.TCG_COS, trace };
      })();
      return h;
    };

    const h1 = hFailedThenOk(OK_BODY);
    h1.cos.setLinkKey('LK-3');
    await run(h1.cos.getCredentials('ro'));
    h1.cos.setLinkKey('LK-3b');           // 重新登录注入身份
    const r = await run(h1.cos.getCredentials('ro'));
    check('S4.1 setLinkKey 清空负缓存后能重新取到凭证', r.ok === true && !!(r.value && r.value.credentials));

    const h2 = buildTransport();
    h2.cos.setLinkKey('LK-4');
    await run(h2.cos.getCredentials('ro'));
    const n0 = h2.trace.length;
    h2.cos.clearCredentials();
    await run(h2.cos.getCredentials('ro'));
    check('S4.2 clearCredentials 清空负缓存后重新发请求', h2.trace.length > n0, 'n0=' + n0 + ' now=' + h2.trace.length);
  }

  /* ---------------- S5 成功路径 ---------------- */
  section('S5 成功路径仍是单次请求 + 缓存复用');
  {
    const trace = [];
    const ctx = {
      console: { warn() {}, log() {} },
      Promise, JSON, Date, Math, String, Number, Object, Array, Error, RegExp,
      setTimeout, clearTimeout, encodeURIComponent, encodeURI, parseInt,
      TCG_CONFIG: { COS_STS_ENDPOINT: 'https://sts.example.com/cos-sts', COS_BUCKET: 'b', COS_REGION: 'r' }
    };
    ctx.XMLHttpRequest = (function () {
      return function () {
        const x = {
          readyState: 0, status: 0, responseText: '', timeout: 0,
          open() {}, setRequestHeader() {}, onreadystatechange: null,
          send() {
            trace.push(1);
            setTimeout(() => {
              x.readyState = 4; x.status = 200; x.responseText = OK_BODY;
              if (x.onreadystatechange) x.onreadystatechange();
            }, 1);
          }
        };
        return x;
      };
    })();
    ctx.fetch = () => Promise.reject(new Error('no fetch'));
    ctx.window = ctx; ctx.self = ctx;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(TRANSPORT, 'utf8'), ctx, { filename: TRANSPORT });
    const cos = ctx.TCG_COS;
    cos.setLinkKey('LK-5');
    const rs = await Promise.all(Array.from({ length: 20 }, () => run(cos.getCredentials('rw'))));
    check('S5.1 20 个并发全部成功', rs.every((r) => r.ok === true));
    check('S5.2 只发一次 STS 请求', trace.length === 1, 'n=' + trace.length);
    const rs2 = await Promise.all(Array.from({ length: 5 }, () => run(cos.getCredentials('rw'))));
    check('S5.3 后续调用命中凭证缓存', trace.length === 1 && rs2.every((r) => r.ok === true), 'n=' + trace.length);
  }

  /* ---------------- S6 本地配置类错误 ---------------- */
  section('S6 缺 linkKey / 缺端点：不打网络、不做负缓存');
  {
    const h = buildTransport();
    const r1 = await run(h.cos.getCredentials('ro'));
    const r2 = await run(h.cos.getCredentials('ro'));
    check('S6.1 缺 linkKey 错误可读', r1.ok === false && /缺 linkKey/.test(r1.error.message), r1.error && r1.error.message);
    check('S6.2 本地判断不打网络', h.trace.length === 0, 'n=' + h.trace.length);
    check('S6.3 注入身份后立刻可用(未被负缓存挡住)', await (async () => {
      // 端点/身份仍在, 这里只验证不是被负缓存直接拒绝: 注入后应产生至少一次网络请求
      h.cos.setLinkKey('LK-6');
      await run(h.cos.getCredentials('ro'));
      return h.trace.length > 0;
    })());
    void r2;
  }

  /* ---------------- S7 COS 页 head 并发门槛 ---------------- */
  section('S7 COS 本地兜底：head 校验 8 路并发, 数量不变');
  {
    const vehicles = [];
    for (let v = 0; v < 60; v++) {
      const photos = [];
      for (let p = 0; p < 5; p++) photos.push('vehicle_images/V' + v + '/' + p + '.jpeg');
      vehicles.push({ photoPaths: photos, videoPaths: [] });
    }
    let inflight = 0, peak = 0, heads = 0;
    const win = {
      TCG_CONFIG: { MEDIA_COS_BASE: 'https://bucket.cos.ap-shanghai.myqcloud.com' },
      State: { vehicles: vehicles },
      MediaLibrary: undefined,
      TCG_COS: {
        listObjects: () => Promise.reject(new Error('TCG_COS_LIST_UNSUPPORTED')),
        head: () => {
          heads++; inflight++; peak = Math.max(peak, inflight);
          return new Promise((res) => setTimeout(() => { inflight--; res({ exists: true, size: 1024 }); }, 1));
        },
        publicUrl: (k) => 'https://bucket.cos.ap-shanghai.myqcloud.com/' + k
      },
      showToast() {}, showScreen() {},
      document: makeMiniDom()
    };
    win.window = win;
    vm.createContext(win);
    vm.runInContext(fs.readFileSync(BROWSER, 'utf8'), win, { filename: BROWSER });
    win.CosBrowser.refresh();
    await sleep(400);
    check('S7.1 300 个 key 全部被 head 校验', heads === 300, 'heads=' + heads);
    check('S7.2 峰值并发不超过 8 路', peak <= 8, 'peak=' + peak);
    check('S7.3 峰值至少达到 4 路(确实是并发而非串行)', peak >= 4, 'peak=' + peak);
  }

  /* ---------------- 静态门禁 ---------------- */
  section('静态门禁');
  {
    const t = fs.readFileSync(TRANSPORT, 'utf8');
    const b = fs.readFileSync(BROWSER, 'utf8');
    check('G1 存在 15s 失败负缓存窗口', /CRED_FAIL_TTL\s*=\s*15000/.test(t));
    check('G2 存在 single-flight 在途表', /_credInflight\[intent\]\s*=\s*pending/.test(t));
    check('G3 负缓存被 clearCredentials/setLinkKey 清空',
      /function clearCredentials\(\)[\s\S]{0,200}_credFailCache\s*=\s*\{\}/.test(t) &&
      /function setLinkKey\([\s\S]{0,200}_credFailCache\s*=\s*\{\}/.test(t));
    check('G4 COS 页不再整批 Promise.all 300 个 head', !/Promise\.all\(keys\.slice\(0,\s*300\)/.test(b));
    check('G5 COS 页 8 路并发常量存在', /HEAD_CONCURRENCY\s*=\s*8/.test(b));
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

/* 迷你 DOM：够 16-cos-browser.js 初始化用（它只取容器元素与 innerHTML） */
function makeMiniDom() {
  const els = {};
  function el(id) {
    if (!els[id]) {
      els[id] = {
        id: id, innerHTML: '', value: '', textContent: '', style: {}, dataset: {},
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        addEventListener() {}, removeEventListener() {}, appendChild() {}, querySelector() { return null; },
        querySelectorAll() { return []; }
      };
    }
    return els[id];
  }
  return {
    _els: els,
    getElementById: el,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => el('tmp' + Math.random()),
    addEventListener() {}, body: el('body'), documentElement: el('html')
  };
}
