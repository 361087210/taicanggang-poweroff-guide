/**
 * COS 页 —— 直接查看对象存储里的文件（V10.32.2 重构，一级导航，与「我的」同级）
 * ------------------------------------------------------------------
 * 定位：资源库是「台账」（哪张照片属于哪个车型、缺没缺），COS 页是「仓库」
 *       （桶里真实存在哪些文件）。两者视角不同，用户不用再猜「到底传上去没有」。
 *
 * 数据源两级，永远有兜底：
 *   1) 服务端列举：cos-sts 云函数 action=list（永久密钥在服务端签名，客户端不拿
 *      ListBucket 权限）。自动翻页，直到列完或到达上限，桶里全部对象都能看到。
 *   2) 本地索引：云函数未升级 / 未登录 / 断网时，用车型媒体路径 + 媒体登记表拼出
 *      已知 key，并逐个 head() 校验是否真的在桶里。
 *   页面顶部会明示当前用的是哪一级，绝不把「索引里的猜测」说成「桶里的全部」。
 *
 * V10.33.0 需求3：本页从「只能看」升级为「能查改增删」——
 *   组长可对单个对象做 改名 / 改归属车型 / 永久删除 / 上传(指定目录) / 提档，
 *   每次写操作都会同时更新「车型引用 + 媒体登记表 + 云端对象」，
 *   用于人工纠正「车型 ↔ 媒体」错配。删除走云端签名接口，客户端零删除权限。
 */
(function () {
  'use strict';

  var PAGE_SIZE = 200;
  var MAX_PAGES = 10;      /* 自动翻页上限：最多 2000 个对象，防极端桶拖死手机 */
  var RENDER_STEP = 120;   /* 首屏渲染条数，避免一次性铺满 400+ 行 DOM */
  var BASE = (window.TCG_CONFIG && window.TCG_CONFIG.MEDIA_COS_BASE) || '';

  var S = {
    loading: false,
    items: [],
    kind: 'all',
    dir: '',
    search: '',
    sort: 'time',      /* time=最新在前，name=按名排序 */
    source: '',
    marker: '',
    truncated: false,
    error: '',
    loaded: false,
    shown: RENDER_STEP,
    pages: 0,
  };

  /* 分类按「文件类型」划分而不是前缀：桶里照片分散在 vehicle_images/ 与
   * vehicle_thumbs/，按前缀分会把同一批照片切成两块，用户反而找不到。 */
  var TABS = [
    { id: 'all', label: '全部' },
    { id: 'photo', label: '照片' },
    { id: 'video', label: '视频' },
    { id: 'file', label: '其它' },
  ];

  /* 目录筛选：全部目录 + 桶内真实存在的顶层目录（客户端过滤，不多发请求） */
  var DIRS = ['', 'vehicle_images/', 'vehicle_thumbs/', 'media-library/', '_inventory/'];

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }
  function fmtTime(s) {
    if (!s) return '';
    var d = new Date(s);
    if (isNaN(d.getTime())) return '';
    var p = function (x) { return x < 10 ? '0' + x : '' + x; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /** 任意形态的媒体地址 → COS key（去掉域名、前导斜杠、查询串） */
  function toKey(p) {
    var s = String(p || '').trim();
    if (!s) return '';
    if (BASE && s.indexOf(BASE) === 0) s = s.slice(BASE.length);
    var m = s.match(/^https?:\/\/[^/]+\/(.*)$/i);
    if (m) s = m[1];
    s = s.split('?')[0].replace(/^\/+/, '');
    return s;
  }
  function kindOf(key) {
    if (/\.(mp4|mov|m4v|webm)$/i.test(key)) return 'video';
    if (/\.(jpg|jpeg|png|webp|gif|bmp)$/i.test(key)) return 'photo';
    return 'file';
  }
  /** 目录占位对象（key 以 / 结尾、0 字节）不是文件，列表里不展示 */
  function isFolderPlaceholder(it) {
    return /\/$/.test(String(it.key || '')) && !Number(it.size);
  }
  function dirOf(key) {
    var s = String(key || '');
    var i = s.indexOf('/');
    return i < 0 ? '' : s.slice(0, i + 1);
  }

  /** State 是脚本顶层的 const（不挂 window），必须用 typeof 取词法绑定 */
  function vehicles() {
    /* V10.35.20 需求3【改归属失败】: 这个下拉必须和 MediaLibrary 台账写入用同一个数组。
     * 旧版优先 State.vehicles / window.state.vehicles, 而 onCosObjectReassigned 查的是
     * js/13-media-library.js 的 _vehicles()(优先词法 VEHICLES) —— 两者不是同一实例时,
     * 面板能列出车型, 点确认却返回 vehicle_not_found。这里把台账口径提到最前。 */
    try {
      if (window.MediaLibrary && typeof MediaLibrary.vehiclesList === 'function') {
        var ml = MediaLibrary.vehiclesList();
        if (Array.isArray(ml) && ml.length) return ml;
      }
    } catch (e) { /* ignore */ }
    try {
      if (typeof State !== 'undefined' && State && Array.isArray(State.vehicles)) return State.vehicles;
    } catch (e) { /* ignore */ }
    /* V10.35.11: window.state 必须排在 VEHICLES 之前。
     * VEHICLES 是构建期镜像(全量内置车型), 谁把它当"数据源"就会让上传面板
     * 永远列出全量车型; 而显式注入 state.vehicles 的嵌入方/测试台代表了"当前数据集",
     * 语义上更权威。之前顺序反了, 导致"数据源为空时面板仍出现车型/兜底目录丢失"。 */
    try {
      if (window.state && Array.isArray(window.state.vehicles)) return window.state.vehicles;
    } catch (e) { /* ignore */ }
    try {
      if (Array.isArray(window.VEHICLES)) return window.VEHICLES;
    } catch (e) { /* ignore */ }
    return [];
  }

  /** 本地已知 key：车型媒体路径 + 媒体登记表（不含回收站/墓碑） */
  function localKeys() {
    var map = {};
    var add = function (p) {
      var k = toKey(p);
      if (k) map[k] = true;
    };
    try {
      vehicles().forEach(function (v) {
        (v.photoPaths || []).forEach(add);
        (v.videoPaths || []).forEach(add);
      });
    } catch (e) { /* 车辆未加载时忽略 */ }
    try {
      if (window.MediaLibrary && MediaLibrary.registryRows) {
        var rows = MediaLibrary.registryRows();
        Object.keys(rows || {}).forEach(function (k) {
          var r = rows[k];
          if (r && !r.deletedAt && !r.purgedAt) add(r.path || k);
        });
      }
    } catch (e) { /* 登记表未就绪时忽略 */ }
    return Object.keys(map);
  }

  function fromServer(marker) {
    return window.TCG_COS.listObjects({ prefix: '', marker: marker, limit: PAGE_SIZE });
  }

  /** 本地兜底：拿 key 清单后用 head() 校验真实性，只展示桶里确实存在的
   *  V10.35.31 需求7（模拟器回归实测）：旧实现在这里一次性并发 300 个 head，
   *  凭据不可用时每个 head 都独立换密钥，实测 4.3 秒内 600 条 STS 401。
   *  改为固定 8 路并发的小池子：同样是"每个 key 都校验"，只是不再瞬时打爆网络。 */
  var HEAD_CONCURRENCY = 8;
  function fromLocal() {
    var keys = localKeys();
    var head = window.TCG_COS.head ? window.TCG_COS.head : function () { return Promise.resolve({ exists: false }); };
    var targets = keys.slice(0, 300);
    var arr = new Array(targets.length);
    var cursor = 0;
    var failed = 0;
    function worker() {
      if (cursor >= targets.length) return Promise.resolve();
      var i = cursor++;
      var k = targets[i];
      return Promise.resolve().then(function () { return head(k); }).then(function (r) {
        arr[i] = r && r.exists ? { key: k, size: r.size || 0, lastModified: '' } : null;
      }).catch(function () { arr[i] = null; failed++; }).then(worker);
    }
    var runners = [];
    var width = Math.min(HEAD_CONCURRENCY, targets.length);
    for (var w = 0; w < width; w++) runners.push(worker());
    return Promise.all(runners).then(function () {
      /* 单个 key 校验失败按"桶里没有"处理(旧语义)；但全部校验都失败时必须如实报错，
       * 不能把"判定不了"渲染成"桶里空"——这是本项目的诚实空态底线。 */
      if (targets.length && failed === targets.length) {
        throw new Error('本地索引校验全部失败（' + failed + ' 个 key 均无法 head）');
      }
      return { items: arr.filter(Boolean), truncated: keys.length > 300, nextMarker: '' };
    });
  }

  /** 逐页取完（上限 MAX_PAGES 页），边取边渲染，让用户先看到内容 */
  function pullPages(marker) {
    S.pages++;
    return fromServer(marker).then(function (r) {
      var batch = (r.items || []).filter(function (it) { return !isFolderPlaceholder(it); });
      S.items = S.items.concat(batch);
      S.marker = r.nextMarker || '';
      S.truncated = !!r.truncated;
      render();
      if (S.truncated && S.marker && S.pages < MAX_PAGES) return pullPages(S.marker);
      return S.items;
    });
  }

  function refresh() {
    if (S.loading) return;
    if (!window.TCG_COS) {
      S.error = 'COS 通道未就绪（js/14-cos-transport.js 未加载）';
      S.loaded = true;
      render();
      return;
    }
    S.loading = true;
    S.items = []; S.marker = ''; S.truncated = false; S.error = '';
    S.shown = RENDER_STEP; S.pages = 0;
    render();

    Promise.resolve().then(function () { return pullPages(''); }).then(function () {
      S.source = 'server';
      S.loading = false;
      S.loaded = true;
      render();
    }).catch(function (err) {
      var msg = (err && err.message) || '';
      /* 服务端未升级 / 未登录 / 断网：降级到本地索引，但仍如实标注数据来源 */
      Promise.resolve().then(function () { return fromLocal(); }).then(function (r) {
        S.source = 'local';
        S.items = (r.items || []).filter(function (it) { return !isFolderPlaceholder(it); });
        S.truncated = !!r.truncated;
        S.marker = '';
        S.loading = false;
        S.loaded = true;
        S.shown = RENDER_STEP;
        S.error = /UNSUPPORTED/.test(msg) ? '' : ('云端列举不可用，已回退本地索引：' + msg);
        render();
      }).catch(function () {
        S.loading = false;
        S.loaded = true;
        S.source = 'local';
        S.error = '无法读取 COS 文件列表：' + msg;
        render();
      });
    });
  }

  function counts() {
    var c = { photo: 0, video: 0, file: 0, size: 0 };
    S.items.forEach(function (it) {
      var k = kindOf(it.key);
      c[k] = (c[k] || 0) + 1;
      c.size += Number(it.size) || 0;
    });
    return c;
  }

  function filtered() {
    var q = S.search.trim().toLowerCase();
    var arr = S.items.filter(function (it) {
      if (S.dir && dirOf(it.key) !== S.dir) return false;
      if (S.kind !== 'all' && kindOf(it.key) !== S.kind) return false;
      if (q && it.key.toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    arr.sort(function (a, b) {
      if (S.sort === 'name') return String(a.key) < String(b.key) ? -1 : 1;
      var ta = Date.parse(a.lastModified || '') || 0;
      var tb = Date.parse(b.lastModified || '') || 0;
      return tb - ta;
    });
    return arr;
  }

  function rowHtml(it) {
    var kind = kindOf(it.key);
    var name = it.key.split('/').pop();
    var url = window.TCG_COS && TCG_COS.publicUrl ? TCG_COS.publicUrl(it.key) : '';
    var thumb;
    if (kind === 'photo') {
      thumb = '<img src="' + esc(url) + '" loading="lazy" decoding="async" alt="" ' +
        'style="width:100%;height:100%;object-fit:cover" ' +
        'onerror="this.style.display=\'none\';this.parentNode.classList.add(\'cos-thumb-fail\')">';
    } else if (kind === 'video') {
      /* V10.33.2 需求2: 视频此前只有一个灰播放图标, 等于没缩略图。
       * 交给统一缩略图盒: 先渲染封面占位, 进视口后再用 COS 公有读直链抓真实首帧
       * (抓帧由 bindRows 末尾的 hydrateVideoThumbs 只为可见行触发, 不并发拉全桶)。 */
      thumb = (typeof mediaThumbBox === 'function')
        ? mediaThumbBox(it.key, { display: '', label: '视频', title: name,
            boxCls: 'w-full h-full relative', imgCls: 'w-full h-full object-cover' })
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:20px;height:20px;color:#64748b"><polygon points="10 8 16 12 10 16 10 8"/></svg>';
      /* 视频盒自带角标, 外层 .cos-thumb 只做 44×44 容器, 不再叠第二层圆角 */
    } else {
      thumb = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:20px;height:20px;color:#64748b"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
    }
    var dir = it.key.slice(0, Math.max(0, it.key.length - name.length - 1));
    return '' +
      '<div class="cos-row" data-key="' + esc(it.key) + '">' +
        '<div class="cos-thumb">' + thumb + '</div>' +
        '<div class="cos-main">' +
          '<div class="cos-name">' + esc(name) + '</div>' +
          '<div class="cos-dir">' + esc(dir || '/') + '</div>' +
        '</div>' +
        '<div class="cos-side">' +
          '<div class="cos-size">' + fmtSize(it.size) + '</div>' +
          '<div class="cos-time">' + esc(fmtTime(it.lastModified)) + '</div>' +
        '</div>' +
      '</div>';
  }

  /** 列表正文(含空态/加载态/显示更多) —— 搜索与整页渲染共用, 避免两套逻辑走样 */
  function bodyHtml() {
    if (S.loading && !S.items.length) return '<div class="cos-empty">正在读取 COS 文件…</div>';
    if (!S.loaded) return '<div class="cos-empty">点击右上角「刷新」读取 COS 文件</div>';
    var list = filtered();
    if (!list.length) {
      var emptyTxt = S.items.length
        ? '没有符合筛选条件的文件'
        : (S.source === 'local'
          ? '本机还没有已登记的 COS 文件；云函数未支持列举时只能看到已登记项，点「刷新」可重试实时列举'
          : '桶内这个目录暂时没有文件');
      return '<div class="cos-empty">' + emptyTxt + '</div>';
    }
    var slice = list.slice(0, S.shown);
    return slice.map(rowHtml).join('') +
      (list.length > slice.length
        ? '<button class="cos-more" id="cos-more">显示更多（还有 ' + (list.length - slice.length) + ' 个）</button>'
        : '');
  }

  function render() {
    var host = el('screen-cos');
    if (!host) return;
    var c = counts();
    var list = S.loaded ? filtered() : [];
    var head = '' +
      '<div class="cos-head">' +
        '<div>' +
          '<div class="cos-title">COS</div>' +
          '<div class="cos-sub">' + esc(BASE ? BASE.replace(/^https?:\/\//, '') : '对象存储') + '</div>' +
        '</div>' +
        '<div class="cos-actions">' +
          '<button class="cos-btn is-primary" id="cos-upload">提档</button>' +
          '<button class="cos-btn" id="cos-upload-dir">上传</button>' +
          '<button class="cos-btn" id="cos-refresh">' + (S.loading ? '读取中…' : '刷新') + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="cos-stats">' +
        '<span><b>' + S.items.length + '</b> 个对象</span>' +
        '<span>照片 ' + (c.photo || 0) + '</span>' +
        '<span>视频 ' + (c.video || 0) + '</span>' +
        '<span>共 ' + fmtSize(c.size) + '</span>' +
      '</div>' +
      '<div class="cos-tabs">' + TABS.map(function (t) {
        return '<button class="cos-tab' + (S.kind === t.id ? ' on' : '') + '" data-kind="' + esc(t.id) + '">' + t.label + '</button>';
      }).join('') + '</div>' +
      '<div class="cos-dirs">' + DIRS.map(function (d) {
        return '<button class="cos-dir-chip' + (S.dir === d ? ' on' : '') + '" data-dir="' + esc(d) + '">' + esc(d || '全部目录') + '</button>';
      }).join('') + '</div>' +
      '<div class="cos-tools">' +
        '<input id="cos-search" class="cos-search" placeholder="搜索文件名 / 路径" value="' + esc(S.search) + '">' +
      '</div>';

    var body = bodyHtml();

    var note = S.source === 'server'
      ? ('数据来源：服务端实时列举（桶内全部对象，已加载 ' + S.items.length + ' 个' +
         (S.truncated ? '，还有更多可点「显示更多」继续翻页' : '') + '）')
      : (S.source === 'local' ? '数据来源：本地索引 + 云端存在性校验（云函数未升级时只显示已登记文件）' : '');
    var banner = S.error ? '<div class="cos-err">' + esc(S.error) + '</div>' : '';
    var noteHtml = note ? '<div class="cos-note">' + esc(note) + '</div>' : '';
    var countHtml = S.loaded && S.items.length
      ? '<div class="ml-count" id="cos-count">显示 ' + list.length + ' / ' + S.items.length + '</div>'
      : '';

    host.innerHTML = head + banner + noteHtml + countHtml +
      '<div class="cos-body" id="cos-body">' + body + '</div>';

    bind();
  }

  function bind() {
    var up = el('cos-upload');
    if (up) up.onclick = function () {
      /* COS 提档：复用资源库上传流程（选图/视频 → 压缩 → 上传 COS → 登记台账），上传完刷新本页 */
      if (window.MediaLibrary && typeof MediaLibrary.uploadFlow === 'function') {
        MediaLibrary.uploadFlow();
      } else {
        alert('上传能力未加载，请先打开资源库页');
      }
    };
    var upd = el('cos-upload-dir');
    if (upd) upd.onclick = function () { openUpload(); };
    var r = el('cos-refresh');
    if (r) r.onclick = function () { refresh(); };
    var more = el('cos-more');
    if (more) more.onclick = function () {
      S.shown += RENDER_STEP;
      var body = el('cos-body');
      if (body) body.innerHTML = bodyHtml();
      bind();
    };
    var input = el('cos-search');
    if (input) {
      input.oninput = function () {
        S.search = this.value;
        S.shown = RENDER_STEP;
        var body = el('cos-body');
        if (body) body.innerHTML = bodyHtml();
        bind();
      };
    }
    Array.prototype.forEach.call(document.querySelectorAll('#screen-cos .cos-tab'), function (b) {
      b.onclick = function () {
        S.kind = this.getAttribute('data-kind') || 'all';
        S.shown = RENDER_STEP;
        render();
      };
    });
    Array.prototype.forEach.call(document.querySelectorAll('#screen-cos .cos-dir-chip'), function (b) {
      b.onclick = function () {
        S.dir = this.getAttribute('data-dir') || '';
        S.shown = RENDER_STEP;
        render();
      };
    });
    bindRows();
  }

  function bindRows() {
    Array.prototype.forEach.call(document.querySelectorAll('#screen-cos .cos-row'), function (row) {
      row.onclick = function () { preview(this.getAttribute('data-key')); };
    });
    /* V10.33.2 需求2: 列表重绘后扫一次视频缩略图(IntersectionObserver 只抓可见项) */
    if (typeof hydrateVideoThumbs === 'function') {
      try { hydrateVideoThumbs(document.getElementById('screen-cos')); } catch (e) {}
    }
  }

  function copyLink(key) {
    var url = TCG_COS.publicUrl ? TCG_COS.publicUrl(key) : key;
    var done = function () { if (window.showToast) showToast('直链已复制'); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(done).catch(fallback);
    } else fallback();
    function fallback() {
      try {
        var ta = document.createElement('textarea');
        ta.value = url; document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); document.body.removeChild(ta); done();
      } catch (e) { if (window.showToast) showToast('复制失败，请长按选择链接', { type:'error' }); }
    }
  }

  /** 预览层：图片直显、视频原生播放、其它类型只给直链 */
  function preview(key) {
    if (!key) return;
    var kind = kindOf(key);
    var url = TCG_COS.publicUrl ? TCG_COS.publicUrl(key) : key;
    var box = el('cos-preview');
    if (!box) {
      box = document.createElement('div');
      box.id = 'cos-preview';
      box.className = 'cos-preview';
      document.body.appendChild(box);
    }
    var media;
    if (kind === 'photo') media = '<img src="' + esc(url) + '" alt="">';
    else if (kind === 'video') media = '<video src="' + esc(url) + '" controls playsinline></video>';
    else media = '<div class="cos-preview-file">该类型不支持预览</div>';

    box.innerHTML = '' +
      '<div class="cos-preview-panel">' +
        '<div class="cos-preview-media">' + media + '</div>' +
        '<div class="cos-preview-meta">' +
          '<div class="cos-preview-name">' + esc(key.split('/').pop()) + '</div>' +
          '<div class="cos-preview-path">' + esc(key) + '</div>' +
        '</div>' +
        '<div class="cos-preview-acts">' +
          '<button id="cos-copy">复制直链</button>' +
          '<button id="cos-open">浏览器打开</button>' +
          '<button id="cos-rename">改名</button>' +
          '<button id="cos-reassign-btn">改归属车型</button>' +
          '<button id="cos-delete" class="is-danger">永久删除</button>' +
          '<button id="cos-close">关闭</button>' +
        '</div>' +
        '<div id="cos-reassign" class="cos-reassign"></div>' +
      '</div>';
    box.classList.add('show');
    el('cos-close').onclick = function () { box.classList.remove('show'); box.innerHTML = ''; };
    el('cos-copy').onclick = function () { copyLink(key); };
    el('cos-open').onclick = function () { window.open(url, '_blank'); };
    var rn = el('cos-rename');
    if (rn) rn.onclick = function () { doRename(key); };
    var rb = el('cos-reassign-btn');
    if (rb) rb.onclick = function () { doReassign(key); };
    var dl = el('cos-delete');
    if (dl) dl.onclick = function () { doDelete(key); };
    box.onclick = function (e) { if (e.target === box) closePreviewEl(); };
  }

  function open() {
    /* V10.33.2 需求2: COS 桶浏览/上传/删除是组长运维入口, 不对组员开放 */
    if (typeof isLeader === 'function' && !isLeader()) {
      if (typeof showToast === 'function') showToast('COS 页面仅组长可用');
      return;
    }
    if (typeof showScreen === 'function') showScreen('screen-cos');
    render();
    if (!S.loaded && !S.loading) refresh();
  }

  /* ================= V10.33.0 需求3: 写操作 ================= */

  /** 从 key 推导同目录新 key（只改文件名，不允许改目录，避免越权写到别的前缀） */
  function siblingKey(key, newName) {
    var i = String(key).lastIndexOf('/');
    var dir = i < 0 ? '' : String(key).slice(0, i + 1);
    return dir + newName;
  }

  function toast(msg) { if (window.showToast) showToast(msg); else alert(msg); }

  /** 改名：云端先 copy+delete，成功后再把车型引用与台账搬到新 key */
  function doRename(key) {
    var oldName = key.split('/').pop();
    var input = window.prompt('改名（只改文件名，目录不变）', oldName);
    if (input === null) return;
    var name = String(input).trim();
    if (!name || name === oldName) return;
    if (name.indexOf('/') >= 0) { toast('文件名不能包含 /'); return; }
    if (!/\.(jpg|jpeg|png|webp|gif|bmp|mp4|mov|m4v|webm)$/i.test(name)) {
      if (!window.confirm('新文件名没有可识别的扩展名，可能导致无法预览。仍要继续？')) return;
    }
    var to = siblingKey(key, name);
    if (!window.TCG_COS || !TCG_COS.renameObject) { toast('COS 写通道未就绪'); return; }
    toast('正在改名…');
    TCG_COS.renameObject(key, to).then(function () {
      var r = null;
      try {
        r = window.MediaLibrary && MediaLibrary.onCosObjectRenamed
          ? MediaLibrary.onCosObjectRenamed(key, to) : null;
      } catch (e) { console.warn('[cos] 改名后台账同步失败', e); }
      if (!r || r.ok === false) {
        toast('云端已改名，但车型引用同步失败：' + ((r && r.error) || '台账未就绪') + '，请到资源库核对');
      } else {
        toast('已改名，并同步更新 ' + (r.vehicles || []).length + ' 个车型的引用');
      }
      closePreviewEl();
      refresh();
    }).catch(function (e) {
      toast('改名失败：' + ((e && e.message) || e));
    });
  }

  /** 改归属：把对象挂到指定车型（组长纠正错配的主操作） */
  function doReassign(key) {
    var vs = vehicles();
    if (!vs.length) { toast('车型还没加载，稍后再试'); return; }
    var panel = el('cos-reassign');
    if (!panel) return;
    var opts = vs.map(function (v) {
      return '<option value="' + esc(v.id) + '">' + esc(v.display || v.plate || v.id) + '</option>';
    }).join('');
    panel.innerHTML = '' +
      '<div class="cos-reassign-head">把该文件挂到哪个车型？</div>' +
      '<select id="cos-reassign-sel" class="cos-reassign-sel">' + opts + '</select>' +
      '<div class="cos-reassign-acts">' +
        '<button id="cos-reassign-ok" class="is-primary">确认改归属</button>' +
        '<button id="cos-reassign-cancel">取消</button>' +
      '</div>' +
      '<div class="cos-reassign-hint">会从其它车型摘掉该文件，并把登记表指向新车型；不会改动云端对象本身。</div>';
    panel.classList.add('show');
    el('cos-reassign-cancel').onclick = function () { panel.classList.remove('show'); panel.innerHTML = ''; };
    el('cos-reassign-ok').onclick = function () {
      var vid = el('cos-reassign-sel').value;
      var okBtn = el('cos-reassign-ok');
      var write = function () {
        var r = null;
        try {
          r = window.MediaLibrary && MediaLibrary.onCosObjectReassigned
            ? MediaLibrary.onCosObjectReassigned(key, vid) : null;
        } catch (e) { r = { ok: false, error: (e && e.message) || String(e) }; }
        if (!r || r.ok === false) {
          /* V10.35.20 需求3: 台账返回 detail 时(如"目标车型不在当前台账")直接给现场看,
           * 旧版只显示 vehicle_not_found 这类码, 组长无法判断是选错车还是数据没刷新。 */
          toast('改归属失败：' + ((r && (r.detail || r.error)) || '台账未就绪'));
          return;
        }
        panel.classList.remove('show');
        panel.innerHTML = '';
        /* V10.35.26 需求3: 台账没有该对象时会顺手建档, 必须让现场知道这次是"新建登记",
         * 而不是静默写一行, 否则误传已删 key 会留下幽灵登记。 */
        toast(r.registeredNew
          ? ('该文件此前没有登记记录，已登记并挂到「' + (r.display || vid) + '」')
          : ('已改归属到「' + (r.display || vid) + '」，并已排入云端同步'));
        closePreviewEl();
        refresh();
      };
      /* V10.35.26 需求3 前置校验: 先把"云端对象是否还在"问一次服务端。
       * 只有明确 404(桶里真没有)才拦; 网络/权限异常一律放行, 不能因为 head 失败就让改归属不可用。 */
      /* V10.35.28 需求3: 中文/特殊字符 key 必须走服务端 head 判定。
       * TCG_COS.head 在 Android 上走原生适配层, 对含中文或括号的 key 容易返回"不存在",
       * V10.35.26 引入的 404 前置拦截会把正常文件判成"云端已经找不到这个文件",
       * 现场表现就是"选中媒体后更改归属车型一直失败"。这里与删除链路统一改用 serverHead。 */
      var headF = (window.TCG_COS && typeof window.TCG_COS.serverHead === 'function')
        ? window.TCG_COS.serverHead
        : ((window.TCG_COS && typeof window.TCG_COS.head === 'function') ? window.TCG_COS.head : null);
      if (!headF) { write(); return; }
      if (okBtn) okBtn.disabled = true;
      headF(key).then(function (h) {
        if (okBtn) okBtn.disabled = false;
        /* V10.35.28: serverHead 只在服务端确认 404 时给 exists:false(其它异常是 502 走 catch),
         * 老部署不带 status, 所以用 definitelyMissing 兜住; 明确的 404 才拦, 其余一律放行。 */
        var missing = h && h.exists === false && (h.definitelyMissing === true ||
          h.status == null || Number(h.status) === 404);
        if (missing) {
          toast('云端已经找不到这个文件（可能在其它设备被删除），请刷新列表后重试');
          return;
        }
        write();
      }).catch(function () {
        if (okBtn) okBtn.disabled = false;
        write();
      });
    };
  }

  /** 永久删除：二次确认，云端删除成功后同步车型引用与台账 */
  function doDelete(key) {
    var msg = '永久删除云端文件？\n\n' + key + '\n\n' +
      '该操作会：\n· 从 COS 桶物理删除（不可恢复）\n· 从所有车型的媒体里移除\n· 在媒体登记表写入墓碑，防止其它设备把它拉回来';
    if (!window.confirm(msg)) return;
    if (!window.TCG_COS || !TCG_COS.removeObjects) { toast('COS 写通道未就绪'); return; }
    toast('正在删除…');
    TCG_COS.removeObjects([key]).then(function (r) {
      var failed = (r && r.failed) || [];
      if (failed.length) {
        toast('删除失败：' + (typeof failed[0] === 'string' ? failed[0] : JSON.stringify(failed[0])));
        return;
      }
      var res = null;
      try {
        res = window.MediaLibrary && MediaLibrary.onCosObjectDeleted
          ? MediaLibrary.onCosObjectDeleted(key) : null;
      } catch (e) { console.warn('[cos] 删除后台账同步失败', e); }
      if (!res || res.ok === false) {
        toast('云端已删除，但本地台账同步失败：' + ((res && res.error) || '台账未就绪') + '，请到资源库核对');
      } else {
        toast('已删除，并清理 ' + (res.vehicles || []).length + ' 个车型的引用');
      }
      closePreviewEl();
      refresh();
    }).catch(function (e) {
      var m = (e && e.message) || String(e);
      if (/FORBIDDEN/.test(m)) toast('没有权限：删除仅组长账号可用');
      else if (/FAILED/.test(m)) toast(m.replace('TCG_COS_OPS_FAILED: ', '删除失败：'));
      else toast('删除失败：' + m);
    });
  }

  /* ---------------- V10.33.0 需求3「增」：上传到指定目录 ----------------
   * 「提档」走资源库自动分类；但人工纠正错配时往往需要**指定**落到哪个车型目录，
   * 故这里补一条手动通道：选目录(车型目录 / media-library / inbox) + 选文件，
   * 上传成功后若目标是某车型目录, 直接把对象挂到该车型(写车型引用 + 台账)。
   * 同目录同名对象已存在时**拒绝覆盖**（覆盖=可能顶掉别人的照片），要求改名。 */
  function safeName(name) {
    return String(name || 'file').trim()
      .replace(/[\\/]+/g, '_')
      .replace(/\.\./g, '_')
      .slice(0, 120) || 'file';
  }

  function uploadDirs() {
    var out = [
      { dir: 'media-library/', label: 'media-library/（资源库）' },
      { dir: 'inbox/', label: 'inbox/（待分拣）' },
    ];
    /* V10.35.2 修复: 车型来源误用 window.state(本项目无此对象), 导致 COS 上传面板
     * 只剩 media-library/ 与 inbox/, 无法按车型目录上传, 直接堵死"COS → 资源库/详情"链路。
     * 统一改走本地 vehicles() 取源(State 词法绑定 / window.VEHICLES 兜底)。 */
    var vs = vehicles();
    vs.forEach(function (v) {
      var slug = '';
      try {
        if (window.TCG_MEDIA_PATHS && TCG_MEDIA_PATHS.folderNameForVehicle) {
          slug = TCG_MEDIA_PATHS.folderNameForVehicle(v) || '';
        }
      } catch (e) { slug = ''; }
      slug = String(slug || '').trim().replace(/^[\/]+|[\/]+$/g, '').replace(/[\/]/g, '_');
      if (!slug) return;
      out.unshift({
        dir: 'vehicle_images/' + slug + '/',
        slug: slug,
        /* V10.35.2: 车型字段是 display, 旧代码读 model/plate 恒空, 面板只能显示目录名 */
        label: '车型：' + (v.display || v.model || v.plate || slug),
        vehicleId: v.id,
      });
    });
    return out;
  }

  function openUpload() {
    var box = el('cos-upload-box');
    if (!box) {
      box = document.createElement('div');
      box.id = 'cos-upload-box';
      box.className = 'cos-upload';
      document.body.appendChild(box);
    }
    var dirs = uploadDirs();
    box.innerHTML = '' +
      '<div class="cos-upload-panel">' +
        '<div class="cos-upload-head">上传到 COS</div>' +
        '<input id="cos-up-file" type="file" multiple accept="image/*,video/*">' +
        '<div class="cos-upload-row">' +
          '<label>目标目录</label>' +
          '<select id="cos-up-dir">' + dirs.map(function (d, i) {
            return '<option value="' + i + '">' + esc(d.label) + '</option>';
          }).join('') + '</select>' +
        '</div>' +
        '<div class="cos-upload-hint">选车型目录上传的文件会自动挂到该车型，照片进 vehicle_images/车型目录/，视频进 media-library/baseline/ 并按内容指纹去重；同名对象已存在会拒绝覆盖，请先改名。</div>' +
        '<div class="cos-upload-acts">' +
          '<button class="is-primary" id="cos-up-go">开始上传</button>' +
          '<button id="cos-up-cancel">取消</button>' +
        '</div>' +
      '</div>';
    box.classList.add('show');
    var close = function () { box.classList.remove('show'); box.innerHTML = ''; };
    el('cos-up-cancel').onclick = close;
    box.onclick = function (e) { if (e.target === box) close(); };
    el('cos-up-go').onclick = function () {
      var input = el('cos-up-file');
      var files = (input && input.files) ? Array.prototype.slice.call(input.files) : [];
      if (!files.length) { toast('请先选择文件'); return; }
      var target = dirs[Number(el('cos-up-dir').value) || 0] || dirs[0];
      close();
      doUpload(files, target);
    };
  }

  function doUpload(files, target) {
    if (!window.TCG_COS || typeof TCG_COS.upload !== 'function') {
      toast('上传能力未加载（需要登录并连接云端）');
      return;
    }
    /* V10.35.11: 空文件(0 字节)前置拦截。
     * 为什么: 空文件 sha256 恒为 e3b0c442…, 视频会算出一个"看起来合法"的 key,
     * 上传后是个 0 字节对象 —— 资源库显示云端✓、打开却什么都没有。
     * 之前只在最后一步抛错, 进度条停在 50% 且只有 toast 一闪而过, 用户不知道哪张坏了。 */
    var emptyN = 0;
    files = files.filter(function (f) {
      if (f && typeof f.size === 'number' && f.size > 0) return true;
      emptyN++;
      return false;
    });
    if (emptyN) toast('已跳过 ' + emptyN + ' 个空文件（0 字节），请重新导出/另存后再传');
    if (!files.length) return;
    var P = window.TCGProgress || null;
    if (P && P.open) {
      P.open({ title: '上传到 COS', subtitle: target.label, timeoutMs: 600000 });
    }
    var okN = 0, failN = 0, total = files.length;
    var seq = Promise.resolve();
    files.forEach(function (f, idx) {
      seq = seq.then(function () {
        if (P && P.set) P.set(Math.round((idx / total) * 100), '上传 ' + (idx + 1) + '/' + total);
        if (P && P.stage) P.stage('计算校验值：' + f.name);
        /* V10.35.4: 校验值计算失败必须中断该文件上传（视频 key 依赖 sha 指纹，
         * 照片 sha 用于云端去重/一致性回查），不得吞异常产出 sha 为空的对象。 */
        return TCG_COS.sha256Hex(f).then(function (sha) {
          /* V10.35.3 修复: 上传目标必须落在 STS 授权前缀内（policy.js 只给
           * vehicle_images/* 与 media-library/baseline/*）。
           * - 照片 → vehicle_images/<车型>/
           * - 视频 → media-library/baseline/tcgv_<sha前10>.<ext>（与详情同步/资源库同构，按内容去重）
           * 旧实现把视频写到 vehicle_videos/<车型>/，会直接 Access Denied，
           * 导致"COS 上传视频"长期 100% 失败。 */
          var isVid = /^video\//i.test(f.type || '') || /\.(mp4|mov|m4v|webm|avi|3gp|mkv)$/i.test(f.name || '');
          var key;
          if (target.slug) {
            if (isVid) {
              var ext = (/\.([a-z0-9]+)$/i.exec(f.name || '') || [])[1] || 'mp4';
              key = 'media-library/baseline/tcgv_' + String(sha || '').slice(0, 10) + '.' + String(ext).toLowerCase();
            } else {
              key = 'vehicle_images/' + target.slug + '/' + safeName(f.name);
            }
          } else {
            key = target.dir + safeName(f.name);
          }
          var isBaseline = key.indexOf('media-library/baseline/') === 0;
          if (P && P.stage) P.stage('检查是否重名：' + f.name);
          var headP = (!isBaseline && typeof TCG_COS.serverHead === 'function')
            ? TCG_COS.serverHead(key).catch(function () { return { exists: false }; })
            : Promise.resolve({ exists: false });
          return headP.then(function (h) {
            if (h && h.exists) throw new Error('同名对象已存在，请先改名：' + f.name);
            if (P && P.stage) P.stage('上传中：' + f.name);
            return TCG_COS.upload({
              key: key,
              blob: f,
              sha256: sha || undefined,
              mime: f.type || 'application/octet-stream',
              onProgress: function (p) {
                if (P && typeof p === 'number') P.set(Math.round(((idx + p / 100) / total) * 100));
              },
            });
          }).then(function () {
            /* 落到车型目录/基线后 → 自动挂归属（修好「该车缺图/图挂错车」） */
            if (target.vehicleId && window.MediaLibrary && MediaLibrary.onCosObjectReassigned) {
              try { MediaLibrary.onCosObjectReassigned(key, target.vehicleId); } catch (e) {}
            }
            okN++;
          });
        }).catch(function (e) {
          failN++;
          toast('上传失败 ' + f.name + '：' + ((e && e.message) || e));
        });
      });
    });

    seq.then(function () {
      if (P && P.success && okN > 0) P.success('上传完成：成功 ' + okN + ' 个' + (failN ? '，失败 ' + failN + ' 个' : ''));
      else if (P && P.fail && okN === 0) P.fail('全部上传失败（' + failN + ' 个）');
      else if (P && P.close) P.close();
      toast('上传结束：成功 ' + okN + ' 个' + (failN ? '，失败 ' + failN + ' 个' : ''));
      refresh();
    });
  }

  function closePreviewEl() {
    var box = el('cos-preview');
    if (box) { box.classList.remove('show'); box.innerHTML = ''; }
  }

  window.CosBrowser = { open: open, refresh: refresh, preview: preview,
    doRename: doRename, doDelete: doDelete, doReassign: doReassign,
    openUpload: openUpload, doUpload: doUpload };
})();
