/* ===========================================================
 * 模块: 18-trash.js  (V10.35.13)
 * 功能: 车型信息回收站 + 资源库「回收站」里的车型区
 * 依赖: 00-bootstrap(APP_VERSION/showToast/esc) / 01-state(State,VEHICLES,markLocalDirty)
 *       / 13-media-library(MediaLibrary.registryRestore / dropTrash)
 * 设计:
 *   - 媒体回收站(13-media-library.js)只处理文件引用; 本模块补上「车型信息」本身。
 *   - 删除车型 = 车型快照写入 tcg_vehicle_trash + 原删除流程照旧(解除媒体引用、
 *     从 VEHICLES 移除、写 del 脏标记)。快照带完整字段与当时的媒体引用路径,
 *     恢复时按原 id 回插, 不重新分配 id, 否则云端/媒体归属会错挂。
 *   - 恢复 = 回插车型 + 摘掉这些媒体的回收站墓碑 + 把本机意图改成 add(避免云端
 *     旧快照或 del 标记把车又删掉) + 调度上云。
 *   - 彻底删除 = 只删本地回收站记录, 保留 del 墓碑直到上云成功; 云端文件不动,
 *     与媒体回收站的「彻底删除」语义分开, 不在这里偷偷删 COS/GitHub 文件。
 * =========================================================== */
const VEHICLE_TRASH_KEY = 'tcg_vehicle_trash';
const VEHICLE_TRASH_LIMIT = 300;   // 防止无限增长拖垮 localStorage(每条含完整车型快照)
let _vTrashCache = null;

function _vTrashStore() {
  if (_vTrashCache) return _vTrashCache;
  try {
    const raw = (typeof localStorage !== 'undefined') ? localStorage.getItem(VEHICLE_TRASH_KEY) : null;
    const arr = raw ? JSON.parse(raw) : [];
    _vTrashCache = Array.isArray(arr) ? arr.filter(function (x) { return x && x.vehicle && x.id !== undefined && x.id !== null; }) : [];
  } catch (e) {
    _vTrashCache = [];
  }
  return _vTrashCache;
}

function _vTrashSave() {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(VEHICLE_TRASH_KEY, JSON.stringify(_vTrashStore().slice(0, VEHICLE_TRASH_LIMIT)));
    }
  } catch (e) {
    /* 配额满/隐私模式: 降级为内存态, 不阻断删除主流程 */
    console.warn('[回收站] 车型回收站写入失败(将只在本次运行内可见):', e && e.message);
  }
}

function _vTrashDeepCopy(obj) {
  try { return JSON.parse(JSON.stringify(obj)); } catch (e) { return null; }
}

/** 当前可恢复的车型回收站记录(不含已彻底删除的) */
function vehicleTrashAll() {
  return _vTrashStore().filter(function (t) { return t && !t.purged; });
}

function vehicleTrashCount() {
  return vehicleTrashAll().length;
}

function vehicleTrashGet(id) {
  const key = String(id);
  return _vTrashStore().find(function (t) { return String(t.id) === key; }) || null;
}

/**
 * 删除车型前调用: 把车型完整快照写入回收站。
 * 同一 id 重复删除时覆盖旧记录(用最新快照), 不产生两条。
 * @param {object} v 车型对象
 * @param {object} [opts] {reason, by}
 * @returns {object|null} 写入的记录
 */
function pushVehicleTrash(v, opts) {
  if (!v || v.id === undefined || v.id === null) return null;
  const snap = _vTrashDeepCopy(v);
  if (!snap) return null;
  const o = opts || {};
  const rec = {
    id: String(v.id),
    at: Date.now(),
    by: o.by || ((typeof state !== 'undefined' && state && state.currentUser && state.currentUser.name) || ''),
    reason: o.reason || 'vehicle_delete',
    vehicle: snap,
    media: {
      photos: Array.isArray(v.photoPaths) ? v.photoPaths.slice() : [],
      videos: Array.isArray(v.videoPaths) ? v.videoPaths.slice() : []
    }
  };
  const store = _vTrashStore().filter(function (x) { return String(x.id) !== String(v.id); });
  store.unshift(rec);
  _vTrashCache = store.slice(0, VEHICLE_TRASH_LIMIT);
  _vTrashSave();
  return rec;
}

function dropVehicleTrash(id) {
  const key = String(id);
  _vTrashCache = _vTrashStore().filter(function (t) { return String(t.id) !== key; });
  _vTrashSave();
}

/**
 * 恢复被删除的车型:
 * 按原 id 回插(不重新发号), 摘掉其媒体在回收站里的墓碑, 清掉 del 意图并标 add,
 * 让云端同步把车真正加回去, 而不是下一次拉取又被删。
 * @returns {{ok:boolean, reason?:string, vehicle?:object}}
 */
function restoreVehicleFromTrash(id) {
  const rec = vehicleTrashGet(id);
  if (!rec) return { ok: false, reason: '回收站里没有这条车型记录' };
  if (typeof VEHICLES !== 'undefined' && VEHICLES.some(function (v) { return String(v.id) === String(rec.id); })) {
    dropVehicleTrash(rec.id);
    return { ok: false, reason: '同 ID 车型已存在，已移除重复的回收站记录' };
  }
  const v = _vTrashDeepCopy(rec.vehicle);
  if (!v) return { ok: false, reason: '车型快照损坏，无法恢复' };
  // 保持原有 id/字段; pushVehicle 不重新发号, 与云端 id 保持一致
  if (typeof State === 'undefined' || typeof State.pushVehicle !== 'function') {
    return { ok: false, reason: 'State 未就绪，请重启应用后重试' };
  }
  State.pushVehicle(v);

  // 媒体: 删除时被级联移入回收站的, 恢复车型时一并从「媒体回收站」退回资源库。
  // V10.35.15 修复: 旧实现只调 registryRestore(只清登记表墓碑), 媒体回收站记录
  // (tcg_media_trash) 仍在, isTrashed() 依旧为真 -> 车型恢复了但照片/视频在资源库
  // 里仍显示为已删除, 车型详情也看不到, 与原版本表现不一致。
  // 现在: 在媒体回收站里的走 restoreFromTrash(摘墓碑 + 移出回收站 + 调度同步),
  // 只在登记表里有墓碑的(共享媒体等)退回 registryRestore。
  try {
    const paths = []
      .concat(Array.isArray(rec.media && rec.media.photos) ? rec.media.photos : [])
      .concat(Array.isArray(rec.media && rec.media.videos) ? rec.media.videos : []);
    paths.forEach(function (p) {
      try {
        if (typeof MediaLibrary === 'undefined' || !MediaLibrary) return;
        if (typeof MediaLibrary.isTrashed === 'function' && MediaLibrary.isTrashed(p) &&
          typeof MediaLibrary.restoreFromTrash === 'function') {
          MediaLibrary.restoreFromTrash(p);
        } else if (typeof MediaLibrary.registryRestore === 'function') {
          MediaLibrary.registryRestore(p);
        }
      } catch (e) { console.warn('[回收站] 恢复媒体失败:', p, e && e.message); }
    });
  } catch (e) { console.warn('[回收站] 恢复媒体墓碑失败:', e && e.message); }

  // 清 del 意图 → 标 add: 云端同步会把车当作待新增上传, 而不是继续按删除处理
  try {
    if (typeof clearLocalDirty === 'function') clearLocalDirty([rec.id]);
    if (typeof markLocalDirty === 'function') markLocalDirty(rec.id, 'add');
  } catch (e) {}

  dropVehicleTrash(rec.id);
  try {
    if (typeof persistVehicles === 'function') persistVehicles();
    if (typeof State !== 'undefined' && State && typeof State.flushPersist === 'function') State.flushPersist();
  } catch (e) {}
  try {
    if (typeof scheduleAutoSyncAfterSave === 'function') scheduleAutoSyncAfterSave();
  } catch (e) {}
  try {
    if (typeof renderBrandTags === 'function') renderBrandTags();
    if (typeof renderVehicleList === 'function') renderVehicleList();
    if (typeof refreshVehicleCount === 'function') refreshVehicleCount();
    if (window.MediaLibrary && typeof MediaLibrary.render === 'function') MediaLibrary.render();
    else if (window.MediaLibrary && typeof MediaLibrary.refresh === 'function') MediaLibrary.refresh();
  } catch (e) {}
  if (typeof showToast === 'function') showToast('已恢复车型「' + (v.display || v.id) + '」', { type: 'success' });
  return { ok: true, vehicle: v };
}

/**
 * 彻底删除回收站里的车型记录:
 * 只删本地快照 + 保留 del 墓碑(确保云端也不会复活), 不删除任何媒体文件。
 */
function purgeVehicleFromTrash(id) {
  const rec = vehicleTrashGet(id);
  if (!rec) { if (typeof showToast === 'function') showToast('记录已不存在'); return false; }
  const name = (rec.vehicle && (rec.vehicle.display || rec.vehicle.id)) || rec.id;
  const doPurge = function () {
    if (typeof VEHICLES === 'undefined' || !VEHICLES.some(function (v) { return String(v.id) === String(rec.id); })) {
      try { if (typeof markLocalDirty === 'function') markLocalDirty(rec.id, 'del'); } catch (e) {}
    }
    dropVehicleTrash(rec.id);
    try {
      if (typeof scheduleAutoSyncAfterSave === 'function') scheduleAutoSyncAfterSave();
      if (window.MediaLibrary && typeof MediaLibrary.render === 'function') MediaLibrary.render();
    } catch (e) {}
    if (typeof showToast === 'function') showToast('已彻底删除「' + name + '」的回收站记录（媒体文件未删除）');
  };
  if (typeof showConfirm === 'function') {
    showConfirm('彻底删除', '只删除回收站记录「' + name + '」，其照片/视频文件不会被删除。确定继续？', doPurge);
  } else {
    doPurge();
  }
  return true;
}

/** 资源库回收站页的车型区块(由 13-media-library.js 的 trashHtml 调用) */
function vehicleTrashHtml() {
  const list = vehicleTrashAll();
  const rows = list.map(function (t) {
    const v = t.vehicle || {};
    const when = new Date(t.at || Date.now()).toLocaleString();
    const mediaN = (Array.isArray(t.media && t.media.photos) ? t.media.photos.length : 0) +
      (Array.isArray(t.media && t.media.videos) ? t.media.videos.length : 0);
    return '<div class="bg-white rounded-xl p-3 flex items-start gap-2">' +
      '<div class="w-11 h-11 rounded-lg bg-gray-100 flex items-center justify-center shrink-0 text-[10px] text-gray-500">车型</div>' +
      '<div class="flex-1 min-w-0">' +
        '<div class="text-[13px] font-medium text-gray-800 truncate">' + esc(v.display || t.id) + '</div>' +
        '<div class="text-[11px] text-gray-400 mt-0.5 truncate">' + esc([v.brand, v.series, v.config].filter(Boolean).join(' · ')) + '</div>' +
        '<div class="text-[11px] text-gray-400 mt-0.5">删除时间 ' + esc(when) + ' · 关联媒体 ' + mediaN + ' 项</div>' +
      '</div>' +
      '<button onclick="restoreVehicleFromTrash(\'' + esc(t.id) + '\')" class="px-2 py-1 text-xs text-blue-600 shrink-0">恢复</button>' +
      '<button onclick="purgeVehicleFromTrash(\'' + esc(t.id) + '\')" class="px-2 py-1 text-xs text-red-500 shrink-0">彻底删除</button>' +
    '</div>';
  }).join('');
  return '<div class="px-4 mt-3">' +
    '<div class="flex items-center justify-between">' +
      '<div class="text-xs font-medium text-gray-600">车型信息 · ' + list.length + ' 项</div>' +
    '</div>' +
    '<div class="rounded-xl bg-blue-50 text-blue-800 text-[11px] leading-relaxed px-3 py-2 mt-2">' +
      '车型删除后可在这里恢复：恢复会按原 ID 回插车型并还原媒体引用，然后自动排队上云；' +
      '彻底删除只删本地回收站记录，不删除任何照片/视频文件。' +
    '</div>' +
    '<div class="mt-2 space-y-2">' +
      (list.length ? rows : '<div class="text-center text-sm text-gray-400 py-6">车型回收站是空的</div>') +
    '</div></div>';
}

window.VehicleTrash = {
  key: VEHICLE_TRASH_KEY,
  all: vehicleTrashAll,
  count: vehicleTrashCount,
  get: vehicleTrashGet,
  push: pushVehicleTrash,
  drop: dropVehicleTrash,
  restore: restoreVehicleFromTrash,
  purge: purgeVehicleFromTrash,
  html: vehicleTrashHtml
};
