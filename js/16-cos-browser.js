/**
 * COS 页 —— 直接查看对象存储里的文件（V10.32.0 新增，一级导航，与「我的」同级）
 * ------------------------------------------------------------------
 * 定位：资源库是「台账」（哪张照片属于哪个车型、缺没缺），COS 页是「仓库」
 *       （桶里真实存在哪些文件）。两者视角不同，用户不用再猜「到底传上去没有」。
 *
 * 数据源两级，永远有兜底：
 *   1) 服务端列举：cos-sts 云函数 action=list（永久密钥在服务端签名，客户端不拿
 *      ListBucket 权限）。能列出桶里全部对象，包括没被任何车型引用的历史文件。
 *   2) 本地索引：云函数未升级 / 未登录 / 断网时，用车型媒体路径 + 媒体登记表拼出
 *      已知 key，并逐个 head() 校验是否真的在桶里。
 *   页面顶部会明示当前用的是哪一级，绝不把「索引里的猜测」说成「桶里的全部」。
 *
 * 只读：本页不删除、不覆盖任何对象。删除仍走资源库的软删/硬删流程。
 */
(function () {
  'use strict';

  var PAGE_SIZE = 100;
  var BASE = (window.TCG_CONFIG && window.TCG_CONFIG.MEDIA_COS_BASE) || '';

  var S = {
    loading: false,
    items: [],
    prefix: '',
    kind: 'all',
    search: '',
    source: '',
    marker: '',
    truncated: false,
    error: '',
    loaded: false,
  };

  /* 分类只按「桶里真实存在的前缀」划分: vehicle_images/(车型照片) 与
   * media-library/(视频基线及媒体副产物)。不臆造 web-data/ 之类并不存在的
   * 目录, 否则会多出一个永远为空的 Tab。 */
  var TABS = [
    { id: '', label: '全部' },
    { id: 'vehicle_images/', label: '照片' },
    { id: 'media-library/', label: '视频' },
  ];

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

  function vehicles() {
    return (window.State && State.vehicles) ? State.vehicles : (window.VEHICLES || []);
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

  function fromServer(prefix, marker) {
    return window.TCG_COS.listObjects({ prefix: prefix, marker: marker, limit: PAGE_SIZE });
  }

  /** 本地兜底：拿 key 清单后用 head() 校验真实性，只展示桶里确实存在的 */
  function fromLocal(prefix) {
    var keys = localKeys().filter(function (k) { return !prefix || k.indexOf(prefix) === 0; });
    var head = window.TCG_COS.head ? window.TCG_COS.head : function () { return Promise.resolve({ exists: false }); };
    return Promise.all(keys.slice(0, 300).map(function (k) {
      return head(k).then(function (r) {
        return r && r.exists ? { key: k, size: r.size || 0, lastModified: '' } : null;
      }).catch(function () { return null; });
    })).then(function (arr) {
      return { items: arr.filter(Boolean), truncated: keys.length > 300, nextMarker: '' };
    });
  }

  function refresh(more) {
    if (S.loading) return;
    if (!window.TCG_COS) {
      S.error = 'COS 通道未就绪（js/14-cos-transport.js 未加载）';
      S.loaded = true;
      render();
      return;
    }
    S.loading = true;
    if (!more) { S.items = []; S.marker = ''; S.error = ''; }
    render();

    var marker = more ? S.marker : '';
    fromServer(S.prefix, marker).then(function (r) {
      S.source = 'server';
      S.items = more ? S.items.concat(r.items) : r.items;
      S.truncated = !!r.truncated;
      S.marker = r.nextMarker || '';
      S.loading = false;
      S.loaded = true;
      render();
    }).catch(function (err) {
      var msg = (err && err.message) || '';
      /* 服务端未升级 / 未登录：降级到本地索引，但仍如实标注数据来源 */
      if (more || S.source === 'server') {
        S.loading = false;
        S.error = /UNSUPPORTED/.test(msg) ? '' : ('云端列举失败：' + msg);
        render();
        return;
      }
      /* 包一层 Promise：localKeys/head 同步抛错时也要进 catch，不能悬在半空 */
      Promise.resolve().then(function () { return fromLocal(S.prefix); }).then(function (r) {
        S.source = 'local';
        S.items = r.items;
        S.truncated = !!r.truncated;
        S.marker = '';
        S.loading = false;
        S.loaded = true;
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
    return S.items.filter(function (it) {
      if (S.kind !== 'all' && kindOf(it.key) !== S.kind) return false;
      if (q && it.key.toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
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

  /** 列表正文(含空态/加载态/加载更多) —— 搜索与整页渲染共用, 避免两套逻辑走样 */
  function bodyHtml() {
    var list = filtered();
    if (S.loading && !S.items.length) return '<div class="cos-empty">正在读取 COS 文件…</div>';
    if (!S.loaded) return '<div class="cos-empty">点击右上角「刷新」读取 COS 文件</div>';
    if (!list.length) {
      return '<div class="cos-empty">' + (S.items.length ? '没有符合筛选条件的文件' : '这个前缀下暂时没有文件') + '</div>';
    }
    return list.map(rowHtml).join('') +
      (S.truncated && S.source === 'server' ? '<button class="cos-more" id="cos-more">加载更多</button>' : '');
  }

  function render() {
    var host = el('screen-cos');
    if (!host) return;
    var c = counts();
    var head = '' +
      '<div class="cos-head">' +
        '<div>' +
          '<div class="cos-title">COS</div>' +
          '<div class="cos-sub">' + esc(BASE ? BASE.replace(/^https?:\/\//, '') : '对象存储') + '</div>' +
        '</div>' +
        '<button class="cos-btn" id="cos-refresh">刷新</button>' +
      '</div>' +
      '<div class="cos-stats">' +
        '<span><b>' + S.items.length + '</b> 个对象</span>' +
        '<span>照片 ' + (c.photo || 0) + '</span>' +
        '<span>视频 ' + (c.video || 0) + '</span>' +
        '<span>共 ' + fmtSize(c.size) + '</span>' +
      '</div>' +
      '<div class="cos-tabs">' + TABS.map(function (t) {
        return '<button class="cos-tab' + (S.prefix === t.id ? ' on' : '') + '" data-prefix="' + esc(t.id) + '">' + t.label + '</button>';
      }).join('') + '</div>' +
      '<div class="cos-tools">' +
        '<input id="cos-search" class="cos-search" placeholder="搜索文件名" value="' + esc(S.search) + '">' +
      '</div>';

    var body = bodyHtml();

    var note = S.source === 'server'
      ? '数据来源：服务端实时列举（桶内全部对象）'
      : (S.source === 'local' ? '数据来源：本地索引 + 云端存在性校验（云函数未升级时只显示已登记文件）' : '');
    var banner = S.error ? '<div class="cos-err">' + esc(S.error) + '</div>' : '';
    var noteHtml = note ? '<div class="cos-note">' + esc(note) + '</div>' : '';

    host.innerHTML = head + banner + noteHtml +
      '<div class="cos-body" id="cos-body">' + body + '</div>';

    bind();
  }

  function bind() {
    var r = el('cos-refresh');
    if (r) r.onclick = function () { refresh(false); };
    var more = el('cos-more');
    if (more) more.onclick = function () { refresh(true); };
    var input = el('cos-search');
    if (input) {
      input.oninput = function () {
        S.search = this.value;
        var body = el('cos-body');
        if (body) body.innerHTML = bodyHtml();
        bind();
      };
    }
    Array.prototype.forEach.call(document.querySelectorAll('#screen-cos .cos-tab'), function (b) {
      b.onclick = function () {
        S.prefix = this.getAttribute('data-prefix') || '';
        S.items = []; S.marker = ''; S.truncated = false; S.source = '';
        S.search = '';
        refresh(false);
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
    if (!S.loaded && !S.loading) refresh(false);
  }

  window.CosBrowser = { open: open, refresh: refresh, preview: preview };
})();
