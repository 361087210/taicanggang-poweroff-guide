/* ===========================================================
 * 模块: tests/test_v10291_cos_runtime.js — COS 门面与入口运行时测试 (V10.29.1)
 * -----------------------------------------------------------
 * 目的: 契约测试(test_cos_contract.js)只做静态文本断言; 本测试把
 *       js/14-cos-transport.js 与 js/15-cos-sync.js 真正装载执行, 覆盖
 *       凭证缓存/刷新、key 契约、三端适配器分支、上传入口的全部守卫。
 * 方式: vm.runInContext + 极简 window/document/fetch/COS/cordova 桩,
 *       c8 可按文件名归因(不经 JSDOM window.eval)。
 * =========================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
let pass = 0, fail = 0; const failures = [];
async function t(name, fn) {
  try { await fn(); pass++; }
  catch (e) { fail++; failures.push(name + ' -> ' + (e && e.message || e)); }
}

// ---------- 极简 DOM 桩 ----------
function makeEl(id) {
  const el = {
    id, style: {}, children: [], textContent: '', innerHTML: '',
    className: '',
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    handlers: {},
    addEventListener(ev, h) { this.handlers[ev] = h; },
    appendChild(c) { this.children.push(c); c.parent = this; return c; },
    value: '', files: [],
  };
  return el;
}
function makeDocument() {
  const byId = {};
  const body = makeEl('body');
  const doc = {
    readyState: 'complete', body, _domHandlers: {},
    getElementById(id) {
      if (byId[id]) return byId[id];
      const walk = (n) => { if (n.id === id) return n; for (const c of n.children) { const r = walk(c); if (r) return r; } return null; };
      return body ? walk(body) : null;
    },
    createElement(tag) { const e = makeEl(tag); e.tagName = tag; return e; },
    addEventListener(ev, h) { doc._domHandlers[ev] = h; },
    _reg(id) { const e = makeEl(id); byId[id] = e; return e; },
  };
  return doc;
}

// ---------- 装载 14-cos-transport ----------
function loadTransport(opts) {
  opts = opts || {};
  const win = {
    TCG_CONFIG: Object.assign({
      COS_BUCKET: 'bkt', COS_REGION: 'rgn', COS_PUBLIC_READ: true,
      COS_STS_ENDPOINT: 'https://sts.example/sts', MEDIA_COS_BASE: 'https://cos.example/',
    }, opts.cfg || {}),
  };
  if (opts.cordova) win.cordova = opts.cordova;
  if (opts.COS) win.COS = opts.COS;
  if (opts.subtle === false) win.crypto = {}; else win.crypto = { subtle: { digest: async () => new Uint8Array([0xde, 0xad, 0xbe, 0xef]).buffer } };
  win.fetch = opts.fetch || (async () => { throw new Error('fetch should not be called'); });
  const ctx = vm.createContext({ window: win, console, Date, Math, JSON, Promise, Array, Uint8Array, Error, String, Number, encodeURIComponent });
  // 门面内部直接引用 fetch/crypto/encodeURIComponent 等全局
  ctx.fetch = win.fetch; ctx.crypto = win.crypto; ctx.Promise = Promise;
  new vm.Script(read('js/14-cos-transport.js'), { filename: path.join(ROOT, 'js/14-cos-transport.js') }).runInContext(ctx);
  return { win, cos: win.TCG_COS };
}

const CRED = { tmpSecretId: 'AKIDtmp', tmpSecretKey: 'k', token: 'tok', expiredTime: Math.floor(Date.now() / 1000) + 900 };
function okFetch(extra) {
  const calls = [];
  const f = async (url, init) => { calls.push({ url, init }); return { ok: true, json: async () => Object.assign({ credentials: CRED, serverTime: Math.floor(Date.now() / 1000) - 5 }, extra || {}) }; };
  f.calls = calls;
  return f;
}
function mkCOS(behaviour) {
  const calls = [];
  function COS() { }
  COS.prototype._rec = function (m, p, cb) { calls.push({ m, p }); const b = (behaviour && behaviour[m]) || {}; setTimeout(() => cb(b.err || null, b.data || { ETag: '"e"', headers: {} }), 0); };
  COS.prototype.putObject = function (p, cb) { this._rec('putObject', p, cb); };
  COS.prototype.sliceUploadFile = function (p, cb) { this._rec('sliceUploadFile', p, cb); };
  COS.prototype.headObject = function (p, cb) { this._rec('headObject', p, cb); };
  COS.prototype.deleteObject = function (p, cb) { this._rec('deleteObject', p, cb); };
  COS.prototype.getObjectUrl = function (p, cb) { this._rec('getObjectUrl', p, cb || function () { }); };
  COS.calls = calls;
  return COS;
}

(async function main() {
  // ============ 14-cos-transport.js ============
  console.log('\n== 14-cos-transport: 适配器判定 ==');
  await t('浏览器环境 → js 适配器', async () => {
    const { cos } = loadTransport({ COS: mkCOS() });
    assert.strictEqual(cos.signGetUrl('k').then.constructor, Promise.prototype.then.constructor);
  });
  await t('浏览器缺少 cos-js-sdk → head 时抛错', async () => {
    const { cos } = loadTransport({ COS: undefined, fetch: okFetch() });
    await assert.rejects(cos.head('k'), /缺少 cos-js-sdk-v5/);
  });
  await t('Cordova 环境缺少原生插件 → 抛错', async () => {
    const { cos } = loadTransport({ cordova: { platformId: 'android' }, fetch: okFetch() });
    cos.setLinkKey('LK');
    await assert.rejects(cos.upload({ key: 'k' }), /缺少 cordova-plugin-tcg-cos/);
  });

  console.log('\n== 14-cos-transport: 凭证 ==');
  await t('未配置 STS 端点 → 拒绝', async () => {
    const { cos } = loadTransport({ cfg: { COS_STS_ENDPOINT: '' } });
    cos.setLinkKey('lk');
    await assert.rejects(cos.getCredentials('rw'), /未配置 COS_STS_ENDPOINT/);
  });
  await t('缺 linkKey → 拒绝(不降级为匿名)', async () => {
    const { cos } = loadTransport({ fetch: okFetch() });
    await assert.rejects(cos.getCredentials('rw'), /缺 linkKey/);
  });
  await t('正常换证: 表单 POST 简单请求(无自定义头/无预检), 缓存复用, serverTime 偏移', async () => {
    const fetch = okFetch();
    const { cos } = loadTransport({ fetch });
    cos.setLinkKey('LK');
    const c1 = await cos.getCredentials('rw');
    const c2 = await cos.getCredentials('rw');
    assert.strictEqual(fetch.calls.length, 1, 'TTL 内应复用缓存');
    const init = fetch.calls[0].init;
    /* V10.29.9 契约: 取密钥必须走 CORS 简单请求 —— 线上函数 URL 对 OPTIONS 预检
     * 一律短路(不返回 Access-Control-Allow-*), 只要请求带自定义头, 真机 WebView 就会
     * 因预检失败而中断, 症状正是“组长手机端传不上去”。此断言是该回归的守门人。 */
    assert.strictEqual(init.method, 'POST', '应使用 POST');
    assert.ok(/application\/x-www-form-urlencoded/.test(init.headers['Content-Type']), '必须是表单简单请求');
    assert.strictEqual(init.body, 'lk=LK', '凭据放 body, 不进 URL');
    assert.deepStrictEqual(Object.keys(init.headers), ['Content-Type'], '不得携带任何自定义头(否则触发预检)');
    assert.strictEqual(c1.bucket, 'bkt'); assert.strictEqual(c1.region, 'rgn');
    assert.ok(Math.abs(c1.timeOffset + 5) <= 1, 'serverTime 偏移应约 -5s');
    assert.strictEqual(c2, c1);
  });

  await t('tcg 令牌通道同样先走表单 POST', async () => {
    const fetch = okFetch();
    const { cos } = loadTransport({ fetch });
    cos.setStsOverride({ url: 'https://sts.example/sts', token: 'TOK' });
    await cos.getCredentials('rw');
    const init = fetch.calls[0].init;
    assert.strictEqual(init.method, 'POST');
    assert.strictEqual(init.body, 't=TOK');
    assert.deepStrictEqual(Object.keys(init.headers), ['Content-Type']);
  });
  await t('setLinkKey 清空缓存; 临近过期自动刷新', async () => {
    const fetch = okFetch();
    const { cos } = loadTransport({ fetch });
    cos.setLinkKey('LK');
    await cos.getCredentials('rw');
    cos.setLinkKey('LK2');                       // 换 key 必须重新换证
    await cos.getCredentials('rw');
    assert.strictEqual(fetch.calls.length, 2);
    // 手动把缓存改为即将过期, 验证 -60s 阈值触发刷新
    const cred = await cos.getCredentials('rw');
    cred.expiredAt = Math.floor(Date.now() / 1000) + 30;
    await cos.getCredentials('rw');
    assert.strictEqual(fetch.calls.length, 3, '距过期 <60s 应刷新');
  });
  await t('ro 与 rw 意图分别缓存', async () => {
    const fetch = okFetch();
    const { cos } = loadTransport({ fetch });
    cos.setLinkKey('LK');
    await cos.getCredentials('rw'); await cos.getCredentials('ro');
    assert.strictEqual(fetch.calls.length, 2, '两种意图各取一次, 各自缓存');
    assert.deepStrictEqual(fetch.calls.map(c => c.init.body), ['lk=LK', 'lk=LK']);
  });
  /* V10.35.0 行为变更(三向实测驱动): 旧实现把"表单 POST 回 401/403"直接判定为身份无效并终止。
   * 实际线上旧版 sts-service 只做 JSON.parse, 表单 body 解析为空 → 把"没带 linkKey"当身份无效回 401,
   * 于是可用的 header 通道永远没机会执行, 资源库/车型详情上传全部 401。
   * 现契约: 表单 → 无预检 JSON(text/plain, 不触发 CORS 预检) → header 三级降级,
   * 任一通道成功即止; 全部失败时如实抛出最后一个错误, 不得伪装成功。 */
  await t('表单通道遇到网络错误时回退到无预检 JSON 通道', async () => {
    let n = 0; const calls = [];
    const fetch = async (url, init) => {
      n++; calls.push(init);
      if (n === 1) throw new Error('network down');
      return { ok: true, status: 200, json: async () => ({ credentials: CRED, serverTime: Math.floor(Date.now() / 1000) }) };
    };
    const { cos } = loadTransport({ fetch });
    cos.setLinkKey('LK');
    await cos.getCredentials('rw');
    assert.strictEqual(n, 2, '表单失败后应换通道重试一次');
    assert.match(String(calls[1].headers['Content-Type']), /text\/plain/, '第二通道用 text/plain 规避 CORS 预检');
    assert.match(String(calls[1].body), /"linkKey":"LK"/, '第二通道 body 为服务端可直接 JSON.parse 的明文 JSON');
  });

  await t('新增 text/plain 通道: 无预检且服务端可解析(线上旧版亦然)', async () => {
    const calls = [];
    const fetch = async (url, init) => {
      calls.push(init);
      if (calls.length === 1) return { ok: false, status: 401 };   // 模拟旧服务端解析不了表单
      return { ok: true, status: 200, json: async () => ({ credentials: CRED, serverTime: Math.floor(Date.now() / 1000) }) };
    };
    const { cos } = loadTransport({ fetch });
    cos.setLinkKey('LK');
    const c = await cos.getCredentials('rw');
    assert.ok(c && (c.tmpSecretId || c.sessionToken || c.credentials), '应拿到可用凭证对象');
    assert.strictEqual(calls.length, 2, '表单 401 后应继续尝试下一通道');
    assert.strictEqual(calls[1].method, 'POST');
    assert.match(String(calls[1].headers['Content-Type']), /text\/plain/);
    assert.ok(!('X-Link-Key' in calls[1].headers), '不做自定义头, 避免触发 OPTIONS 预检');
  });

  await t('401/403 允许换通道重试, 但不得把身份无效伪装为成功', async () => {
    let n = 0;
    const { cos } = loadTransport({ fetch: async () => { n++; return { ok: false, status: 403 }; } });
    cos.setLinkKey('LK');
    await assert.rejects(cos.getCredentials('rw'), /STS HTTP 403/);
    assert.ok(n > 1, '应把降级链走完再失败');
    assert.ok(n <= 3, '降级链有上限, 不允许无限重试');
  });

  await t('STS HTTP 非 2xx / 无 credentials → 拒绝', async () => {
    const { cos } = loadTransport({ fetch: async () => ({ ok: false, status: 403 }) });
    cos.setLinkKey('LK');
    await assert.rejects(cos.getCredentials('rw'), /STS HTTP 403/);
    const { cos: c2 } = loadTransport({ fetch: async () => ({ ok: true, json: async () => ({}) }) });
    c2.setLinkKey('LK');
    await assert.rejects(c2.getCredentials('rw'), /无 credentials/);
  });
  await t('凭证与 linkKey 不落 localStorage', async () => {
    const store = {};
    const { cos } = loadTransport({ fetch: okFetch() });
    cos.setLinkKey('SECRET_LK');
    await cos.getCredentials('rw');
    assert.deepStrictEqual(store, {});   // 门面从不触碰持久化存储
    const codeNoComment = read('js/14-cos-transport.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.strictEqual(codeNoComment.includes('localStorage'), false, '非注释代码不得引用 localStorage');
    assert.strictEqual(codeNoComment.includes('_linkKey'), true);
  });

  console.log('\n== 14-cos-transport: key 契约 ==');
  {
    const { cos } = loadTransport({});
    await t('照片: relPath 已带 vehicle_images 前缀 → 原样', () => {
      assert.strictEqual(cos.buildKey({ category: 'photo', relPath: 'vehicle_images/车型A/p_1.jpg' }), 'vehicle_images/车型A/p_1.jpg');
    });
    await t('照片: relPath 不带前缀 → 补前缀; ../ 被清除', () => {
      assert.strictEqual(cos.buildKey({ category: 'photo', relPath: '/车型A/p_1.jpg' }), 'vehicle_images/车型A/p_1.jpg');
      assert.strictEqual(cos.buildKey({ category: 'photo', relPath: '../../etc/x.jpg' }), 'vehicle_images/etc/x.jpg');
    });
    await t('照片: modelSlug 保留中文/括号目录名(与仓库目录一致), 仅文件名清洗', () => {
      assert.strictEqual(cos.buildKey({ category: 'photo', modelSlug: '车型A', name: '我的 照片(1).jpg' }), 'vehicle_images/车型A/______1_.jpg');
      assert.strictEqual(cos.buildKey({ category: 'photo', modelSlug: '上汽名爵(赛博斯特)', name: 'a.jpg' }), 'vehicle_images/上汽名爵(赛博斯特)/a.jpg');
      assert.strictEqual(cos.buildKey({ category: 'photo', modelSlug: '_共享', name: 'a.jpg' }), 'vehicle_images/_共享/a.jpg');
    });
    await t('照片: 目录名禁路径分隔符与 .. 穿越, 清洗后为空则拒绝', () => {
      const trav = cos.buildKey({ category: 'photo', modelSlug: '../../etc', name: 'a.jpg' });
      const segs = trav.split('/');
      assert.deepStrictEqual(segs, ['vehicle_images', '____etc', 'a.jpg'], '恰三段且无空段/..: ' + trav);
      assert.throws(() => cos.buildKey({ category: 'photo', modelSlug: '///', name: 'a.jpg' }), /清洗后为空/);
    });
    await t('照片: 缺 slug 与 relPath → 拒绝(防别名歧义)', () => {
      assert.throws(() => cos.buildKey({ category: 'photo', name: 'x.jpg' }), /缺少 modelSlug/);
    });
    await t('视频: 落 media-library/baseline/<asset>', () => {
      assert.strictEqual(cos.buildKey({ category: 'video', assetName: 'tcgv_abc123.mp4' }), 'media-library/baseline/tcgv_abc123.mp4');
    });
    await t('视频: 缺 assetName → 拒绝', () => {
      assert.throws(() => cos.buildKey({ category: 'video' }), /缺少 assetName/);
    });
    await t('key 不引入 hash 前缀或 vehicle_videos 目录', () => {
      const code = read('js/14-cos-transport.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      assert.strictEqual(/['"]vehicle_videos\//.test(code), false, '代码中不得出现 vehicle_videos/ 字面量');
    });
  }

  console.log('\n== 14-cos-transport: JS 适配器上传/HEAD/删除 ==');
  await t('小文件 putObject, 大文件 sliceUploadFile; 带 sha256 元数据', async () => {
    const COS = mkCOS();
    const { cos } = loadTransport({ COS, fetch: okFetch() });
    cos.setLinkKey('LK');
    const small = { size: 1024, arrayBuffer: async () => new ArrayBuffer(8) };
    const r1 = await cos.upload({ key: 'k1', blob: small, sha256: 'h1', mime: 'image/jpeg' });
    assert.ok(r1.etag);
    const big = { size: 6 * 1024 * 1024, arrayBuffer: async () => new ArrayBuffer(8) };
    await cos.upload({ key: 'k2', blob: big, sha256: 'h2' });
    assert.deepStrictEqual(COS.calls.map(c => c.m), ['putObject', 'sliceUploadFile']);
    assert.strictEqual(COS.calls[0].p.Headers['x-cos-meta-sha256'], 'h1');
    assert.strictEqual(COS.calls[0].p.Key, 'k1');
    assert.strictEqual(COS.calls[0].p.Bucket, 'bkt');
  });
  await t('上传失败 → 带方法名的错误', async () => {
    const { cos } = loadTransport({ COS: mkCOS({ putObject: { err: { message: 'denied' } } }), fetch: okFetch() });
    cos.setLinkKey('LK');
    await assert.rejects(cos.upload({ key: 'k', blob: { size: 1 } }), /putObject: denied/);
  });
  await t('head: 存在 / 404 不抛错', async () => {
    const COS = mkCOS({ headObject: { data: { ETag: '"x"', headers: { 'x-cos-meta-sha256': 'abc', 'content-length': '12' } } } });
    let { cos } = loadTransport({ COS, fetch: okFetch() });
    cos.setLinkKey('LK');
    const h = await cos.head('k');
    assert.deepStrictEqual([h.exists, h.sha256, h.size], [true, 'abc', 12]);
    ({ cos } = loadTransport({ COS: mkCOS({ headObject: { err: { statusCode: 404 } } }), fetch: okFetch() }));
    cos.setLinkKey('LK');
    assert.strictEqual((await cos.head('k')).exists, false);
  });
  await t('remove: 成功 / 404 幂等 / 其他错误抛出', async () => {
    let { cos } = loadTransport({ COS: mkCOS({}), fetch: okFetch() });
    cos.setLinkKey('LK');
    assert.strictEqual((await cos.remove('k')).ok, true);
    ({ cos } = loadTransport({ COS: mkCOS({ deleteObject: { err: { statusCode: 404 } } }), fetch: okFetch() }));
    cos.setLinkKey('LK');
    const r = await cos.remove('k');
    assert.deepStrictEqual([r.ok, r.alreadyAbsent], [true, true]);
    ({ cos } = loadTransport({ COS: mkCOS({ deleteObject: { err: { statusCode: 403, message: 'forbidden' } } }), fetch: okFetch() }));
    cos.setLinkKey('LK');
    await assert.rejects(cos.remove('k'), /deleteObject: forbidden/);
  });
  await t('D3 公有读: signGetUrl/readUrl 直链, 不请求 STS', async () => {
    let n = 0;
    const { cos } = loadTransport({ fetch: async () => { n++; return { ok: true, json: async () => ({}) }; } });
    assert.strictEqual(await cos.signGetUrl('vehicle_images/A/中文 1.jpg'), 'https://cos.example/vehicle_images/A/%E4%B8%AD%E6%96%87%201.jpg');
    assert.strictEqual(cos.readUrl('k'), 'https://cos.example/k');
    assert.strictEqual(n, 0, '公有读不应触发 STS');
  });
  await t('私有桶(COS_PUBLIC_READ=false): signGetUrl 走 STS + getObjectUrl', async () => {
    const COS = mkCOS({ getObjectUrl: { data: { Url: 'https://signed' } } });
    const { cos } = loadTransport({ COS, cfg: { COS_PUBLIC_READ: false }, fetch: okFetch() });
    cos.setLinkKey('LK');
    assert.strictEqual(await cos.signGetUrl('k'), 'https://signed');
    assert.strictEqual(COS.calls[0].m, 'getObjectUrl');
  });
  await t('MEDIA_COS_BASE 为空 → 直链为空串而非 undefined', () => {
    const { cos } = loadTransport({ cfg: { MEDIA_COS_BASE: '' } });
    assert.strictEqual(cos.publicUrl('k'), '');
  });
  await t('sha256Hex: SubtleCrypto → hex; 不可用 → 拒绝', async () => {
    const { cos } = loadTransport({});
    assert.strictEqual(await cos.sha256Hex({ arrayBuffer: async () => new ArrayBuffer(4) }), 'deadbeef');
    const { cos: c2 } = loadTransport({ subtle: false });
    await assert.rejects(c2.sha256Hex({ arrayBuffer: async () => new ArrayBuffer(4) }), /无 SubtleCrypto/);
  });

  console.log('\n== 14-cos-transport: Cordova 原生适配器 ==');
  {
    const rec = [];
    const plugin = {
      upload: (p, ok, bad, prog) => { rec.push(['upload', p]); prog && prog({ percent: 0.5 }); ok({ etag: 'n' }); },
      head: (p, ok) => { rec.push(['head', p]); ok({ exists: true }); },
      remove: (p, ok) => { rec.push(['remove', p]); ok({ ok: true }); },
      signGetUrl: (p, ok) => { rec.push(['sign', p]); ok({ url: 'https://native' }); },
      abort: (id, ok) => { rec.push(['abort', id]); ok({}); },
    };
    const cordova = { platformId: 'android', plugins: { TcgCos: plugin } };
    const { cos } = loadTransport({ cordova, cfg: { COS_PUBLIC_READ: false }, fetch: okFetch() });
    cos.setLinkKey('LK');
    await t('native upload 透传 filePath/onProgress', async () => {
      const r = await cos.upload({ key: 'k', filePath: '/tmp/a.jpg', onProgress: () => { } });
      assert.strictEqual(r.etag, 'n');
      assert.strictEqual(rec[0][1].filePath, '/tmp/a.jpg');
    });
    await t('native head/remove/signGetUrl/abort 走插件', async () => {
      assert.strictEqual((await cos.head('k')).exists, true);
      assert.strictEqual((await cos.remove('k')).ok, true);
      assert.strictEqual(await cos.signGetUrl('k'), 'https://native');
      await cos.abort('up1');
      assert.deepStrictEqual(rec.map(r => r[0]), ['upload', 'head', 'remove', 'sign', 'abort']);
    });
    await t('native upload 失败 → 包装为 Error', async () => {
      const bad = { platformId: 'ios', plugins: { TcgCos: { upload: (p, ok, no) => no(new Error('io')) } } };
      const { cos: c2 } = loadTransport({ cordova: bad, cfg: { COS_PUBLIC_READ: false }, fetch: okFetch() });
      c2.setLinkKey('LK');
      await assert.rejects(c2.upload({ key: 'k' }), /native upload: io/);
    });
    await t('JS 适配器 abort 直接 resolve', async () => {
      const { cos: c3 } = loadTransport({ COS: mkCOS() });
      await c3.abort('x');
    });
  }

  // ============ 15-cos-sync.js ============
  console.log('\n== 15-cos-sync: 入口守卫 ==');
  function loadSync(opts) {
    opts = opts || {};
    const doc = makeDocument();
    const menu = doc._reg('menu-cos-upload');
    const win = {
      TCG_CONFIG: Object.assign({ COS_PRIMARY_ENABLED: true, COS_STS_ENDPOINT: 'https://sts.example/sts' }, opts.cfg || {}),
      TCG_COS: opts.TCG_COS === undefined ? { buildKey: (o) => (o.category === 'video' ? 'media-library/baseline/' + o.assetName : 'vehicle_images/' + o.modelSlug + '/' + o.name),
        sha256Hex: async () => '0123456789abcdef0123', upload: opts.upload || (async () => ({})) } : opts.TCG_COS,
      localStorage: { _d: {}, getItem(k) { return this._d[k] || null; }, setItem(k, v) { this._d[k] = String(v); } },
      VEHICLES: [{ id: 'v1', display: '车型甲' }],
    };
    const ctx = vm.createContext({
      window: win, document: doc, console, Math, JSON, String, Array, Object, Date, Promise, Error, crypto: {},
      showToast: (m) => { (ctx._toasts = ctx._toasts || []).push(m); },
      isLeader: () => opts.leader !== false,
      registryAdd: opts.registryAdd === undefined ? (rec) => { (ctx._reg = ctx._reg || []).push(rec); } : opts.registryAdd,
    });
    win.TCG_MEDIA_PATHS = { folderNameForVehicle: (v) => '甲目录' };
    ctx.localStorage = win.localStorage;
    new vm.Script(read('js/15-cos-sync.js'), { filename: path.join(ROOT, 'js/15-cos-sync.js') }).runInContext(ctx);
    return { ctx, doc, menu, sync: win.CosSync, win };
  }
  await t('开关关闭 → 入口隐藏; 打开 → 显示; 无元素不崩', () => {
    let s = loadSync({ cfg: { COS_PRIMARY_ENABLED: false } });
    s.sync.applyVisibility();
    assert.strictEqual(s.menu.style.display, 'none');
    s = loadSync({});
    s.sync.applyVisibility();
    assert.strictEqual(s.menu.style.display, '');
    s.win.TCG_CONFIG.COS_PRIMARY_ENABLED = false; s.sync.applyVisibility();
    assert.strictEqual(s.menu.style.display, 'none');
    assert.doesNotThrow(() => { const x = loadSync({}); x.doc.body = null; x.doc.getElementById = () => null; x.sync.applyVisibility(); });
  });
  await t('门面未加载 → 提示并返回', () => {
    const s = loadSync({ TCG_COS: null });
    s.sync.open();
    assert.ok(/门面未加载/.test(s.ctx._toasts[0]));
    assert.strictEqual(s.doc.getElementById('cos-sync-modal'), null);
  });
  await t('非组长 → 拒绝(入口虽可见但操作被拦)', () => {
    const s = loadSync({ leader: false });
    s.sync.open();
    assert.ok(/仅组长/.test(s.ctx._toasts[0]));
  });
  await t('开关关闭时即便直接调用 open 也拒绝', () => {
    const s = loadSync({ cfg: { COS_PRIMARY_ENABLED: false } });
    s.sync.open();
    assert.ok(/未启用/.test(s.ctx._toasts[0]));
  });
  await t('STS 端点为空或占位 → 拒绝', () => {
    let s = loadSync({ cfg: { COS_STS_ENDPOINT: '' } });
    s.sync.open();
    assert.ok(/尚未配置 COS_STS_ENDPOINT/.test(s.ctx._toasts[0]));
    s = loadSync({ cfg: { COS_STS_ENDPOINT: 'https://<your-apigw-endpoint>/sts' } });
    s.sync.open();
    assert.ok(/尚未配置/.test(s.ctx._toasts[0]));
  });
  await t('正常打开: 创建弹窗, 车型下拉已转义, 可关闭', () => {
    const s = loadSync({});
    s.win.VEHICLES = [{ id: 'v1', display: '<b>甲</b>' }];
    s.sync.open();
    const m = s.doc.getElementById('cos-sync-modal');
    const opt = m.innerHTML.slice(m.innerHTML.indexOf('<option'), m.innerHTML.indexOf('</option>'));
    assert.ok(m && opt.includes('&lt;b&gt;甲&lt;/b&gt;'), '车型名必须 HTML 转义, 实际: ' + opt);
    assert.ok(m.innerHTML.indexOf('<b>甲</b>') === -1);
    assert.strictEqual(s.doc.body.children[s.doc.body.children.length - 1], m);
    m.handlers.click({ target: m });     // 点遮罩关闭
    assert.strictEqual(m.classList.contains('show'), false);
    s.sync.open();                        // 重复打开复用同一弹窗
    assert.strictEqual(s.doc.body.children.length, 1);
  });
  await t('上传: 未选文件 → 提示; 图片上传成功 → buildKey + registryAdd', async () => {
    const s = loadSync({});
    s.sync.open();
    const files = s.doc._reg('cos-sync-files'); files.files = [];
    const sel = s.doc._reg('cos-sync-vehicle'); sel.value = 'v1';
    s.sync.uploadFromUI();
    assert.ok(/请先选择文件/.test(s.ctx._toasts[s.ctx._toasts.length - 1]));
    const up = [];
    const s2 = loadSync({ upload: async (p) => { up.push(p); return {}; } });
    s2.sync.open();
    const f2 = s2.doc._reg('cos-sync-files'); f2.files = [{ name: 'p.jpg', type: 'image/jpeg', arrayBuffer: async () => new ArrayBuffer(1) }];
    s2.doc._reg('cos-sync-vehicle').value = 'v1';
    s2.doc._reg('cos-sync-progress');
    s2.sync.uploadFromUI();
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(up.length, 1);
    assert.strictEqual(up[0].key, 'vehicle_images/甲目录/p.jpg');
    assert.strictEqual(up[0].mime, 'image/jpeg');
    assert.strictEqual(s2.ctx._reg.length, 1);
    assert.deepStrictEqual([s2.ctx._reg[0].kind, s2.ctx._reg[0].vehicleId, s2.ctx._reg[0].source], ['photo', 'v1', 'cos-upload']);
  });
  await t('上传: 视频生成 tcgv_ key; 同内容二次上传跳过(幂等)', async () => {
    const up = [];
    const s = loadSync({ upload: async (p) => { up.push(p); return {}; } });
    s.sync.open();
    s.doc._reg('cos-sync-files').files = [{ name: 'clip.mp4', type: 'video/mp4', arrayBuffer: async () => new ArrayBuffer(1) }];
    s.doc._reg('cos-sync-vehicle').value = 'v1';
    s.doc._reg('cos-sync-progress');
    s.sync.uploadFromUI();
    await new Promise(r => setTimeout(r, 20));
    assert.ok(/^media-library\/baseline\/tcgv_[0-9a-f]{10}\.mp4$/.test(up[0].key), up[0].key);
    // 第二次同文件: sha256Hex 桩每次随机, 这里用固定桩验证哈希命中跳过
    let n = 0;
    const s2 = loadSync({ TCG_COS: { buildKey: () => 'k', sha256Hex: async () => 'fixed', upload: async () => { n++; return {}; } } });
    s2.win.TCG_COS = { buildKey: () => 'k', sha256Hex: async () => 'fixed', upload: async () => { n++; return {}; } };
    s2.sync.open();
    s2.doc._reg('cos-sync-files').files = [{ name: 'a.jpg', type: 'image/jpeg', arrayBuffer: async () => new ArrayBuffer(1) }];
    s2.doc._reg('cos-sync-vehicle').value = 'v1';
    s2.doc._reg('cos-sync-progress');
    s2.sync.uploadFromUI(); await new Promise(r => setTimeout(r, 20));
    s2.sync.uploadFromUI(); await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(n, 1, '同哈希第二次应跳过');
  });
  await t('上传失败 → 行内 ✗ 不写 registry, 其余文件继续', async () => {
    const s = loadSync({ upload: async () => { throw new Error('STS 403'); } });
    s.sync.open();
    s.doc._reg('cos-sync-files').files = [{ name: 'x.jpg', type: 'image/jpeg', arrayBuffer: async () => new ArrayBuffer(1) }];
    s.doc._reg('cos-sync-vehicle').value = 'v1';
    const box = s.doc._reg('cos-sync-progress');
    s.sync.uploadFromUI();
    await new Promise(r => setTimeout(r, 20));
    assert.ok(/✗ x.jpg STS 403/.test(box.children[0].textContent));
    assert.strictEqual((s.ctx._reg || []).length, 0);
  });
  await t('未选车型 → 照片落 _未归类', async () => {
    const up = [];
    const s = loadSync({ upload: async (p) => { up.push(p); return {}; } });
    s.sync.open();
    s.doc._reg('cos-sync-files').files = [{ name: 'y.jpg', type: 'image/jpeg', arrayBuffer: async () => new ArrayBuffer(1) }];
    s.doc._reg('cos-sync-progress');
    s.sync.uploadFromUI();
    await new Promise(r => setTimeout(r, 20));
    assert.ok(up[0].key.startsWith('vehicle_images/_未归类/'), up[0].key);
  });

  console.log('\n==============================================================');
  console.log(`V10.29.1 COS 运行时测试汇总: ${pass} passed, ${fail} failed`);
  console.log('==============================================================');
  if (fail) { console.log('失败项:'); failures.forEach(f => console.log('  - ' + f)); process.exit(1); }
})().catch(e => { console.error(e); process.exit(1); });
