/* ============================================================================
 * 统一媒体上传通道 UploadCenter（V10.31.0，对应用户第 15.3 条）
 * ----------------------------------------------------------------------------
 * 背景：改造前项目里有 3 套互不相同的媒体上传写法——
 *   1) js/05-sync.js  同步车型媒体：COS(无) → 飞书 httpUploadFileSmart，自带幂等与子目录
 *   2) js/13-media-library.js 资源库上传：COS 直传 + 失败回退飞书，先判重再登记
 *   3) js/06-media.js / js/15-cos-sync.js：页面内媒体上传，又各写一份
 * 结果是"同一份视频，从资源库传能成功、从同步中心传就报错"这类不可复现的问题，
 * 错误文案也不统一（有的只 console.warn，有的只弹一句 toast），组长无法定位。
 *
 * 本模块只做一件事：把"选通道 → 上传 → 失败判定 → 回退 → 结构化结果"收敛成
 * 一个入口，所有调用方拿到一致的结果对象：
 *   { ok, channel:'cos'|'feishu', path, fileToken, error, fallback }
 *
 * 设计约束（与现有代码保持一致，不改任何线上行为）：
 *   · 不引入新依赖，只调用已有的 window.TCG_COS / httpUploadFileSmart；
 *   · 飞书 upload_all 官方限制 20MB，>16MB 一律走分片（httpUploadFileSmart 内已实现）；
 *   · 上传结果必须显式判 code（飞书业务错误是"返回"不是"抛错"，不判会把失败当成功）；
 *   · 永不 throw 到调用方（参数错误除外），失败以 {ok:false} 返回，避免拖垮批次。
 * ========================================================================== */
(function (global) {
  'use strict';

  var FEISHU_HARD_LIMIT = 20 * 1024 * 1024; // 飞书 upload_all 单文件上限，超过必须分片

  function _cfg() {
    return (typeof global.TCG_CONFIG === 'object' && global.TCG_CONFIG) ? global.TCG_CONFIG : {};
  }

  function _ls(key) {
    try { return localStorage.getItem(key) || ''; } catch (e) { return ''; }
  }

  /* COS 是否可用 —— 与 js/13-media-library.js 的 _cosReady() 判定完全一致，
   * 避免出现"资源库说能传、同步中心说不能传"的两套结论：
   *   1) 传输层已加载(TCG_COS.getCredentials)
   *   2) TCG_CONFIG.COS_PRIMARY_ENABLED === true（严格真值，缺省不启用）
   *   3) 有 STS 端点（本机保存优先，其次构建配置），且 有访问令牌 或 已登录(linkKey) */
  function cosReady() {
    try {
      if (!global.TCG_COS || typeof global.TCG_COS.getCredentials !== 'function') return false;
      var cfg = _cfg();
      if (cfg.COS_PRIMARY_ENABLED !== true) return false;
      var url = _ls('tcg_cos_sts_url') || cfg.COS_STS_ENDPOINT || '';
      if (!url) return false;
      if (_ls('tcg_cos_sts_token')) return true;
      return !!(global.TCG_COS.hasLinkKey && global.TCG_COS.hasLinkKey());
    } catch (e) { return false; }
  }

  function cosBlockReason() {
    try {
      if (!global.TCG_COS || typeof global.TCG_COS.upload !== 'function') return 'COS 传输层未加载（js/14-cos-transport.js）';
      var cfg = _cfg();
      if (cfg.COS_PRIMARY_ENABLED !== true) return 'COS 主源未启用（COS_PRIMARY_ENABLED 未设为 true）';
      var url = _ls('tcg_cos_sts_url') || cfg.COS_STS_ENDPOINT || '';
      if (!url) return '未配置 STS 端点（同步中心「COS 主源（STS）配置」）';
      if (_ls('tcg_cos_sts_token')) return '';
      if (global.TCG_COS.hasLinkKey && global.TCG_COS.hasLinkKey()) return '';
      return '缺少访问令牌或登录身份（linkKey），请重新登录后再传';
    } catch (e) { return (e && e.message) || 'COS 初始化异常'; }
  }

  /* 飞书错误码 → 可操作中文（V10.31.1 按官方文档校对；与 js/00-bootstrap.js 的
   * feishuErrText 同源，这里兜底一份，防止 UploadCenter 单独被调用时拿不到翻译函数） */
  var FEISHU_HINT = {
    1061001: '飞书服务内部错误，稍后重试（可自动重试）',
    1061002: '上传参数不合法：size 需与文件字节数一致且非 0',
    1061003: '目标资源不存在（已被删除）',
    1061004: '无权限：应用/账号不是该文件夹协作者',
    1061005: '身份校验失败：tenant_access_token 无效或已过期',
    1061006: '飞书服务超时，稍后重试（可自动重试）',
    1061021: '分片事务已过期，需整段重传',
    1061022: '文件版本冲突，请换文件名重传',
    1061041: '上传点（父节点）已被删除，请重新选择目标文件夹',
    1061042: '上传点素材过多，请换上传点或改用分片',
    1061043: '超过飞书单文件上限（当前 20MB），请改走 COS',
    1061044: 'parent_node 不存在：文件夹 token 有误或已失效',
    1061045: '飞书内部可重试错误，稍后重试（可自动重试）',
    1061061: '个人云空间容量已满，请清理云端旧文件或改存 COS',
    1061073: '应用未开通该接口权限（no scope auth）',
    1061101: '租户容量超限，请联系管理员扩容',
    1061109: '文件名或文件未通过合规校验，请改名后重试',
    1061113: '文件内容未通过合规校验，请更换文件',
    1061500: '挂载点不存在，目标目录可能已被移除',
    1062010: '部分分片缺失，需全部分片成功后再 finish',
    1062505: '云空间单树节点超限，请归档历史数据',
    1062506: '云空间目录层级超限（最多 15 层）',
    1062507: '单层目录挂载数超限（1500 个），请分目录存放',
    1064230: '文档正在数据迁移中，稍后重试'
  };

  function feishuErrText(res) {
    if (typeof global.feishuErrText === 'function') {
      try { return global.feishuErrText(res) || ''; } catch (e) { /* 落到本地兜底 */ }
    }
    if (!res) return '飞书无响应';
    var code = res.code;
    if (code === 0 || code === undefined || code === null) return '';
    var hint = FEISHU_HINT[code] || '';
    return '飞书[' + code + '] ' + (res.msg || '上传失败') + (hint ? (' · ' + hint) : '');
  }

  function cleanName(name) {
    var s = String(name || 'file');
    /* 飞书对文件名敏感：去掉路径分隔符与控制字符，限长 120 */
    s = s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();
    if (s.length > 120) {
      var dot = s.lastIndexOf('.');
      s = (dot > 0) ? (s.slice(0, 100) + s.slice(dot)) : s.slice(0, 120);
    }
    return s || 'file';
  }

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms || 0); });
  }

  /**
   * 上传单个媒体
   * @param {Object} opts
   *   blob        Blob/File 必填
   *   name        文件名（含扩展名）
   *   kind        'photo' | 'video' | 'json'
   *   prefer      'auto'(默认) | 'cos' | 'feishu'
   *   cosKey      COS 对象 key 或 (ctx)=>key；缺省时用 relPath/path
   *   relPath     飞书侧相对路径（用于回填登记 path）；也作为 COS key 兜底
   *   folderToken 飞书目标目录 token（feishu 通道必填，缺失则报错）
   *   token       飞书 tenant token（缺省时尝试 FeishuAPI.getTenantToken）
   *   onProgress  (percent, note) => void
   * @returns {Promise<{ok:boolean,channel:string,path:string,fileToken:string,error:string,fallback:boolean}>}
   */
  async function upload(opts) {
    var o = opts || {};
    var blob = o.blob;
    var res = { ok: false, channel: '', path: '', fileToken: '', error: '', fallback: false };
    if (!blob || typeof blob.size !== 'number') { res.error = '缺少待上传文件(Blob)'; return res; }
    if (!blob.size) { res.error = '文件为空(0 字节)，飞书与 COS 均不接受空文件'; return res; }

    var name = cleanName(o.name || ('file_' + Date.now()));
    var kind = o.kind || 'photo';
    var prefer = o.prefer || 'auto';
    var wantCos = (prefer === 'cos') || (prefer === 'auto' && cosReady());
    var cosErr = '';

    if (wantCos) {
      try {
        var key = o.cosKey;
        if (typeof key === 'function') { try { key = key(o); } catch (e) { key = ''; } }
        if (!key) key = o.relPath || ((kind === 'video' ? 'vehicle_videos/' : 'vehicle_images/') + name);
        if (typeof o.onProgress === 'function') { try { o.onProgress(5, 'COS 直传'); } catch (e) {} }
        await global.TCG_COS.upload({ key: key, blob: blob, mime: blob.type || o.mime || 'application/octet-stream' });
        res.ok = true; res.channel = 'cos'; res.path = key;
        if (typeof o.onProgress === 'function') { try { o.onProgress(100, '已写入 COS'); } catch (e) {} }
        return res;
      } catch (e) {
        cosErr = (e && e.message) || String(e);
        if (prefer === 'cos') { res.channel = 'cos'; res.error = 'COS 上传失败：' + cosErr; return res; }
        res.fallback = true;
      }
    } else if (prefer === 'auto') {
      cosErr = cosBlockReason();
    }

    /* ---- 飞书通道 ---- */
    if (typeof global.httpUploadFileSmart !== 'function') {
      res.error = '飞书上传接口未加载' + (cosErr ? ('；COS 亦不可用：' + cosErr) : '');
      return res;
    }
    /* V10.31.1: 飞书当前租户单文件上限 20MB（实测 21MB 起 prepare 即 1061043，
     * 分片不放行更大文件）。超限在这里就断掉，并把"改走 COS"写成可执行提示，
     * 不再让它先传一半再失败。 */
    if (blob.size > FEISHU_HARD_LIMIT) {
      res.error = '文件 ' + (blob.size / 1048576).toFixed(1) + 'MB 超过飞书单文件 20MB 上限'
        + (cosErr ? ('；COS 是否可用：' + cosErr) : '；请启用 COS 主源上传大视频');
      res.channel = 'feishu';
      return res;
    }
    var folderToken = o.folderToken;
    if (!folderToken) {
      res.error = '飞书目标目录缺失' + (cosErr ? ('（COS 未用：' + cosErr + '）') : '');
      return res;
    }
    var token = o.token;
    try {
      if (!token && global.FeishuAPI && typeof global.FeishuAPI.getTenantToken === 'function') {
        token = await global.FeishuAPI.getTenantToken();
      }
    } catch (e) {
      res.error = '获取飞书凭据失败：' + ((e && e.message) || e);
      return res;
    }
    if (!token) { res.error = '飞书凭据为空，请重新配置 AppID/AppSecret'; return res; }

    try {
      if (typeof o.onProgress === 'function') {
        try { o.onProgress(10, blob.size > 16 * 1024 * 1024 ? '飞书分片上传' : '飞书直传'); } catch (e) {}
      }
      var up = await global.httpUploadFileSmart({
        token: token, fileName: name, folderToken: folderToken, blob: blob,
        onProgress: function (done, tot) {
          if (typeof o.onProgress === 'function' && tot > 0) {
            var pct = 10 + Math.round(done / tot * 85);
            try { o.onProgress(Math.min(95, pct), '飞书分片 ' + Math.round(done / tot * 100) + '%'); } catch (e) {}
          }
        }
      });
      /* 飞书业务错误是"返回"而不是"抛错"，必须显式判 code，否则假成功 */
      if (up && up.code !== undefined && up.code !== null && up.code !== 0) {
        res.error = feishuErrText(up) || ('飞书上传失败 code=' + up.code);
        return res;
      }
      res.ok = true;
      res.channel = 'feishu';
      res.path = o.relPath || name;
      res.fileToken = (up && up.data && up.data.file_token) || '';
      if (typeof o.onProgress === 'function') { try { o.onProgress(100, '已写入飞书云盘'); } catch (e) {} }
      return res;
    } catch (e) {
      res.error = '飞书上传异常：' + ((e && e.message) || e);
      return res;
    }
  }

  /**
   * 串行批量上传：逐项回调 + 项间让位（降低大文件连续上传的内存峰值）
   * @param {Array} items  每项为 upload() 的 opts
   * @param {Object} hooks { onItem(index, total, result, item) }
   * @returns {Promise<{ok:number, fail:number, results:Array}>}
   */
  async function uploadBatch(items, hooks) {
    var list = items || [];
    var h = hooks || {};
    var results = [];
    var ok = 0, fail = 0;
    for (var i = 0; i < list.length; i++) {
      var r;
      try { r = await upload(list[i]); }
      catch (e) { r = { ok: false, channel: '', path: '', fileToken: '', error: (e && e.message) || String(e), fallback: false }; }
      results.push(r);
      if (r.ok) ok++; else fail++;
      if (typeof h.onItem === 'function') {
        try { h.onItem(i + 1, list.length, r, list[i]); } catch (e) {}
      }
      /* 让位一轮事件循环：给 WebView 释放上一份 Blob/分片缓冲的时机 */
      await sleep(0);
    }
    return { ok: ok, fail: fail, results: results };
  }

  global.UploadCenter = {
    upload: upload,
    uploadBatch: uploadBatch,
    cosReady: cosReady,
    cosBlockReason: cosBlockReason,
    feishuErrText: feishuErrText,
    cleanName: cleanName,
    limits: { FEISHU_HARD_LIMIT: FEISHU_HARD_LIMIT, FEISHU_MULTIPART_THRESHOLD: 16 * 1024 * 1024, FEISHU_MAX_FILE_BYTES: FEISHU_HARD_LIMIT }
  };
})(typeof window !== 'undefined' ? window : this);
