/* ===========================================================
 * 模块: tests/test_v10301_sts_refresh.js — 分片上传临时凭证续期 (V10.30.1)
 * -----------------------------------------------------------
 * 背景: 手机端组长传大视频(几百 MB / 弱网)总耗时经常超过 STS 900s 有效期。
 *       旧实现把首次换到的凭证闭包固定, SDK 中途重新请求授权时仍返回同一份
 *       过期凭证 → 分片 PUT 全部 403, 现场表现"视频传到一半失败/传不进 COS"。
 * 守门: 每次 getAuthorization 都按剩余有效期判断, 临期(120s)自动用同一
 *       linkKey 换新凭证; 续期失败沿用旧凭证最后一搏(不把上传直接判死)。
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
  try { await fn(); pass++; console.log('  [PASS] ' + name); }
  catch (e) { fail++; failures.push(name + ' -> ' + (e && e.message || e)); console.log('  [FAIL] ' + name + ' — ' + (e && e.message || e)); }
}

function loadTransport(opts) {
  opts = opts || {};
  const win = {
    TCG_CONFIG: Object.assign({
      COS_BUCKET: 'bkt', COS_REGION: 'rgn', COS_PUBLIC_READ: true,
      COS_STS_ENDPOINT: 'https://sts.example/sts', MEDIA_COS_BASE: 'https://cos.example/',
    }, opts.cfg || {}),
    crypto: { subtle: { digest: async () => new Uint8Array([0xde, 0xad, 0xbe, 0xef]).buffer } },
    fetch: opts.fetch || (async () => { throw new Error('fetch should not be called'); }),
  };
  if (opts.COS) win.COS = opts.COS;
  const ctx = vm.createContext({ window: win, console, Date, Math, JSON, Promise, Array, Uint8Array, Error, String, Number, encodeURIComponent, setTimeout });
  ctx.fetch = win.fetch; ctx.crypto = win.crypto;
  new vm.Script(read('js/14-cos-transport.js'), { filename: path.join(ROOT, 'js/14-cos-transport.js') }).runInContext(ctx);
  return { win, cos: win.TCG_COS };
}

/** STS 桩: 每次调用产生一份新凭证(ttl 秒)，并记录次数 */
function stsFetch(ttl, failAfter) {
  let n = 0;
  const f = async () => {
    n++;
    if (failAfter && n > failAfter) throw new Error('STS network down');
    const now = Math.floor(Date.now() / 1000);
    return {
      ok: true,
      json: async () => ({
        credentials: { tmpSecretId: 'AKID_' + n, tmpSecretKey: 'SK_' + n, token: 'TOK_' + n, expiredTime: now + ttl },
        serverTime: now,
      }),
    };
  };
  f.count = () => n;
  return f;
}

/** COS SDK 桩: 构造时保存 getAuthorization，上传方法暴露授权快照 */
function mkCOS() {
  const seen = { opts: null, method: '', auth: [] };
  function COS(options) { seen.opts = options; }
  COS.prototype._run = function (m, p, cb) {
    seen.method = m;
    const done = (auth) => { seen.auth.push(auth); setTimeout(() => cb(null, { ETag: '"e"', headers: {} }), 0); };
    seen.opts.getAuthorization({}, done);
  };
  COS.prototype.putObject = function (p, cb) { this._run('putObject', p, cb); };
  COS.prototype.sliceUploadFile = function (p, cb) { this._run('sliceUploadFile', p, cb); };
  COS.seen = seen;
  return COS;
}

const MB = 1024 * 1024;

(async function main() {
  console.log('\n== V10.30.1 分片上传凭证续期 ==');

  await t('R1 有效期充足(900s) → 多次授权复用缓存, 只换一次凭证', async () => {
    const fetch = stsFetch(900);
    const COS = mkCOS();
    const { cos } = loadTransport({ fetch, COS });
    cos.setLinkKey('LK');
    await cos.upload({ key: 'vehicle_images/x/a.jpg', blob: { size: 1024 }, mime: 'image/jpeg' });
    const before = fetch.count();
    const got = [];
    for (let i = 0; i < 3; i++) {
      got.push(await new Promise((res) => COS.seen.opts.getAuthorization({}, res)));
    }
    assert.strictEqual(fetch.count(), before, 'TTL 内不得重复换证');
    assert.strictEqual(new Set(got.map((g) => g.TmpSecretId)).size, 1, '三次授权应同一份凭证');
  });

  await t('R2 大文件走 sliceUploadFile(>5MB 阈值)', async () => {
    const fetch = stsFetch(900);
    const COS = mkCOS();
    const { cos } = loadTransport({ fetch, COS });
    cos.setLinkKey('LK');
    await cos.upload({ key: 'media-library/baseline/tcgv_x.mp4', blob: { size: 8 * MB }, mime: 'video/mp4' });
    assert.strictEqual(COS.seen.method, 'sliceUploadFile', '大文件必须分片');
  });

  await t('R3 凭证临期(<120s) → 自动换新凭证, 分片续传不中断', async () => {
    const fetch = stsFetch(60);
    const COS = mkCOS();
    const { cos } = loadTransport({ fetch, COS });
    cos.setLinkKey('LK');
    await cos.upload({ key: 'media-library/baseline/tcgv_big.mp4', blob: { size: 8 * MB }, mime: 'video/mp4' });
    const a1 = await new Promise((res) => COS.seen.opts.getAuthorization({}, res));
    const c1 = fetch.count();
    const a2 = await new Promise((res) => COS.seen.opts.getAuthorization({}, res));
    assert.strictEqual(fetch.count(), c1 + 1, '临期必须换证一次');
    assert.notStrictEqual(a2.TmpSecretId, a1.TmpSecretId, '必须是新凭证');
  });

  await t('R4 续期失败 → 沿用旧凭证 + 30s 退避, 不抛错也不打请求风暴', async () => {
    const fetch = stsFetch(60, 1);
    const COS = mkCOS();
    const { cos } = loadTransport({ fetch, COS });
    cos.setLinkKey('LK');
    await cos.upload({ key: 'media-library/baseline/tcgv_weaknet.mp4', blob: { size: 8 * MB }, mime: 'video/mp4' });
    const a1 = await new Promise((res) => COS.seen.opts.getAuthorization({}, res));
    const c1 = fetch.count();
    const a2 = await new Promise((res) => COS.seen.opts.getAuthorization({}, res));
    const a3 = await new Promise((res) => COS.seen.opts.getAuthorization({}, res));
    assert.strictEqual(a2.TmpSecretId, a1.TmpSecretId, '续期失败应沿用旧凭证');
    assert.strictEqual(a3.TmpSecretId, a1.TmpSecretId);
    assert.strictEqual(fetch.count(), c1, '退避窗口内不得再打 STS');
  });

  await t('R5 并发多分片只触发一次换证(无请求风暴)', async () => {
    const fetch = stsFetch(60);
    const COS = mkCOS();
    const { cos } = loadTransport({ fetch, COS });
    cos.setLinkKey('LK');
    await cos.upload({ key: 'media-library/baseline/tcgv_conc.mp4', blob: { size: 8 * MB }, mime: 'video/mp4' });
    const before = fetch.count();
    await Promise.all([
      new Promise((res) => COS.seen.opts.getAuthorization({}, res)),
      new Promise((res) => COS.seen.opts.getAuthorization({}, res)),
      new Promise((res) => COS.seen.opts.getAuthorization({}, res)),
    ]);
    assert.strictEqual(fetch.count(), before + 1, '并发应合并为一次换证');
  });

  console.log('\n==============================================================');
  console.log(`V10.30.1 凭证续期测试汇总: ${pass} passed, ${fail} failed`);
  console.log('==============================================================');
  if (fail) { console.log('失败项:'); failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
