/* ===========================================================
 * 模块: 18-catalog.js  —  品牌 / 车系 / 配置字典 (V10.33.0 需求5)
 * -----------------------------------------------------------
 * 背景(用户原话): 「添加车辆: 车型的品牌车系配置可以增减, 增减后的结果选项
 *   同步云端, 保证改动的地方不会只保留在本地。」
 *
 * 旧实现缺陷:
 *   1) BRANDS 是 00-bootstrap.js 里的硬编码常量, 只能改代码才能加品牌;
 *   2) 车系取「现有车型里出现过的 series」, 新车系打错字就永久留在下拉里;
 *   3) selectItem 的「+新增车系/配置」只写 DOM 文本, 关掉编辑页就丢,
 *      连本地都没落盘, 更不用说云同步。
 *
 * 本模块用「字典 + 墓碑 + 云端文件」统一解决:
 *   - 本地: localStorage tcg_catalog_dict (版本号 + 每项 updatedAt)
 *   - 云端: 飞书 APP数据备份/catalog_dict.json (复用 05-sync 的
 *           uploadJsonToDataFeishu / downloadJsonFromDataFeishu)
 *   - 合并: 同 key 取 updatedAt 较新者; deleted 为墓碑, 较新墓碑优先,
 *           避免「云端旧快照把本地删掉的品牌/车系复活」
 *   - 落盘即调度同步(3s 防抖), 任何一次增删改都会尝试上云; 失败保留
 *     pendingDirty 标记, 下次同步/启动时重试, 不再「只保留在本地」。
 *
 * 不变量: 不修改 BRANDS / VEHICLES 定义, 只在其之上提供合并视图。
 * =========================================================== */
(function (global) {
  'use strict';

  var DICT_KEY = 'tcg_catalog_dict';
  var CLOUD_FILE = 'catalog_dict.json';
  var SYNC_DEBOUNCE_MS = 3000;
  var BUILTIN_CONFIGS = ['低配', '中配', '高配', '标准', 'PRO', 'PLUS', 'MAX', 'EV', 'DM-i', 'PHEV'];

  var _syncTimer = null;
  var _syncing = false;
  var _lastError = '';

  function _now() { return new Date().toISOString(); }
  function _trim(v) { return String(v == null ? '' : v).replace(/^\s+|\s+$/g, ''); }
  function _key(type, name, parent) {
    return type === 'brand' ? 'brand:' + name : type + ':' + (parent || '') + ':' + name;
  }

  function _blank() {
    return { version: 1, updatedAt: _now(), rows: {}, pendingDirty: false };
  }

  function load() {
    try {
      var raw = global.localStorage ? localStorage.getItem(DICT_KEY) : null;
      if (!raw) return _blank();
      var o = JSON.parse(raw);
      if (!o || typeof o !== 'object' || !o.rows || typeof o.rows !== 'object') return _blank();
      o.version = Number(o.version) || 1;
      return o;
    } catch (e) {
      console.warn('[Catalog] 字典读取失败, 使用空字典', e && e.message);
      return _blank();
    }
  }

  function save(dict, opts) {
    opts = opts || {};
    dict.updatedAt = _now();
    dict.version = (Number(dict.version) || 1) + 1;
    if (opts.dirty !== false) dict.pendingDirty = true;
    try {
      localStorage.setItem(DICT_KEY, JSON.stringify(dict));
    } catch (e) {
      console.warn('[Catalog] 字典写入失败', e && e.message);
      throw new Error('本地存储写入失败, 请清理空间后重试');
    }
    if (opts.sync !== false) _scheduleSync();
    return dict;
  }

  function _row(dict, type, name, parent) {
    return dict.rows[_key(type, name, parent)] || null;
  }

  function _upsert(dict, type, name, parent, extra) {
    var k = _key(type, name, parent);
    var prev = dict.rows[k] || {};
    dict.rows[k] = Object.assign({}, prev, {
      type: type,
      name: name,
      parent: parent || '',
      updatedAt: _now(),
      deleted: false
    }, extra || {});
    return dict.rows[k];
  }

  /* ---------------- 内置种子 ---------------- */

  function _builtinBrands() {
    var list = [];
    try {
      if (typeof BRANDS !== 'undefined' && Array.isArray(BRANDS)) {
        BRANDS.forEach(function (b) {
          if (b && b.name) list.push({ name: b.name, en: b.en || '', id: b.id || '' });
        });
      }
    } catch (e) { /* BRANDS 未定义时忽略 */ }
    return list;
  }

  function _builtinSeries() {
    var map = {};
    try {
      if (typeof VEHICLES !== 'undefined' && Array.isArray(VEHICLES)) {
        VEHICLES.forEach(function (v) {
          if (!v || !v.series) return;
          var brand = v.brand || '';
          if (!map[brand]) map[brand] = {};
          map[brand][v.series] = true;
        });
      }
    } catch (e) { /* 忽略 */ }
    return map;
  }

  /* ---------------- 查询(合并视图) ---------------- */

  function list(type, parent) {
    var dict = load();
    var out = [];
    var seen = {};

    function push(name, meta) {
      name = _trim(name);
      if (!name || seen[name]) return;
      var row = _row(dict, type, name, parent);
      if (row && row.deleted) return;      // 本地墓碑: 已删除
      seen[name] = true;
      out.push({ name: name, builtin: !!(meta && meta.builtin), row: row || null });
    }

    if (type === 'brand') {
      _builtinBrands().forEach(function (b) { push(b.name, { builtin: true }); });
    } else if (type === 'series') {
      var builtin = _builtinSeries();
      Object.keys(builtin).forEach(function (brand) {
        if (parent && brand !== parent) return;
        Object.keys(builtin[brand]).forEach(function (s) { push(s, { builtin: true }); });
      });
    } else if (type === 'config') {
      BUILTIN_CONFIGS.forEach(function (c) { push(c, { builtin: true }); });
    }

    Object.keys(dict.rows).forEach(function (k) {
      var r = dict.rows[k];
      if (!r || r.type !== type) return;
      if ((r.parent || '') !== (parent || '')) return;
      if (r.deleted) return;
      push(r.name, { builtin: false });
    });

    return out.map(function (x) { return x.name; });
  }

  function brandNote(name) {
    try {
      if (typeof BRANDS === 'undefined' || !Array.isArray(BRANDS)) return '';
      var b = BRANDS.filter(function (x) { return x && x.name === name; })[0];
      return b && b.note ? b.note : '';
    } catch (e) { return ''; }
  }

  function brandId(name) {
    try {
      if (typeof BRANDS !== 'undefined' && Array.isArray(BRANDS)) {
        var b = BRANDS.filter(function (x) { return x && x.name === name; })[0];
        if (b && b.id) return b.id;
      }
    } catch (e) { /* ignore */ }
    return 'custom';
  }

  /* ---------------- 增删改 ---------------- */

  function add(type, name, parent) {
    name = _trim(name);
    if (!name) throw new Error('名称不能为空');
    if (name.charAt(0) === '+' || name.indexOf('...') >= 0) throw new Error('名称不能以 + 开头或包含 ...');
    if (name.length > 40) throw new Error('名称过长(最多 40 字)');
    var dict = load();
    var existing = list(type, parent).filter(function (n) { return n === name; })[0];
    if (existing) throw new Error('「' + name + '」已存在');
    _upsert(dict, type, name, parent, { builtin: false });
    save(dict);
    return name;
  }

  function rename(type, oldName, newName, parent) {
    newName = _trim(newName);
    if (!newName) throw new Error('名称不能为空');
    var dict = load();
    var oldKey = _key(type, oldName, parent);
    var prev = dict.rows[oldKey] || { type: type, name: oldName, parent: parent || '', builtin: false };
    /* 内置项改名 = 停用内置名 + 新增自定义名(不破坏既有车型数据) */
    if (!dict.rows[oldKey]) {
      dict.rows[oldKey] = { type: type, name: oldName, parent: parent || '', builtin: true, deleted: true, updatedAt: _now() };
    } else {
      prev.deleted = true;
      prev.updatedAt = _now();
      dict.rows[oldKey] = prev;
    }
    _upsert(dict, type, newName, parent, { builtin: false, renamedFrom: oldName });
    save(dict);
    return newName;
  }

  function remove(type, name, parent) {
    var dict = load();
    var k = _key(type, name, parent);
    var prev = dict.rows[k] || { type: type, name: name, parent: parent || '', builtin: true };
    prev.deleted = true;
    prev.updatedAt = _now();
    dict.rows[k] = prev;
    /* 级联: 删品牌 → 该品牌下车系一并墓碑; 删车系 → 其配置一并墓碑 */
    if (type === 'brand') {
      Object.keys(dict.rows).forEach(function (rk) {
        var r = dict.rows[rk];
        if (r && r.type === 'series' && r.parent === name) { r.deleted = true; r.updatedAt = _now(); }
      });
    } else if (type === 'series') {
      Object.keys(dict.rows).forEach(function (rk) {
        var r = dict.rows[rk];
        if (r && r.type === 'config' && r.parent === name) { r.deleted = true; r.updatedAt = _now(); }
      });
    }
    save(dict);
    return true;
  }

  function restoreBuiltins() {
    var dict = load();
    Object.keys(dict.rows).forEach(function (k) {
      var r = dict.rows[k];
      if (r && r.builtin) dict.rows[k].deleted = false;
      dict.rows[k].updatedAt = _now();
    });
    save(dict);
  }

  /* ---------------- 云端合并 ---------------- */

  function _mergeInto(local, remote) {
    if (!remote || !remote.rows || typeof remote.rows !== 'object') return { changed: false, added: 0 };
    var changed = false, added = 0;
    Object.keys(remote.rows).forEach(function (k) {
      var r = remote.rows[k];
      if (!r || !r.type || !r.name) return;
      var l = local.rows[k];
      if (!l) { local.rows[k] = r; changed = true; added++; return; }
      var lt = Date.parse(l.updatedAt || 0) || 0;
      var rt = Date.parse(r.updatedAt || 0) || 0;
      if (rt > lt) { local.rows[k] = r; changed = true; added++; }
    });
    return { changed: changed, added: added };
  }

  function _feishuCfg() {
    try {
      if (typeof getFeishuCfg === 'function') return getFeishuCfg();
    } catch (e) { /* ignore */ }
    try {
      var raw = localStorage.getItem('feishu_config');
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function syncUp(opts) {
    opts = opts || {};
    if (_syncing) return Promise.resolve({ ok: false, skipped: 'busy' });
    var cfg = _feishuCfg();
    if (!cfg || !cfg.appId) return Promise.resolve({ ok: false, skipped: 'no_feishu' });
    _syncing = true;
    return Promise.resolve()
      .then(function () { return getFeishuToken(cfg, 1); })
      .then(function (token) {
        var dict = load();
        var json = JSON.stringify({ version: dict.version, updatedAt: dict.updatedAt, rows: dict.rows });
        return uploadJsonToDataFeishu(token, CLOUD_FILE, json);
      })
      .then(function () {
        var dict = load();
        dict.pendingDirty = false;
        save(dict, { dirty: false, sync: false });
        _lastError = '';
        return { ok: true };
      })
      .catch(function (e) {
        _lastError = (e && e.message) || String(e);
        console.warn('[Catalog] 云端同步失败(保留待同步标记)', _lastError);
        return { ok: false, error: _lastError };
      })
      .then(function (r) { _syncing = false; return r; });
  }

  function syncDown(opts) {
    opts = opts || {};
    var cfg = _feishuCfg();
    if (!cfg || !cfg.appId) return Promise.resolve({ ok: false, skipped: 'no_feishu' });
    return Promise.resolve()
      .then(function () { return getFeishuToken(cfg, 1); })
      .then(function (token) { return downloadJsonFromDataFeishu(token, CLOUD_FILE); })
      .then(function (remote) {
        if (!remote) return { ok: true, added: 0, empty: true };
        var local = load();
        var r = _mergeInto(local, remote);
        if (r.changed) save(local, { dirty: true, sync: false });
        return { ok: true, added: r.added, changed: r.changed };
      })
      .catch(function (e) {
        _lastError = (e && e.message) || String(e);
        return { ok: false, error: _lastError };
      });
  }

  function _scheduleSync() {
    if (_syncTimer) { clearTimeout(_syncTimer); _syncTimer = null; }
    _syncTimer = setTimeout(function () {
      _syncTimer = null;
      syncUp().then(function (r) {
        if (r && r.ok) {
          try { if (typeof showToast === 'function') showToast('品牌/车系/配置已同步到云端'); } catch (e) {}
        } else if (r && r.error) {
          try { if (typeof showToast === 'function') showToast('配置已存本机，云端稍后重试'); } catch (e) {}
        }
      });
    }, SYNC_DEBOUNCE_MS);
  }

  function status() {
    var d = load();
    return { pendingDirty: !!d.pendingDirty, version: d.version, updatedAt: d.updatedAt, lastError: _lastError, rowCount: Object.keys(d.rows).length };
  }

  /* ---------------- 管理界面 ---------------- */

  var _sheetType = 'brand';
  var _sheetParent = '';

  function openManager(type, parent) {
    _sheetType = type || 'brand';
    _sheetParent = parent || '';
    var title = _sheetType === 'brand' ? '品牌管理' : (_sheetType === 'series' ? '车系管理' : '配置管理');
    var names = list(_sheetType, _sheetParent);
    var rows = names.map(function (n) {
      return '<div class="cat-row">'
        + '<span class="cat-name">' + _esc(n) + '</span>'
        + '<span class="cat-ops">'
        + '<button class="cat-op" data-act="rename" data-name="' + _escAttr(n) + '">改名</button>'
        + '<button class="cat-op cat-op-danger" data-act="del" data-name="' + _escAttr(n) + '">删除</button>'
        + '</span></div>';
    }).join('');
    if (!rows) rows = '<div class="cat-empty">暂无条目，点下方「新增」添加</div>';

    var html = ''
      + '<div class="sticky top-0 bg-white px-5 py-3 border-b border-gray-100 flex items-center justify-between rounded-t-2xl">'
      +   '<h3 class="font-bold text-gray-900">' + title + (_sheetParent ? ' · ' + _esc(_sheetParent) : '') + '</h3>'
      +   '<button onclick="closeModal(\'modal-catalog\')" class="text-gray-400 text-xl">&times;</button>'
      + '</div>'
      + '<div class="cat-list">' + rows + '</div>'
      + '<div class="cat-foot">'
      +   '<button class="cat-add" id="cat-add-btn">新增' + (_sheetType === 'brand' ? '品牌' : _sheetType === 'series' ? '车系' : '配置') + '</button>'
      +   '<button class="cat-reset" id="cat-reset-btn">恢复内置</button>'
      + '</div>'
      + '<div class="cat-hint" id="cat-hint">改动会存本机并同步云端，组员端下次同步自动合并</div>';

    var el = document.getElementById('modal-catalog');
    if (!el) {
      el = document.createElement('div');
      el.id = 'modal-catalog';
      el.className = 'modal-overlay';
      el.innerHTML = '<div class="modal-sheet" style="max-height:80vh;overflow:auto;background:#fff;border-radius:20px 20px 0 0;"><div id="catalog-content"></div></div>';
      document.body.appendChild(el);
    }
    document.getElementById('catalog-content').innerHTML = html;
    openModal('modal-catalog');

    document.getElementById('cat-add-btn').onclick = function () {
      var v = prompt('请输入新的' + (_sheetType === 'brand' ? '品牌' : _sheetType === 'series' ? '车系' : '配置') + '名称：');
      if (v == null) return;
      try { add(_sheetType, v, _sheetParent); showToast('已新增'); openManager(_sheetType, _sheetParent); }
      catch (e) { showToast(e.message || '新增失败'); }
    };
    document.getElementById('cat-reset-btn').onclick = function () {
      restoreBuiltins(); showToast('已恢复内置项'); openManager(_sheetType, _sheetParent);
    };
    Array.prototype.forEach.call(el.querySelectorAll('.cat-op'), function (btn) {
      btn.onclick = function () {
        var name = btn.getAttribute('data-name');
        var act = btn.getAttribute('data-act');
        if (act === 'del') {
          if (!confirm('删除「' + name + '」？删除后会同步到云端，组员端下拉将不再出现该项（已保存的车型数据不受影响）。')) return;
          try { remove(_sheetType, name, _sheetParent); showToast('已删除'); openManager(_sheetType, _sheetParent); }
          catch (e) { showToast(e.message || '删除失败'); }
          return;
        }
        var nv = prompt('把「' + name + '」改为：', name);
        if (nv == null || _trim(nv) === name) return;
        try { rename(_sheetType, name, nv, _sheetParent); showToast('已改名'); openManager(_sheetType, _sheetParent); }
        catch (e) { showToast(e.message || '改名失败'); }
      };
    });
  }

  function _esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function _escAttr(s) { return _esc(s); }

  var api = {
    DICT_KEY: DICT_KEY,
    CLOUD_FILE: CLOUD_FILE,
    list: list,
    add: add,
    rename: rename,
    remove: remove,
    restoreBuiltins: restoreBuiltins,
    brandNote: brandNote,
    brandId: brandId,
    syncUp: syncUp,
    syncDown: syncDown,
    status: status,
    openManager: openManager,
    _load: load,
    _mergeInto: _mergeInto
  };

  global.Catalog = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : this);
