/* ===========================================================
 * 模块: 14-cos-transport.js — COS 统一传输门面 (新增, P1)
 * -----------------------------------------------------------
 * 设计目标: 三端(Android/iOS/PWA)统一 Promise 化 COS 能力:
 *   getCredentials / upload / delete / head / signGetUrl / abort
 *
 * 加载顺序: 在 demo.html 中于 00-config.js 之后、06-media.js 之前引入。
 *   依赖 window.TCG_CONFIG 与 window.TCG_MEDIA_PATHS（若可用）。
 *   非 ESM: 挂 window.TCG_COS 全局单例，与项目现有约定一致。
 *
 * 适配器:
 *   - Cordova(Android/iOS) → cordova.plugins.TcgCos（原生 SDK 桥接，分块/断点续传在原生侧）
 *   - PWA/浏览器           → window.COS (cos-js-sdk-v5, vendor 本地化)
 *
 * 安全红线:
 *   - 临时密钥仅内存驻留，不写 localStorage、不打印、不进日志
 *   - 客户端永不接触永久密钥；删除权由服务端策略控制
 *   - 凭证过期前 60s 自动刷新；签名时间用服务端下发的 serverTime 校准
 * =========================================================== */
(function () {
  'use strict';

  var CFG = window.TCG_CONFIG || {};
  var _cachedCred = null;     // { credentials, bucket, region, expiredAt, serverTime }
  /* V10.35.31: 换密钥失败负缓存与并发合并（COS 页回退本地索引时 300 个 head 并发取密钥） */
  var CRED_FAIL_TTL = 15000;  // 失败负缓存窗口(ms)
  var _credInflight = {};     // intent -> Promise
  var _credFailCache = {};    // intent -> { at, message }
  var _linkKey = '';          // 登录瞬间注入的 linkKey（内存驻留，绝不落盘）
  var _adapter = null;

  // ---------- 环境判定 ----------
  function isCordova() {
    return !!(window.cordova && window.cordova.platformId &&
      (window.cordova.platformId === 'android' || window.cordova.platformId === 'ios'));
  }

  function getAdapter() {
    if (_adapter) return _adapter;
    /* V10.29.3: Cordova 环境不再硬依赖原生插件。
     * 旧实现只要 cordova.platformId 是 android/ios 就要求 cordova.plugins.TcgCos，
     * 而 config.xml 从未声明该插件(config.xml 无 <plugin name="cordova-plugin-tcg-cos">)，
     * 于是真机上每一次 TCG_COS.upload() 都会在适配器阶段同步抛错 → 上传必然失败。
     * 现在: 有原生插件用原生(分块/断点续传在原生侧)，没有就退回随包内置的
     * cos-js-sdk-v5(vendor/cos-js-sdk-v5.min.js, demo.html 已 <script> 引入)。 */
    if (isCordova() && window.cordova.plugins && window.cordova.plugins.TcgCos) {
      _adapter = 'native';
      return _adapter;
    }
    if (window.COS) {
      _adapter = 'js';
      return _adapter;
    }
    throw new Error(isCordova()
      ? '[TCG_COS] Cordova 环境缺少 cordova-plugin-tcg-cos 插件，且 cos-js-sdk-v5 未加载(vendor 未加载)'
      : '[TCG_COS] 浏览器环境缺少 cos-js-sdk-v5，请检查 vendor 引入');
  }

  /** 适配器获取纳入 Promise 链: SDK/插件缺失时统一返回 rejected Promise,
   *  而不是同步抛出——否则调用方 .then().catch() 会漏掉该异常。 */
  function getAdapterAsync() {
    return new Promise(function (resolve, reject) {
      try { resolve(getAdapter()); } catch (e) { reject(e); }
    });
  }

  // ---------- 凭证 ----------
  /** 统一两种 STS 返回形态: {code:0,tmpSecretId,...} 与 {code:0,credentials:{...}}。
   *  V10.29.9 从 fetchStsByLinkKey 内部提升到模块级, 供“简单请求(POST 表单)”通道复用。 */
  function normalizeSts(data) {
    if (!data) throw new Error('[TCG_COS] STS 空响应');
    var c = data.credentials || data;
    var sec = c.sessionToken || c.securityToken || c.token || c.Token;
    if (data.code !== undefined && data.code !== 0) {
      throw new Error('[TCG_COS] STS 签发失败 code=' + data.code + (data.msg ? (' ' + data.msg) : ''));
    }
    if (!c.tmpSecretId || !c.tmpSecretKey || !sec) throw new Error('[TCG_COS] STS 响应无 credentials');
    return {
      credentials: {
        tmpSecretId: c.tmpSecretId,
        tmpSecretKey: c.tmpSecretKey,
        securityToken: sec,
        startTime: c.startTime || data.startTime,
        expiredTime: c.expiredTime || data.expiredTime
      },
      bucket: data.bucket || CFG.COS_BUCKET,
      region: data.region || CFG.COS_REGION,
      serverTime: data.serverTime || data.startTime || c.startTime
    };
  }

  function parseStsText(raw, status) {
    if (status < 200 || status >= 300) throw new Error('[TCG_COS] STS HTTP ' + status);
    var data;
    try { data = JSON.parse(raw); } catch (e) { throw new Error('[TCG_COS] STS 响应非 JSON'); }
    return normalizeSts(data);
  }

  /* V10.29.9 「简单请求」通道: POST + application/x-www-form-urlencoded。
   * 为什么必须加这条通道: 实测线上函数 URL 对 OPTIONS 预检一律短路(四种 Origin 都返回
   * 200 且**不带** Access-Control-Allow-*), 于是任何带自定义头(x-tcg-token / X-Link-Key)
   * 的跨域请求在 Android WebView / iOS WKWebView 上都会因预检无 CORS 头而中止 ——
   * 这正是“组长手机端取了密钥却传不上去”的直接死因。表单 POST 属 CORS 简单请求,
   * 不触发预检; 凭据放 body, 也不会像 GET ?lk= 那样落进函数访问日志。
   * pairs: { t: token } 或 { lk: linkKey }。 */
  function postStsForm(endpoint, pairs) {
    var seg = [];
    for (var k in pairs) {
      if (Object.prototype.hasOwnProperty.call(pairs, k) && pairs[k]) {
        seg.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(pairs[k])));
      }
    }
    var body = seg.join('&');
    var FORM_CT = 'application/x-www-form-urlencoded;charset=UTF-8';

    function viaFetch() {
      if (typeof fetch !== 'function') return Promise.reject(new Error('[TCG_COS] 无可用传输层'));
      return fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': FORM_CT },
        body: body
      }).then(function (r) {
        /* 先判状态码: 非 2xx 时不解析 body(各桩/环境下 body 既可能是空也可能是错误页),
         * 直接抛带状态码的错误, 便于上层区分“凭据错(401/403)不换通道、其它错误可兜底”。 */
        if (r.status && (r.status < 200 || r.status >= 300)) {
          throw new Error('[TCG_COS] STS HTTP ' + r.status);
        }
        if (typeof r.text === 'function') return r.text().then(function (t) { return parseStsText(t, r.status || 200); });
        return r.json().then(normalizeSts);
      });
    }

    if (typeof XMLHttpRequest === 'undefined') return viaFetch();
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', endpoint, true);
      xhr.setRequestHeader('Content-Type', FORM_CT);
      xhr.timeout = 12000;
      xhr.onreadystatechange = function () {
        if (xhr.readyState !== 4) return;
        try { resolve(parseStsText(xhr.responseText, xhr.status)); } catch (e) { reject(e); }
      };
      xhr.onerror = function () { reject(new Error('[TCG_COS] STS(form) 网络错误')); };
      xhr.ontimeout = function () { reject(new Error('[TCG_COS] STS(form) 超时')); };
      try { xhr.send(body); } catch (e) { reject(e); }
    });
  }

  /* V10.35.0 「无预检 JSON」通道: POST + text/plain，body 为 JSON 字符串。
   * 为什么还要这一条: 上面的表单通道依赖服务端真的能解析 urlencoded ——
   * 线上旧版 sts-service 只做 JSON.parse，表单 body 解析为空，把"没带 linkKey"
   * 当身份无效回 401（三向实测的真实 401 来源）。而带自定义头 X-Link-Key 的 GET
   * 属 CORS 非简单请求，函数 URL 的 OPTIONS 预检被网关短路、不回 CORS 头，
   * 在 WebView 里根本发不出去。
   * text/plain + JSON 字符串二者兼得：Content-Type 在简单请求白名单内（不预检），
   * body 又是服务端旧版 safeParse 就能解析的标准 JSON —— 不需要先重新部署云函数，
   * 客户端升级后即可恢复取密钥能力；新部署的服务端 parseBody 同样兼容。
   * 字段同时给 linkKey（服务端旧字段）与 lk（表单同义字段），两版服务端都能命中。 */
  function postStsPlain(endpoint, linkKey, intent, scopeHint) {
    var payload = { linkKey: linkKey, lk: linkKey, intent: intent || 'rw' };
    if (scopeHint) payload.scope = scopeHint;
    var body = JSON.stringify(payload);
    var CT = 'text/plain;charset=UTF-8';

    function viaFetch() {
      if (typeof fetch !== 'function') return Promise.reject(new Error('[TCG_COS] 无可用传输层'));
      return fetch(endpoint, { method: 'POST', headers: { 'Content-Type': CT }, body: body })
        .then(function (r) {
          if (r.status && (r.status < 200 || r.status >= 300)) throw new Error('[TCG_COS] STS HTTP ' + r.status);
          if (typeof r.text === 'function') return r.text().then(function (t) { return parseStsText(t, r.status || 200); });
          return r.json().then(normalizeSts);
        });
    }

    if (typeof XMLHttpRequest === 'undefined') return viaFetch();
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', endpoint, true);
      xhr.setRequestHeader('Content-Type', CT);
      xhr.timeout = 12000;
      xhr.onreadystatechange = function () {
        if (xhr.readyState !== 4) return;
        try { resolve(parseStsText(xhr.responseText, xhr.status)); } catch (e) { reject(e); }
      };
      xhr.onerror = function () { reject(new Error('[TCG_COS] STS(plain) 网络错误')); };
      xhr.ontimeout = function () { reject(new Error('[TCG_COS] STS(plain) 超时')); };
      try { xhr.send(body); } catch (e) { reject(e); }
    });
  }

  /** STS 端点/令牌覆盖值(内存驻留)。由 15-cos-sync 从本机持久层读出后经
   *  setStsOverride 注入 —— 本模块自身绝不触碰持久化存储(凭证与身份凭据
   *  的安全红线: 内存驻留、不落盘、不进日志)。
   *  存在令牌时走 tcg 协议(GET + x-tcg-token, 已部署的 cos-sts 云函数);
   *  否则走 linkKey 协议(sts-service, 按用户角色最小授权, 部署后自动启用)。 */
  var _stsOverride = { url: '', token: '' };

  function setStsOverride(o) {
    o = o || {};
    _stsOverride.url = (typeof o.url === 'string') ? o.url : '';
    _stsOverride.token = (typeof o.token === 'string') ? o.token : '';
    _cachedCred = null;
  }
  function getStsConfig() {
    return {
      url: _stsOverride.url || (CFG.COS_STS_ENDPOINT || ''),
      hasToken: !!_stsOverride.token,
      mode: _stsOverride.token ? 'tcg' : 'linkkey'
    };
  }

  /** tcg 协议: GET + x-tcg-token → {code:0,tmpSecretId,tmpSecretKey,sessionToken,startTime,expiredTime,bucket,region,ttl}。
   *  用 XHR 而非 fetch: 兼容 Android 7 WebView 与 Cordova file:// 场景（同项目既有约定）。 */
  function fetchTcgSts(endpoint, token) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', endpoint, true);
      xhr.setRequestHeader('x-tcg-token', token);
      xhr.timeout = 10000;
      xhr.onreadystatechange = function () {
        if (xhr.readyState !== 4) return;
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error('[TCG_COS] STS(tcg) HTTP ' + xhr.status)); return;
        }
        var data;
        try { data = JSON.parse(xhr.responseText); } catch (e) {
          reject(new Error('[TCG_COS] STS(tcg) 响应非 JSON')); return;
        }
        if (!data || data.code !== 0 || !data.tmpSecretId || !data.sessionToken) {
          reject(new Error('[TCG_COS] STS(tcg) 签发失败 code=' + (data && data.code))); return;
        }
        resolve({
          credentials: {
            tmpSecretId: data.tmpSecretId,
            tmpSecretKey: data.tmpSecretKey,
            securityToken: data.sessionToken,
            startTime: data.startTime,
            expiredTime: data.expiredTime
          },
          bucket: data.bucket || CFG.COS_BUCKET,
          region: data.region || CFG.COS_REGION,
          serverTime: data.startTime
        });
      };
      xhr.onerror = function () { reject(new Error('[TCG_COS] STS(tcg) 网络错误')); };
      xhr.ontimeout = function () { reject(new Error('[TCG_COS] STS(tcg) 超时')); };
      try { xhr.send(); } catch (e) { reject(e); }
    });
  }

  /** linkKey 协议: 同一 STS 端点, 用登录身份(X-Link-Key)换临时密钥。
   *  V10.29.3 起云端 cos-sts 云函数同时接受 x-tcg-token 与 X-Link-Key 两种头,
   *  所以这里优先 GET + X-Link-Key(与 tcg 协议同形), 端点若只实现了 POST 版本
   *  (sts-service/index.js 的旧形态), 再退回一次 POST, 避免两套服务各改一遍。
   *  凭据红线不变: linkKey 只在内存, 不进 localStorage、不打日志。 */
  function fetchStsByLinkKey(endpoint, linkKey, intent, scopeHint) {
    /* 复用模块级归一化(V10.29.9 提升, 三条通道共用同一套响应解析) */
    function normalize(data) { return normalizeSts(data); }
    function parse(raw, status) { return parseStsText(raw, status); }

    function postByFetch(reason) {
      return fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Link-Key': linkKey },
        body: JSON.stringify({ intent: intent || 'rw', scope: scopeHint || null }),
      }).then(function (r) {
        /* 先判状态: 非 2xx 直接给出 HTTP 码, 不去解析可能不存在的 body */
        if (r.status < 200 || r.status >= 300) throw new Error('[TCG_COS] STS HTTP ' + r.status);
        /* 浏览器/Cordova 响应有 text(); 部分桩/运行环境只给 json() → 双形态兼容 */
        if (typeof r.text === 'function') {
          return r.text().then(function (t) { return parse(t, r.status); });
        }
        return r.json().then(normalize);
      });
    }

    /* 无 XHR 的运行环境(单测/服务端)直接走 POST, 保证链路可测 */
    if (typeof XMLHttpRequest === 'undefined') return postByFetch('no-xhr');

    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', endpoint, true);
      xhr.setRequestHeader('X-Link-Key', linkKey);
      xhr.timeout = 12000;
      xhr.onreadystatechange = function () {
        if (xhr.readyState !== 4) return;
        try { resolve(parse(xhr.responseText, xhr.status)); } catch (e) { reject(e); }
      };
      xhr.onerror = function () { reject(new Error('[TCG_COS] STS(linkKey) 网络错误')); };
      xhr.ontimeout = function () { reject(new Error('[TCG_COS] STS(linkKey) 超时')); };
      try { xhr.send(); } catch (e) { reject(e); }
    }).catch(function (err) {
      /* V10.35.0: 401/403 也重试一次 POST JSON —— 部分网关把 GET 的自定义头丢掉,
       * 服务端因此取不到 linkKey 而回 401, 换成带 body 的 POST 才能通过。
       * 身份真无效时 POST 同样 401, 最终错误照旧上报, 不会掩盖问题。 */
      if (!/HTTP (404|405|401|403)/.test(err && err.message || '')) throw err;
      return postByFetch('fallback-post');
    });
  }


  /** 缓存临时凭证；timeOffset 用服务端时间对齐签名基准，规避手机时钟漂移 */
  function storeCred(intent, data) {
    var c = data.credentials;
    _cachedCred = {
      intent: intent,
      credentials: c,
      bucket: data.bucket || CFG.COS_BUCKET,
      region: data.region || CFG.COS_REGION,
      expiredAt: c.expiredTime,
      // 关键：用服务端时间做签名基准，规避手机时钟漂移
      timeOffset: data.serverTime ? (data.serverTime - Math.floor(Date.now() / 1000)) : 0,
    };
    return _cachedCred;
  }

  /** 本地配置类错误(token 不打网络即可判定): 不做负缓存, 免得掩盖刚注入的身份 */
  function _localErr(msg) {
    var e = new Error(msg);
    e.tcgLocal = true;
    return e;
  }

  /** 从 STS 服务换取临时密钥；TTL 内复用，过期前 60s 刷新 */
  function getCredentials(intent, scopeHint) {
    intent = intent === 'ro' ? 'ro' : 'rw';
    var now = Math.floor(Date.now() / 1000);
    if (_cachedCred && _cachedCred.intent === intent &&
        _cachedCred.expiredAt - 60 > now) {
      return Promise.resolve(_cachedCred);
    }
    /* V10.35.31 需求7（模拟器回归实测暴露的可靠性问题）：
     * 服务端列举失败后 COS 页会回退本地索引，对最多 300 个 key 并发 head()；
     * 旧逻辑"失败不缓存"导致每个 head 都独立走完三通道换密钥 —— 实测一次进页面
     * 4.3 秒内打出 600 条 STS HTTP 401（云函数计费与限流风险、页面加载被拖长）。
     * 两道防线把同一批失败收敛成一次：
     *   ① single-flight：同一 intent 的并发换密钥共用同一个 Promise；
     *   ② 负缓存：失败后 15 秒内复用同一错误、不再发请求；成功即刻清空。
     * 语义不变：错误照旧如实抛给上层；注入 linkKey / clearCredentials 会清空负缓存，
     * 不会挡住"重登后立刻可用"。 */
    var bad = _credFailCache[intent];
    if (bad && (Date.now() - bad.at) < CRED_FAIL_TTL) {
      return Promise.reject(new Error(bad.message));
    }
    if (_credInflight[intent]) return _credInflight[intent];
    var pending = _fetchCred(intent, scopeHint).then(function (c) {
      delete _credInflight[intent];
      delete _credFailCache[intent];
      return c;
    }, function (err) {
      delete _credInflight[intent];
      if (!(err && err.tcgLocal)) {
        _credFailCache[intent] = { at: Date.now(), message: (err && err.message) || String(err) };
      }
      throw err;
    });
    _credInflight[intent] = pending;
    return pending;
  }

  /** 真正的换密钥链路（缓存/去重由 getCredentials 负责） */
  function _fetchCred(intent, scopeHint) {
    var ovr = _stsOverride;
    var endpoint = ovr.url || CFG.COS_STS_ENDPOINT || '';
    if (!endpoint) return Promise.reject(_localErr('[TCG_COS] 未配置 COS_STS_ENDPOINT'));

    // 路径一: tcg 协议（cos-sts 云函数 + 共享令牌；令牌由 15-cos-sync 注入, 仅编辑者本机）
    if (ovr.token) {
      /* V10.29.9 顺序调换: 先用「表单 POST」——CORS 简单请求, 不触发预检, 在函数 URL
       * 预检被网关短路的环境(真机 WebView)下才走得通; 失败再退回原来的 GET + 自定义头,
       * 保证已开放预检的部署形态(同源/自建反代)仍可用。 */
      return postStsForm(endpoint, { t: ovr.token })
        .catch(function () { return fetchTcgSts(endpoint, ovr.token); })
        .then(function (data) { return storeCred(intent, data); });
    }

    // 路径二: linkKey 协议（同一 cos-sts 端点, 用登录身份换密钥）。凭据来源：
    // linkKey（PBKDF2 派生自明文密码，仅登录瞬间存在于内存）。绝不从 localStorage
    // 读 linkKey —— 它不落盘，调用方需在登录后经 setLinkKey 注入。
    var linkKey = _linkKey || (window.TCG && window.TCG.getLinkKey && window.TCG.getLinkKey()) || '';
    if (!linkKey) return Promise.reject(_localErr('[TCG_COS] 缺 linkKey：请在登录成功后调用 TCG_COS.setLinkKey(lk)'));

    /* V10.35.0 修复（真机 COS 上传 401 的客户端根因）：
     * 旧逻辑「表单通道报 401/403 就直接抛出不换通道」，其前提是“401 只可能来自身份无效”。
     * 实测不成立于旧部署：sts-service 只做 JSON.parse，表单 body `lk=...` 解析为空 →
     * 服务端把“没带 linkKey”当身份无效回 401。此时换 header 通道本可成功，却被这条
     * 判断掐断，表现为 UploadCenter.cosReady()=true 而 TCG_COS.upload 恒失败
     * （[TCG_COS] STS HTTP 401），资源库/车型详情上传全部静默回退飞书，COS 里没有对象。
     * 现改为：表单通道失败一律尝试 header 通道；身份真的无效时 header 通道同样 401，
     * 错误照样如实抛给上层，只是多一次无副作用的请求（STS 签发幂等、不落任何状态）。 */
    /* 通道降级链: 表单(旧服务端可能解析不了) → text/plain JSON(无预检、旧服务端也能解析)
     *            → GET + X-Link-Key(需预检，仅在同源/已开放 CORS 的部署可用) */
    return postStsForm(endpoint, { lk: linkKey })
      .catch(function (err) {
        var msg = (err && err.message) || '';
        if (typeof console !== 'undefined') console.warn('[TCG_COS] 表单通道换密钥失败, 改走无预检 JSON:', msg);
        return postStsPlain(endpoint, linkKey, intent, scopeHint);
      })
      .catch(function (err2) {
        var msg2 = (err2 && err2.message) || '';
        if (typeof console !== 'undefined') console.warn('[TCG_COS] 无预检 JSON 通道失败, 改走 header 通道:', msg2);
        return fetchStsByLinkKey(endpoint, linkKey, intent, scopeHint);
      })
      .then(function (data) { return storeCred(intent, data); });
  }

  function clearCredentials() { _cachedCred = null; _credInflight = {}; _credFailCache = {}; }
  /** 登录成功后由业务层注入 linkKey（deriveLinkKey 的产物，仅内存）。登出时传空串清除。 */
  function setLinkKey(lk) { _linkKey = (typeof lk === 'string') ? lk : ''; _cachedCred = null; _credInflight = {}; _credFailCache = {}; }

  // ---------- 幂等 Key ----------
  /** SHA-256(bytes) → hex。优先 SubtleCrypto，Cordova WebView 也支持 */
  function sha256Hex(blob) {
    if (!window.crypto || !window.crypto.subtle) {
      return Promise.reject(new Error('[TCG_COS] 当前环境无 SubtleCrypto，需在原生侧计算哈希'));
    }
    return blob.arrayBuffer().then(function (buf) {
      return window.crypto.subtle.digest('SHA-256', buf);
    }).then(function (hash) {
      return Array.prototype.map.call(new Uint8Array(hash), function (b) {
        return ('0' + b.toString(16)).slice(-2);
      }).join('');
    });
  }

  /**
   * 生成对象键 —— 严格沿用项目【现有 COS key 契约】，保证与
   * cos_upload_*.py / process_media_delete_queue.py / MEDIA_DIRECT_ASSETS 完全一致：
   *   照片: vehicle_images/<车型目录>/<文件名>        （与仓库/飞书同路径同名）
   *   视频: media-library/baseline/<tcgv_<hash>.mp4>  （与 GitHub Release 资产同名同字节）
   *
   * ⚠️ 绝不引入 hash 前缀或 vehicle_videos/ 目录——那会让删除脚本与播放映射失配，
   *    导致「删不掉 / 张冠李戴」。内容哈希只作为 x-cos-meta-sha256 元数据承载（见 upload）。
   *
   * 目录名优先复用单一命名真源 TCG_MEDIA_PATHS.photoRelPath / folderNameForVehicle，
   * 否则回退显式传入的 relPath / modelSlug，杜绝别名歧义。
   */
  function buildKey(opts) {
    var safe = String(opts.name || 'file').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);

    // 视频：与 Release 资产同名同字节，放 media-library/baseline/
    if (opts.category === 'video') {
      var asset = opts.assetName || opts.name;
      if (!asset) throw new Error('[TCG_COS] 视频缺少 assetName（应为 tcgv_<hash>.mp4），拒绝生成 key');
      asset = String(asset).replace(/[^A-Za-z0-9._-]/g, '_');
      return 'media-library/baseline/' + asset;
    }

    // 照片：优先用现成相对路径（单一真源产出），格式为 vehicle_images/<车型目录>/<文件>
    if (opts.relPath) {
      /* 按段过滤: 丢弃 ..、. 与空段, 既防穿越也避免 vehicle_images///x 这类畸形 key */
      var segs = String(opts.relPath).split('/').map(function (x) { return x.trim(); })
        .filter(function (x) { return x && x !== '.' && x !== '..'; });
      var rel = segs.join('/');
      if (!rel) throw new Error('[TCG_COS] relPath 清洗后为空，拒绝生成 key');
      return rel.indexOf('vehicle_images/') === 0 ? rel : ('vehicle_images/' + rel);
    }
    var slug = opts.modelSlug;
    if (!slug && window.TCG_MEDIA_PATHS && window.TCG_MEDIA_PATHS.folderNameForVehicle) {
      slug = window.TCG_MEDIA_PATHS.folderNameForVehicle(opts.vehicle);
    }
    if (!slug) throw new Error('[TCG_COS] 缺少 modelSlug/relPath，拒绝生成 key（防别名歧义）');
    /* 目录名来自单一真源(TCG_MEDIA_PATHS.folderNameForVehicle)，形态如「上汽名爵(赛博斯特)」「_共享」。
     * 绝不能按 ASCII 字符集清洗——项目 71 个车型目录无一纯 ASCII，清洗会把目录名清空/篡改，
     * 照片落到错误目录即「张冠李戴」。这里只做路径安全处理：去首尾空白、禁路径分隔符与 .. 穿越。 */
    slug = String(slug).trim().replace(/^[\\/]+|[\\/]+$/g, '').replace(/[\\/]/g, '_').replace(/\.\./g, '_');
    if (!slug || slug === '.' ) throw new Error('[TCG_COS] 车型目录名清洗后为空，拒绝生成 key');
    return 'vehicle_images/' + slug + '/' + safe;
  }

  // ---------- 适配器：上传 ----------
  function upload(opts) {
    // opts: { key, blob|filePath, sha256, mime, onProgress, multipartThreshold }
    return Promise.all([getAdapterAsync(), getCredentials('rw')]).then(function (_r) {
      var adapter = _r[0], cred = _r[1];
      var payload = {
        bucket: cred.bucket,
        region: cred.region,
        key: opts.key,
        credentials: cred.credentials,
        timeOffset: cred.timeOffset,
        sha256: opts.sha256,
        mime: opts.mime || 'application/octet-stream',
        multipartThreshold: opts.multipartThreshold || 5 * 1024 * 1024,
      };
      if (adapter === 'native') {
        payload.filePath = opts.filePath || opts.blob;
        return new Promise(function (resolve, reject) {
          window.cordova.plugins.TcgCos.upload(payload,
            function (res) { resolve(res); },
            function (err) { reject(new Error('[TCG_COS] native upload: ' + (err && err.message || err))); },
            opts.onProgress);
        });
      }
      // JS SDK：小文件 putObject，大文件 sliceUploadFile（SDK 自动分块+断点）
      /* V10.30.1 分片上传凭证续期 —— 手机端传大视频(数百 MB / 慢网)总时长会超过 STS 900s,
       * 旧实现把首次换到的凭证闭包固定住: SDK 中途重新请求授权时仍返回同一份已过期凭证,
       * 分片 PUT 全部 403, 现场表现就是"视频传到一半失败/根本传不进 COS"。
       * 现在每次授权都检查剩余有效期, 临期(120s)用同一 linkKey 换新; 续期失败才沿用旧凭证最后一搏。 */
      var current = cred;
      var refreshing = null;
      var refreshFailedAt = 0;
      function authNow(cb) {
        var now = Math.floor(Date.now() / 1000);
        if (current.expiredAt - 120 > now) return cb(current);
        /* 续期失败后退避 30s: 弱网下 SDK 会密集回调授权, 不加退避会打出 STS 请求风暴 */
        if (refreshFailedAt && now - refreshFailedAt < 30) return cb(current);
        if (!refreshing) {
          refreshing = getCredentials('rw').then(function (c) {
            refreshing = null;
            refreshFailedAt = 0;
            current = c;
            return c;
          }, function (e) {
            refreshing = null;
            refreshFailedAt = Math.floor(Date.now() / 1000);
            console.warn('[TCG_COS] 续期临时凭证失败, 沿用旧凭证', (e && e.message) || e);
            return current;
          });
        }
        refreshing.then(function (c) { cb(c); });
      }
      var cos = new window.COS({
        getAuthorization: function (options, cb) {
          authNow(function (cur) {
            var data = cur || current;
            var c = data.credentials;
            cb({
              TmpSecretId: c.tmpSecretId,
              TmpSecretKey: c.tmpSecretKey,
              SecurityToken: c.securityToken || c.token,
              StartTime: data.timeOffset + Math.floor(Date.now() / 1000),
              ExpiredTime: c.expiredTime,
            });
          });
        },
      });
      var isBig = opts.blob && opts.blob.size > payload.multipartThreshold;
      var params = {
        Bucket: cred.bucket, Region: cred.region, Key: opts.key,
        ContentType: payload.mime,
        Headers: {
          'x-cos-meta-sha256': opts.sha256 || '',
          'x-cos-meta-uploader': 'tcg-app',
        },
        onProgress: opts.onProgress || function () {},
      };
      params.Body = opts.blob; // cos-js-sdk: putObject 与 sliceUploadFile 均用 Body
      function toResult(data) {
        return {
          key: opts.key,
          etag: (data && data.ETag) || (data && data.headers && data.headers.etag) || '',
          location: (data && data.Location) || '',
          versionId: (data && data.VersionId) || '',
        };
      }
      if (!isBig) {
        return new Promise(function (resolve, reject) {
          cos.putObject(params, function (err, data) {
            if (err) return reject(new Error('[TCG_COS] putObject: ' + (err.message || err)));
            resolve(toResult(data));
          });
        });
      }
      /* V10.30.2 分片上传双通道:
       * 首选 SDK sliceUploadFile(自带并发/断点); 但它发起前会 GET /?uploads&prefix=<key>
       * 做断点续传预检, 临时凭证若未授权 ListMultipartUploads 会整单 AccessDenied。
       * 因此当该预检被拒时, 退回到只依赖 Initiate/UploadPart/Complete 的手动分片,
       * 保证"云端权限没跟上/旧函数未升级"的手机端也能把大视频传上去。 */
      var hdrs = {
        Bucket: cred.bucket, Region: cred.region, Key: opts.key,
        ContentType: payload.mime,
        Headers: params.Headers,
      };
      /* v10 SDK 无 initiateMultipartUpload/uploadPart 这类单步方法, 只有 multipart* 系列:
       * multipartInit / multipartUpload / multipartComplete / multipartAbort / multipartList。
       * multipartUpload 是"初始化+分块并发上传+合并"的高层封装, 且不会像 sliceUploadFile
       * 那样先 ListMultipartUploads 预检, 因此不依赖 bucket 级列举权限。 */
      function manualMultipart() {
        return new Promise(function (resolve, reject) {
          if (typeof cos.multipartUpload !== 'function') {
            return reject(new Error('[TCG_COS] 当前 SDK 不支持 multipartUpload'));
          }
          var sawError = null;
          cos.multipartUpload({
            Bucket: payload.bucket, Region: payload.region, Key: opts.key,
            Body: opts.blob,
            ContentType: payload.mime,
            Headers: params.Headers,
            SliceSize: 5 * 1024 * 1024,
            AsyncLimit: 3,
            onProgress: function (info) {
              try { params.onProgress(info || {}); } catch (x) {}
            },
          }, function (err, data) {
            if (err) {
              sawError = err;
              return reject(new Error('[TCG_COS] multipartUpload: ' + (err.message || err)));
            }
            resolve(toResult(data));
          });
        });
      }
      return new Promise(function (resolve, reject) {
        cos.sliceUploadFile(params, function (err, data) {
          if (!err) return resolve(toResult(data));
          var msg = String((err && err.message) || err);
          if (!/AccessDenied|Access Denied|403/i.test(msg)) {
            return reject(new Error('[TCG_COS] sliceUploadFile: ' + msg));
          }
          console.warn('[TCG_COS] sliceUploadFile 被拒(' + msg + '), 改用手动分片');
          manualMultipart().then(resolve, reject);
        });
      });
    });
  }

  // ---------- 适配器：Head（幂等判重 / 一致性校验）----------
  function head(key) {
    return Promise.all([getAdapterAsync(), getCredentials('ro')]).then(function (_r) {
      var adapter = _r[0], cred = _r[1];
      if (adapter === 'native') {
        return new Promise(function (resolve, reject) {
          window.cordova.plugins.TcgCos.head({ bucket: cred.bucket, region: cred.region, key: key, credentials: cred.credentials },
            function (r) { resolve(r); }, function (e) { reject(e); });
        });
      }
      var cos = new window.COS({
        getAuthorization: function (options, cb) {
          var c = cred.credentials;
          cb({ TmpSecretId: c.tmpSecretId, TmpSecretKey: c.tmpSecretKey,
            SecurityToken: c.securityToken || c.token, StartTime: cred.timeOffset + Math.floor(Date.now()/1000),
            ExpiredTime: c.expiredTime });
        },
      });
      return new Promise(function (resolve) {
        cos.headObject({ Bucket: cred.bucket, Region: cred.region, Key: key }, function (err, data) {
          if (err) return resolve({ exists: false, status: err.statusCode || 404 });
          resolve({
            exists: true,
            etag: data.ETag || '',
            sha256: data.headers && (data.headers['x-cos-meta-sha256'] || data.headers['x-cos-meta-sha256'.toLowerCase()]) || '',
            size: Number(data.headers && data.headers['content-length'] || 0),
            versionId: data.headers && data.headers['x-cos-version-id'] || '',
          });
        });
      });
    });
  }

  // ---------- 适配器：删除（默认服务端不下发权限；失败即入队由 CI 兜底）----------
  function remove(key, versionId) {
    return Promise.all([getAdapterAsync(), getCredentials('rw')]).then(function (_r) {
      var adapter = _r[0], cred = _r[1];
      if (adapter === 'native') {
        return new Promise(function (resolve, reject) {
          window.cordova.plugins.TcgCos.remove({ bucket: cred.bucket, region: cred.region, key: key, credentials: cred.credentials, versionId: versionId },
            function (r) { resolve(r); }, function (e) { reject(e); });
        });
      }
      var cos = new window.COS({
        getAuthorization: function (options, cb) {
          var c = cred.credentials;
          cb({ TmpSecretId: c.tmpSecretId, TmpSecretKey: c.tmpSecretKey,
            SecurityToken: c.securityToken || c.token, StartTime: cred.timeOffset + Math.floor(Date.now()/1000),
            ExpiredTime: c.expiredTime });
        },
      });
      return new Promise(function (resolve, reject) {
        cos.deleteObject({ Bucket: cred.bucket, Region: cred.region, Key: key, VersionId: versionId || undefined },
          function (err) {
            // 404/NoSuchKey 视为成功（幂等）：照片对象本就缺失
            if (!err || err.statusCode === 404) return resolve({ ok: true, alreadyAbsent: !!err });
            reject(new Error('[TCG_COS] deleteObject: ' + (err.message || err)));
          });
      });
    });
  }

  // ---------- 播放 / 查看：读 URL ----------
  /**
   * D3=公有读写：读走公有读直链，无需 STS、无需预签名。
   * 这是最简、最稳的路径——URL 永不过期、原生播放器自动 Range、离线缓存友好。
   * readUrl() 同步返回直链；播放器/图片直接 src= 即可。
   */
  function readUrl(key) { return publicUrl(key); }

  /**
   * signGetUrl：私有桶场景的预签名备用。D3 公有读模式下直接返回直链，不请求 STS。
   * 保留此方法仅为将来合规转私有桶时平滑切换（读链路调用方无需改动）。
   * 不签入 Range —— 让播放器自行发 Range，同一个 URL 服务任意分段。
   */
  function signGetUrl(key, expires) {
    if (CFG.COS_PUBLIC_READ !== false) {
      return Promise.resolve(publicUrl(key));   // D3: 公有读，直链即可
    }
    return Promise.all([getAdapterAsync(), getCredentials('ro')]).then(function (_r) {
      var adapter = _r[0], cred = _r[1];
      if (adapter === 'native') {
        return new Promise(function (resolve, reject) {
          window.cordova.plugins.TcgCos.signGetUrl({ bucket: cred.bucket, region: cred.region, key: key,
            credentials: cred.credentials, expires: expires || 7200, method: 'GET' },
            function (r) { resolve(r.url); }, function (e) { reject(e); });
        });
      }
      var cos = new window.COS({
        getAuthorization: function (options, cb) {
          var c = cred.credentials;
          cb({ TmpSecretId: c.tmpSecretId, TmpSecretKey: c.tmpSecretKey,
            SecurityToken: c.securityToken || c.token, StartTime: cred.timeOffset + Math.floor(Date.now()/1000),
            ExpiredTime: c.expiredTime });
        },
      });
      return new Promise(function (resolve, reject) {
        cos.getObjectUrl({ Bucket: cred.bucket, Region: cred.region, Key: key,
          Sign: true, Method: 'GET', Expires: expires || 7200 },
          function (err, data) {
            if (err) return reject(new Error('[TCG_COS] getObjectUrl: ' + (err.message || err)));
            resolve(data.Url);
          });
      });
    });
  }

  /** 公有读桶直链（旧兼容路径，仅当 bucket 为公有读时使用） */
  function publicUrl(key) {
    var base = CFG.MEDIA_COS_BASE || '';
    if (!base) return '';
    return base.replace(/\/+$/, '') + '/' + String(key).split('/').map(encodeURIComponent).join('/');
  }

  /* V10.34.1: 带超时的 fetch。
   * 事故背景: 云函数 502 时 fetch 会很快失败, 但 SCF 冷启动/网关挂起时 Promise
   * 可能长时间不 settle, COS 页就一直转圈, 用户只能看到"打不开"。统一给 15s 上限,
   * 超时按普通失败处理 → 页面走已有的"回退本地索引 + 标注原因"分支。
   * 老 WebView 无 AbortController 时退化为原生 fetch(不阻断功能)。 */
  function fetchWithTimeout(url, init, ms, what) {
    if (typeof AbortController === 'undefined') return fetch(url, init);
    var ac = new AbortController();
    var timer = setTimeout(function () { ac.abort(); }, ms);
    var opts = {};
    for (var k in init) { if (Object.prototype.hasOwnProperty.call(init, k)) opts[k] = init[k]; }
    opts.signal = ac.signal;
    return fetch(url, opts).then(function (r) {
      clearTimeout(timer);
      return r;
    }, function (e) {
      clearTimeout(timer);
      if (e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')))) {
        throw new Error('云端响应超时（' + Math.round(ms / 1000) + ' 秒），请稍后重试：' + what);
      }
      throw e;
    });
  }

  /** V10.32.0: 列举 COS 对象 —— 给「COS」一级页提供真实文件清单。
   *  为什么不在客户端直连 ListBucket: policy.js 刻意不下发 GetBucket/ListBucket,
   *  任何拿到临时密钥的人都无法遍历整个桶。这里改走 cos-sts 云函数 action=list,
   *  由服务端用永久密钥签名列举, 只回传 key/size/lastModified。
   *  @returns {Promise<{ok:boolean, items:Array, truncated:boolean, nextMarker:string}>}
   *  失败语义: 旧版云函数不认 action → 返回的是 credentials(无 items) → 抛
   *  TCG_COS_LIST_UNSUPPORTED, 调用方据此回退到本地索引视图。 */
  function listObjects(opts) {
    opts = opts || {};
    var endpoint = (getStsConfig() || {}).url || CFG.COS_STS_ENDPOINT;
    var linkKey = _linkKey || (window.TCG && window.TCG.getLinkKey && window.TCG.getLinkKey()) || '';
    if (!endpoint) return Promise.reject(new Error('TCG_COS_LIST_UNSUPPORTED'));
    if (!linkKey) return Promise.reject(new Error('TCG_COS_NO_LINKKEY'));
    return fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Link-Key': linkKey },
      body: JSON.stringify({
        action: 'list',
        prefix: opts.prefix || '',
        marker: opts.marker || '',
        limit: opts.limit || 100,
      }),
    }, 15000, '列举云文件').then(function (r) {
      if (r.status < 200 || r.status >= 300) {
        throw new Error('TCG_COS_LIST_HTTP_' + r.status);
      }
      return r.json();
    }).then(function (j) {
      if (!j || !Array.isArray(j.items)) throw new Error('TCG_COS_LIST_UNSUPPORTED');
      return {
        ok: true,
        items: j.items,
        truncated: !!j.truncated,
        nextMarker: j.nextMarker || '',
        bucket: j.bucket || CFG.COS_BUCKET,
        region: j.region || CFG.COS_REGION,
      };
    });
  }

  /* ================= V10.33.0 需求3: COS 页增删改查 =================
   * 组长要能人为纠正「车型 ↔ 媒体」错配, 就必须能在 COS 页直接删/改名/覆盖文件。
   * 权限红线不变: 客户端 STS 永远拿不到 DeleteObject, 删除/改名只能由云函数
   * (action=delete / rename / head) 用服务端永久密钥执行, 且服务端校验 admin。
   * 这里只负责带登录身份(linkKey)发请求, 失败如实抛出, 不吞成"成功"。 */
  function serverOp(payload) {
    var endpoint = (getStsConfig() || {}).url || CFG.COS_STS_ENDPOINT;
    var linkKey = _linkKey || (window.TCG && window.TCG.getLinkKey && window.TCG.getLinkKey()) || '';
    if (!endpoint) return Promise.reject(new Error('TCG_COS_OPS_NO_ENDPOINT'));
    if (!linkKey) return Promise.reject(new Error('TCG_COS_NO_LINKKEY'));
    return fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Link-Key': linkKey },
      body: JSON.stringify(payload),
    }, 20000, '云端文件操作').then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (r.status === 403) throw new Error('TCG_COS_OPS_FORBIDDEN');
        if (r.status < 200 || r.status >= 300 || (j && j.ok === false)) {
          var m = (j && (j.message || j.error)) || ('HTTP_' + r.status);
          var err = new Error('TCG_COS_OPS_FAILED: ' + m);
          err.detail = j;
          throw err;
        }
        return j;
      });
    });
  }

  /** 删除对象(≤20 个/次)。服务端必须是已升级版本, 否则抛 TCG_COS_OPS_FAILED */
  function removeObjects(keys) {
    var arr = (keys || []).filter(Boolean);
    if (!arr.length) return Promise.resolve({ ok: true, deleted: [], failed: [] });
    return serverOp({ action: 'delete', keys: arr }).then(function (j) {
      return { ok: j.ok !== false, deleted: j.deleted || [], failed: j.failed || [] };
    });
  }

  /** 客户端降级复制: 读源对象 → 上传到新 key。
   *  仅在服务端 rename 失败时使用(见下)。读用预签名直链, 写用 rw 临时密钥,
   *  两者都在策略允许范围内, 不依赖 DeleteObject 权限。 */
  function copyObjectClient(from, to) {
    return signGetUrl(from).then(function (url) {
      if (!url) throw new Error('TCG_COS_RENAME_NO_READ_URL');
      return fetchWithTimeout(url, { method: 'GET' }, 60000, '读取改名源文件');
    }).then(function (r) {
      if (!r || !r.ok) throw new Error('TCG_COS_RENAME_READ_HTTP_' + (r && r.status));
      return r.blob();
    }).then(function (blob) {
      if (!blob || !blob.size) throw new Error('TCG_COS_RENAME_EMPTY_SRC');
      return upload({ key: to, blob: blob, mime: blob.type || '' });
    });
  }

  /** 改名/移动: 复制到新 key 成功后再删旧 key。
   *  优先服务端 rename(永久密钥, 一次到位); 老部署的 COS 复制通道返回 400 时,
   *  降级为「客户端读+写 → 服务端删旧键」, 语义等价, 不会留下两份对象。
   *  V10.35.16: 改名曾在 COS 页对所有 key 报 TCG_COS_OPS_FAILED: cos_http_400,
   *  现场只能靠重新上传绕开, 三端一致性因此断链。 */
  function renameObject(from, to) {
    if (!from || !to) return Promise.reject(new Error('TCG_COS_OPS_BAD_KEY'));
    if (from === to) return Promise.resolve({ ok: true, from: from, to: to });
    return serverOp({ action: 'rename', from: from, to: to }).catch(function (err) {
      var msg = String((err && err.message) || err);
      if (msg.indexOf('TCG_COS_OPS_FORBIDDEN') >= 0 || msg.indexOf('TCG_COS_OPS_NO_ENDPOINT') >= 0) throw err;
      if (msg.indexOf('cos_http_400') < 0 && msg.indexOf('cos_op_failed') < 0) throw err;
      console.warn('[TCG_COS] 服务端改名失败, 降级客户端复制: ' + msg);
      return copyObjectClient(from, to).then(function () {
        /* 旧对象先按服务端删除尝试; 服务端对含 %XX 的 key 会返回 403,
         * 此时投递本地删除队列, 由后台作业(CI)物理清理, 不留静默重复对象。 */
        return removeObjects([from]).catch(function (e) {
          console.warn('[TCG_COS] 旧对象服务端删除失败, 转后台清理队列: ' + ((e && e.message) || e));
          return { ok: false, deleted: [], failed: [from] };
        });
      }).then(function (r) {
        var pending = !!(r && r.failed && r.failed.length);
        if (pending && window.MediaLibrary && typeof window.MediaLibrary.enqueueHardDelete === 'function') {
          try { window.MediaLibrary.enqueueHardDelete(from, undefined, []); } catch (e) {}
          try { if (window.MediaLibrary.flushDeleteQueue) window.MediaLibrary.flushDeleteQueue(); } catch (e) {}
        }
        return { ok: true, from: from, to: to, mode: 'client-copy', pendingDelete: pending };
      });
    });
  }

  /** 服务端探测对象是否存在(比客户端 head 更可靠: 私有路径也能判)
   *  V10.35.28: 必须把 status 透出去。服务端只在 COS 明确 404 时返回 exists:false,
   *  其它异常是 502 走 catch; 但老部署可能不带 status, 所以 additionally 给一个
   *  definitelyMissing 供调用方做"明确不存在"判断, 避免把探测异常当成文件被删。 */
  function serverHead(key) {
    return serverOp({ action: 'head', key: key }).then(function (j) {
      var exists = !!(j && j.exists);
      var status = j && j.status != null ? Number(j.status) : null;
      return {
        ok: true,
        exists: exists,
        status: status,
        definitelyMissing: exists === false && (status === null || status === 404),
        key: key
      };
    });
  }

  /** 连通性测试（数据同步页「测试连接」）：清缓存后强制取一次凭证 */
  function testConnection() {
    _cachedCred = null;
    return getCredentials('rw').then(function (cred) {
      return { ok: true, bucket: cred.bucket, region: cred.region, expiredAt: cred.expiredAt, mode: getStsConfig().mode };
    });
  }

  // ---------- 导出 ----------
  window.TCG_COS = {
    getCredentials: getCredentials,
    clearCredentials: clearCredentials,
    setLinkKey: setLinkKey,
    /** 当前是否持登录身份(linkKey)。供 13-media-library 的 _cosReady() 判定:
     *  组长登录后 linkKey 只在内存, 不能再要求 localStorage 里有共享令牌。 */
    hasLinkKey: function () { return !!_linkKey; },
    /** V10.34.0: 飞书写代理需要拿登录身份(X-Link-Key)证明调用者是谁。
     *  linkKey 只在内存, 不落盘, 所以必须由持有方暴露只读取值。 */
    getLinkKey: function () { return _linkKey || ''; },
    setStsOverride: setStsOverride,
    getStsConfig: getStsConfig,
    testConnection: testConnection,
    listObjects: listObjects,
    removeObjects: removeObjects,
    renameObject: renameObject,
    serverHead: serverHead,
    sha256Hex: sha256Hex,
    buildKey: buildKey,
    upload: upload,
    head: head,
    remove: remove,
    signGetUrl: signGetUrl,
    readUrl: readUrl,
    publicUrl: publicUrl,
    abort: function (uploadId) {
      return getAdapterAsync().then(function (adapter) {
        if (adapter === 'native' && window.cordova.plugins.TcgCos.abort) {
          return new Promise(function (resolve, reject) {
            window.cordova.plugins.TcgCos.abort({ uploadId: uploadId }, resolve, reject);
          });
        }
        return undefined; // JS SDK 由 sliceUploadFile 内部管理, 无需显式中止
      });
    },
  };
})();
