/* ===========================================================
 * 模块: 14-cos-store.js  —  COS 端上直传 / 删除 / 查询 / 覆盖 / 签名 URL
 * -----------------------------------------------------------
 * 为什么有本模块: 现场采集的照片/视频此前只能走飞书(限速、无断点、大视频易失败)。
 *   拿到 STS 临时密钥后, 端上可直接读写 COS, 把"采集→落库"从两跳缩成一跳。
 *
 * 安全红线:
 *   1. 永久密钥不下发; 端上只持有 STS 临时密钥 + 访问口令。
 *   2. 临时密钥只存内存(_cred), 绝不写 localStorage; 开发凭据是唯一例外(仅本机联调)。
 *   3. 日志只打 key/字节数/错误码, 绝不打印 secretId/secretKey/token。
 *   4. "没配好/SDK 没加载/网络不通"一律转成带 code 的 reject(安静降级),
 *      不弹全局错误、不 throw 到主流程, 由调用方决定是否提示。
 *   兼容: 最低 Android 7 WebView(Chrome 51~55) —— 不用 ?. / ?? / async-await。
 * =========================================================== */
(function () {
  'use strict';

  var root = (typeof window !== 'undefined') ? window : null;

  /* ---------- 契约常量 ---------- */
  var BUCKET_DEFAULT = 'tcg-poweroff-guide-1539213542', REGION_DEFAULT = 'ap-shanghai';
  var THRESHOLD = 5 * 1024 * 1024;   // 5MB 内直传: 少两次往返, 小图小视频更快
  var PART_SIZE = 5 * 1024 * 1024;   // 分片 5MB: 弱网下单片重传代价可接受
  var CONCURRENCY = 3;               // 并发 3: 现场 4G 再高会互相抢带宽
  var MAX_PARTS = 10000;             // COS 单次分块上传硬上限
  var SKEW = 60 * 1000;              // 提前 60 秒换票, 避免签名还在但请求落地已过期
  var RETENTION = 7 * 86400000;      // 续传记录 7 天后清掉: 更久的 uploadId 已被服务端回收
  var MAX_KEY_LEN = 512, CACHE_CONTROL = 'public, max-age=604800';
  var KEY_PREFIXES = ['vehicle_images/', 'vehicle_videos/', 'media-library/'];
  var LS_URL = 'tcg_cos_sts_url', LS_TOKEN_ENC = 'tcg_cos_sts_token_enc';
  var LS_TOKEN = 'tcg_cos_sts_token', LS_DEV = 'tcg_cos_dev_cred', LS_UPLOADS = 'tcg_cos_uploads';
  var MIME = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
    bmp: 'image/bmp', heic: 'image/heic', mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v',
    webm: 'video/webm', '3gp': 'video/3gpp', mp3: 'audio/mpeg', m4a: 'audio/mp4', pdf: 'application/pdf',
    json: 'application/json', txt: 'text/plain'
  };

  /* ---------- 环境适配(都很薄, 为了可在 vm 里单测) ---------- */
  function storage() {
    try { if (root && root.localStorage) return root.localStorage; } catch (e) { }
    try { if (typeof localStorage !== 'undefined') return localStorage; } catch (e) { }
    return null;
  }
  function lsGet(k) {
    var s = storage(); if (!s) return null;
    try { var v = s.getItem(k); return v === null || v === undefined ? null : String(v); } catch (e) { return null; }
  }
  function lsSet(k, v) {
    var s = storage(); if (!s) return false;
    try { s.setItem(k, String(v)); return true; } catch (e) { return false; }
  }
  function lsDel(k) { var s = storage(); if (s) { try { s.removeItem(k); } catch (e) { } } }
  // 只打 key/大小/错误码: 排障够用, 凭证永不进日志
  function warn(msg, err) {
    try { if (typeof console !== 'undefined' && console.warn) console.warn('[cos] ' + msg + (err ? (' | ' + String(err.cosCode || err.code || err)) : '')); } catch (e) { }
  }
  function cosError(code, msg) {
    var e = new Error(msg || code);
    e.code = code; e.cosCode = ''; e.statusCode = 0; e.silent = true;  // silent: 预期内的不可用, 不当异常上报
    return e;
  }

  /* ---------- 纯函数(供零依赖单测) ---------- */
  function validateKey(key) {
    var i;
    if (typeof key !== 'string' || key === '') return { ok: false, reason: '对象键为空' };
    if (key.length > MAX_KEY_LEN) return { ok: false, reason: '对象键超过 ' + MAX_KEY_LEN + ' 字符' };
    if (/^[a-zA-Z][a-zA-Z0-9+.\-]*:\/\//.test(key)) return { ok: false, reason: '不接受绝对 URL' };
    if (key.charAt(0) === '/') return { ok: false, reason: '对象键不能以 / 开头' };
    if (key.indexOf('\\') >= 0) return { ok: false, reason: '对象键不能含反斜杠' };
    if (key.indexOf('..') >= 0) return { ok: false, reason: '对象键不能含 ..' };
    if (/[\u0000-\u001f\u007f]/.test(key)) return { ok: false, reason: '对象键不能含控制字符' };
    for (i = 0; i < KEY_PREFIXES.length; i++) if (key.indexOf(KEY_PREFIXES[i]) === 0) return { ok: true, reason: '' };
    return { ok: false, reason: '只允许 ' + KEY_PREFIXES.join(' / ') + ' 前缀' };
  }
  // 只按 / 分段编码: 整串编码会把分隔符也编掉, 桶里就变成一个"长文件名"
  function encodeKeyPath(key) {
    if (typeof key !== 'string' || !key) return '';
    var segs = key.split('/'), out = [], i;
    for (i = 0; i < segs.length; i++) out.push(encodeURIComponent(segs[i]));
    return out.join('/');
  }
  function pathToKey(p) {
    if (typeof p !== 'string') return '';
    var s = p.split('#')[0].split('?')[0].trim();   // 相对路径偶尔带 ?v=/锚点, 不能进对象键
    while (s.indexOf('./') === 0) s = s.slice(2);
    while (s.charAt(0) === '/') s = s.slice(1);
    s = s.replace(/\/{2,}/g, '/');
    return validateKey(s).ok ? s : '';
  }
  function buildUrl(key) { return validateKey(key).ok ? (readConfig().base + '/' + encodeKeyPath(key)) : ''; }
  function guessContentType(name) {
    var s = String(name || ''), i = s.lastIndexOf('.');
    return i < 0 ? 'application/octet-stream' : (MIME[s.slice(i + 1).toLowerCase()] || 'application/octet-stream');
  }
  function normalizeExpired(v) {
    if (v === null || v === undefined || v === '') return 0;
    if (typeof v === 'string' && /[^\d.]/.test(v)) { var t = Date.parse(v); return isFinite(t) ? t : 0; }  // ISO 时间
    var n = Number(v);
    return (!isFinite(n) || n <= 0) ? 0 : (n < 1e12 ? Math.round(n * 1000) : Math.round(n));   // 10 位秒 / 13 位毫秒
  }
  function isExpired(expiredTime, now, skew) {
    var t = Number(expiredTime) || 0;
    return t ? (t <= (Number(now) || Date.now()) + (skew === undefined ? SKEW : Number(skew))) : true;
  }
  /* STS 返回形状随实现不同(腾讯云 STS / 云函数包装 / 自建代理), 这里全部认下,
   * 免得后端换个壳端上就整体不可用。 */
  function parseStsResponse(raw) {
    var r = raw;
    if (typeof r === 'string') { try { r = JSON.parse(r); } catch (e) { return null; } }
    if (!r || typeof r !== 'object') return null;
    var holders = [r, r.data, r.Response, r.data && r.data.Response];
    for (var i = 0; i < holders.length; i++) {
      var h = holders[i];
      if (!h || typeof h !== 'object') continue;
      var c = h.Credentials || h.credentials || h;
      var sid = c.TmpSecretId || c.tmpSecretId || c.SecretId || c.secretId;
      var skey = c.TmpSecretKey || c.tmpSecretKey || c.SecretKey || c.secretKey;
      if (!sid || !skey) continue;
      var token = c.Token || c.token || c.SessionToken || c.sessionToken || c.XCosSecurityToken || c.SecurityToken || '';
      var exp = c.ExpiredTime || c.expiredTime || h.ExpiredTime || h.expiredTime || h.Expiration || h.expiration;
      return { secretId: String(sid), secretKey: String(skey), sessionToken: String(token), expiredTime: normalizeExpired(exp) };
    }
    return null;
  }
  function multipartPlan(size, partSize, threshold) {
    var n = Number(size) || 0;
    if (n < 0) n = 0;
    var ps = Number(partSize) || PART_SIZE;
    var th = (threshold === undefined) ? THRESHOLD : Number(threshold);
    if (n <= th) return { multipart: false, size: n, partSize: n, totalParts: n > 0 ? 1 : 0 };
    if (Math.ceil(n / MAX_PARTS) > ps) ps = Math.ceil(n / MAX_PARTS);   // 守住片数上限
    return { multipart: true, size: n, partSize: ps, totalParts: Math.ceil(n / ps) };
  }
  // 兼容三种记录形态: {1:etag} / {"1":etag} / [{PartNumber:1}] / [1]
  function normalizeParts(input) {
    var nums = [], k, i;
    function add(v) { var n = parseInt(v, 10); if (n > 0 && n <= MAX_PARTS) nums.push(n); }
    if (!input) return [];
    if (Array.isArray(input)) {
      for (i = 0; i < input.length; i++) {
        var it = input[i];
        if (it && typeof it === 'object') add(it.PartNumber !== undefined ? it.PartNumber : it.partNumber); else add(it);
      }
    } else if (typeof input === 'object') {
      for (k in input) if (Object.prototype.hasOwnProperty.call(input, k) && /^\d+$/.test(k)) add(k);
    }
    nums.sort(function (a, b) { return a - b; });
    var out = [];
    for (i = 0; i < nums.length; i++) if (out[out.length - 1] !== nums[i]) out.push(nums[i]);
    return out;
  }
  function nextMissingParts(localParts, remoteParts, totalParts) {
    var have = {}, list = normalizeParts(localParts).concat(normalizeParts(remoteParts)), miss = [], i, p;
    for (i = 0; i < list.length; i++) have[list[i]] = true;
    var total = Number(totalParts) || 0;
    for (p = 1; p <= total; p++) if (!have[p]) miss.push(p);
    return miss;
  }
  // 进度只许前进: 分片并发完成顺序不定, 原样透传会让进度条来回跳
  function mergeProgress(prev, baseBytes, loadedBytes, total) {
    var t = Number(total) || 0;
    var loaded = Math.max(0, (Number(baseBytes) || 0) + (Number(loadedBytes) || 0));
    if (t > 0 && loaded > t) loaded = t;
    var pct = t > 0 ? Math.min(100, Math.floor(loaded * 100 / t)) : 0;
    var prevPct = Number(prev) || 0;
    return { percent: pct > prevPct ? pct : prevPct, loaded: loaded };
  }

  /* ---------- 配置 ---------- */
  function decryptToken(enc) {
    try {
      if (root && typeof root._decryptSecret === 'function') return root._decryptSecret(enc);
      // 00-bootstrap 注入密钥用的就是这个 XOR 原语, 与 _encryptSecret 对称
      if (root && typeof root._decryptBuildSecret === 'function') return root._decryptBuildSecret(enc);
    } catch (e) { }
    return '';
  }
  function readToken() {
    var enc = lsGet(LS_TOKEN_ENC), dec = enc ? decryptToken(enc) : '';
    if (dec) return dec;
    var plain = lsGet(LS_TOKEN);
    if (plain) return plain;
    var b = (root && root.__BUILD_SECRETS__ && root.__BUILD_SECRETS__.cosStsToken) || '';
    return b ? String(b) : '';
  }
  function readConfig() {
    var cfg = (root && root.TCG_CONFIG) || {}, token = readToken();
    var bucket = String(cfg.COS_BUCKET || BUCKET_DEFAULT), region = String(cfg.COS_REGION || REGION_DEFAULT);
    var base = String(cfg.MEDIA_COS_BASE || '').replace(/\/+$/, '');
    return {
      bucket: bucket, region: region, token: token, hasToken: !!token,
      stsUrl: String(cfg.COS_STS_URL || lsGet(LS_URL) || '').trim(),   // 构建配置优先, 其次用户手填
      base: base || ('https://' + bucket + '.cos.' + region + '.myqcloud.com')
    };
  }
  /* 开发凭据: 仅本机联调用, 不推荐、绝不上云(没有 STS 服务时也能自测上传链路)。
   * 之所以优先于 STS: 联调时人就在本机, 想验证 SDK 行为不该被远端服务挡住。 */
  function readDevCred() {
    var raw = lsGet(LS_DEV), o = null;
    if (!raw) return null;
    try { o = JSON.parse(raw); } catch (e) { return null; }
    if (!o || !o.secretId || !o.secretKey) return null;
    return {
      secretId: String(o.secretId), secretKey: String(o.secretKey), sessionToken: String(o.sessionToken || ''),
      expiredTime: normalizeExpired(o.expiredTime) || (Date.now() + 3600000)   // 无过期时间按 1 小时算
    };
  }
  function isConfigured() {
    var cfg = readConfig();
    return !!(readDevCred() || (cfg.stsUrl && cfg.hasToken));
  }
  function getCosCtor() {
    if (!root) return null;
    var c = root.COS;
    if (typeof c === 'function') return c;
    return (c && typeof c.COS === 'function') ? c.COS : null;
  }
  function isWriteReady() { return isConfigured() && !!getCosCtor(); }
  function getConfig() {
    var c = readConfig();
    return { bucket: c.bucket, region: c.region, base: c.base, stsUrl: c.stsUrl, hasToken: c.hasToken };
  }

  /* ---------- SDK 动态加载 ---------- */
  var _sdkPromise = null, _sdkState = 'idle';
  function vendorUrl() {
    try {
      if (typeof document !== 'undefined' && document.baseURI) {
        return String(document.baseURI).replace(/[^\/]*$/, '') + 'vendor/cos-js-sdk-v5.min.js';   // 相对当前页面
      }
    } catch (e) { }
    return 'vendor/cos-js-sdk-v5.min.js';
  }
  function ensureSdk() {
    var ctor = getCosCtor();
    if (ctor) { _sdkState = 'ready'; return Promise.resolve(ctor); }
    if (_sdkPromise) return _sdkPromise;
    if (typeof document === 'undefined' || !document.createElement) {
      _sdkState = 'unavailable';
      return Promise.reject(cosError('COS_NO_DOCUMENT', '当前环境无 document，无法加载 COS SDK'));
    }
    var host = document.head || document.body || document.documentElement;
    if (!host) { _sdkState = 'failed'; return Promise.reject(cosError('COS_SDK_LOAD', '页面无脚本挂载点')); }
    _sdkState = 'loading';
    _sdkPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = vendorUrl(); s.async = true;
      s.onload = function () {
        var c2 = getCosCtor();
        if (c2) { _sdkState = 'ready'; resolve(c2); return; }
        _sdkState = 'failed'; _sdkPromise = null;   // 允许下次重试
        reject(cosError('COS_SDK_BAD', 'COS SDK 加载后未暴露 window.COS'));
      };
      s.onerror = function () { _sdkState = 'failed'; _sdkPromise = null; reject(cosError('COS_SDK_LOAD', 'COS SDK 加载失败')); };
      host.appendChild(s);
    });
    return _sdkPromise;
  }

  /* ---------- 凭证(内存缓存 + 单飞) ---------- */
  var _cred = null, _credPromise = null;
  function copyCred(c, fromCache) {
    return { secretId: c.secretId, secretKey: c.secretKey, sessionToken: c.sessionToken || '', expiredTime: c.expiredTime || 0, fromCache: !!fromCache };
  }
  function requestSts(url, token) {
    return new Promise(function (resolve, reject) {
      if (typeof XMLHttpRequest !== 'function') { reject(cosError('COS_NO_XHR', '当前环境无 XMLHttpRequest')); return; }
      var xhr = new XMLHttpRequest();
      try {
        xhr.open('POST', url, true);
        xhr.setRequestHeader('Content-Type', 'application/json');
        /* 口令走单个自定义头, 不进 URL/代理日志。
         * 只带 x-tcg-token: 云函数的 CORS Allow-Headers 也只放这一个;
         * 多发一个 Authorization 会触发额外预检且被网关拒绝。 */
        if (token) xhr.setRequestHeader('x-tcg-token', token);
      } catch (e) { reject(cosError('COS_STS_NETWORK', 'STS 请求无法发出')); return; }
      xhr.timeout = 15000;
      xhr.onload = function () {
        var data = null;
        try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
        if (xhr.status >= 200 && xhr.status < 300 && data) { resolve(data); return; }
        var err = cosError('COS_STS_HTTP', 'STS 服务返回 ' + xhr.status);
        err.statusCode = xhr.status;
        reject(err);
      };
      xhr.onerror = function () { reject(cosError('COS_STS_NETWORK', 'STS 服务不可达')); };
      xhr.ontimeout = function () { reject(cosError('COS_STS_TIMEOUT', 'STS 服务超时')); };
      try { xhr.send('{}'); } catch (e) { reject(cosError('COS_STS_NETWORK', 'STS 请求发送失败')); }
    });
  }
  function loadCredential() {
    var dev = readDevCred();
    if (dev && !isExpired(dev.expiredTime)) return Promise.resolve(dev);
    var cfg = readConfig();
    if (!cfg.stsUrl) return Promise.reject(cosError('COS_NO_STS', '未配置 STS 服务地址'));
    if (!cfg.token) return Promise.reject(cosError('COS_NO_TOKEN', '未配置访问口令'));
    return requestSts(cfg.stsUrl, cfg.token).then(function (json) {
      var c = parseStsResponse(json);
      if (!c) throw cosError('COS_STS_BAD_RESPONSE', 'STS 返回无法解析');
      return c;
    });
  }
  function getCredential(opts) {
    var force = !!(opts && opts.force);
    if (!force && _cred && !isExpired(_cred.expiredTime)) return Promise.resolve(copyCred(_cred, true));
    if (_credPromise) return _credPromise;          // 并发调用只打一次 STS
    _credPromise = loadCredential().then(function (c) {
      _cred = c; _credPromise = null;
      return copyCred(c, false);
    }, function (e) { _credPromise = null; throw e; });
    return _credPromise;
  }

  /* ---------- 客户端与统一调用封装 ---------- */
  var _client = null, _clientCred = null;
  function getClient() {
    var Ctor = getCosCtor();
    if (!Ctor) throw cosError('COS_SDK_MISSING', 'COS SDK 未加载');
    if (!_cred) throw cosError('COS_NO_CREDENTIAL', '尚未取得临时密钥');
    if (_client && _clientCred === _cred) return _client;
    var cfg = readConfig();
    var opt = { SecretId: _cred.secretId, SecretKey: _cred.secretKey, Bucket: cfg.bucket, Region: cfg.region };
    if (_cred.sessionToken) opt.SecurityToken = _cred.sessionToken;
    _client = new Ctor(opt);
    _clientCred = _cred;   // 凭证对象换了就重建实例: SDK 会缓存授权信息, 否则一直用旧 token
    return _client;
  }
  function isAuthErr(err) {
    if (!err) return false;
    var code = String(err.cosCode || err.code || '');
    return Number(err.statusCode) === 403 || code === 'AccessDenied' || code === 'InvalidAccessKeyId' ||
      code === 'ExpiredToken' || code === 'InvalidToken' || code === 'RequestTimeTooSkewed';
  }
  function wrapCosError(err) {
    if (err && err.cosCode) return err;
    var code = (err && (err.code || (err.error && err.error.Code))) || '';
    var st = Number(err && (err.statusCode || (err.error && err.error.statusCode))) || 0;
    var e = cosError(code ? ('COS_' + code) : 'COS_ERROR', 'COS 操作失败' + (code ? '：' + code : ''));
    e.cosCode = String(code || ''); e.statusCode = st;
    return e;
  }
  // SDK 只有回调式接口, 统一包成 Promise, 免得每个方法重复一遍
  function call(client, method, p) {
    return new Promise(function (resolve, reject) {
      client[method](p, function (err, data) { if (err) reject(wrapCosError(err)); else resolve(data || {}); });
    });
  }
  // 单次操作 + 一次"换凭证重试": 403 多是 token 恰好过期, 不该让整次上传失败
  function callCos(fn) {
    return Promise.resolve().then(function () { return fn(getClient()); }).catch(function (err) {
      if (!isAuthErr(err)) throw err;
      return getCredential({ force: true }).then(function () { return fn(getClient()); });
    });
  }
  function params(key) {
    var cfg = readConfig();
    return { Bucket: cfg.bucket, Region: cfg.region, Key: key };
  }
  function fireProgress(cb, percent, loaded, total) {
    if (typeof cb !== 'function') return;
    try { cb(percent, loaded, total); } catch (e) { }   // 回调抛错不能打断上传
  }
  // 已配好 → 拿到 SDK 与临时密钥; 缺任何一步都安静 reject
  function ready(key) {
    var v = validateKey(key);
    if (!v.ok) return Promise.reject(cosError('COS_BAD_KEY', v.reason));
    if (!isConfigured()) return Promise.reject(cosError('COS_NOT_CONFIGURED', '未配置 COS 临时密钥'));
    return ensureSdk().then(function () { return getCredential(); });
  }

  /* ---------- 进度汇总 ---------- */
  function progressTracker(total, cb) {
    var base = 0, prev = 0, parts = {};
    function emit() {
      var s = 0, k;
      for (k in parts) if (Object.prototype.hasOwnProperty.call(parts, k)) s += parts[k];
      var m = mergeProgress(prev, base, s, total);
      if (m.percent > prev) { prev = m.percent; fireProgress(cb, m.percent, m.loaded, total); }
    }
    return {
      part: function (pn, loaded) { parts[pn] = Math.max(0, Number(loaded) || 0); emit(); },
      donePart: function (pn, size) { parts[pn] = 0; base += size; emit(); },
      finish: function () { fireProgress(cb, 100, total, total); }
    };
  }

  /* ---------- 续传记录 ---------- */
  function readRecs() {
    var raw = lsGet(LS_UPLOADS);
    if (!raw) return {};
    try { var o = JSON.parse(raw); return (o && typeof o === 'object') ? o : {}; } catch (e) { return {}; }
  }
  function writeRecs(map) { if (!lsSet(LS_UPLOADS, JSON.stringify(map))) warn('续传记录写入失败(可能存储已满)'); }
  function pruneRecs() {
    var map = readRecs(), cut = Date.now() - RETENTION, changed = false, k;
    for (k in map) {
      if (!Object.prototype.hasOwnProperty.call(map, k)) continue;
      if (!map[k] || !map[k].at || map[k].at < cut) { delete map[k]; changed = true; }
    }
    if (changed) writeRecs(map);
  }
  function getRec(key) { pruneRecs(); return readRecs()[key] || null; }
  function saveRec(rec) { var map = readRecs(); map[rec.key] = rec; writeRecs(map); }
  function dropRec(key) { var map = readRecs(); if (map[key]) { delete map[key]; writeRecs(map); } }
  function mergePartMap(local, remote) {
    var out = {}, k, i;
    if (local && typeof local === 'object') {
      for (k in local) if (Object.prototype.hasOwnProperty.call(local, k) && /^\d+$/.test(k) && local[k]) out[k] = local[k];
    }
    for (i = 0; remote && i < remote.length; i++) {
      var p = remote[i];
      if (!p) continue;
      var pn = p.PartNumber !== undefined ? p.PartNumber : p.partNumber, et = p.ETag || p.etag;
      if (pn && et) out[String(pn)] = et;   // 服务端 ETag 覆盖本地: 服务端才是真源
    }
    return out;
  }

  /* ---------- 上传 ---------- */
  function stampNow() {
    var d = new Date();
    function p2(n) { return n < 10 ? ('0' + n) : String(n); }
    return String(d.getFullYear()) + p2(d.getMonth() + 1) + p2(d.getDate()) + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
  }
  function uploadSingle(key, blob, contentType, cacheControl, opts) {
    var size = blob.size, prev = 0;
    return callCos(function (client) {
      var p = params(key);
      p.Body = blob; p.ContentType = contentType; p.CacheControl = cacheControl;
      p.onProgress = function (info) {
        var pct = (info && info.total) ? Math.floor(info.loaded / info.total * 100) : 0;
        if (pct > prev) { prev = pct; fireProgress(opts && opts.onProgress, pct, info && info.loaded, size); }
      };
      return call(client, 'putObject', p);
    }).then(function (data) {
      fireProgress(opts && opts.onProgress, 100, size, size);
      return { key: key, url: buildUrl(key), etag: data.ETag || data.etag || '', size: size, uploadId: '', resumedParts: 0 };
    });
  }
  function ensureUploadId(ctx) {
    if (ctx.rec && ctx.rec.uploadId) { ctx.uploadId = ctx.rec.uploadId; return Promise.resolve(); }
    return callCos(function (client) {
      var p = params(ctx.key);
      p.ContentType = ctx.contentType; p.CacheControl = ctx.cacheControl;
      return call(client, 'multipartInit', p);
    }).then(function (data) {
      var id = data.UploadId || data.uploadId;
      if (!id) throw cosError('COS_NO_UPLOAD_ID', 'multipartInit 未返回 UploadId');
      ctx.uploadId = id;
      ctx.rec = { key: ctx.key, uploadId: id, size: ctx.size, contentType: ctx.contentType, at: Date.now(), parts: {} };
      saveRec(ctx.rec);
    });
  }
  function syncParts(ctx) {
    // 服务端才是分片真源: 本地记录可能缺(换设备/清缓存), 也可能记着已被回收的分片,
    // 所以续传前先拉列表再合并, 只补真正缺的
    var p = params(ctx.key);
    p.UploadId = ctx.uploadId;
    return callCos(function (client) { return call(client, 'multipartListPart', p); }).then(function (data) {
      /* SDK 不同版本回包字段不同(multipartListPart 官方是 Part, 有些封装成 Parts), 两者都认 */
      var list = data.Part || data.Parts || (data.partList && data.partList.Part) || [];
      ctx.rec.parts = mergePartMap(ctx.rec.parts, list);
      saveRec(ctx.rec);
    }, function (err) {
      warn('列已传分片失败, 按本地记录续传 key=' + ctx.key, err);
    }).then(function () {
      var present = normalizeParts(ctx.rec.parts), n = 0, i;
      for (i = 0; i < present.length; i++) if (present[i] <= ctx.total) n++;
      ctx.resumed = n;
      return nextMissingParts(ctx.rec.parts, [], ctx.total);
    });
  }
  function uploadOnePart(ctx, pn) {
    var start = (pn - 1) * ctx.partSize;
    var end = Math.min(start + ctx.partSize, ctx.size);
    var len = end - start;
    return callCos(function (client) {
      var p = params(ctx.key);
      p.UploadId = ctx.uploadId; p.PartNumber = pn; p.Body = ctx.body.slice(start, end);
      p.onProgress = function (info) { ctx.tracker.part(pn, info && info.loaded); };
      return call(client, 'multipartUpload', p);
    }).then(function (data) {
      ctx.rec.parts[pn] = data.ETag || data.etag || '';
      saveRec(ctx.rec);          // 每片成功即落盘: 进程被杀/断网也能续
      ctx.tracker.donePart(pn, len);
    });
  }
  function runPool(items, limit, worker) {
    return new Promise(function (resolve, reject) {
      var i = 0, running = 0, done = 0, failed = false;
      if (!items.length) { resolve(); return; }
      function kick() {
        while (running < limit && i < items.length) {
          var item = items[i++];
          running++;
          // bind 而非闭包: var 是函数作用域, 直接引用 item 会让所有并发都拿到最后一片
          Promise.resolve().then(worker.bind(null, item)).then(function () {
            running--; done++;
            if (done === items.length) resolve(); else kick();
          }, function (e) { if (!failed) { failed = true; reject(e); } });
        }
      }
      kick();
    });
  }
  function completeUpload(ctx) {
    var parts = [], i;
    for (i = 1; i <= ctx.total; i++) {
      if (!ctx.rec.parts[i]) throw cosError('COS_PART_MISSING', '分片 ' + i + ' 缺少 ETag');
      parts.push({ PartNumber: i, ETag: ctx.rec.parts[i] });
    }
    return callCos(function (client) {
      var p = params(ctx.key);
      p.UploadId = ctx.uploadId; p.Parts = parts;
      return call(client, 'multipartComplete', p);
    }).then(function (data) {
      return data.ETag || data.etag || (parts[parts.length - 1].ETag + '-' + parts.length);
    });
  }
  function multipartOnce(key, blob, plan, contentType, cacheControl, opts) {
    var rec = getRec(key);
    // 内容变了(换文件/改类型)绝不能复用旧 uploadId: 拼出来会是"半新半旧"的坏对象
    if (rec && (rec.size !== blob.size || rec.contentType !== contentType)) { dropRec(key); rec = null; warn('文件已变化, 丢弃续传记录 key=' + key); }
    var ctx = {
      key: key, size: blob.size, partSize: plan.partSize, total: plan.totalParts, body: blob,
      contentType: contentType, cacheControl: cacheControl, rec: rec, uploadId: '', resumed: 0,
      tracker: progressTracker(blob.size, opts && opts.onProgress)
    };
    return ensureUploadId(ctx)
      .then(function () { return syncParts(ctx); })
      .then(function (missing) {
        if (missing.length) return runPool(missing, CONCURRENCY, function (pn) { return uploadOnePart(ctx, pn); });
      })
      .then(function () { return completeUpload(ctx); })
      .then(function (etag) {
        dropRec(key); ctx.tracker.finish();
        return { key: key, url: buildUrl(key), etag: etag, size: ctx.size, uploadId: ctx.uploadId, resumedParts: ctx.resumed };
      });
  }
  function upload(key, blob, opts) {
    opts = opts || {};
    var v = validateKey(key);
    if (!v.ok) return Promise.reject(cosError('COS_BAD_KEY', v.reason));
    if (!blob || typeof blob.size !== 'number') return Promise.reject(cosError('COS_BAD_BODY', '缺少文件内容'));
    if (!blob.size) return Promise.reject(cosError('COS_EMPTY_BODY', '文件为空，已跳过上传'));
    if (!isConfigured()) return Promise.reject(cosError('COS_NOT_CONFIGURED', '未配置 COS 临时密钥'));
    var contentType = opts.contentType || guessContentType(key);
    var cacheControl = opts.cacheControl || CACHE_CONTROL;
    var plan = multipartPlan(blob.size);
    return ensureSdk()
      .then(function () { return getCredential(); })
      .then(function () {
        if (!opts.replaceHistory) return null;
        // 覆盖前留一份旧版本; 备份失败不阻断覆盖 —— 现场更在意这次拍到的新版本
        return copy(key, 'media-library/history/' + stampNow() + '/' + key).then(null, function (err) {
          warn('覆盖前备份失败 key=' + key, err);
        });
      })
      .then(function () {
        if (!plan.multipart) return uploadSingle(key, blob, contentType, cacheControl, opts);
        return multipartOnce(key, blob, plan, contentType, cacheControl, opts).catch(function (err) {
          // uploadId 被服务端回收时清记录重来一次, 否则这个键会永远卡在续传失败
          if (err && err.cosCode === 'NoSuchUpload') { dropRec(key); return multipartOnce(key, blob, plan, contentType, cacheControl, opts); }
          throw err;
        });
      });
  }

  /* ---------- 删除 / 查询 / 复制 / 签名 ---------- */
  function remove(key) {
    return ready(key).then(function () {
      var p = params(key);
      return callCos(function (client) { return call(client, 'deleteObject', p); });
    }).then(function () { dropRec(key); return true; }, function (err) {
      var w = wrapCosError(err);
      if (w.statusCode === 404 || w.cosCode === 'NoSuchKey') { dropRec(key); return true; }   // 本来就没有 = 删除成功
      throw w;
    });
  }
  function headRaw(key) {
    var p = params(key);
    return callCos(function (client) { return call(client, 'headObject', p); }).then(function (data) {
      var h = data.headers || {};
      return {
        exists: true,
        size: Number(h['content-length'] || h['Content-Length'] || data.ContentLength || 0),
        etag: h.etag || h.ETag || data.ETag || '',
        contentType: h['content-type'] || h['Content-Type'] || data.ContentType || ''
      };
    });
  }
  function head(key) {
    return ready(key).then(function () {
      return headRaw(key).then(null, function (err) {
        // 404/403 一律当"查不到": 私有桶没权限时报错只会让 UI 反复弹窗
        if (err.statusCode === 404 || err.statusCode === 403 || err.cosCode === 'NoSuchKey' || err.cosCode === 'AccessDenied') return null;
        throw err;
      });
    });
  }
  function copy(fromKey, toKey) {
    var a = validateKey(fromKey), b = validateKey(toKey);
    if (!a.ok) return Promise.reject(cosError('COS_BAD_KEY', '源键非法：' + a.reason));
    if (!b.ok) return Promise.reject(cosError('COS_BAD_KEY', '目标键非法：' + b.reason));
    return ready(toKey).then(function () {
      var cfg = readConfig(), p = params(toKey);
      // CopySource 必须是 "桶.地域.myqcloud.com/编码后的键", 不带协议头
      p.CopySource = cfg.bucket + '.cos.' + cfg.region + '.myqcloud.com/' + encodeKeyPath(fromKey);
      return callCos(function (client) { return call(client, 'putObjectCopy', p); });
    }).then(function () { return true; });
  }
  function signedUrl(key, ttlSeconds) {
    return ready(key).then(function () {
      var p = params(key);
      p.Sign = true; p.Expires = Number(ttlSeconds) || 3600;
      return callCos(function (client) { return call(client, 'getObjectUrl', p); });
    }).then(function (data) { return data.Url || data.url || ''; });
  }

  /* ---------- UI(#cos-sts-url / #cos-sts-token / #cos-status) ---------- */
  function el(id) {
    if (typeof document === 'undefined' || !document.getElementById) return null;
    try { return document.getElementById(id); } catch (e) { return null; }
  }
  function setStatus(text) { var n = el('cos-status'); if (n) n.textContent = text; }
  function toast(msg) {
    try { if (root && typeof root.showToast === 'function') { root.showToast(msg); return; } } catch (e) { }
    try { if (typeof showToast === 'function') showToast(msg); } catch (e) { }
  }
  function statusText(cfg) {
    cfg = cfg || readConfig();
    if (!cfg.stsUrl && !readDevCred()) return 'COS：未配置（缺 STS 服务地址）';
    if (cfg.stsUrl && !cfg.hasToken) return 'COS：缺访问口令';
    if (!getCosCtor()) return 'COS：已配置，SDK 待加载（首次上传时自动加载）';
    return 'COS：就绪（' + cfg.bucket + ' / ' + cfg.region + '）';
  }
  function saveConfigFromUI() {
    var urlEl = el('cos-sts-url'), tokEl = el('cos-sts-token');
    var url = (urlEl && urlEl.value) ? String(urlEl.value).trim() : '';
    var tok = (tokEl && tokEl.value) ? String(tokEl.value).trim() : '';
    if (url) lsSet(LS_URL, url); else lsDel(LS_URL);
    if (tok) {   // 输入框留空 = 不改口令, 避免把已存的清掉
      var enc = null;
      // 只有解密原语在场才加密: 否则存了密文却解不开, 反而把口令弄丢
      var canDec = root && (typeof root._decryptSecret === 'function' || typeof root._decryptBuildSecret === 'function');
      try { if (canDec && root && typeof root._encryptSecret === 'function') enc = root._encryptSecret(tok); } catch (e) { enc = null; }
      if (enc) { lsSet(LS_TOKEN_ENC, enc); lsDel(LS_TOKEN); } else { lsSet(LS_TOKEN, tok); lsDel(LS_TOKEN_ENC); }
    }
    _cred = null; _credPromise = null; _client = null; _clientCred = null;   // 配置变了, 旧临时密钥立即作废
    loadConfigToUI();
    toast(url || tok ? 'COS 配置已保存' : 'COS 配置已清空');
  }
  function loadConfigToUI() {
    var cfg = readConfig();
    var urlEl = el('cos-sts-url');
    if (urlEl) urlEl.value = cfg.stsUrl || '';
    var tokEl = el('cos-sts-token');
    if (tokEl) tokEl.value = readToken() || '';
    setStatus(statusText(cfg));
  }
  function testConnection() {
    setStatus('COS：正在测试…');
    var probe = 'media-library/_probe_' + Date.now() + '.txt';   // 探测键不存在也算连通, 只验签名与权限
    return ensureSdk()
      .then(function () { return getCredential({ force: true }); })
      .then(function () {
        /* 探测键本来就不该存在: 404 说明"签名有效且能访问桶", 不是失败。
         * 403 才是真失败(口令/权限/密钥不对), 必须继续抛出。 */
        return headRaw(probe).then(function () { return true; }, function (err) {
          if (err && (err.statusCode === 404 || err.cosCode === 'NoSuchKey')) return true;
          throw err;
        });
      })
      .then(function () {
        setStatus('COS：连接正常（探测对象不存在，属正常）');
        toast('COS 连接正常（' + readConfig().bucket + '）');
      }, function (err) {
        var msg = 'COS：连接失败（' + ((err && (err.cosCode || err.code)) || '未知') + '）';
        setStatus(msg); toast(msg);
      });
  }

  /* ---------- 导出 ---------- */
  var CosStore = {
    isConfigured: isConfigured, isWriteReady: isWriteReady, getConfig: getConfig,
    validateKey: validateKey, buildUrl: buildUrl, pathToKey: pathToKey, getCredential: getCredential,
    upload: upload, remove: remove, head: head, copy: copy, signedUrl: signedUrl,
    saveConfigFromUI: saveConfigFromUI, loadConfigToUI: loadConfigToUI, testConnection: testConnection,
    _internals: {
      validateKey: validateKey, encodeKeyPath: encodeKeyPath, multipartPlan: multipartPlan,
      normalizeParts: normalizeParts, nextMissingParts: nextMissingParts, mergeProgress: mergeProgress,
      isExpired: isExpired, parseStsResponse: parseStsResponse,
      getSdkState: function () { return _sdkState; }   // 供 UI/排障读 SDK 加载状态(非纯函数, 只放这里)
    }
  };
  if (root) root.CosStore = CosStore;
})();
