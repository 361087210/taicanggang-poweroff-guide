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
 * 只读：本页不删除、不覆盖任何对象。删除仍走资源库的软删/硬删流程。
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
    try {
      if (typeof State !== 'undefined' && State && Array.isArray(State.vehicles)) return State.vehicles;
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

  /** 本地兜底：拿 key 清单后用 head() 校验真实性，只展示桶里确实存在的 */
  function fromLocal() {
    var keys = localKeys();
    var head = window.TCG_COS.head ? window.TCG_COS.head : function () { return Promise.resolve({ exists: false }); };
    return Promise.all(keys.slice(0, 300).map(function (k) {
      return head(k).then(function (r) {
        return r && r.exists ? { key: k, size: r.size || 0, lastModified: '' } : null;
      }).catch(function () { return null; });
    })).then(function (arr) {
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
    var url = window.TCG_COS && TCG_COS.publicUrl ? TCG_COS.publicUrl(it.key) : '';
    var thumb;
    if (kind === 'photo') {
      thumb = '<img src="' + esc(url) + '" loading="lazy" decoding="async" alt="" ' +
        'style="width:100%;height:100%;object-fit:cover" ' +
        'onerror="this.style.display=\'none\';this.parentNode.classList.add(\'cos-thumb-fail\')">';
    } else if (kind === 'video') {
      thumb = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:20px;height:20px;color:#64748b"><polygon points="10 8 16 12 10 16 10 8"/><rect x="3" y="4" width="18" height="16" rx="2"/></svg>';
    } else {
      thumb = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:20px;height:20px;color:#64748b"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/></svg>';
    }
    var name = it.key.split('/').pop();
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
      } catch (e) { if (window.showToast) showToast('复制失败，请长按选择链接'); }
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
          '<button id="cos-close">关闭</button>' +
        '</div>' +
      '</div>';
    box.classList.add('show');
    el('cos-close').onclick = function () { box.classList.remove('show'); box.innerHTML = ''; };
    el('cos-copy').onclick = function () { copyLink(key); };
    el('cos-open').onclick = function () { window.open(url, '_blank'); };
    box.onclick = function (e) { if (e.target === box) { box.classList.remove('show'); box.innerHTML = ''; } };
  }

  function open() {
    if (typeof showScreen === 'function') showScreen('screen-cos');
    render();
    if (!S.loaded && !S.loading) refresh();
  }

  window.CosBrowser = { open: open, refresh: refresh, preview: preview };
})();
