/* ===========================================================
 * 模块: js/14-cos-store.js  —  COS 主源写入客户端 (V10.29.0)
 * -----------------------------------------------------------
 * 依赖: vendor/cos-js-sdk-v5.min.js (提供 window.COS)
 * 职责: 把 App 端的媒体写入(上传/删除/替换/备份)统一收敛到 COS 主源,
 *   通过 SCF 云函数(cos-sts)换取短期临时密钥直传; 不持有、不持久化任何
 *   永久密钥。配置(STS 地址 + 访问令牌)存 localStorage, 由设置页维护。
 *
 * 兼容性(Android 7 WebView / Chrome 59): 本文件强制 ES5 写法 ——
 *   不用 ?. / ?? / 箭头函数 / 模板字符串 / async-await / for-of,
 *   保证低版本 WebView 能直接解析; 异步用 Promise + .then。
 *
 * 未配置 COS_STS_URL 时: isConfigured() 为 false, 所有写操作 reject,
 *   资源库上传自动回退到既有飞书通道 —— 行为与 V10.28.6 完全一致。
 * =========================================================== */
(function () {
  'use strict';

  /* ---------- 常量 ---------- */
  var STORAGE_CONFIG = 'tcg_cos_config';       // {stsUrl, token}
  var STORAGE_CRED = 'tcg_cos_cred';           // 缓存的临时密钥 {tmpSecretId,...}
  var STORAGE_UPLOADS = 'tcg_cos_uploads';     // 断点续传状态
  var MULTIPART_THRESHOLD = 5 * 1024 * 1024;   // >5MB 走分片
  var CHUNK_SIZE = 5 * 1024 * 1024;            // 单片 5MB
  var CONCURRENCY = 3;
  var CRED_EXPIRY_SAFETY = 60;                 // 提前 60 秒视为过期
  var ALLOWED_PREFIXES = ['vehicle_images/', 'vehicle_videos/', 'media-library/'];

  /* ---------- 工具 ---------- */
  function _nowSec() { return Math.floor(Date.now() / 1000); }

  function _encodePath(p) {
    // 仅编码 path 段, 保留 '/'
    return String(p).split('/').map(function (seg) {
      try { return encodeURIComponent(seg); } catch (e) { return seg; }
    }).join('/');
  }

  function _fingerprint(key, file) {
    // 断点续传的唯一标识: 键 + 大小 + 修改时间 + 文件名
    var s = [key, file && file.size, file && file.lastModified, file && file.name].join('|');
    var h = 0;
    for (var i = 0; i < s.length; i++) { h = ((h << 5) - h + s.charCodeAt(i)) | 0; }
    return 'u_' + (h >>> 0).toString(36);
  }

  function _lsGet(k) {
    try {
      if (typeof localStorage === 'undefined') return null;
      var v = localStorage.getItem(k);
      return v ? JSON.parse(v) : null;
    } catch (e) { return null; }
  }
  function _lsSet(k, v) {
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(k, JSON.stringify(v)); } catch (e) {}
  }
  function _lsDel(k) {
    try { if (typeof localStorage !== 'undefined') localStorage.removeItem(k); } catch (e) {}
  }

  /* ---------- 配置读取 ---------- */
  function _cfg() {
    var c = _lsGet(STORAGE_CONFIG) || {};
    var bucket = (typeof COS_BUCKET !== 'undefined') ? COS_BUCKET : '';
    var region = (typeof COS_REGION !== 'undefined') ? COS_REGION : '';
    var base = (typeof MEDIA_COS_BASE !== 'undefined') ? MEDIA_COS_BASE : '';
    var primary = (typeof MEDIA_COS_PRIMARY !== 'undefined') ? !!MEDIA_COS_PRIMARY : false;
    return {
      stsUrl: String(c.stsUrl || ''),
      token: String(c.token || ''),
      bucket: bucket,
      region: region,
      base: base,
      primary: primary
    };
  }

  function isConfigured() {
    var c = _cfg();
    return !!(c.stsUrl && c.token && c.bucket && c.region);
  }
  function isPrimary() {
    return !!_cfg().primary;
  }

  /** 拼接公有读 URL(桶 public-read, 直接拼 base + 编码路径) */
  function buildUrl(key) {
    var c = _cfg();
    if (!c.base || !key) return '';
    return c.base.replace(/\/$/, '') + '/' + _encodePath(String(key).replace(/^\/+/, ''));
  }

  /** 校验对象键: 必须落在允许前缀, 禁止穿越 / 绝对 URL */
  function validateKey(key) {
    if (!key || typeof key !== 'string') return false;
    if (/^[a-z]+:\/\//i.test(key)) return false;
    if (/(^|\/)\.\.(\/|$)/.test(key)) return false;
    if (key.indexOf('\0') >= 0) return false;
    var k = key.replace(/^\/+/, '');
    for (var i = 0; i < ALLOWED_PREFIXES.length; i++) {
      if (k.indexOf(ALLOWED_PREFIXES[i]) === 0) return true;
    }
    return false;
  }

  /* ---------- STS 临时密钥获取(带缓存) ---------- */
  var _credPromise = null;

  function _fetchStsCredential() {
    // 命中未过期缓存
    var cached = _lsGet(STORAGE_CRED);
    if (cached && cached.tmpSecretId && (cached.expiredTime - CRED_EXPIRY_SAFETY) > _nowSec()) {
      return Promise.resolve(cached);
    }
    // 复用进行中的请求(避免并发重复签发)
    if (_credPromise) return _credPromise;
    var c = _cfg();
    if (!c.stsUrl) {
      return Promise.reject(new Error('COS 未配置 STS 地址'));
    }
    _credPromise = new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', c.stsUrl, true);
      xhr.setRequestHeader('x-tcg-token', c.token);
      xhr.onreadystatechange = function () {
        if (xhr.readyState !== 4) return;
        _credPromise = null;
        if (xhr.status >= 200 && xhr.status < 300) {
          var data;
          try { data = JSON.parse(xhr.responseText); } catch (e) { reject(new Error('STS 返回非 JSON')); return; }
          if (!data || data.code !== 0 || !data.tmpSecretId) {
            reject(new Error((data && data.msg) || 'STS 签发失败'));
            return;
          }
          _lsSet(STORAGE_CRED, data);
          resolve(data);
        } else {
          reject(new Error('STS HTTP ' + xhr.status));
        }
      };
      xhr.onerror = function () { _credPromise = null; reject(new Error('STS 网络错误')); };
      xhr.ontimeout = function () { _credPromise = null; reject(new Error('STS 超时')); };
      xhr.timeout = 10000;
      try { xhr.send(); } catch (e) { _credPromise = null; reject(e); }
    });
    return _credPromise;
  }

  /* SDK 的 getAuthorization 回调: 把临时密钥喂给 SDK */
  function _getAuthorization(options, callback) {
    _fetchStsCredential().then(function (cred) {
      callback({
        TmpSecretId: cred.tmpSecretId,
        TmpSecretKey: cred.tmpSecretKey,
        SecurityToken: cred.sessionToken,
        StartTime: cred.startTime,
        ExpiredTime: cred.expiredTime
      });
    }, function (err) {
      // SDK 对失败的处理: 传空对象让本次请求报错, 由调用方捕获
      callback({});
    });
  }

  var _cosInstance = null;
  function _cos() {
    if (_cosInstance) return _cosInstance;
    var Ctor = (typeof window !== 'undefined' && window.COS) ? window.COS : null;
    if (!Ctor) throw new Error('COS SDK 未加载');
    var c = _cfg();
    _cosInstance = new Ctor({
      getAuthorization: _getAuthorization,
      FileParallelLimit: CONCURRENCY,
      ChunkParallelLimit: CONCURRENCY,
      ChunkSize: CHUNK_SIZE,
      UseAccelerate: false
    });
    return _cosInstance;
  }
  // 配置变更后重建实例(测试用 + 设置保存后)
  function _resetCos() { _cosInstance = null; }

  /* ---------- 操作: 上传 ---------- */

  /** 计算分片计划(纯函数, 可测) */
  function multipartPlan(file) {
    var size = file && typeof file.size === 'number' ? file.size : 0;
    if (size <= 0) return { useMultipart: false, parts: [] };
    if (size <= MULTIPART_THRESHOLD) return { useMultipart: false, parts: [{ partNumber: 1, start: 0, end: size }] };
    var parts = [];
    var partNumber = 1;
    for (var off = 0; off < size; off += CHUNK_SIZE) {
      parts.push({ partNumber: partNumber, start: off, end: Math.min(off + CHUNK_SIZE, size) });
      partNumber++;
    }
    return { useMultipart: true, parts: parts };
  }

  function _putObject(file, key, onProgress) {
    return new Promise(function (resolve, reject) {
      _cos().putObject({
        Bucket: _cfg().bucket,
        Region: _cfg().region,
        Key: key,
        Body: file,
        onProgress: function (info) {
          if (onProgress) onProgress(info.percent || 0, info);
        }
      }, function (err, data) {
        if (err) { reject(err); return; }
        resolve({ url: buildUrl(key), key: key, etag: data && data.ETag, multipart: false });
      });
    });
  }

  function _slice(file, start, end) {
    // file.slice 在 Android 上前缀兼容
    if (file.slice) return file.slice(start, end);
    if (file.webkitSlice) return file.webkitSlice(start, end);
    if (file.mozSlice) return file.mozSlice(start, end);
    return file;
  }

  function _uploadPart(key, uploadId, partNumber, body) {
    return new Promise(function (resolve, reject) {
      _cos().uploadPart({
        Bucket: _cfg().bucket,
        Region: _cfg().region,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: body
      }, function (err, data) {
        if (err) reject(err);
        else resolve({ partNumber: partNumber, etag: data && data.ETag });
      });
    });
  }

  /** 并发上传分片, 带断点续传(本地持久化 uploadId + 已完成分片) */
  function _multipartUpload(file, key, plan, onProgress) {
    var fp = _fingerprint(key, file);
    var store = _lsGet(STORAGE_UPLOADS) || {};
    var rec = store[fp] && store[fp].key === key && store[fp].size === file.size ? store[fp] : null;

    function saveRec() {
      store[fp] = rec;
      _lsSet(STORAGE_UPLOADS, store);
    }
    function clearRec() {
      delete store[fp];
      _lsSet(STORAGE_UPLOADS, store);
    }

    function init() {
      return new Promise(function (resolve, reject) {
        _cos().multipartInit({
          Bucket: _cfg().bucket,
          Region: _cfg().region,
          Key: key
        }, function (err, data) {
          if (err) reject(err);
          else resolve(data && data.UploadId);
        });
      });
    }

    function runParts(uploadId) {
      var done = rec && rec.parts ? rec.parts : {}; // partNumber -> etag
      var total = plan.parts.length;
      var uploadedBytes = 0;
      // 已完成分片字节数
      Object.keys(done).forEach(function (pn) {
        var p = plan.parts[parseInt(pn, 10) - 1];
        if (p) uploadedBytes += (p.end - p.start);
      });
      function report() {
        if (onProgress) onProgress(file.size ? uploadedBytes / file.size : 0, null);
      }
      report();

      var queue = plan.parts.filter(function (p) { return !done[p.partNumber]; });
      var idx = 0;
      var failed = null;
      /* V10.29.0 修复: 用 remaining 计数判定"全部完成", 而不是 idx>=queue.length。
       * 原写法在并发(CONCURRENCY)下: 队列派发完后任意一片先完成就会触发 next(),
       * 此时其它片仍在传, allDone 被误判为 false → 误 reject, 导致所有 >5MB 文件
       * 在第一片完成时就失败。remaining 只在每片真正 settle 时递减, 归零才校验。 */
      var remaining = queue.length;
      return new Promise(function (resolve, reject) {
        function next() {
          if (failed) return;
          if (idx >= queue.length) return; // 无更多待派发分片, 等在途分片 settle
          var p = queue[idx++];
          _uploadPart(key, uploadId, p.partNumber, _slice(file, p.start, p.end)).then(function (res) {
            if (failed) return;
            done[p.partNumber] = res.etag;
            uploadedBytes += (p.end - p.start);
            rec = { key: key, size: file.size, uploadId: uploadId, parts: done };
            saveRec();
            report();
            remaining--;
            if (remaining === 0) {
              var allDone = plan.parts.every(function (pp) { return !!done[pp.partNumber]; });
              if (allDone) resolve(done); else { reject(new Error('分片未全部完成')); }
            } else {
              next();
            }
          }, function (err) { failed = err; reject(err); });
        }
        for (var w = 0; w < CONCURRENCY && w < queue.length; w++) next();
        if (queue.length === 0) resolve(done);
      });
    }

    function complete(uploadId, done) {
      var parts = plan.parts.map(function (p) {
        return { PartNumber: p.partNumber, ETag: done[p.partNumber] };
      });
      return new Promise(function (resolve, reject) {
        _cos().multipartComplete({
          Bucket: _cfg().bucket,
          Region: _cfg().region,
          Key: key,
          UploadId: uploadId,
          Parts: parts
        }, function (err, data) {
          if (err) { reject(err); return; }
          clearRec();
          resolve({ url: buildUrl(key), key: key, etag: data && data.ETag, multipart: true, uploadId: uploadId });
        });
      });
    }

    return (rec && rec.uploadId ? Promise.resolve(rec.uploadId) : init().then(function (id) {
      rec = { key: key, size: file.size, uploadId: id, parts: {} };
      saveRec();
      return id;
    })).then(function (uploadId) {
      return runParts(uploadId).then(function (done) {
        return complete(uploadId, done);
      });
    });
  }

  function upload(file, key, opts) {
    opts = opts || {};
    return new Promise(function (resolve, reject) {
      if (!isConfigured()) { reject(new Error('COS 未配置')); return; }
      if (!file) { reject(new Error('文件为空')); return; }
      if (!validateKey(key)) { reject(new Error('对象键不合法: ' + key)); return; }
      var plan = multipartPlan(file);
      var p = plan.useMultipart
        ? _multipartUpload(file, key, plan, opts.onProgress)
        : _putObject(file, key, opts.onProgress);
      p.then(resolve, reject);
    });
  }

  /* ---------- 操作: 删除 / 查头 / 复制 / 签名 URL ---------- */
  function remove(key) {
    return new Promise(function (resolve, reject) {
      if (!isConfigured()) { reject(new Error('COS 未配置')); return; }
      if (!validateKey(key)) { reject(new Error('对象键不合法')); return; }
      _cos().deleteObject({
        Bucket: _cfg().bucket,
        Region: _cfg().region,
        Key: key
      }, function (err, data) {
        // 已不存在也视为删除成功(幂等)
        if (err && err.statusCode !== 404 && String(err.code) !== 'NoSuchKey') { reject(err); return; }
        resolve({ key: key, deleted: true });
      });
    });
  }

  function head(key) {
    return new Promise(function (resolve, reject) {
      if (!isConfigured()) { reject(new Error('COS 未配置')); return; }
      _cos().headObject({
        Bucket: _cfg().bucket,
        Region: _cfg().region,
        Key: key
      }, function (err, data) {
        if (err) {
          // 404 表示鉴权通过但对象不存在 —— 也算"连通"信号
          if (err.statusCode === 404 || String(err.code) === 'NoSuchKey') {
            resolve({ exists: false, key: key, connected: true });
          } else { reject(err); }
          return;
        }
        resolve({ exists: true, key: key, size: data && data.headers && data.headers['content-length'], connected: true });
      });
    });
  }

  function copy(srcKey, dstKey) {
    return new Promise(function (resolve, reject) {
      if (!isConfigured()) { reject(new Error('COS 未配置')); return; }
      if (!validateKey(srcKey) || !validateKey(dstKey)) { reject(new Error('对象键不合法')); return; }
      var c = _cfg();
      _cos().putObjectCopy({
        Bucket: c.bucket,
        Region: c.region,
        Key: dstKey,
        CopySource: '/' + c.bucket + '/' + _encodePath(srcKey.replace(/^\/+/, ''))
      }, function (err, data) {
        if (err) { reject(err); return; }
        resolve({ key: dstKey, copied: true });
      });
    });
  }

  function signedUrl(key) {
    return new Promise(function (resolve, reject) {
      if (!isConfigured()) { reject(new Error('COS 未配置')); return; }
      try {
        var url = _cos().getObjectUrl({
          Bucket: _cfg().bucket,
          Region: _cfg().region,
          Key: key,
          Sign: true,
          Expires: 900
        });
        resolve(url);
      } catch (e) { reject(e); }
    });
  }

  /* ---------- 设置页交互 ---------- */
  function loadConfigToUI() {
    var c = _lsGet(STORAGE_CONFIG) || {};
    if (typeof document === 'undefined') return;
    var u = document.getElementById('cos-sts-url');
    var t = document.getElementById('cos-sts-token');
    if (u) u.value = c.stsUrl || '';
    if (t) t.value = c.token || '';
    _setStatus(0, '未连接');
  }

  function saveConfigFromUI() {
    if (typeof document === 'undefined') return false;
    var u = document.getElementById('cos-sts-url');
    var t = document.getElementById('cos-sts-token');
    var stsUrl = u ? String(u.value || '').trim() : '';
    var token = t ? String(t.value || '').trim() : '';
    _lsSet(STORAGE_CONFIG, { stsUrl: stsUrl, token: token });
    _resetCos();
    return true;
  }

  function _setStatus(code, msg) {
    if (typeof document === 'undefined') return;
    var el = document.getElementById('cos-status');
    if (!el) return;
    el.textContent = msg;
    el.className = 'text-xs mt-1 ' + (code === 1 ? 'text-green-600' : (code === 2 ? 'text-red-600' : 'text-gray-400'));
  }

  /** 连通性测试: HEAD 一个不可能存在的探针键。404 也算成功(证明鉴权+访问正常) */
  function testConnection() {
    _setStatus(0, '测试中…');
    saveConfigFromUI();
    return head('media-library/__conn_probe_' + _nowSec()).then(function (r) {
      _setStatus(1, r.exists ? '已连接' : '已连接(鉴权正常)');
      return true;
    }, function (err) {
      _setStatus(2, '失败: ' + (err && err.message || err));
      return false;
    });
  }

  /* ---------- 暴露 ---------- */
  var CosStore = {
    isConfigured: isConfigured,
    isPrimary: isPrimary,
    config: _cfg,
    buildUrl: buildUrl,
    validateKey: validateKey,
    upload: upload,
    remove: remove,
    head: head,
    copy: copy,
    signedUrl: signedUrl,
    loadConfigToUI: loadConfigToUI,
    saveConfigFromUI: saveConfigFromUI,
    testConnection: testConnection,
    // 测试钩子
    __test: {
      multipartPlan: multipartPlan,
      _fingerprint: _fingerprint,
      _encodePath: _encodePath,
      _getAuthorization: _getAuthorization,
      ALLOWED_PREFIXES: ALLOWED_PREFIXES,
      MULTIPART_THRESHOLD: MULTIPART_THRESHOLD,
      CHUNK_SIZE: CHUNK_SIZE,
      CONCURRENCY: CONCURRENCY,
      STORAGE_CONFIG: STORAGE_CONFIG,
      STORAGE_UPLOADS: STORAGE_UPLOADS,
      _resetCos: _resetCos
    }
  };

  if (typeof window !== 'undefined') window.CosStore = CosStore;
  if (typeof module !== 'undefined' && module.exports) module.exports = CosStore;
})();
