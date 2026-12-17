/**
 * V10.34.0 飞书写操作服务端代理 (客户端侧)
 * ------------------------------------------------------------------
 * 背景：`js/05-sync.js` 直接持 app_id/app_secret 调飞书。只读同步必须保留这条链，
 *   但"组员能不能改飞书"过去只由前端 role 判断，改一下内存就能绕。
 * 做法：httpFetch 统一出口处，把 open.feishu.cn 的**写请求**改发到 sts-service
 *   (`action:'feishu'`)，由服务端校验 admin+rw 后用自己的 app_secret 转发。
 *
 * 灰度开关（默认关，零影响）：
 *   localStorage['tcg_feishu_proxy_enabled'] = '1'  单机开启
 *   localStorage['tcg_feishu_proxy_enabled'] = '0'  强制关闭
 *   都不设时读 CFG.FEISHU_PROXY_ENABLED
 *
 * 红线：缺端点 / 缺登录身份 / 服务端拒绝 / 网络失败 → 直接抛错，
 *   **绝不静默回退直连**，否则组员写权限等于没收回。
 */
(function () {
  'use strict';

  var FLAG_KEY = 'tcg_feishu_proxy_enabled';
  var WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];
  // 换 token 是服务端内部动作，客户端即使开了 flag 也不代理它（否则拿不到 token 做只读同步）
  var TOKEN_PATH = '/open-apis/auth/v3/tenant_access_token/internal';
  var SAFE_QUERY = ['type', 'user_id_type'];

  function cfg() {
    return (typeof CFG !== 'undefined' && CFG) ? CFG : {};
  }

  function flagEnabled() {
    try {
      var v = localStorage.getItem(FLAG_KEY);
      if (v === '1') return true;
      if (v === '0') return false;
    } catch (e) { /* 隐私模式/沙箱：退回 CFG */ }
    return !!cfg().FEISHU_PROXY_ENABLED;
  }

  function endpoint() {
    return cfg().COS_STS_ENDPOINT || '';
  }

  function linkKey() {
    try {
      if (window.TCG_COS && window.TCG_COS.getLinkKey) {
        var k1 = window.TCG_COS.getLinkKey();
        if (k1) return k1;
      }
      if (window.TCG && window.TCG.getLinkKey) {
        var k2 = window.TCG.getLinkKey();
        if (k2) return k2;
      }
    } catch (e) { /* 未登录 */ }
    return '';
  }

  /** 是否应改发代理：flag 开 + 是飞书写请求 + 非 token 获取 */
  function shouldProxy(url, method) {
    if (!flagEnabled()) return false;
    if (!/^https?:\/\/open\.feishu\.cn\//i.test(String(url || ''))) return false;
    var m = String(method || 'GET').toUpperCase();
    if (WRITE_METHODS.indexOf(m) < 0) return false;
    return String(url).indexOf(TOKEN_PATH) < 0;
  }

  /** 拆出 path 与白名单 query（服务端还会再校验一遍，这里只是减少无谓往返） */
  function parseTarget(url) {
    var m = /^https?:\/\/open\.feishu\.cn(\/[^?#]*)(?:\?([^#]*))?/i.exec(String(url || ''));
    if (!m) return null;
    var query = {};
    if (m[2]) {
      m[2].split('&').forEach(function (pair) {
        var kv = pair.split('=');
        var key = decodeURIComponent(kv[0] || '');
        if (SAFE_QUERY.indexOf(key) < 0) return;
        query[key] = decodeURIComponent(kv[1] || '');
      });
    }
    return { path: m[1], query: query };
  }

  function parseBody(body) {
    if (body === undefined || body === null) return undefined;
    if (typeof body !== 'string') return body;
    try { return JSON.parse(body); } catch (e) { return body; }
  }

  /** 发送：优先复用 00-bootstrap 的 _httpSendOnce（App 内走原生 HTTP），否则用 fetch */
  function send(url, payload) {
    var headers = { 'Content-Type': 'application/json' };
    if (typeof _httpSendOnce === 'function') {
      return _httpSendOnce(url, { method: 'POST', body: payload, headers: headers }, 'POST', headers);
    }
    return fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(payload),
    }).then(function (r) { return r.json().catch(function () { return {}; }); });
  }

  /**
   * 代理一次写请求
   * @returns {Promise<Object>} 飞书原始响应体（code/msg/data），调用方逻辑不变
   */
  function request(url, opts) {
    opts = opts || {};
    var target = parseTarget(url);
    if (!target) return Promise.reject(proxyError('TCG_FEISHU_PROXY_BAD_URL', '无法解析飞书地址'));
    var ep = endpoint();
    if (!ep) return Promise.reject(proxyError('TCG_FEISHU_PROXY_NO_ENDPOINT', '未配置服务端代理端点'));
    var lk = linkKey();
    if (!lk) return Promise.reject(proxyError('TCG_FEISHU_PROXY_NO_IDENTITY', '未登录或登录身份已失效'));

    var payload = {
      action: 'feishu',
      intent: 'rw',
      path: target.path,
      method: String(opts.method || 'POST').toUpperCase(),
      query: target.query,
      body: parseBody(opts.body),
      linkKey: lk,
    };

    return send(ep, payload).then(function (j) {
      j = j || {};
      if (j.tenant_access_token || j.credentials) {
        // 命中旧版服务端（把请求当 STS/直连）：说明代理未部署，不能当成成功
        throw proxyError('TCG_FEISHU_PROXY_UNSUPPORTED', '服务端未部署飞书写代理');
      }
      if (j.error) {
        throw proxyError('TCG_FEISHU_PROXY_FAILED', String(j.error) + (j.message ? (': ' + j.message) : ''));
      }
      if (typeof j.ok === 'undefined') {
        throw proxyError('TCG_FEISHU_PROXY_BAD_RESPONSE', '代理响应缺少 ok 字段');
      }
      // 飞书业务失败（code!=0）原样交回，调用方按既有逻辑处理
      return j.data;
    });
  }

  /**
   * 部署自检：确认服务端跑的是带飞书代理的版本、且凭据已注入。
   * 不触发任何飞书写操作，可随时调用（控制台 FeishuProxy.ping()）。
   */
  function ping() {
    var ep = endpoint();
    if (!ep) return Promise.reject(proxyError('TCG_FEISHU_PROXY_NO_ENDPOINT', '未配置服务端代理端点'));
    var lk = linkKey();
    if (!lk) return Promise.reject(proxyError('TCG_FEISHU_PROXY_NO_IDENTITY', '未登录或登录身份已失效'));
    return send(ep, { action: 'feishu_ping', intent: 'rw', linkKey: lk }).then(function (j) {
      j = j || {};
      if (j.tenant_access_token || j.credentials) {
        throw proxyError('TCG_FEISHU_PROXY_UNSUPPORTED', '服务端未部署飞书代理(ping 返回 STS 结构)');
      }
      if (j.error) throw proxyError('TCG_FEISHU_PROXY_FAILED', String(j.error));
      if (j.service !== 'feishu-proxy') {
        throw proxyError('TCG_FEISHU_PROXY_BAD_RESPONSE', '服务名不符: ' + String(j.service));
      }
      return j;
    });
  }

  function proxyError(code, msg) {
    var err = new Error(code + ': ' + msg);
    err.code = code;
    err.proxyBlocked = true;
    return err;
  }

  window.FeishuProxy = {
    FLAG_KEY: FLAG_KEY,
    flagEnabled: flagEnabled,
    shouldProxy: shouldProxy,
    parseTarget: parseTarget,
    ping: ping,
    request: request,
  };
})();
