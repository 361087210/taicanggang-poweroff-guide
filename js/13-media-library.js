/* ===========================================================
 * 模块: 13-media-library.js — 资源库(车型照片/视频台账 + 云端管理) V10.26.0
 * ===========================================================
 * 解决什么: 照片/视频散在 vehicle_images/<车型目录>/、_共享/、_未归类/ 与
 *   GitHub Release 四处, 组长只能靠"翻车型详情"或跑脚本才知道缺什么。
 *   本模块把 media_library.json(由 scripts/gen_media_library.js 生成)渲染成
 *   一页可搜索/可筛选/可预览/可导出缺失清单的台账, 且**离线可用**(索引随仓库发布)。
 *
 * 数据契约(media_library.json, 仓库根/与 Pages 同路径):
 *   { stats:{...}, assets:[{path,kind,kindLabel,status,sizeText,vehicleText,missingFor?}],
 *     orphans:[{path,status:'orphan',...}] }
 *   status: ok 正常 / shared 共享 / unfiled 未归类引用 / remote 云端视频 / missing 缺失 / orphan 孤儿
 *
 * 依赖: 台账只读 fetch 本地 JSON; 云端实测/上传/删除按需调用 FeishuAPI / feishuListFiles /
 *   httpUploadFileSmart(缺失时优雅降级, 离线仍可只读浏览台账)。
 * 页面: #screen-media-library (demo.html 内为空容器, 由本模块渲染)
 * =========================================================== */
(function(){
'use strict';

const INDEX_URL = 'media_library.json';
const PAGE_SIZE = 50;            // 每页条数(分页渲染, 控制 DOM 规模; 旧版是一次性 400 条)
const STATUS_META = {
  /* V10.35.26 需求4: 每个异常标签配一句人话解释(hint), 行内以 title 展示。
   * 旧版只有「待入库」有 title, 而现场最常见的「缺失」(真机 329 项里 70 项)没有任何解释,
   * 组长只能看到红色「缺失」两个字, 不知道是文件丢了还是登记对不上。 */
  missing: { label: '缺失', cls: 'bg-red-50 text-red-600', hint: '云端台账里查不到这条登记记录, 不等于文件丢了: 先点「更多 → 核对云端」再判断' },
  shared:  { label: '共享', cls: 'bg-amber-50 text-amber-700', hint: '同一份文件被多台车共用, 删除前先确认其它车型是否还要用' },
  unfiled: { label: '未归类', cls: 'bg-violet-50 text-violet-700', hint: '文件在桶里但没有归属车型: 可改归属把它挂到一台车上' },
  remote:  { label: '云端', cls: 'bg-blue-50 text-blue-600', hint: '只在云端存在, 本机索引里没有: 点这一行可直接预览云端原件' },
  ok:      { label: '正常', cls: 'bg-green-50 text-green-700', hint: '云端有原件, 本机引用正常' },
  'new':   { label: '新增', cls: 'bg-sky-50 text-sky-700', hint: '只在这台手机, 还没上传到云端' },
  orphan:  { label: '孤儿', cls: 'bg-gray-100 text-gray-600', hint: '文件所在目录没有对应车型, 可能车型已删除或改名' },
  /* V10.26.5: 车型 ↔ 资源 对不上的三类（统一进"断链"筛选） */
  unowned: { label: '无主目录', cls: 'bg-orange-50 text-orange-700', hint: '资源目录找不到对应车型(车型可能被删或改名)' },
  renamed: { label: '改名失配', cls: 'bg-rose-50 text-rose-700', hint: '文件改过名, 车型引用还指向旧名字: 用「更多 → 核对云端」统一' },
  nomedia: { label: '无素材', cls: 'bg-slate-100 text-slate-600', hint: '该车型在资源库里没有任何素材' }
};
/* V10.32.2: hot=true 的几项常驻筛选条, 其余收进「更多筛选」, 避免 10 个 chip 横向挤成一排 */
const FILTERS = [
  { id: 'all',     label: '全部',   hot: true },
  { id: 'photo',   label: '照片',   hot: true },
  { id: 'video',   label: '视频',   hot: true },
  { id: 'missing', label: '缺失',   hot: true },
  /* V10.26.5: 车型信息与资源对不上（删车/改名/新增无素材） */
  { id: 'broken',  label: '断链',   hot: true },
  { id: 'shared',  label: '共享' },
  { id: 'new',     label: '新增' },
  { id: 'remote',  label: '云端视频' },
  { id: 'orphan',  label: '未归类/孤儿' },
  { id: 'lowres',  label: '低清' }
];

let _moreFilters = false;  // V10.32.2: 「更多筛选」是否展开
let _data = null;         // 最近一次加载的索引
let _loading = false;
let _error = '';
let _filter = 'all';
let _query = '';
let _page = 0;            // 当前页(0 基), 筛选/搜索时归零
let _current = null;      // 预览中的资产
let _focusPath = '';      // 详情页 → 资源库: 待定位高亮的资产路径
let _vehicleFocus = null; // 资源库「只看这台车」 {id, display}
let _indexPromise = null; // 索引加载中的 Promise(台账页与详情页装饰共用, 避免重复拉取)

/* ---------------- 纯函数(供测试直接引用) ---------------- */

function humanSize(n){
  if(!Number.isFinite(n) || n <= 0) return '';
  const u = ['B','KB','MB','GB'];
  let i = 0, v = n;
  while(v >= 1024 && i < u.length - 1){ v /= 1024; i++; }
  return (i === 0 ? Math.round(v) : v.toFixed(1)) + u[i];
}

/**
 * 资产筛选(纯函数)。
 * @param {Array} assets
 * @param {string} filter  all|missing|shared|remote|orphan|photo|video
 * @param {string} query   关键字(匹配车型显示名 / 文件名 / 路径)
 * @returns {Array}
 */
function filterAssets(assets, filter, query){
  const list = Array.isArray(assets) ? assets : [];
  const q = String(query || '').trim().toLowerCase();
  return list.filter(function(a){
    if(!a) return false;
    if(filter === 'photo' && a.kind !== 'photo') return false;
    if(filter === 'video' && a.kind !== 'video') return false;
    if(filter === 'missing' && a.status !== 'missing') return false;
    if(filter === 'shared' && a.status !== 'shared') return false;
    if(filter === 'new' && a.status !== 'new') return false;
    if(filter === 'remote' && a.status !== 'remote') return false;
    if(filter === 'orphan' && a.status !== 'orphan') return false;
    if(filter === 'lowres' && !a.lowRes) return false;   // V10.26.6: 分辨率不达标(照片宽<900)
    if(!q) return true;
    const hay = [a.vehicleText, a.path, a.aliasText, a.kindLabel].join(' ').toLowerCase();
    return hay.indexOf(q) >= 0;
  });
}

/** 统计(纯函数): 由 assets+orphans 现算, 不信任文件里的 stats(防索引与展示不一致) */
function statsOf(assets, orphans){
  const list = (Array.isArray(assets) ? assets : []).concat(Array.isArray(orphans) ? orphans : []);
  const by = {};
  list.forEach(function(a){ by[a.status] = (by[a.status] || 0) + 1; });
  return {
    total: list.length,
    photos: list.filter(function(a){ return a.kind === 'photo'; }).length,
    videos: list.filter(function(a){ return a.kind === 'video'; }).length,
    ok: by.ok || 0,
    shared: by.shared || 0,
    'new': by['new'] || 0,
    unfiled: by.unfiled || 0,
    remote: by.remote || 0,
    missing: by.missing || 0,
    orphan: by.orphan || 0
  };
}

/**
 * 车型当前引用 → 实时资产(纯函数)。
 * 资源库索引是发版快照: 车型侧新增/换图后索引不会自己重算, 台账就会与车型信息脱节。
 * 这里用当前车型数据现算一份"实时引用", 由 mergeAssets 与静态索引合并,
 * 保证"车型改了 → 资源库立刻能看到", 不必等下次发版重建索引。
 * @param {Array} vehicles 车型数组(读 photoPaths/videoPaths)
 * @returns {Array} [{path,kind,kindLabel,status:'new',vehicles,vehicleText}]
 */
function liveAssetsOf(vehicles){
  const list = Array.isArray(vehicles) ? vehicles : [];
  const byId = {};
  const out = [];
  list.forEach(function(v){
    if(!v) return;
    ['photoPaths', 'videoPaths'].forEach(function(k){
      const isVideo = k === 'videoPaths';
      (v[k] || []).forEach(function(p){
        /* V10.35.21 需求4: 历史车型引用可能是裸哈希名 tcgv_x.mp4(不在可删除白名单里),
         * 它也是同一段云端视频的合法形态, 展示层必须收进来再按身份归并,
         * 否则这台车会"少一条视频", 或者与索引里的那条并列成两行。 */
        if(typeof p !== 'string' || !_libAssetPath(p)) return;
        /* 基线托管视频的引用一定在 videoPaths 里; 这里按路径再判一次,
         * 防上游把视频误塞进 photoPaths 时资源库把它算成照片。 */
        const _isVid = isVideo || /^media-library\/baseline\//.test(p);
        /* V10.35.20 需求4: 按"资产身份"归并同一视频的不同 path 形态,
         * 不再按完整 path 生成多行(否则一辆车看到 2 个视频)。 */
        const id = _assetIdentity(p);
        if(!byId[id]){
          byId[id] = {
            path: p,
            kind: _isVid ? 'video' : 'photo',
            kindLabel: _isVid ? '视频' : '照片',
            status: 'new',
            vehicles: [],
            vehicleText: ''
          };
          out.push(byId[id]);
        } else {
          _foldAlias(byId[id], p);
        }
        if(!byId[id].vehicles.some(function(x){ return x.id === v.id; })){
          byId[id].vehicles.push({ id: v.id, display: v.display });
        }
      });
    });
  });
  out.forEach(function(a){
    a.vehicleText = a.vehicles.map(function(x){ return x.display; }).join('、');
  });
  return out;
}

/**
 * 静态索引 + 实时引用合并(纯函数)。
 *   - 静态行优先(带体积/校验状态), 实时只补索引里没有的路径(标"新增")
 *   - 引用型静态行(正常/共享/缺失)若其所有引用车型都已不再引用该路径 → 丢弃,
 *     避免车型侧删图/换目录后, 资源库还挂着幽灵行
 *   - 按 path 去重, 不产生重复行
 * @param {Array} staticList 索引里的 assets/orphans
 * @param {Array} liveList   liveAssetsOf() 的产物
 */
function mergeAssets(staticList, liveList){
  const live = Array.isArray(liveList) ? liveList : [];
  const liveRef = {};
  const liveById = {};
  live.forEach(function(a){
    if(!a || !a.path) return;
    const id = _assetIdentity(a.path);
    liveById[id] = a;
    (a.vehicles || []).forEach(function(v){
      if(v && v.id != null) liveRef[id + '#' + v.id] = true;
    });
  });
  const seen = {};
  const out = [];
  (Array.isArray(staticList) ? staticList : []).forEach(function(a){
    if(!a || !a.path) return;
    /* V10.35.20 需求4: 去重键从完整 path 改为资产身份, 否则索引里的裸资产名
     * 与车型引用的 baseline/车型目录形态会各占一行, 变成"一个云端一个待入库"。 */
    const id = _assetIdentity(a.path);
    if(seen[id]) return;
    const vs = a.vehicles || [];
    const refDriven = a.status === 'ok' || a.status === 'shared' || a.status === 'missing';
    if(refDriven && vs.length){
      const alive = vs.some(function(v){ return v && liveRef[id + '#' + v.id]; });
      if(!alive) return;
    }
    seen[id] = true;
    const lv = liveById[id];
    if(!lv){ out.push(a); return; }
    /* 同一资产两种形态同时存在: 保留静态行的体积/校验状态, 补上实时引用与别名,
     * 行驶证式地保证"一段视频只有一条"。 */
    const merged = Object.assign({}, a);
    _foldAlias(merged, a.path);
    _foldAlias(merged, lv.path);
    const vsAll = vs.slice();
    (lv.vehicles || []).forEach(function(v){
      if(!vsAll.some(function(x){ return String(x.id) === String(v.id); })) vsAll.push(v);
    });
    merged.vehicles = vsAll;
    merged.vehicleText = vsAll.map(function(x){ return x.display; }).join('、');
    out.push(merged);
  });
  live.forEach(function(a){
    if(!a || !a.path) return;
    const id = _assetIdentity(a.path);
    if(seen[id]) return;
    seen[id] = true;
    out.push(a);
  });
  return out;
}

/**
 * 从单个车型解除某条媒体引用(纯函数, 原地修改)。
 * 路径与照片板块/标签(按下标一一对应)必须同步剔除, 否则后续照片会整体前移、
 * 顶替上一张的板块与标签(详情页显示错部位)。
 * @returns {boolean} 是否发生了变更
 */
function unlinkPathOf(v, path){
  if(!v || typeof path !== 'string') return false;
  let changed = false;
  ['photoPaths', 'videoPaths'].forEach(function(k){
    const arr = v[k];
    if(!Array.isArray(arr)) return;
    const isPhoto = k === 'photoPaths';
    const secs = (isPhoto && Array.isArray(v.photoSections)) ? v.photoSections : null;
    const labs = (isPhoto && Array.isArray(v.photoLabels)) ? v.photoLabels : null;
    const next = [], nextSecs = [], nextLabs = [];
    arr.forEach(function(p, i){
      if(p === path) return;
      next.push(p);
      if(secs) nextSecs.push(secs[i] || 'exterior');
      if(labs) nextLabs.push(labs[i] || '');
    });
    if(next.length !== arr.length){
      v[k] = next;
      if(secs) v.photoSections = nextSecs;
      if(labs) v.photoLabels = nextLabs;
      changed = true;
    }
  });
  return changed;
}

/**
 * 媒体引用变更后的车型补丁(纯函数): 路径、数量与照片元数据必须同时更新。
 * 资源库与车型详情是同一份数据的两种视图:
 *   - 只改 photoPaths 会让 export/其他端读到过期的 photos/videos 计数;
 *   - 不同步 photoSections/photoLabels 会让详情页照片板块与标签整体错位
 *     (数组按下标一一对应), 例如资源库删掉第 1 张后, 第 2 张会顶着第 1 张的标签。
 * 因此这里按 photoPaths 长度对齐元数据: 缺失补默认板块, 多余截断。
 */
function mediaPatchOf(v){
  const photos = (v && Array.isArray(v.photoPaths)) ? v.photoPaths.slice() : [];
  const videos = (v && Array.isArray(v.videoPaths)) ? v.videoPaths.slice() : [];
  const secIn = (v && Array.isArray(v.photoSections)) ? v.photoSections : [];
  const labIn = (v && Array.isArray(v.photoLabels)) ? v.photoLabels : [];
  const photoSections = photos.map(function(_, i){ return secIn[i] || 'exterior'; });
  const photoLabels = photos.map(function(_, i){ return labIn[i] || ''; });
  return {
    photoPaths: photos,
    videoPaths: videos,
    photos: photos.length,
    videos: videos.length,
    photoSections: photoSections,
    photoLabels: photoLabels
  };
}

/** 缺失清单文本(纯函数): 供"复制清单"发给补拍的人 */
function missingListText(assets){
  const rows = (Array.isArray(assets) ? assets : []).filter(function(a){ return a.status === 'missing'; });
  const lines = ['车型\t类型\t文件'];
  rows.forEach(function(a){
    const who = (a.missingFor && a.missingFor.length ? a.missingFor : a.vehicles || []).map(function(v){ return v.display; }).join('、');
    lines.push((who || '(未知车型)') + '\t' + (a.kindLabel || '') + '\t' + a.path.split('/').pop());
  });
  return lines.join('\n');
}

/* ============================================================
 * 媒体登记表(运行时单一真源, V10.28.2)
 * ------------------------------------------------------------
 * 旧行为: 资源库上传直接 push 进车型 photoPaths/videoPaths, 再全量同步
 *   vehicle_sync_data.json; 删除则 unlinkPathOf 后再全量同步。
 *   两处都是"整份车型数据覆盖"——别的设备只改过别的车型, 也会被覆盖;
 *   某设备旧快照再同步一次, 已删的图会"自己回来"(云端文件已无 → 永久缺失)。
 * 现行为: 资源库只写登记表(新增行 / 删除墓碑), 车型 payload 一概不动;
 *   所有渲染在读取时合并「车型基线 + 登记表」, 台账统计同口径。
 *   登记表按 path 去重、按 at 取最新(LWW), 删除用墓碑表达 —— 因此可以
 *   "下载→并集→上传"地增量同步, 不需要整份覆盖, 也不会把删除复活。
 * 存储: localStorage(tcg_media_registry) + 云端 media_registry.json(可选,
 *   离线/无飞书接口时静默降级, 仅影响跨设备可见性, 不影响本机浏览)。
 * ============================================================ */
const REGISTRY_KEY = 'tcg_media_registry';
const REGISTRY_CLOUD_FILE = 'media_registry.json';
let _regCache = null;
let _regSyncTimer = null;
let _regSyncing = false;   // V10.31.2: 登记表同步防重入
/* V10.31.2 需求1【组员端感知媒体变化】
 * data_update_notice.json 只反映车型 payload 的变化; 组长只在资源库里加/删图时
 * payload 完全没变, 组员端的红点永远不亮, 拉取也就不会想起去拉台账。
 * 这里把"媒体台账最近一次上云时间"落到本地, 由上传侧写进通知文件, 组员端比对。 */
const MEDIA_CLOUD_AT_KEY = 'tcg_media_cloud_at';
function _markMediaCloudAt(){
  try{ if(typeof localStorage !== 'undefined') localStorage.setItem(MEDIA_CLOUD_AT_KEY, String(Date.now())); }catch(e){}
}
function mediaCloudAt(){
  try{ return parseInt(localStorage.getItem(MEDIA_CLOUD_AT_KEY) || '0', 10) || 0; }catch(e){ return 0; }
}

function _regStore(){
  if(_regCache) return _regCache;
  let rows = {};
  try{
    const raw = (typeof localStorage !== 'undefined') ? localStorage.getItem(REGISTRY_KEY) : null;
    const obj = raw ? JSON.parse(raw) : null;
    if(obj && obj.rows && typeof obj.rows === 'object') rows = obj.rows;
  }catch(e){ rows = {}; }
  _regCache = rows;
  return _regCache;
}

/**
 * V10.35.29 需求5【三处互通】: 强制丢弃内存缓存并从 localStorage 重读登记表。
 * 旧版 _regCache 一旦建立就再不复位, 只有 mediaRegistrySync/mediaRegistryPull 会
 * 覆盖它 —— 于是"从备份恢复登记表""回收站恢复后手工修正本地存储""另一台设备推送
 * 后本机直接读 localStorage"这些路径, 页面上的资源库/回收站角标仍展示旧台账,
 * 现场表现就是「回收站清空了却还显示 0 项之外的旧数据」「恢复后要重启 App 才生效」。
 * 这里提供显式复位入口, 由恢复/导入/回收站等破坏性刷新点调用;
 * 返回值是重读后的最新行集, 调用方可直接用于重渲染。
 */
function reloadRegistry(){
  _regCache = null;
  return _regStore();
}

function _regSave(markDirty){
  try{
    if(typeof localStorage === 'undefined') return false;
    localStorage.setItem(REGISTRY_KEY, JSON.stringify({ version: 1, updatedAt: Date.now(), rows: _regStore() }));
    /* V10.31.2: 任何本地写入都置"待上云"脏标记。
     * 旧代码本地改完就只靠 3 秒防抖的那一次上传, 一旦那次失败(弱网/目录满/
     * 权限), 增删改就永久留在本机, 云端台账回滚, 其他设备拉回去还是旧状态——
     * 这正是"媒体增删改没同步到云端""拉取后删除的图又回来"的根因。
     * 现在脏标记持久化, 由资源库打开/自动同步/手动同步/自检多点补交。
     * V10.31.2: markDirty===false 用于"这段写入来自云端拉取/合并", 不该置脏,
     * 否则每次拉取都会把自己标成待上云, 反复触发无意义的补交上传。 */
    if(markDirty !== false) _regSetDirty(true);
    return true;
  }catch(e){ return false; }
}

/* 登记表待上云标记(持久化, 跨重启有效) */
const REGISTRY_DIRTY_KEY = 'tcg_media_registry_dirty';
function _regSetDirty(v){
  try{
    if(typeof localStorage === 'undefined') return;
    if(v) localStorage.setItem(REGISTRY_DIRTY_KEY, '1');
    else localStorage.removeItem(REGISTRY_DIRTY_KEY);
  }catch(e){}
}
/** 登记表是否有尚未上云成功的本地改动(供 05-sync 自动同步判定) */
function mediaRegistryDirty(){ try{ return localStorage.getItem(REGISTRY_DIRTY_KEY) === '1'; }catch(e){ return false; } }

/** 全部登记行(含墓碑); 兼容单测直接读取 */
function registryRows(){ return _regStore(); }
function registryRow(path){ return _regStore()[String(path || '')] || null; }
/** 该路径是否已被登记表墓碑/清理(跨设备删除也以登记表为准) */
function _regDead(path){
  const r = registryRow(path);
  return !!(r && (r.deletedAt || r.purgedAt));
}

/**
 * 合并两份登记行(纯函数)。
 * 同一路径取「at 较新」的一次变更; 时间相同则删除优先 —— 宁可少显示一张,
 * 也不能让已删的图借合并复活。
 */
function registryMerge(localRows, remoteRows){
  const out = {};
  [localRows, remoteRows].forEach(function(rows){
    Object.keys(rows || {}).forEach(function(p){
      const r = rows[p];
      if(!r || !r.path) return;
      const cur = out[p];
      const rt = Number(r.at) || 0, ct = cur ? (Number(cur.at) || 0) : -1;
      const newer = !cur || rt > ct ||
        (rt === ct && !!r.deletedAt && !cur.deletedAt);
      if(newer) out[p] = r;
    });
  });
  return out;
}

/** 登记一条上传资产; 写盘失败返回 null(调用方据此回滚已上传文件) */
function registryAdd(row){
  if(!row || !row.path) return null;
  const rows = _regStore();
  const rec = {
    path: row.path,
    kind: row.kind === 'video' ? 'video' : 'photo',
    vehicleId: row.vehicleId,
    display: row.display || '',
    at: Date.now(),
    source: row.source || 'upload'
  };
  const prev = rows[rec.path];
  rows[rec.path] = rec;
  if(_regSave()){
    /* V10.35.10: 登记成功即代表对象已在 COS/云端, 三个入口都要写同一份云端标记。
     * 旧实现只有资源库上传写 _cloud.byPath, 详情上传(COS)不写, 于是同一份媒体
     * 在台账里一半显示「云端✓」一半显示「云端✗ · 待入库」。 */
    if(/^(upload-cos|cos-upload|manual_fix)$/.test(String(rec.source))){
      if(!_cloud) _cloud = { at: Date.now(), checked: false, photos: 0, videos: 0, byPath: {}, orphans: [] };
      if(!_cloud.byPath) _cloud.byPath = {};
      if(!_cloud.byPath[rec.path]){
        _cloud.byPath[rec.path] = {
          name: String(rec.path).split('/').pop(), token: '', size: 0,
          folder: String(rec.path).indexOf('/') >= 0 ? String(rec.path).split('/').slice(0, -1).join('/') : ''
        };
      }
      _cloud.at = Date.now();
    }
    return rec;
  }
  /* 写盘失败必须回滚内存, 否则调用方"回滚"后视图仍能看到一条没落盘的登记 */
  if(prev) rows[rec.path] = prev; else delete rows[rec.path];
  return null;
}

/** 删除 = 写墓碑(云端文件与车型 payload 都不动) */
function registryTombstone(path, reason, owners, kind){
  if(!path) return false;
  const rows = _regStore();
  const prev = rows[path] || {};
  rows[path] = {
    path: path,
    kind: kind === 'video' ? 'video' : (prev.kind === 'video' ? 'video' : 'photo'),
    vehicleId: prev.vehicleId,
    display: prev.display || '',
    vehicles: owners || prev.vehicles || [],
    source: prev.source || 'upload',
    at: Date.now(),
    deletedAt: Date.now(),
    deletedReason: reason || 'user'
  };
  return _regSave();
}

/** 恢复 = 摘掉墓碑(仍不写回车型 payload) */
function registryRestore(path){
  const rec = _regStore()[String(path || '')];
  if(!rec) return false;
  delete rec.deletedAt;
  delete rec.deletedReason;
  rec.at = Date.now();
  return _regSave();
}

/** 彻底删除后保留一条"已清理"记录, 防止旧设备快照把路径又合并回来 */
function registryPurge(path){
  if(!path) return false;
  const rows = _regStore();
  const rec = rows[path] || { path: path, kind: 'photo' };
  const now = Date.now();
  rec.purgedAt = now;
  rec.deletedAt = rec.deletedAt || now;
  rec.at = now;
  rows[path] = rec;
  return _regSave();
}

/**
 * 车型媒体视图(纯函数): 基线路径 + 登记表新增, 剔除墓碑。
 * @param {object} v 车型
 * @param {'photo'|'video'} kind
 * @param {object} [rows] 登记行(默认读本机登记表)
 * @returns {string[]}
 */
function mediaPathsFor(v, kind, rows){
  const isVideo = kind === 'video';
  const key = isVideo ? 'videoPaths' : 'photoPaths';
  const base = (v && Array.isArray(v[key])) ? v[key] : [];
  const all = rows || _regStore();
  /* V10.35.30【口径统一 C1】墓碑与去重一律按"资产身份"判定, 不再按完整 path 字符串。
   * 同一段视频在四份数据里有多种形态(vehicle_videos/<车型>/x.mp4、
   * media-library/baseline/tcgv_x.mp4、裸名 tcgv_x.mp4), 旧版 dead[p] 只认登记表那一种
   * 字符串, 于是: ① 墓碑打在 baseline 形态上, 引用里的中文原件名照样显示(删除不生效);
   * ② 同身份两条引用并列出现(一云端一待入库)。照片身份=完整路径, 行为不变。 */
  const deadIds = {};
  const extra = [];
  Object.keys(all).forEach(function(p){
    const r = all[p];
    if(!r || !r.path) return;
    if((r.kind === 'video') !== isVideo) return;
    if(r.deletedAt || r.purgedAt){ deadIds[_assetIdentity(p)] = true; deadIds[_assetIdentity(r.path)] = true; return; }
    if(v && String(r.vehicleId) === String(v.id)) extra.push(p);
  });
  const out = [];
  const outIds = {};
  const push = function(p){
    if(!p) return;
    const id = _assetIdentity(p);
    if(deadIds[id] || outIds[id]) return;
    outIds[id] = 1;
    out.push(p);
  };
  base.forEach(push);
  extra.forEach(push);
  return out;
}

/**
 * 车型照片/视频视图 + 对齐的板块/标签(纯函数)。
 * photoSections/photoLabels 与路径按下标一一对应: 剔除墓碑后必须同步重排,
 * 否则后面的照片会顶着前一张的板块与标签。
 */
function mediaMetaFor(v, kind, rows){
  const isVideo = kind === 'video';
  const key = isVideo ? 'videoPaths' : 'photoPaths';
  const base = (v && Array.isArray(v[key])) ? v[key] : [];
  const secs = (!isVideo && v && Array.isArray(v.photoSections)) ? v.photoSections : [];
  const labs = (!isVideo && v && Array.isArray(v.photoLabels)) ? v.photoLabels : [];
  const paths = mediaPathsFor(v, kind, rows);
  const sections = paths.map(function(p){ const i = base.indexOf(p); return i >= 0 ? (secs[i] || 'exterior') : 'exterior'; });
  const labels = paths.map(function(p){ const i = base.indexOf(p); return i >= 0 ? (labs[i] || '') : ''; });
  return { paths: paths, sections: sections, labels: labels };
}

/** 登记表中"新增"的资产 → 台账行(纯函数, 已在基线里的不重复出) */
function registryAssets(rows, vehicles){
  const all = rows || _regStore();
  const vs = Array.isArray(vehicles) ? vehicles : _vehicles();
  const owned = {};
  vs.forEach(function(v){
    /* V10.35.20 需求4: 引用判定按资产身份 —— 车型引用 baseline/车型目录形态,
     * 登记表记的是另一种形态时, 旧版会把它当成"未被引用"再出一行。 */
    (v.photoPaths || []).concat(v.videoPaths || []).forEach(function(p){ if(p) owned[_assetIdentity(p)] = true; });
  });
  const seen = {};
  return Object.keys(all).map(function(p){ return all[p]; }).filter(function(r){
    if(!r || !r.path || r.deletedAt || r.purgedAt || !_isLibraryPath(r.path)) return false;
    const id = _assetIdentity(r.path);
    if(owned[id]) return false;
    /* 同一资产的多种形态只出一条(优先取真实托管形态) */
    if(seen[id]) return false;
    seen[id] = true;
    return true;
  }).map(function(r){
    const v = vs.find(function(x){ return String(x.id) === String(r.vehicleId); });
    const isVideo = r.kind === 'video';
    return {
      path: r.path,
      kind: isVideo ? 'video' : 'photo',
      kindLabel: isVideo ? '视频' : '照片',
      status: /^vehicle_(images|videos)\/_共享\//.test(r.path) ? 'shared' : 'ok',
      vehicles: v ? [{ id: v.id, display: v.display }] : [],
      vehicleText: v ? (v.display || '') : '',
      sizeText: '',
      cloudState: 'present',
      registered: true
    };
  });
}

/**
 * 登记表增量上云: 下载 → 并集 → 有变化才上传。
 * 不做整份车型覆盖, 因此不会覆盖别的设备的改动, 墓碑也能传到其他设备。
 */
async function mediaRegistrySync(){
  if(typeof downloadJsonFromDataFeishu !== 'function' || typeof uploadJsonToDataFeishu !== 'function') return false;
  if(!window.FeishuAPI || typeof window.FeishuAPI.getTenantToken !== 'function') return false;
  /* V10.31.2: 防重入 —— 打开资源库 + 防抖 + 手动同步会并发打同一条台账,
   * 并发下后到的一次可能拿着过期的本地快照覆盖先到的合并结果。 */
  if(_regSyncing) return false;
  _regSyncing = true;
  try{
    const token = await window.FeishuAPI.getTenantToken();
    let remote = null;
    let downloadOk = true;
    try{ remote = await downloadJsonFromDataFeishu(token, REGISTRY_CLOUD_FILE); }
    catch(e){ downloadOk = false; remote = null; }
    /* 云端读取失败时不要拿空对象当"云端就是空的"直接推本地全量:
     * 那会在remote 临时读不到(限流/网络抖动)时把云端补齐任务误判成覆盖写,
     * 且脏标记也被错误清除。改为本次直接失败返回, 保留脏标记等下次重试。 */
    if(!downloadOk){
      console.warn('[资源库] 登记表云端读取失败, 保留待同步标记待重试');
      return false;
    }
    const remoteRows = (remote && remote.rows) ? remote.rows : {};
    _regCache = registryMerge(_regStore(), remoteRows);
    _regSave(false);   // 合并结果本身不算"本地新操作", 不置脏
    if(JSON.stringify(_regCache) !== JSON.stringify(remoteRows)){
      await uploadJsonToDataFeishu(token, REGISTRY_CLOUD_FILE,
        JSON.stringify({ version: 1, updatedAt: Date.now(), rows: _regCache }));
      _markMediaCloudAt();   // V10.31.2 需求1: 供组员端感知"资源库有更新"
    }
    /* 上传(或云端已一致)成功后才清脏标记; 抛错时标记保留, 由下次补交 */
    _regSetDirty(false);
    return true;
  }finally{
    _regSyncing = false;
  }
}

/** 拉取云端登记表(与车型同步同一时机调用); 有变化返回 true */
async function mediaRegistryPull(){
  if(typeof downloadJsonFromDataFeishu !== 'function') return false;
  if(!window.FeishuAPI || typeof window.FeishuAPI.getTenantToken !== 'function') return false;
  const token = await window.FeishuAPI.getTenantToken();
  let remote = null;
  try{ remote = await downloadJsonFromDataFeishu(token, REGISTRY_CLOUD_FILE); }catch(e){ return false; }
  if(!remote || !remote.rows) return false;
  const before = JSON.stringify(_regStore());
  _regCache = registryMerge(_regStore(), remote.rows);
  /* V10.31.2: 拉取触发的本地写入不能置脏, 否则"拉取"会被误判成"本地有未上云改动",
   * 进而每次打开同步页都做一次补交上传(用户看到的是同步按钮/自动同步莫名反复跑)。 */
  _regSave(false);
  return JSON.stringify(_regCache) !== before;
}

/** 资源库变更后合并上云(3 秒防抖); 离线/非组长静默跳过 */
function _scheduleRegistrySync(){
  if(!_canEdit()) return;
  if(typeof downloadJsonFromDataFeishu !== 'function' || typeof uploadJsonToDataFeishu !== 'function') return;
  if(_regSyncTimer) clearTimeout(_regSyncTimer);
  _regSyncTimer = setTimeout(function(){
    _regSyncTimer = null;
    mediaRegistrySync().catch(function(e){ console.warn('[资源库] 媒体登记表同步失败', e); });
  }, 3000);
}

/**
 * V10.31.2: 补交未上云的登记表改动。
 * 打开资源库、同步中心自检、手动上传、应用回到前台时调用 —— 保证"一次失败"
 * 不会变成"永久不同步"。返回是否已与云端一致。
 */
async function flushRegistrySync(){
  if(!_canEdit()) return false;
  if(!mediaRegistryDirty()) return true;
  try{ return await mediaRegistrySync(); }
  catch(e){ console.warn('[资源库] 补交登记表失败(保留待同步标记)', e); return false; }
}

/* ---------------- 云端实测与资源管理 (V10.26.0) ---------------- */
/* 台账(索引)是离线快照, 会滞后; 本段负责与飞书云端实际文件对账, 并提供组长上传/删除。
 * 对账结果只落在内存(_cloud), 不修改 docs/media_library.json —— 索引仍由生成脚本维护。 */

/* V10.35.10: checked 用来区分 _cloud 的两种来源 ——
 *   checked=false: 只由"本次上传成功"增量写入的 byPath, 只能证明"有", 不能证明"没有";
 *   checked=true : 云端核对(feishu 全量列举)后的快照, 此时 byPath 缺失才允许判"云端✗"。 */
let _cloud = null;          // {at, checked, photos, videos, byPath:{path:{name,token,size,folder}}, orphans:[asset]}
let _cloudBusy = false;
let _cloudErr = '';
let _uploadTarget = null;

function _toast(msg){ if(typeof showToast === 'function') showToast(msg); }
/* V10.31.1 需求13.3: 回收站(恢复/彻底删除)同属数据变动, 统一进度与结果弹窗 */
function _prog(){ return (typeof window !== 'undefined' && window.TCGProgress) ? window.TCGProgress : null; }

function _canEdit(){
  try { return typeof canEdit === 'function' && !!canEdit(); } catch(e){ return false; }
}

function _mp(){
  try { if(typeof TCG_MEDIA_PATHS !== 'undefined' && TCG_MEDIA_PATHS) return TCG_MEDIA_PATHS; } catch(e){}
  return window.TCG_MEDIA_PATHS || null;
}

function _vehicles(){
  try { if(typeof VEHICLES !== 'undefined' && VEHICLES) return VEHICLES; } catch(e){}
  return window.VEHICLES || [];
}

function _isMediaPath(p){ return /^vehicle_(images|videos)\//.test(String(p || '')); }

/* V10.35.1 资源库展示口径: 除车型目录外, 还包含 COS 视频基线托管形态
 * media-library/baseline/tcgv_<hash>.mp4(与 Release 资产同名同字节)。
 * 车型详情视频上传成功后写回的就是该形态; 旧版 liveAssetsOf/registryAssets 只认
 * ^vehicle_(images|videos)/, 于是"车型详情传了视频 → 资源库搜不到"。
 * 注意: 只放宽"展示/统计/预览", 删除与迁移仍走 _isMediaPath 严格口径,
 * 避免把多车型共享的基线对象当成独享媒体误删。 */
function _isLibraryPath(p){
  const s = String(p || '');
  return /^vehicle_(images|videos)\//.test(s) || /^media-library\/baseline\/[^/]+\.(mp4|mov|webm|m4v|avi|3gp|mkv)$/i.test(s);
}
/* V10.35.20 需求4: 状态归一专用 —— 历史索引里存在裸名视频(tcgv_xxxx.mp4, 无目录),
 * 它不是"可删除路径"(删除白名单仍只认 _isLibraryPath), 但必须参与云端状态归一,
 * 否则这类行永远停在「待入库」, 和云端那条并列成两行。 */
function _libAssetPath(p){
  const s = String(p || '');
  if(_isLibraryPath(s)) return true;
  const base = s.split('/').pop() || '';
  return _VIDEO_HASH_RE.test(base);
}

/* ============================================================
 * V10.35.20 需求4【一辆车在资源库看到两个视频: 一个"云端"一个"待入库"】
 * ------------------------------------------------------------
 * 同一个视频在四份数据里可能是四种 path 形态:
 *   ① 车型 payload 直接引用: vehicle_videos/<车型>/tcgv_x.mp4
 *   ② 上传成功写回:        media-library/baseline/tcgv_x.mp4(与 Release 资产同字节)
 *   ③ 索引快照 assets:     裸资产名 tcgv_x.mp4
 *   ④ 媒体登记表:         以上任一形态
 * 旧版 liveAssetsOf / mergeAssets / registryAssets 全部按"完整 path 字符串"去重,
 * 于是同一段视频被当成两条资产: 一条命中索引(云端✓), 一条来自实时引用(待入库),
 * 组长看到"2 个视频"却只有 1 段片子。
 *
 * 归一口径:
 *   - 视频: 身份 = 文件名(小写), 因为 tcgv_<hash> 全局唯一, 目录只是存放形态;
 *   - 照片: 身份 = 完整路径(不同车型目录下可能有同名照片, 按名合并会误吞)。
 * 只做"展示/统计/去重"归一, 删除与迁移仍按真实 path(+_cosKeyFor)执行。
 * ============================================================ */
/* V10.35.20 需求4: 全局唯一的哈希视频名(tcgv_<hex>.<ext>)。
 * 同一段视频在索引、车型 payload、登记表里可能分别记成
 *   media-library/baseline/tcgv_x.mp4 / vehicle_videos/<车型>/tcgv_x.mp4 / tcgv_x.mp4,
 * 只有这类哈希命名才能安全地按文件名归一为同一资产。 */
/* V10.35.21 需求4: 云端哈希视频名允许带"同名去重版本后缀" tcgv_<hex>_2.mp4
 * (历史上传时同内容重传会追加 _2/_3)。旧正则只认 tcgv_<hex>.mp4,
 * 导致带后缀的那一条既不能归一身份、也不能规范化引用 —— 表现就是
 * "车辆详情→资源库"里同一段片子仍然并排出现云端一条 + 待入库一条。
 * 这里把三种用途(判定/身份/规范化)收敛到同一组正则, 防止口径再次漂移。 */
const _VIDEO_EXT_ALT = '(mp4|mov|m4v|webm|avi|mkv|3gp)';
const _VIDEO_HASH_RE = new RegExp('^tcgv_[0-9a-f]{6,}(?:_\\d+)?\\.' + _VIDEO_EXT_ALT + '$', 'i');
const _CLOUD_VIDEO_KEY_RE = new RegExp('^media-library/baseline/(tcgv_[0-9a-f]{6,}(?:_\\d+)?\\.' + _VIDEO_EXT_ALT + ')$', 'i');

function _assetIdentity(path){
  const s = String(path || '');
  if(!s) return '';
  const name = s.split('/').pop();
  /* V10.35.20 需求4 修正: 只有"哈希命名"视频(tcgv_<hex>.mp4)才按文件名跨目录归一。
   * 人类中文命名的视频(如 零跑零跑_零跑B10.mp4)可能在不同车型目录下重名,
   * 按文件名合一会把两台车的不同视频串成一条, 因此这类仍按完整路径区分。 */
  if(_VIDEO_HASH_RE.test(name)) return 'vid:' + name.toLowerCase();
  /* V10.35.21 需求4/5【一云端一待入库的真凶】: 历史车型引用的是
   *   vehicle_videos/<车型>/比亚迪海豚_低配.mp4
   * 而云端真实对象是 media-library/baseline/tcgv_31d9a7e1f6.mp4(索引里记成裸名),
   * 旧口径按完整 path 分组 → 同一段片子被拆成"云端✓"+"待入库"两行。
   * 云端键 _cosKeyFor() 已经能通过 MEDIA_DIRECT_ASSETS / 别名前缀把中文文件
   * 映射到唯一哈希资产, 这里直接复用同一口径: 映射成功即按哈希名归一,
   * 映射不成功(不在映射表里的人类命名视频)才退回完整 path, 不会误合并。 */
  if(_videoLike(s) || /^media-library\/baseline\//.test(s)){
    let cloudKey = '';
    try{ cloudKey = _cosKeyFor(s); }catch(e){ cloudKey = ''; }
    const hit = _CLOUD_VIDEO_KEY_RE.exec(cloudKey || '');
    if(hit) return 'vid:' + hit[1].toLowerCase();
  }
  return 'path:' + s;
}

/** V10.35.21 需求3/4/5: 两条引用是否指向同一份媒体。
 *  照片按完整路径严格比较(不同车型目录可能同名);
 *  视频按资产身份比较(原件名 / 裸哈希名 / baseline 哈希名 视为同一段)。
 *  摘引用、改名、改归属全部走这里, 三个入口才不会"删了云端还在车上看得到"。 */
function _refSame(a, b){
  const x = String(a || '').trim();
  const y = String(b || '').trim();
  if(!x || !y) return false;
  if(x === y) return true;
  if(!_videoLike(x) && !/^media-library\/baseline\//.test(x)) return false;
  return _assetIdentity(x) === _assetIdentity(y);
}

/** 同一资产的多种 path 形态里, 选一个"最可能是真实云端对象"的作为展示/操作路径 */
function _pathRank(p){
  const s = String(p || '');
  /* V10.35.21 需求4: 同一视频多种形态时, 展示/操作路径优先选"云端可寻址形态",
   * 因为用户看到的应该是云端那一份, 而不是本地旧引用:
   *   4 = media-library/baseline/tcgv_x.mp4(云端对象全名)
   *   3 = 裸 tcgv_x.mp4(云端对象的索引写法, 但能经 _cosKeyFor 还原全名)
   *   2 = vehicle_videos/<车型>/xxx.mp4(旧的本地上传引用)
   *   1 = 其它 */
  if(/^media-library\/baseline\//.test(s)) return 4;
  if(s.indexOf('/') === -1 && _VIDEO_HASH_RE.test(s)) return 3;
  if(/^vehicle_videos\//.test(s)) return 2;
  if(s.indexOf('/') === -1) return 1;
  return 2;
}

/** 把同一身份的多种形态收拢: 保留优先级最高的 path, 其余记进 aliases */
function _foldAlias(asset, path){
  if(!asset || !path) return asset;
  if(!asset.aliases) asset.aliases = [];
  if(path !== asset.path && asset.aliases.indexOf(path) < 0) asset.aliases.push(path);
  if(_pathRank(path) > _pathRank(asset.path)){
    /* V10.35.21: 原实现无条件 push 旧 path, 多次升级时会重复登记同一个别名。
     * 这里先去掉重复, 再登记被替换下来的旧路径。 */
    if(asset.path !== path && asset.aliases.indexOf(asset.path) < 0) asset.aliases.push(asset.path);
    asset.path = path;
  }
  return asset;
}


function _splitPath(p){
  const s = String(p || '');
  const m = /^(vehicle_(?:images|videos))\/([^/]+)\/(.+)$/.exec(s);
  if(m) return { top: m[1], folder: m[2], name: m[3] };
  /* V10.35.1: COS 视频基线托管（media-library/baseline/tcgv_*.mp4）也要能被
   * 目录/文件名解析, 否则资源库行、云端核对、回收站会把它的目录名判成空。 */
  const b = /^(media-library\/baseline)\/(.+)$/.exec(s);
  if(b) return { top: b[1], folder: '_baseline', name: b[2] };
  return null;
}

function _bustList(tk){
  try { if(typeof _feishuListCache !== 'undefined' && _feishuListCache) delete _feishuListCache['fl:' + tk]; } catch(e){}
}

/* ============================================================
 * V10.29.2 COS 主源接入（写链走已部署 cos-sts 云函数 + TCG_COS 门面）
 * ------------------------------------------------------------
 * _cosReady(): 本机已配置 STS 端点+令牌(数据同步页录入) → 写链优先 COS
 * _cosManaged(path): 登记表 source 为 upload-cos/cos-upload → 该资产托管于 COS
 * _assetUrl(path): 预览/缩略图 URL —— COS 托管走公有读直链, 否则原路径回退
 * 兼容性: 未配置 STS 时 _cosReady()===false, 所有写链与 V10.28.6 逐字节等价。
 * ============================================================ */
/* V10.29.3 修订: 旧实现要求 localStorage 里同时存在 tcg_cos_sts_url 与
 * tcg_cos_sts_token 才算"就绪"。这等于把手机端组长挡在门外 —— 组长登录后拿到的是
 * linkKey(内存), 从未在"数据同步"页手工录过 URL/令牌, 于是 _cosReady() 恒为 false,
 * 上传永远走飞书分支, 表现就是"App 传不进 COS"。
 * 现在三条任一即可: ①本机录入的 URL+令牌; ②配置里的默认端点 + 已登录身份的 linkKey;
 * ③配置里默认端点 + 本机令牌。且必须受总开关 COS_PRIMARY_ENABLED 约束。 */
/* V10.30.0: 把"为什么不能上传"讲清楚 —— 真机排障时用户能直接把原因念出来,
 * 不必再靠猜"是没登录还是没开开关"。返回空串表示已就绪。 */
function _cosBlockReason(){
  try{
    if(!window.TCG_COS || typeof window.TCG_COS.upload !== 'function') return 'COS 模块未加载';
    var cfg = window.TCG_CONFIG || {};
    if(cfg.COS_PRIMARY_ENABLED !== true) return 'COS 主源未启用（COS_PRIMARY_ENABLED=false）';
    var url = '';
    try{ url = localStorage.getItem('tcg_cos_sts_url') || cfg.COS_STS_ENDPOINT || ''; }catch(e){ url = cfg.COS_STS_ENDPOINT || ''; }
    if(!url) return '未配置 STS 端点';
    var token = '';
    try{ token = localStorage.getItem('tcg_cos_sts_token') || ''; }catch(e){ token = ''; }
    if(token) return '';
    if(window.TCG_COS.hasLinkKey && window.TCG_COS.hasLinkKey()) return '';
    return '登录身份缺失（linkKey 未注入，请重新登录后再传）';
  }catch(e){ return (e && e.message) || 'COS 初始化异常'; }
}
function _cosReady(){
  try {
    if(!window.TCG_COS || typeof window.TCG_COS.getCredentials !== 'function') return false;
    var cfg = window.TCG_CONFIG || {};
    if(cfg.COS_PRIMARY_ENABLED !== true) return false;
    var url = '', token = '';
    try {
      url = localStorage.getItem('tcg_cos_sts_url') || cfg.COS_STS_ENDPOINT || '';
      token = localStorage.getItem('tcg_cos_sts_token') || '';
    } catch(e){ url = cfg.COS_STS_ENDPOINT || ''; }
    if(!url) return false;
    if(token) return true;
    return !!(window.TCG_COS.hasLinkKey && window.TCG_COS.hasLinkKey());
  } catch(e){ return false; }
}

/* V10.35.5【三向测试回归修复】COS 直传视频在车型详情页播不出来。
 * 现场: 资源库入口上传 → source='upload-cos' → 可播;
 *       COS 页上传 → onCosObjectReassigned 登记 source='manual_fix' → _cosManaged 判 false
 *       → 播放器把它当仓库相对路径拼到 jsDelivr CDN, readyState=0 永远黑屏。
 * 根因: "托管在 COS" 这件事只能由 source 白名单表达, 而 COS 页挂归属用的是另一个来源值。
 * 现在把 manual_fix 一并纳入 COS 托管来源(该值仅在 COS 页挂归属时产生),
 * 并保留 hasCosKey 兜底: 登记行显式记录了 cosKey 也视作托管。 */
const _COS_SOURCES = ['upload-cos', 'cos-upload', 'manual_fix'];
function _cosManaged(path){
  /* V10.35.36【真机详情页黑屏根治】media-library/ 前缀本身就是 COS 对象键
   * (与 _cosKeyFor 同一约定: `media-library/**` 原样即 key)。登记行缺失时旧版返回
   * false, 播放器就把该路径当仓库相对路径 → App 内拼成 file:///android_asset/www/...
   * → Format error 黑屏。托管判定不应依赖登记行是否存在。 */
  const _p = String(path || '');
  if(_p.indexOf('media-library/') === 0) return true;
  const r = registryRow(path);
  if(!r) return false;
  if(_COS_SOURCES.indexOf(r.source) >= 0) return true;
  return !!(r.cosKey && String(r.cosKey) === String(path));
}

/**
 * V10.33.5: 媒体路径 → COS 对象键(单一转换点)。
 * 现场根因: 视频的"车型引用路径"和"COS 对象键"不是同一个东西——
 *   照片: vehicle_images/<车型>/<文件>  == COS key(仓库/飞书/桶三处同名)
 *   视频: 引用为 vehicle_videos/<车型>/<原名>.mp4, 而对象在
 *         media-library/baseline/<tcgv_hash>.mp4(与 Release 资产同名同字节)
 * 旧代码直接 TCG_COS.remove(path) 删视频 → 删的是一个根本不存在的 key,
 * 服务端 404 又被 remove() 当作"幂等成功", 于是 COS 里视频永远删不掉,
 * 界面却显示"已删除"。这就是"无法成功删除媒体"的直接原因。
 * @returns {string} 真实对象键;无法映射时原样返回(交给后台队列兜底)
 */
const _VIDEO_EXT_RE = /\.(mp4|mov|m4v|webm)$/i;
/** V10.33.6: 资源库视频条目 path 是裸资产名(tcgv_xxx.mp4), 不是完整 COS 键 */
function _isBareVideoAsset(p){
  const s = String(p || '');
  return s.indexOf('/') === -1 && _VIDEO_EXT_RE.test(s);
}

function _cosKeyFor(path){
  const p = String(path || '');
  if(!p) return '';
  if(p.indexOf('media-library/') === 0) return p;
  if(p.indexOf('vehicle_images/') === 0) return p;   // 照片: 路径即键
  if(p.indexOf('vehicle_videos/') !== 0){
    /* V10.33.6【手机端删不掉的真凶】: 资源库视频在 media_library.json 里的 path
     * 就是裸资产名(tcgv_xxx.mp4)。旧版这里直接 return p, 删的是桶根的同名 key
     * (根本不存在) —— remove 把 404 当成功, HEAD 也 404, 于是 UI 显示"已删除",
     * 而 media-library/baseline/tcgv_xxx.mp4 真对象一直活着。 */
    if(_isBareVideoAsset(p)) return 'media-library/baseline/' + p;
    return p;
  }
  const name = p.split('/').pop();
  let asset = null;
  try{
    if(typeof MEDIA_DIRECT_ASSETS !== 'undefined' && MEDIA_DIRECT_ASSETS && MEDIA_DIRECT_ASSETS[name]){
      asset = MEDIA_DIRECT_ASSETS[name];
    }
  }catch(e){}
  if(!asset){
    try{
      if(typeof _mediaAliasByPrefix === 'function' && typeof _normMediaKey === 'function'){
        asset = _mediaAliasByPrefix(_normMediaKey(name));
      }
    }catch(e){}
  }
  if(asset) return 'media-library/baseline/' + asset;
  /* V10.35.39: 映射不到就原样返回(不瞎猜键), 资源库端"能播"的问题由
   * _libVideoCands 追加 baseline 候选源解决 —— 映射口径与播放取链分离, 免得
   * 后台删除/迁移队列按猜出来的键误删对象。 */
  return p;
}

/**
 * V10.33.5: COS 删除后复核(HEAD)。
 * 为什么必须复核: remove() 把 404 当成功——"删错 key"和"已经删掉"在返回里无法区分。
 * 只有删除后再 HEAD 一次仍不存在, 才算真删除;HEAD 本身失败不否决(交给后台队列核验)。
 * @returns {Promise<{ok:boolean, verified:boolean, key:string, reason:string}>}
 */
async function _cosDeleteVerified(path){
  const key = _cosKeyFor(path);
  const res = { ok: false, verified: false, key: key, reason: '' };
  /* V10.33.6: 删前先确认对象在不在。
   * 为什么: 删错 key 与"本来就删掉了"在 remove 的返回里无法区分。若 key 与原 path
   * 完全一致(= 没命中任何可信映射)且对象本来就不存在 —— 说明这条路径压根不是
   * 桶里的真键, 必须报失败交给后台兜底, 绝不能再让界面显示"已删除"。 */
  let existedBefore = null;
  if(window.TCG_COS && typeof window.TCG_COS.head === 'function'){
    try{
      const b = await Promise.race([
        window.TCG_COS.head(key),
        new Promise(function(_r, rej){ setTimeout(function(){ rej(new Error('HEAD 超时(10s)')); }, 10000); })
      ]);
      existedBefore = !!(b && b.exists);
    }catch(e){ existedBefore = null; }
  }
  if(existedBefore === false && key === path){
    res.reason = '未命中 COS 真键(' + key + ' 不存在)，已交后台核验';
    return res;
  }
  try{
    await Promise.race([
      window.TCG_COS.remove(key),
      new Promise(function(_r, rej){ setTimeout(function(){ rej(new Error('COS 删除超时(20s)')); }, 20000); })
    ]);
    res.ok = true;
  }catch(e){
    res.reason = 'COS 即时删除失败: ' + ((e && e.message) || e);
    return res;
  }
  if(window.TCG_COS && typeof window.TCG_COS.head === 'function'){
    try{
      const h = await Promise.race([
        window.TCG_COS.head(key),
        new Promise(function(_r, rej){ setTimeout(function(){ rej(new Error('HEAD 超时(10s)')); }, 10000); })
      ]);
      if(h && h.exists){
        res.ok = false;
        res.reason = 'COS 复核仍存在: ' + key;
        return res;
      }
      res.verified = true;
    }catch(e){
      /* 复核能力不可用时不否决删除结果(写权限已成功), 由后台队列二次核验 */
      res.verified = false;
    }
  }
  return res;
}

/**
 * V10.35.39【资源库端播不了的真凶】路径 → 可直接播放的 URL。
 * 旧实现只用 `path` 原样去拼 publicUrl, 而资源库里的视频行绝大多数来自
 * 车型实时引用 `videoPaths`（形如 vehicle_videos/<车型>/tcgv_hash.mp4）,
 * 既不是 COS 键也不是仓库内真实文件:
 *   - `_cosManaged` 只认 media-library/ 前缀 → 返回 false
 *   - 于是返回相对路径, 在 App 内被解析成 file:///android_asset/www/vehicle_videos/...
 *     → 必然 MEDIA_ELEMENT_ERROR, 预览显示"本地文件缺失"
 * 而详情页走的是 `_cosKeyFor` + 官方直链 + 历史中文名兜底, 所以同一段视频
 * "COS/详情页能播、资源库播不了"。这里统一按 `_cosKeyFor` 求真实对象键。
 */
function _assetUrl(path){
  const p = String(path || '');
  if(!p) return p;
  /* 已经是绝对 URL / 本地句柄的一律不动 */
  if(/^(https?:|file:|cdvfile:|content:|blob:|data:)/i.test(p)) return p;
  try {
    if(window.TCG_COS && typeof window.TCG_COS.publicUrl === 'function'){
      const key = (typeof _cosKeyFor === 'function') ? _cosKeyFor(p) : p;
      /* 命中托管映射(key 与原 path 不同)或本身即托管路径, 都走公有读直链 */
      if(key && (key !== p || _cosManaged(p))){
        const u = window.TCG_COS.publicUrl(key);
        if(u) return u;
      }
      /* 映射不到时保持旧契约: 原样返回, 不猜键(见 _cosKeyFor 注释)。
       * 资源库视频的"能播"由 _libVideoCands 的 baseline 候选源兜住。 */
    }
  } catch(e){}
  return p;
}

/**
 * V10.35.39: 资源库视频候选链(与详情页同一套取链思路, 只是不依赖播放器状态)。
 * 顺序: COS 真实对象键 → 官方资产多源(Release/CDN) → 历史中文原名对象。
 * @returns {Array<{sourceId:string,label:string,url:string}>}
 */
function _libVideoCands(path){
  const p = String(path || '');
  const out = [];
  const seen = {};
  const push = function(sourceId, label, url){
    if(!url || seen[url]) return;
    seen[url] = true;
    out.push({ sourceId: sourceId, label: label || sourceId, url: url });
  };
  let key = p;
  try { if(typeof _cosKeyFor === 'function') key = _cosKeyFor(p) || p; } catch(e){}
  const name = (key || p).split('/').pop();
  /* ① V10.35.39【资源库端 404 的真凶】: 资源库行大量是 `vehicle_videos/<车型>/tcgv_hash.mp4`
   * 或历史中文原名, 这个键在桶里根本不存在 —— 真对象一律落在 media-library/baseline/<同名>。
   * 顺序上把 baseline 放在前面: 台账映射(_cosKeyFor)保持"不瞎猜", 播放候选源按
   * "桶里真有的先试", 避免每次都先吃一个必 404 的请求(现场弱网时这一步很伤)。 */
  let baselinePushed = false;
  try {
    if(window.TCG_COS && typeof window.TCG_COS.publicUrl === 'function' && key === p && _VIDEO_EXT_RE.test(name)){
      const base = /^media-library\/baseline\//.test(p) ? p : ('media-library/baseline/' + name);
      const u = window.TCG_COS.publicUrl(base);
      if(u) { push('cos-baseline', 'COS资源库(baseline)', u); baselinePushed = true; }
    }
  } catch(e){}
  /* ② COS 公有读直链(真实对象键) */
  try {
    if(window.TCG_COS && typeof window.TCG_COS.publicUrl === 'function'){
      const u = window.TCG_COS.publicUrl(key);
      if(u && !(baselinePushed && key === p)) push('cos', 'COS资源库', u);
    }
  } catch(e){}
  /* ③ 官方资产多源直链: 哈希名直接命中; 中文原名/改名形态走排他别名映射 */
  try {
    if(typeof mediaDirectUrls === 'function'){
      (mediaDirectUrls(name) || []).forEach(function(c){ push(c.sourceId, c.label, c.url); });
    }
    if(typeof mediaDirectUrlsAlias === 'function' && typeof _normMediaKey === 'function'){
      let canonical = '';
      try {
        if(typeof MEDIA_DIRECT_ASSETS !== 'undefined' && MEDIA_DIRECT_ASSETS && MEDIA_DIRECT_ASSETS[name]){
          canonical = MEDIA_DIRECT_ASSETS[name];
        }
      } catch(e){}
      (mediaDirectUrlsAlias(name, canonical) || []).forEach(function(c){ push(c.sourceId, c.label, c.url); });
    }
  } catch(e){}
  /* ④ 历史中文原名对象(media-library/baseline/<原名>.mp4) */
  try {
    if(typeof _cosLegacyVideoCands === 'function'){
      (_cosLegacyVideoCands(name, p) || []).forEach(function(c){ push(c.sourceId, c.label, c.url); });
    }
  } catch(e){}
  return out;
}

/**
 * V10.35.39: 给资源库预览的 <video> 绑定候选链 —— 上一源加载失败自动切下一源,
 * 全部失败再显示占位文案。旧版只有单一 src, 一个 404 就整块"无法播放"。
 */
function _bindVideoCands(videoEl, fallbackEl, cands, path){
  if(!videoEl) return;
  const list = (cands || []).slice();
  let idx = 0;
  const tryNext = function(){
    idx += 1;
    if(idx < list.length){
      videoEl.src = list[idx].url;
      try { videoEl.load(); } catch(e){}
      return;
    }
    videoEl.style.display = 'none';
    if(fallbackEl){
      fallbackEl.textContent = '视频加载失败：COS 与 Release 均取不到该对象（'
        + String(path || '') + '）。该登记可能已过期，可「替换文件」或「移出资源库」。';
      fallbackEl.style.display = 'block';
    }
  };
  videoEl.addEventListener('error', tryNext);
  if(list.length){
    if(videoEl.getAttribute('src') !== list[0].url){
      videoEl.src = list[0].url;
      try { videoEl.load(); } catch(e){}
    }
  } else {
    tryNext();
  }
}

async function _ensureFolder(token, parentToken, name){
  _bustList(parentToken);
  const list = await feishuListFiles(token, parentToken);
  const hit = (list || []).find(function(f){ return f.type === 'folder' && f.name === name; });
  if(hit) return hit.token;
  const r = await httpFetch('https://open.feishu.cn/open-apis/drive/v1/files/create_folder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ name: name, folder_token: parentToken })
  });
  const tok = r && r.data && r.data.token;
  if(!tok) throw new Error('创建云端目录失败: ' + name);
  _bustList(parentToken);
  return tok;
}

async function _dataRoot(token){
  if(typeof getDataFolderToken === 'function') return await getDataFolderToken(token);
  return null;
}

function _cloudAsset(path, f){
  const sp = _splitPath(path);
  const isVideo = !!(sp && sp.top === 'vehicle_videos');
  return {
    path: path,
    kind: isVideo ? 'video' : 'photo',
    kindLabel: isVideo ? '视频' : '照片',
    status: 'orphan',
    vehicleText: '云端有 · 台账无引用' + (sp && sp.folder ? '（' + sp.folder + '）' : ''),
    vehicles: [],
    sizeText: humanSize(f && f.size),
    cloudState: 'present'
  };
}

async function checkCloud(){
  if(_cloudBusy) return;
  if(!window.FeishuAPI || typeof window.FeishuAPI.getTenantToken !== 'function' || typeof feishuListFiles !== 'function'){
    _cloudErr = '当前环境不支持云端核对（缺少飞书接口）';
    render();
    return;
  }
  _cloudBusy = true; _cloudErr = ''; render();
  try{
    const token = await window.FeishuAPI.getTenantToken();
    const root = await _dataRoot(token);
    if(!root) throw new Error('数据文件夹不可用');
    const topList = await feishuListFiles(token, root) || [];
    const byPath = {};
    let photos = 0, videos = 0;
    for(const topName of ['vehicle_images', 'vehicle_videos']){
      const folder = topList.find(function(f){ return f.type === 'folder' && f.name === topName; });
      if(!folder) continue;
      const entries = await feishuListFiles(token, folder.token) || [];
      for(const e of entries){
        if(e.type !== 'folder'){                      // 旧布局: 顶层散落文件
          const p = topName + '/' + e.name;
          byPath[p] = { name: e.name, token: e.token, size: e.size || 0, folder: '' };
          if(topName === 'vehicle_images') photos++; else videos++;
          continue;
        }
        const files = await feishuListFiles(token, e.token) || [];
        for(const f of files){
          if(f.type === 'folder') continue;
          const p = topName + '/' + e.name + '/' + f.name;
          byPath[p] = { name: f.name, token: f.token, size: f.size || 0, folder: e.name };
          if(topName === 'vehicle_images') photos++; else videos++;
        }
      }
    }
    /* 已知集合必须用"索引 + 车型实时引用"的并集, 否则车型侧刚上传、
     * 索引还没重建的文件会被误判成"云端有·台账无引用"的孤儿。 */
    const all = baseAssets();
    const known = {};
    all.forEach(function(a){ if(a && a.path) known[a.path] = 1; });
    const orphans = Object.keys(byPath).filter(function(p){ return !known[p]; })
      .map(function(p){ return _cloudAsset(p, byPath[p]); });
    _cloud = { at: Date.now(), checked: true, photos: photos, videos: videos, byPath: byPath, orphans: orphans };
    _toast('核对完成: 云端照片 ' + photos + ' / 视频 ' + videos +
      (orphans.length ? ('，' + orphans.length + ' 个无台账文件') : '，全部有台账'));
  }catch(e){
    _cloudErr = '云端核对失败: ' + ((e && e.message) || e);
  }
  _cloudBusy = false; render();
}

function _safeBase(name){
  return String(name || '').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'vehicle';
}

function _quickHash(s){
  let h = 5381;
  for(let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return ('0000000' + h.toString(16)).slice(-8);
}

/**
 * 文件内容哈希（P1 上传判重的基础）
 * 只采样首尾各 1MB + 总字节数参与摘要：大视频不必整读进内存，且同一文件
 * 每次得到同一个名字 —— 旧实现把 Date.now() 放进哈希，导致重复上传永远
 * 判不重、云端堆同样内容的多份文件。
 */
async function _fileContentHash(file){
  try{
    const size = file.size || 0;
    const chunk = 1024 * 1024;
    const head = await file.slice(0, Math.min(chunk, size)).arrayBuffer();
    const tail = size > chunk ? await file.slice(Math.max(0, size - chunk), size).arrayBuffer() : new ArrayBuffer(0);
    const bytes = new Uint8Array(head.byteLength + tail.byteLength + 8);
    bytes.set(new Uint8Array(head), 0);
    bytes.set(new Uint8Array(tail), head.byteLength);
    new DataView(bytes.buffer).setFloat64(head.byteLength + tail.byteLength, size, true);
    if(typeof crypto !== 'undefined' && crypto && crypto.subtle && crypto.subtle.digest){
      const d = await crypto.subtle.digest('SHA-256', bytes.buffer);
      return Array.prototype.slice.call(new Uint8Array(d), 0, 4).map(function(b){
        return ('0' + b.toString(16)).slice(-2);
      }).join('');
    }
    let h = 5381;
    for(let i = 0; i < bytes.length; i++) h = ((h * 33) ^ bytes[i]) >>> 0;
    return ('0000000' + h.toString(16)).slice(-8);
  }catch(e){
    return _quickHash((file.name || '') + ':' + (file.size || 0));
  }
}

/** 内容哈希 → 已上传路径（仅本机记忆，用于跳过重复上传） */
function _hashIndex(){
  try{
    const raw = (typeof localStorage !== 'undefined') ? localStorage.getItem('tcg_media_hashes') : null;
    return raw ? (JSON.parse(raw) || {}) : {};
  }catch(e){ return {}; }
}
function _hashSave(map){
  try{ if(typeof localStorage !== 'undefined') localStorage.setItem('tcg_media_hashes', JSON.stringify(map || {})); }catch(e){}
}

function uploadFlow(){
  if(!_canEdit()){ _toast('仅组长可上传资源'); return; }
  const vs = _vehicles();
  if(!vs.length){ _toast('没有可上传的车型'); return; }
  let el = document.getElementById('ml-pick-vehicle');
  if(!el){
    el = document.createElement('div');
    el.id = 'ml-pick-vehicle';
    el.className = 'modal-overlay';
    el.addEventListener('click', function(e){ if(e.target === el) el.classList.remove('show'); });
    document.body.appendChild(el);
  }
  el.innerHTML = '<div class="modal-sheet" style="max-height:80vh">' +
    '<div class="flex items-center justify-between px-4 py-3 border-b border-gray-100">' +
      '<div class="text-sm font-medium">选择上传到的车型</div>' +
      '<button onclick="document.getElementById(\'ml-pick-vehicle\').classList.remove(\'show\')" ' +
        'class="text-gray-400 text-xl leading-none">×</button>' +
    '</div>' +
    '<div class="p-3 overflow-auto space-y-2">' +
      vs.map(function(v){
        return '<button data-ml-veh="' + v.id + '" class="w-full text-left px-3 py-2 rounded-xl bg-gray-50 text-sm text-gray-800">' +
          esc(v.display || ('车型' + v.id)) +
          '<span class="text-[10px] text-gray-400 ml-2">' + mediaPathsFor(v, 'photo').length + ' 照片 / ' +
          mediaPathsFor(v, 'video').length + ' 视频</span></button>';
      }).join('') +
    '</div></div>';
  el.querySelectorAll('[data-ml-veh]').forEach(function(btn){
    btn.onclick = function(){
      const id = btn.getAttribute('data-ml-veh');
      _uploadTarget = _vehicles().find(function(v){ return String(v.id) === id; }) || null;
      el.classList.remove('show');
      if(!_uploadTarget) return;
      const input = _uploadInput();
      input.value = '';
      input.click();
    };
  });
  el.classList.add('show');
}

function _uploadInput(){
  let input = document.getElementById('ml-upload-input');
  if(input) return input;
  input = document.createElement('input');
  input.type = 'file';
  input.id = 'ml-upload-input';
  input.accept = 'image/*,video/*';
  input.multiple = true;
  input.style.display = 'none';
  input.addEventListener('change', function(){ if(input.files && input.files.length) onUploadFiles(input.files); });
  document.body.appendChild(input);
  return input;
}

async function onUploadFiles(fileList, opts){
  const v = _uploadTarget;
  if(!v){ _toast('请先选择车型'); return; }
  if(!_canEdit()){ _toast('仅组长可上传资源'); return; }
  const files = Array.prototype.slice.call(fileList || []);
  if(!files.length) return;
  if(!_data) _data = { assets: [], orphans: [] };

  /* V10.30.0 通道解耦 —— 手机端组长"传不进 COS"的根因修复:
   * 旧实现在函数开头硬性要求 httpUploadFileSmart/feishuListFiles 存在, 并先执行
   * FeishuAPI.getTenantToken() + _dataRoot(); 真机上任何一步失败(飞书接口未注入、
   * 网络受限、租户 token 拿不到)都会在进入循环前 throw, 于是**即使 COS 主源完全可用,
   * 一个文件也不会被上传**, 界面只显示"上传失败: xxx"。
   * 现在: COS 就绪时完全不依赖飞书; 只有确实需要回退飞书时才惰性取 token/文件夹。 */
  const cosAvailable = !!(_cosReady() && window.TCG_COS && typeof window.TCG_COS.upload === 'function');
  const feishuReady = typeof httpUploadFileSmart === 'function' && typeof feishuListFiles === 'function';
  if(!cosAvailable && !feishuReady){
    const why = _cosBlockReason();
    _toast('当前环境无法上传：' + why + '；飞书上传接口也不可用');
    return;
  }
  if(!cosAvailable && feishuReady){
    /* COS 没就绪但飞书可回退: 明确告知, 避免组长以为文件进了云端资源库 */
    const why = _cosBlockReason();
    if(why) _toast('COS 不可用（' + why + '），本次改存飞书');
  }
  /* V10.31.0(用户15.3/17): 批量上传接入统一进度弹窗 + 逐文件反馈 + 文件间隔让位。
   * 旧实现全程只有一句 toast, 组长无法判断卡在第几个文件; 且大文件连续上传时
   * Blob/base64 峰值叠加, 是"同步媒体时崩溃"的诱因之一。 */
  const P = (window.TCGProgress) ? window.TCGProgress : null;
  const total = files.length;
  const errList = [];
  /* V10.32.2: 批量上传大视频时只有"第 N/M 个文件"这类文本进度,
   * 240s 无进展看门狗会误报超时, 放宽到 600s。 */
  if(P) P.open({ title: '上传到资源库', subtitle: '共 ' + total + ' 个文件 · 目标车型：' + (v.display || v.id),
                 timeoutMs: 600000, stages: ['判重', '上传', '登记'] });
  let ok = 0, fail = 0, skip = 0;
  /* V10.29.3: COS 失败不再静默。旧代码 catch 后只 console.warn, 用户看到"上传完成",
   * 实际文件躺在飞书里、COS 里没有 —— 这正是"组长说传不进 COS 但界面没报错"的由来。 */
  let cosErrMsg = '', cosDown = false, cosFallback = 0;
  const MP = _mp();
  const folderName = (MP && typeof MP.folderNameForVehicle === 'function')
    ? MP.folderNameForVehicle(v) : _safeBase(v.display);
  /* 飞书通道上下文: 惰性初始化 + 失败熔断(批内只撞一次墙) */
  let fsCtx = null, fsDown = false, fsErrMsg = '';
  const fsDirCache = {};
  async function ensureFeishuCtx(){
    if(fsCtx) return fsCtx;
    if(!feishuReady) throw new Error('缺少飞书上传接口');
    if(fsDown) throw new Error(fsErrMsg || '飞书通道不可用');
    try{
      if(!window.FeishuAPI || typeof window.FeishuAPI.getTenantToken !== 'function') throw new Error('FeishuAPI 未加载');
      const token = await window.FeishuAPI.getTenantToken();
      const root = await _dataRoot(token);
      if(!root) throw new Error('数据文件夹不可用');
      fsCtx = { token: token, root: root };
      return fsCtx;
    }catch(e){
      fsDown = true;
      fsErrMsg = (e && e.message) || String(e);
      throw e;
    }
  }
  async function ensureFeishuDir(topName){
    if(fsDirCache[topName]) return fsDirCache[topName];
    const ctx = await ensureFeishuCtx();
    const topToken = await _ensureFolder(ctx.token, ctx.root, topName);
    const dirToken = await _ensureFolder(ctx.token, topToken, folderName);
    fsDirCache[topName] = dirToken;
    return dirToken;
  }
  const hi = _hashIndex();
  /* V10.35.31 需求5: 替换文件时"选一张库里已有的图"是正常意图, 不能按普通上传当重复丢掉。
   * acceptDuplicate 打开后, 命中的既有资产会被记进 reusePaths, 由替换流程决定它能否当新目标;
   * 普通上传(默认)行为逐字节保持原样: 跳过并计入 skip。 */
  const acceptDup = !!(opts && opts.acceptDuplicate);
  const reusePaths = [], addedPaths = [];
  try{
    let _idx = 0;
    for(const file of files){
      _idx++;
      const _pct = Math.min(96, Math.round((_idx - 1) / total * 92) + 2);
      if(P){
        P.set(_pct, '正在上传 ' + _idx + '/' + total + ' · ' + ((file.name || '').slice(-28) || '文件'));
        if(_idx === 1) P.stage('判重', 'done');
        P.stage('上传', 'active');
      }
      /* 空文件直接跳过: 飞书 upload_all 明确禁止空文件(1061002), 让它去撞接口只会白报错 */
      if(!file.size){ fail++; if(errList.length < 3) errList.push((file.name || '未命名') + '：文件为空(0 字节)'); continue; }
      const isVideo = /^video\//.test(file.type || '') || /\.(mp4|mov|m4v|webm|avi|mkv)$/i.test(file.name || '');
      const topName = isVideo ? 'vehicle_videos' : 'vehicle_images';
      try{
        /* P1 判重: 同名同内容(首尾采样哈希)已传过 → 直接跳过, 不再上传第二份 */
        const hash = await _fileContentHash(file);
        const seen = hi[hash];
        if(seen && !isTrashed(seen) && !isPurged(seen)){
          if(acceptDup){
            reusePaths.push(seen);
            if(P) P.set(_pct, '复用资源库已有文件 ' + _idx + '/' + total);
            continue;
          }
          skip++;
          if(P) P.set(_pct, '已跳过重复文件 ' + _idx + '/' + total);
          continue;
        }
        const seq = mediaPathsFor(v, isVideo ? 'video' : 'photo').length + 1;
        const ext = (/\.([a-z0-9]+)$/i.exec(file.name || '') || [])[1];
        /* 文件名用内容哈希(不是时间戳): 同一文件重复上传得到同一名字, 云端幂等 */
        const fileName = _safeBase(v.display) + (isVideo ? '_v' : '_p') + seq + '_' +
          hash + '.' + (ext ? ext.toLowerCase() : (isVideo ? 'mp4' : 'jpg'));
        const rel = (MP && typeof MP.photoRelPath === 'function')
          ? (isVideo ? MP.videoRelPath(folderName, fileName) : MP.photoRelPath(folderName, fileName))
          : topName + '/' + folderName + '/' + fileName;
        /* V10.29.2: COS 主源可用时优先直传 COS; 失败/未配置自动回退飞书通道。
         * 未配置时(_cosReady()===false)直接走原飞书分支, 行为与旧版逐字节等价。
         * V10.29.3 三点修订:
         *  a) key 统一走 TCG_COS.buildKey —— 视频必须落 media-library/baseline/tcgv_<hash>.mp4,
         *     旧代码按 videoRelPath 写成 vehicle_videos/…, 与删除脚本/播放映射的契约不一致;
         *  b) 登记 path 与实际写入的 COS key 保持一致, 否则删除/预览会指向不存在的对象;
         *  c) 同一批次里凭证类失败只试一次(cosDown 熔断), 不逐个文件重复撞墙。 */
        let useCos = false, fileToken = '', cosKey = '';
        /* V10.31.0(用户第15.3条): 双通道收敛到 UploadCenter —— 资源库这里只表达
         * "优先 COS, 失败回退飞书"的意图, 就绪判定/上传/错误翻译/结果结构由统一通道负责。
         * 改造前 COS 与飞书各写一套判定与报错, 才会出现"资源库能传、同步中心报错"的分裂。 */
        const UC = (window.UploadCenter && typeof window.UploadCenter.upload === 'function') ? window.UploadCenter : null;
        /* V10.31.1 健壮性: UploadCenter 是"策略层", 不能被当成"依赖层"。
         * 若该脚本因缓存/加载失败缺失, 旧行为(COS 直传)必须仍然可用, 否则能力直接退化到飞书。
         * cosReady 判定: 有 UC 用 UC 的统一判定, 无 UC 退回本模块 _cosReady()。 */
        const _cosReadyNow = UC ? UC.cosReady() : (_cosReady() && !!window.TCG_COS && typeof window.TCG_COS.upload === 'function');
        if(!cosDown && _cosReadyNow){
          let _key = rel;
          try{
            _key = (typeof window.TCG_COS.buildKey === 'function')
              ? (isVideo
                  ? window.TCG_COS.buildKey({ category: 'video', name: fileName, assetName: 'tcgv_' + hash + '.mp4' })
                  : window.TCG_COS.buildKey({ category: 'photo', relPath: rel, name: fileName, vehicle: v }))
              : rel;
          }catch(kErr){ _key = rel; }
          if(UC){
            const r1 = await UC.upload({ blob: file, name: fileName, kind: isVideo ? 'video' : 'photo',
                                         prefer: 'cos', cosKey: _key, relPath: rel });
            if(r1.ok){
              useCos = true;
              cosKey = r1.path || _key;
            }else{
              const m = r1.error || 'COS 上传失败';
              if(!cosErrMsg) cosErrMsg = m;
              /* 身份/端点/网络类失败对整个批次都成立, 熔断避免 N 次无效重试 */
              if(/TCG_COS|STS|linkKey|凭证|网络|超时|vendor|SDK|未启用|令牌|未加载/i.test(m)) cosDown = true;
              console.warn('[资源库] COS 上传失败, 回退飞书', file.name, m);
            }
          }else{
            /* 降级路径: 统一通道缺失时直连 COS, 与 V10.30.x 行为等价 */
            try{
              await window.TCG_COS.upload({ key: _key, blob: file, mime: file.type || (isVideo ? 'video/mp4' : 'image/jpeg') });
              useCos = true; cosKey = _key;
            }catch(eCos){
              const m = 'COS 上传失败: ' + ((eCos && eCos.message) || eCos || '未知错误');
              if(!cosErrMsg) cosErrMsg = m;
              cosDown = true;
              console.warn('[资源库] COS 直传失败(降级路径), 回退飞书', file.name, m);
            }
          }
        }
        const rowPath = useCos ? (cosKey || rel) : rel;
        if(!useCos && cosErrMsg) cosFallback++;
        if(!useCos){
          /* V10.30.0: 飞书上下文惰性获取；失败会熔断, 后续文件不再重复撞墙 */
          const dirToken = await ensureFeishuDir(topName);
          const ctx2 = await ensureFeishuCtx();
          if(UC){
            const r2 = await UC.upload({ blob: file, name: fileName, kind: isVideo ? 'video' : 'photo',
                                         prefer: 'feishu', folderToken: dirToken, token: ctx2.token, relPath: rel });
            if(!r2.ok) throw new Error(r2.error || '飞书拒绝上传');
            fileToken = r2.fileToken || '';
          }else{
            /* V10.31.1: 降级路径也必须有真实上限校验，否则 >20MB 视频会传到一半才失败 */
            if(typeof feishuTooLarge==='function'&&feishuTooLarge(file.size)){
              throw new Error(feishuTooLargeText(file.size));
            }
            const res = await httpUploadFileSmart({ token: ctx2.token, fileName: fileName, folderToken: dirToken, blob: file });
            if(!res || res.code !== 0) throw new Error((typeof feishuErrText==='function'?feishuErrText(res):'') || (res && res.msg) || '飞书拒绝上传');
            fileToken = (res && res.data && res.data.file_token) || '';
          }
        }
        /* 单一真源: 只登记到媒体登记表, 不写回车型 photoPaths/videoPaths。
         * 序号按合并视图计算, 保证文件名不重复; 车型 payload 全程不动。 */
        if(!registryAdd({ path: rowPath, kind: isVideo ? 'video' : 'photo', vehicleId: v.id, display: v.display, source: useCos ? 'upload-cos' : 'upload' })){
          /* P1 失败回滚: 本地登记失败 → 删掉刚上传的云端文件, 避免孤儿 */
          try{
            if(useCos && window.TCG_COS && typeof window.TCG_COS.remove === 'function'){
              await window.TCG_COS.remove(_cosKeyFor(rowPath));
            }else if(fileToken && window.FeishuAPI && typeof window.FeishuAPI.driveDeleteFile === 'function'){
              await window.FeishuAPI.driveDeleteFile(fileToken);
            }
          }catch(e2){ console.warn('[资源库] 回滚删除失败', e2); }
          throw new Error('媒体登记表写入失败');
        }
        hi[hash] = rowPath;
        _hashSave(hi);
        if(!_cloud) _cloud = { at: Date.now(), checked: false, photos: 0, videos: 0, byPath: {}, orphans: [] };
        if(!_cloud.byPath) _cloud.byPath = {};
        _cloud.byPath[rowPath] = { name: fileName, token: '', size: file.size || 0, folder: folderName };
        if(isVideo) _cloud.videos = (_cloud.videos || 0) + 1;
        else _cloud.photos = (_cloud.photos || 0) + 1;
        _data.assets.unshift({
          path: rowPath,
          kind: isVideo ? 'video' : 'photo',
          kindLabel: isVideo ? '视频' : '照片',
          status: folderName === '_共享' ? 'shared' : 'ok',
          sizeText: humanSize(file.size),
          vehicleText: v.display || '',
          vehicles: [{ id: v.id, display: v.display }],
          cloudState: 'present'
        });
        ok++;
        addedPaths.push(rowPath);
      }catch(err){
        fail++;
        const _m = (err && err.message) || String(err);
        if(errList.length < 3) errList.push((file.name || '未命名') + '：' + _m);
        console.warn('[资源库] 上传失败', file.name, err);
      }
      /* 文件间让位: 给浏览器/WebView 一个释放上一份 Blob 与 base64 的时机,
       * 降低连续大文件上传时的内存峰值(用户反馈的"同步媒体崩溃") */
      await new Promise(function(r){ setTimeout(r, 0); });
    }
  }catch(e){
    if(P) P.fail('上传中断', (e && e.message) || e);
    else _toast('上传失败: ' + ((e && e.message) || e));
    render();
    return { ok: ok, fail: fail + 1, skip: skip, reuse: reusePaths, added: addedPaths, error: (e && e.message) || String(e) };
  }
  if(P) P.stage('登记', 'done');
  const _sum = ok + ' 个成功' + (skip ? ('，' + skip + ' 个重复已跳过') : '') + (fail ? ('，' + fail + ' 个失败') : '');
  const _detail = [];
  if(cosFallback) _detail.push(cosFallback + ' 个文件 COS 直传失败，已改存飞书' + (cosErrMsg ? ('（' + cosErrMsg.slice(0, 120) + '）') : ''));
  if(errList.length) _detail.push('失败明细：\n· ' + errList.join('\n· '));
  if(ok || skip){
    if(P) P.success('资源上传完成：' + _sum, _detail.join('\n'));
    else _toast('上传完成 ' + ok + ' 个' + (skip ? ('，跳过重复 ' + skip + ' 个') : '') + (fail ? ('，失败 ' + fail + ' 个') : ''));
  }else{
    if(P) P.fail('资源上传失败（' + fail + ' 个）', _detail.join('\n') || (cosErrMsg || '全部文件未能上传'));
    else _toast('上传失败' + (cosErrMsg ? ('：' + cosErrMsg) : ''));
  }
  /* 全部成功: 1.2s 后自动收起; 有失败: 保持弹窗, 让组长看完失败明细再关 */
  if(P && !fail) setTimeout(function(){ if(P.isOpen && P.isOpen()) P.close(); }, 1200);
  if(ok) _scheduleRegistrySync();
  render();
  return { ok: ok, fail: fail, skip: skip, cosErrMsg: cosErrMsg, reuse: reusePaths, added: addedPaths };
}

/* ============================================================
 * 媒体回收站（V10.28.0 / P0：删除必须可恢复）
 * ------------------------------------------------------------
 * 旧行为: deleteCloud 直接 driveDeleteFile 并解除引用, 弹窗写死"不可恢复"。
 * 现行为: 删除 = 回收站记录 + 媒体登记表墓碑(渲染层隐藏), 云端文件保留;
 *   回收站里「恢复」只摘墓碑,「彻底删除」才真正调 driveDeleteFile。
 * 记录独立存 localStorage(tcg_media_trash), 与车型数据解耦:
 *   车型被删后记录仍在; 墓碑随登记表增量上云, 其他设备也会同步隐藏。
 * ============================================================ */
const TRASH_KEY = 'tcg_media_trash';
let _trashStoreCache = null;
let _trashMode = false;
/* V10.35.20 需求2: 回收站是否由"我的"页进入 —— 决定退出时回到"我的"还是资源库正常视图 */
let _trashBackToMy = false;
/* V10.35.21: 历史媒体引用待统一的条数(只在界面提示, 不静默改数据) */
let _refNormPending = 0;

function _videoLike(path){ return /\.(mp4|mov|m4v|webm|avi|mkv)$/i.test(String(path || '')); }

function _trashStore(){
  if(_trashStoreCache) return _trashStoreCache;
  try{
    const raw = (typeof localStorage !== 'undefined') ? localStorage.getItem(TRASH_KEY) : null;
    const list = raw ? JSON.parse(raw) : [];
    _trashStoreCache = Array.isArray(list) ? list.filter(Boolean) : [];
  }catch(e){ _trashStoreCache = []; }
  return _trashStoreCache;
}
function _trashSave(){
  try{
    if(typeof localStorage !== 'undefined') localStorage.setItem(TRASH_KEY, JSON.stringify(_trashStore()));
  }catch(e){}
}
function trashEntries(){ return _trashStore().filter(function(t){ return t && !t.purged; }); }
function trashCount(){ return trashEntries().length; }
function isTrashed(path){ return !!path && trashEntries().some(function(t){ return t.path === path; }); }
function isPurged(path){ return !!path && _trashStore().some(function(t){ return t.path === path && t.purged; }); }
function trashRecord(path){ return trashEntries().find(function(t){ return t.path === path; }) || null; }

/** 当前仍在引用该路径的车型(基线引用 + 登记表归属) */
function _ownersOf(path, opts){
  /* V10.33.2 修复「车型删媒体后重开复活」:
   * 登记表行的 vehicleId 在写墓碑之前**恒等于本车**, 若把它算成 owner,
   * 编辑页删独享媒体时永远被判成"共享媒体"→ 跳过墓碑/硬删 → mediaPathsFor()
   * 又把登记表里的 extra 路径合并回车型视图 → 用户重开看到媒体还在。
   * 因此共享判定默认只看车型基线引用; opts.baselineOnly=true 时跳过登记表回看。 */
  const out = _vehicles().filter(function(v){
    return (v.photoPaths || []).indexOf(path) >= 0 || (v.videoPaths || []).indexOf(path) >= 0;
  }).map(function(v){ return { id: v.id, display: v.display }; });
  if(opts&&opts.baselineOnly)return out;
  const reg = registryRow(path);
  if(reg && reg.vehicleId != null && !out.some(function(o){ return String(o.id) === String(reg.vehicleId); })){
    const v = _vehicles().find(function(x){ return String(x.id) === String(reg.vehicleId); });
    out.push({ id: v ? v.id : reg.vehicleId, display: v ? v.display : (reg.display || '') });
  }
  return out;
}

/** 移入回收站(幂等); 只记台账, 不动云端文件 */
function moveToTrash(path, reason, kind, owners){
  if(!path) return null;
  const list = _trashStore();
  const hit = list.find(function(t){ return t.path === path && !t.purged; });
  if(hit) return hit;
  const rec = {
    path: path,
    kind: kind || (_videoLike(path) ? 'video' : 'photo'),
    reason: reason || 'user',
    at: Date.now(),
    name: String(path).split('/').pop(),
    vehicles: owners || _ownersOf(path)
  };
  list.push(rec); _trashSave();
  return rec;
}
function dropTrash(path){
  const list = _trashStore();
  const i = list.findIndex(function(t){ return t.path === path; });
  if(i >= 0){ list.splice(i, 1); _trashSave(); }
}
function markPurged(path){
  const list = _trashStore();
  const rec = list.find(function(t){ return t.path === path && !t.purged; });
  if(rec){ rec.purged = true; rec.purgedAt = Date.now(); _trashSave(); }
  return rec || null;
}

/** 恢复: 摘掉登记表墓碑即可重新可见; 车型 payload 全程不动 */
function restoreFromTrash(path){
  const rec = trashRecord(path);
  if(!rec){ _toast('回收站中没有该文件'); return false; }
  const P = _prog();
  if(P) P.open({ title: '恢复媒体', subtitle: rec.name || String(path).split('/').pop(), stages: ['摘除墓碑', '刷新资源库'] });
  registryRestore(path);
  dropTrash(path);
  _scheduleRegistrySync();
  render();
  /* V10.35.20 需求5: 恢复后详情页徽标/COS 列表/我的角标一起跟上 */
  try{ notifyMediaChange('trash-restore'); }catch(e){}
  _toast('已恢复');
  if(P){ P.stage('摘除墓碑', 'done'); P.stage('刷新资源库', 'done'); P.success('已恢复', '「' + (rec.name || String(path).split('/').pop()) + '」已回到资源库'); }
  return true;
}

/** 彻底删除: 必须拿到云端句柄, 否则拒绝(避免只删记录、留死文件) */
/**
 * 硬删除: 二次确认后立即隐藏, 并排队清理 COS / GitHub / 飞书云盘。
 * 顺序要点: 先写队列再做任何网络操作 —— 队列是唯一可靠通道,
 * 飞书删除只是"顺手提前", 失败也不影响后台作业最终把文件清掉。
 */
function hardDelete(path){
  if(!_canEdit()){ _toast('仅组长可硬删除'); return; }
  const cf = _cloud && _cloud.byPath && _cloud.byPath[path];
  const asset = allAssets().find(function(a){ return a.path === path; });
  const kind = (asset && asset.kind) || (_videoLike(path) ? 'video' : 'photo');
  const name = (cf && cf.name) || String(path).split('/').pop();
  const doPurge = function(){ runHardDelete(path, kind); };
  if(typeof showConfirm === 'function'){
    showConfirm('彻底删除',
      '「' + name + '」将从资源库彻底删除，不可恢复；COS、GitHub 与飞书云盘会在后台同步清理（约 15 分钟内）。',
      doPurge);
  }else if(window.confirm && window.confirm('彻底删除「' + name + '」？此操作不可恢复。')){
    doPurge();
  }else{
    _toast('需要确认后才能彻底删除');
  }
}

/**
 * 硬删除落地: 队列 + 回收站审计记录 + 墓碑 + 真实云端提交。
 *
 * V10.33.4【真修复: 「已排队」不等于「已提交」】
 * 旧实现写完 localStorage 就把进度条标成「云端清理 done」并 success,
 * 队列上云是 3 秒后 fire-and-forget 的 _scheduleDeleteQueueSync,
 * 失败只 console.warn —— 用户看到成功, 云端队列里根本没有这条请求,
 * CI 于是「待处理 0 条」, COS 对象纹丝不动。现在:
 *   ① 立即 await deleteQueueSync(), 拿到 ok/submitted/reason;
 *   ② COS 即时删除 await 且带超时, 失败原因写进结果;
 *   ③ 只有「队列真提交成功」才标云端清理 done; 否则进度条 fail 并给出可执行原因。
 * @returns {Promise<{ok:boolean, submitted:boolean, cos:boolean|null, reason:string}>}
 */
async function runHardDelete(path, kind){
  const owners = _ownersOf(path);
  const cf = _cloud && _cloud.byPath && _cloud.byPath[path];
  const _name = (cf && cf.name) || String(path).split('/').pop();
  const P = _prog();
  const out = { ok: false, submitted: false, cos: null, reason: '' };
  if(P) P.open({ title: '彻底删除媒体', subtitle: _name, stages: ['写入删除队列', '本地隐藏', 'COS 对象', '云端队列'] });
  enqueueHardDelete(path, kind, owners);
  if(P){ P.stage('写入删除队列', 'done'); P.stage('本地隐藏', 'active'); P.set(35, '正在从资源库移除…'); }
  /* 审计: 回收站保留一条 purged 记录(不可恢复, 但能看到"谁在何时彻底删了什么") */
  moveToTrash(path, 'hard_delete', kind, owners);
  markPurged(path);
  registryPurge(path);
  /* V10.33.3 三方打通: 彻底删除不可恢复, 必须同时把车型 payload 里的引用摘掉,
   * 否则车型/云端快照/web-data 会永久留着死引用(墓碑只能在本机视图层遮挡)。 */
  detachVehicleRefs(path);
  _cloudForget(path);
  closeDeleteChoice();
  closePreview();
  render();
  _toast('已从本机移除，正在提交云端清理…');
  if(P){ P.stage('本地隐藏', 'done'); P.stage('COS 对象', 'active'); P.set(55, '正在删除 COS 对象…'); }
  _scheduleRegistrySync();

  /* 1) COS 对象: 立即删并用 HEAD 复核(不是看 remove 是否抛错)
   *    V10.33.5 根因: 视频引用路径 != COS 对象键, 旧代码删的是不存在的 key,
   *    404 被 remove 当成功 → 桶里对象一直活着, 界面却显示已删除。 */
  const cosKey = _cosKeyFor(path);
  out.cosKey = cosKey;
  const cosApplies = (cosKey !== path) || _cosManaged(path);
  if(cosApplies && window.TCG_COS && typeof window.TCG_COS.remove === 'function' && _cosReady()){
    const del = await _cosDeleteVerified(path);
    out.cos = !!del.ok;
    if(del.ok){
      if(P) P.stage('COS 对象', 'done', del.verified ? '已复核不存在' : '已提交删除');
    }else{
      out.reason = del.reason || 'COS 即时删除失败';
      console.warn('[资源库] COS 对象即时删除未成功, 已留给后台队列', out.reason);
      if(P) P.stage('COS 对象', 'done', '已交给后台清理');
    }
    /* V10.33.5: 视频删的是 baseline 里的资产对象, 资源库索引里该条目的 path 是
     * 资产名(tcgv_xxx.mp4)而不是车型引用路径 —— 必须把资产名也登记墓碑,
     * 否则本机/其他设备的资源库仍然显示这条视频("删了还在")。 */
    if(del.ok && cosKey !== path && cosKey.indexOf('media-library/baseline/') === 0){
      const asset = cosKey.split('/').pop();
      try{ registryTombstone(asset, 'cos_asset_alias', owners, 'video'); }catch(e){}
      try{ markPurged(asset); }catch(e){}
    }
  }else{
    if(P) P.stage('COS 对象', 'done', cosApplies ? '当前身份无 COS 直删权限' : '非 COS 托管');
  }

  /* 2) 云端队列: 同步等待真实上传结果, 不再 fire-and-forget */
  if(P){ P.stage('云端队列', 'active'); P.set(80, '正在提交云端清理队列…'); }
  let q;
  try{ q = await deleteQueueSync(); }
  catch(e){ q = { ok: false, submitted: false, pending: deleteQueuePending().length, reason: ((e && e.message) || e) }; }
  out.submitted = !!(q && q.ok && q.submitted);
  out.ok = !!(q && q.ok);
  if(!q || !q.ok) out.reason = (out.reason ? out.reason + '；' : '') + '云端队列未提交: ' + ((q && q.reason) || '未知原因');
  const pending = (q && typeof q.pending === 'number') ? q.pending : deleteQueuePending().length;

  /* 3) 飞书云盘: 尽力而为, 失败不影响队列兜底 */
  if(cf && cf.token && window.FeishuAPI && typeof window.FeishuAPI.driveDeleteFile === 'function'){
    try{ await window.FeishuAPI.driveDeleteFile(cf.token); }
    catch(e){ console.warn('[资源库] 飞书文件即时删除失败, 已留给后台队列', e && e.message); }
  }

  _markMediaCloudAt();
  if(q && q.ok){
    if(P){
      P.stage('云端队列', 'done');
      P.success('已彻底删除', out.submitted
        ? '「' + _name + '」已移除；COS 对象' + (out.cos === true ? '已删除' : '已交给后台清理') + '，云端队列已提交（15 分钟内完成核验）'
        : '「' + _name + '」已移除；云端队列已是最新，无需重提');
    }
    _toast('已彻底删除，云端队列已提交');
    _scheduleDeleteQueueSync();   // 顺手再对一次，收敛多端并发
  }else{
    const msg = '「' + _name + '」已从本机移除，但云端清理未提交：' + (out.reason || '未知原因');
    if(P) P.fail('云端清理未提交', msg + '\n本机仍有 ' + pending + ' 项待提交，联网或切回组长身份后点「重试云端清理」');
    _toast('云端清理未提交：' + (out.reason || '未知原因'));
  }
  return out;
}

/** 队列滞留项一键重提(资源库/回收站入口用), 真实回传结果 */
async function retryDeleteQueue(){
  const r = await deleteQueueSync();
  if(r && r.ok){
    _toast(r.submitted ? '云端清理队列已重新提交' : '云端队列已是最新');
  }else{
    _toast('仍未能提交：' + ((r && r.reason) || '未知原因'));
  }
  return r;
}

/** 云端实测结果里移除一个路径(不影响后端, 只对齐本次会话的计数) */
function _cloudForget(path){
  if(!_cloud) return;
  _cloud.orphans = (_cloud.orphans || []).filter(function(a){ return a.path !== path; });
  delete _cloud.byPath[path];
  const sp = _splitPath(path);
  if(sp && sp.top === 'vehicle_videos') _cloud.videos = Math.max(0, (_cloud.videos || 1) - 1);
  else _cloud.photos = Math.max(0, (_cloud.photos || 1) - 1);
}

function purgeFromTrash(path){
  if(!_canEdit()){ _toast('仅组长可彻底删除'); return; }
  const rec = trashRecord(path);
  if(!rec){ _toast('回收站中没有该文件'); return; }
  const cf = _cloud && _cloud.byPath && _cloud.byPath[path];
  /* V10.29.2: COS 托管资产直接删 COS 对象, 不需要飞书文件句柄 */
  const cosManaged = _cosManaged(path);
  if(!cosManaged && (!cf || !cf.token)){ _toast('请先点「核对云端」取得文件句柄，再彻底删除'); return; }
  const name = (cf && cf.name) || rec.name || path;
  const doPurge = async function(){
    const P = _prog();
    if(P) P.open({ title: '彻底删除云端文件', subtitle: name, timeoutMs: 300000, stages: ['删除云端对象', '写入墓碑', '刷新资源库'] });
    try{
      if(P){ P.stage('删除云端对象', 'active'); P.set(20, '正在删除云端对象…'); }
      if(cosManaged && window.TCG_COS && typeof window.TCG_COS.remove === 'function'){
        /* V10.33.5: 回收站这条入口同样要换算真实键并 HEAD 复核,
         * 否则视频仍是"弹窗显示已彻底删除, 桶里对象还在"。 */
        if(!_cosReady()) throw new Error('当前身份无 COS 直删权限, 请让组长操作');
        const cosKey = _cosKeyFor(path);
        const del = await _cosDeleteVerified(path);
        if(!del.ok) throw new Error(del.reason || ('COS 删除未完成: ' + cosKey));
        if(cosKey !== path && cosKey.indexOf('media-library/baseline/') === 0){
          const asset = cosKey.split('/').pop();
          try{ markPurged(asset); }catch(e2){}
          try{ registryTombstone(asset, 'cos_asset_alias', [], 'video'); }catch(e2){}
        }
      }else{
        await window.FeishuAPI.driveDeleteFile(cf.token);
      }
      if(P){ P.stage('删除云端对象', 'done'); P.stage('写入墓碑', 'active'); P.set(70, '正在写入墓碑并刷新…'); }
      markPurged(path);
      /* 保留一条"已清理"墓碑, 防止旧设备的快照把它合并回来 */
      registryPurge(path);
      /* V10.35.17【三向闭环】回收站彻底删除与资源库彻底删除必须同构：
       * 只删 COS 对象 + 写墓碑，仓库里的 vehicle_images 文件、media_library.json
       * 索引和车型镜像仍留着死引用；其他设备/新装会把它重新显示出来。
       * 这里补投硬删队列，让后台 CI 把仓库/索引/映射一起收敛。 */
      try{ enqueueHardDelete(path, rec.kind || _cosKindOf(path), rec.vehicles || _ownersOf(path)); }
      catch(e){ console.warn('[资源库] 回收站彻底删除补投队列失败', e && e.message); }
      detachVehicleRefs(path);
      _cloudForget(path);
      render();
      try{ _scheduleDeleteQueueSync(); }catch(e){}
      _scheduleRegistrySync();
      _toast('已彻底删除云端文件');
      if(P){ P.stage('写入墓碑', 'done'); P.stage('刷新资源库', 'done'); P.success('已彻底删除', '「' + name + '」云端文件已永久删除'); }
    }catch(e){
      _toast('彻底删除失败: ' + ((e && e.message) || e));
      if(P) P.fail('彻底删除失败: ' + ((e && e.message) || e), e);
    }
  };
  if(typeof showConfirm === 'function'){
    showConfirm('彻底删除', '「' + name + '」将从云端永久删除，不可恢复。', doPurge);
  }else if(window.confirm && window.confirm('永久删除「' + name + '」？')){
    doPurge();
  }
}

/** 车型删除级联: 独享媒体入回收站, 共享媒体保持不动 */
/**
 * V10.31.2 需求3【编辑页移除媒体 → 云端必须同步删除】
 * 旧行为: 编辑车型时删掉一张已上云照片, 只是把它从 photoPaths 里去掉;
 *   云端文件、media_registry 记录、资源库条目全都还在, 于是
 *   ① 云盘越用越满(残留文件没人清) ② 资源库里出现"无归属"的幽灵图
 *   ③ 组员端拉到旧 payload 仍能显示该图 —— 表现就是"删了没同步到云端"。
 * 本函数在车型保存后对比新旧媒体集合, 对"被移除且已无任何车型引用"的路径
 *   写墓碑 + 入回收站 + 投递云端硬删除队列(COS/飞书/GitHub 由后台工作流清理)。
 * 仍被其它车型引用的共享媒体只解除本车引用, 绝不删文件。
 * @param {number|string} id 车型 id
 * @param {Array<string>} removedPaths 本次保存中被移除的旧媒体路径
 * @returns {number} 已投递云端清理的条数
 */
function onVehicleMediaRemoved(id, removedPaths){
  if(!Array.isArray(removedPaths) || !removedPaths.length) return 0;
  const v = _vehicles().find(function(x){ return String(x.id) === String(id); });
  const owner = v ? [{ id: v.id, display: v.display }] : [{ id: id, display: '' }];
  let queued = 0, sharedKept = 0;
  removedPaths.forEach(function(p){
    if(!_isMediaPath(p)) return;                 // base64 新图/空值: 从未上云, 无需处理
    const kind = _videoLike(p) ? 'video' : 'photo';
    /* V10.33.2: 共享判定只认"车型基线里还有谁引用", 且排除本车 ——
     * 否则登记表残存的 vehicleId 会把本车算成 owner, 独享媒体永远删不掉。 */
    const owners = _ownersOf(p,{baselineOnly:true}).filter(function(o){ return String(o.id) !== String(id); });
    if(owners.length > 0){ sharedKept++; return; }  // 共享媒体: 只解除本车引用
    moveToTrash(p, 'vehicle_edit_remove', kind, owner);
    registryTombstone(p, 'vehicle_edit_remove', owner, kind);
    enqueueHardDelete(p, kind, owner);           // 云端对象交给后台删除队列(15分钟内)
    queued++;
  });
  if(queued){
    try{ _scheduleRegistrySync(); _scheduleDeleteQueueSync(); }catch(e){ console.warn('[媒体] 移除同步调度失败', e); }
  }
  if(sharedKept) console.info('[媒体] '+sharedKept+' 项为共享媒体, 仅解除本车引用');
  return queued;
}

function trashVehicleMedia(id, display){
  const v = _vehicles().find(function(x){ return String(x.id) === String(id); });
  if(!v) return 0;
  let n = 0;
  [['photoPaths', 'photo'], ['videoPaths', 'video']].forEach(function(pair){
    (v[pair[0]] || []).forEach(function(p){
      if(!_isMediaPath(p)) return;
      const owners = _ownersOf(p);
      if(owners.length <= 1){
        moveToTrash(p, 'vehicle_cascade', pair[1], owners.length ? owners : [{ id: v.id, display: display || v.display }]);
        registryTombstone(p, 'vehicle_cascade', owners.length ? owners : [{ id: v.id, display: display || v.display }], pair[1]);
        n++;
      }
    });
  });
  return n;
}

function toggleTrash(){
  /* V10.35.20 需求2: 关闭动作统一走 exitTrash(), 保留"来自我的页则回我的页"语义 */
  if(_trashMode){ exitTrash(); return; }
  _trashMode = true;
  _trashBackToMy = false;
  _page = 0;
  render();
}

function trashRowHtml(t){
  const reason = t.reason === 'vehicle_cascade' ? '车型删除级联' : '手动删除';
  /* V10.35.24 需求4: 回收站行显示**当前真实引用**, 不是入队那一刻的快照。
   * 软删除不动车型 payload, 所以这里多数情况仍能查到车型 —— 让组长一眼看出
   * "这张图其实还在车型详情里", 避免以为删了没生效。快照只在已无引用时兜底展示。 */
  const _live = _ownersOf(t.path, { baselineOnly: true }) || [];
  const vs = _live.length
    ? ('仍被 ' + _live.map(function(x){ return x.display || ('车型 ' + x.id); }).join('、') + ' 引用')
    : ((t.vehicles || []).length
        ? ((t.vehicles || []).map(function(x){ return x && (x.display || x.id); }).filter(Boolean).join('、') + '（已无引用）')
        : '无车型引用');
  const when = new Date(t.at || Date.now());
  /* V10.31.2 需求2: 回收站每一行也带缩略图 —— 之前只有文件名+路径文字,
   * 现场根本认不出是哪张图; 软删除只解除引用不删文件, 所以这里仍可出图,
   * 真读不到时由 mediaThumbBox 的 onerror 降级为"无图"占位, 不会留破图。 */
  const _tb = (typeof mediaThumbBox === 'function')
    ? mediaThumbBox(t.path, {boxCls:'w-11 h-11 rounded-lg overflow-hidden bg-gray-100 shrink-0 relative', imgCls:'w-full h-full object-cover'})
    : '';
  return '<div class="bg-white rounded-xl p-3 flex items-start gap-2">' +
    _tb +
    '<div class="flex-1 min-w-0">' +
      '<div class="text-[13px] font-medium text-gray-800 truncate">' + esc(t.name || t.path) + '</div>' +
      '<div class="text-[11px] text-gray-400 mt-0.5 truncate">' + esc(t.path) + '</div>' +
      '<div class="text-[11px] text-gray-400 mt-0.5">' + reason +
        (vs ? (' · ' + esc(vs)) : '') + ' · ' + when.toLocaleString() + '</div>' +
    '</div>' +
    '<button onclick="MediaLibrary.restoreFromTrash(\'' + esc(t.path) + '\')" ' +
      'class="px-2 py-1 text-xs text-blue-600 shrink-0">恢复</button>' +
    '<button onclick="MediaLibrary.purgeFromTrash(\'' + esc(t.path) + '\')" ' +
      'class="px-2 py-1 text-xs text-red-500 shrink-0">彻底删除</button>' +
  '</div>';
}

function trashHtml(){
  const list = trashEntries();
  const purged = _trashStore().filter(function(t){ return t && t.purged; }).length;
  const pending = deleteQueuePending().length;
  return '<div class="px-4 mt-3">' +
    '<div class="rounded-xl bg-amber-50 text-amber-800 text-[11px] leading-relaxed px-3 py-2">' +
      '回收站只解除引用，<b>不删除云端文件</b>；「彻底删除」才会真正删文件，' +
      '并按队列同步清理 COS / GitHub / 飞书云盘。共 ' + list.length + ' 项' +
      (purged ? ('，已彻底删除 ' + purged + ' 项') : '') +
      (pending ? ('，待云端清理 ' + pending + ' 项') : '') + '。' +
    '</div>' +
    '<div class="mt-2 space-y-2">' +
      (list.length ? list.map(trashRowHtml).join('')
        : '<div class="text-center text-sm text-gray-400 py-8">回收站是空的</div>') +
    '</div></div>';
}

/* ============================================================
 * 移出资源库: 软删除 / 硬删除（V10.28.4）
 * ------------------------------------------------------------
 * 软删除 = 回收站（只解除引用并隐藏, 文件保留, 可随时恢复）;
 * 硬删除 = 本地立刻隐藏 + 保留回收站审计记录, 并把待清理项写入删除队列
 *   （localStorage tcg_media_delete_queue → 飞书 media_delete_queue.json）。
 *   队列由 .github/workflows/media-hard-delete.yml 定时消费:
 *     COS 对象删除 → 飞书云盘文件删除 → GitHub 照片 git rm / 视频 Release 资产删除
 *     → 重建 media_library.json → 回写队列状态（done/error）。
 * 为什么客户端不直接删 COS/GitHub:
 *   这两处的写权限都在 CI Secrets, 客户端只有飞书凭据; 队列让"删除"变成一次
 *   幂等的后台作业 —— 弱网、离线、App 被杀都不会丢删除意图, 也不会重复删。
 * ============================================================ */
const DELETE_QUEUE_KEY = 'tcg_media_delete_queue';
const DELETE_QUEUE_CLOUD_FILE = 'media_delete_queue.json';
let _delQCache = null;
let _delQTimer = null;
let _delQSyncing = false;   // V10.31.2: 删除队列同步防重入
let _delChoicePath = '';
let _delChoiceName = '';

function _delQStore(){
  if(_delQCache) return _delQCache;
  try{
    const raw = (typeof localStorage !== 'undefined') ? localStorage.getItem(DELETE_QUEUE_KEY) : null;
    const list = raw ? JSON.parse(raw) : [];
    _delQCache = Array.isArray(list) ? list.filter(function(x){ return x && x.path; }) : [];
  }catch(e){ _delQCache = []; }
  return _delQCache;
}
function _delQSave(){
  try{
    if(typeof localStorage !== 'undefined') localStorage.setItem(DELETE_QUEUE_KEY, JSON.stringify(_delQStore()));
    return true;
  }catch(e){ return false; }
}

/** 队列全部条目(按请求时间升序, 便于按序消费) */
function deleteQueueItems(){
  return _delQStore().slice().sort(function(a, b){ return (Number(a.at) || 0) - (Number(b.at) || 0); });
}
/** 待消费条目: pending(新请求) 或 error(上次失败待重试) */
function deleteQueuePending(){
  return deleteQueueItems().filter(function(it){ return it.status !== 'done'; });
}

/**
 * 队列合并(纯函数): 同一路径只留一条。
 *
 * V10.33.4【真修复: 新删除请求被旧 done 记录吞掉】
 * 旧规则「状态优先 done > error > pending, 同状态取较新」的致命后果:
 *   云端留着该路径历史 done 记录 → 用户再次删除同一张图, 本机写入 at 更新的
 *   pending → 合并时 done 胜出 → 上传到云端仍是 done → CI 打印
 *   「共 N 条, 待处理 0 条」→ COS 对象永远不删, App 却已提示「已排队」。
 * 正确语义: **请求时间(at)新者胜**(新意图必须覆盖历史结果);
 *   仅当 at 相同(同一请求的多端副本)才用 done > error > pending 收敛。
 */
function deleteQueueMerge(localList, remoteList){
  const norm = function(x){ return String(x || '').trim().toLowerCase(); };
  const rank = function(it){
    return it && it.status === 'done' ? 3 : (it && it.status === 'error' ? 2 : 1);
  };
  const byId = {};
  [localList, remoteList].forEach(function(list){
    (Array.isArray(list) ? list : []).forEach(function(it){
      if(!it || !it.path) return;
      const p = it.path;
      const cur = byId[p];
      if(!cur){ byId[p] = it; return; }
      const a = Number(it.at) || 0;
      const b = Number(cur.at) || 0;
      if(a > b || (a === b && rank(it) > rank(cur))) byId[p] = it;
    });
  });
  /* norm 仅用于兜底去重(路径大小写/空白差异), 正常路径互不相同 */
  const seen = {};
  return Object.keys(byId).map(function(p){ return byId[p]; }).filter(function(it){
    const k = norm(it.path);
    if(seen[k]) return false;
    seen[k] = true;
    return true;
  });
}

/**
 * 写入一条硬删除请求(幂等: 同一路径只保留一条, 重新删除会把已完成项重置为 pending)。
 * @param {string} path 媒体路径(vehicle_images/... 或 vehicle_videos/...)
 * @param {'photo'|'video'} kind
 * @param {Array} owners 受影响车型(审计用)
 */
function enqueueHardDelete(path, kind, owners){
  if(!path) return null;
  const list = _delQStore();
  const isVideo = kind === 'video' || (!kind && _videoLike(path));
  /* V10.33.4: at 必须严格大于该路径历史记录, 否则设备时钟回拨/两秒内重复删除
   * 会产生 "at 更小" 的新请求, 合并时被旧结果压掉, 删除意图再次丢失。 */
  const prev = list.find(function(it){ return it.path === path; });
  const prevAt = prev ? (Number(prev.at) || 0) : 0;
  const rec = {
    path: path,
    kind: isVideo ? 'video' : 'photo',
    name: String(path).split('/').pop(),
    owners: owners || [],
    status: 'pending',
    tries: 0,
    at: Math.max(Date.now(), prevAt + 1)
  };
  const i = list.findIndex(function(it){ return it.path === path; });
  if(i >= 0) list[i] = rec; else list.push(rec);
  _delQSave();
  return rec;
}

/* V10.33.4: 队列提交状态落盘, 让 UI 能区分「真的提交到云端」与「只写在本机」。
 * 旧版 deleteQueueSync 只返回 true/false 且失败仅 console.warn, 用户侧看到的是
 * "已排队/云端清理 done", 云端队列里其实没有这条请求 —— 就是现场「删不掉」的假象。 */
const DELETE_QUEUE_STATUS_KEY = 'tcg_media_delete_queue_status';
function _delQStatusWrite(patch){
  try{
    if(typeof localStorage === 'undefined') return;
    const prev = JSON.parse(localStorage.getItem(DELETE_QUEUE_STATUS_KEY) || '{}') || {};
    localStorage.setItem(DELETE_QUEUE_STATUS_KEY, JSON.stringify(Object.assign(prev, patch)));
  }catch(e){}
}
/** 最近一次队列提交结果 + 当前滞留数, 供资源库/回收站/删除弹窗展示 */
function deleteQueueStatus(){
  let s = {};
  try{
    if(typeof localStorage !== 'undefined') s = JSON.parse(localStorage.getItem(DELETE_QUEUE_STATUS_KEY) || '{}') || {};
  }catch(e){ s = {}; }
  s.pending = deleteQueuePending().length;
  return s;
}

/**
 * 队列增量上云: 下载 → 并集 → 有变化才上传。
 * V10.33.4: 不再用 bool 糊掉失败原因; 返回 {ok, submitted, pending, reason},
 * 调用方(硬删除 UI/车型保存)据此展示真实结果, 未提交时必须让用户看见。
 */
async function deleteQueueSync(){
  const fail = function(reason){
    _delQStatusWrite({ lastAttemptAt: Date.now(), lastOkAt: null, lastReason: reason, lastSubmitted: false });
    console.warn('[资源库] 删除队列未上云: ' + reason);
    return { ok: false, submitted: false, pending: deleteQueuePending().length, reason: reason };
  };
  if(typeof downloadJsonFromDataFeishu !== 'function' || typeof uploadJsonToDataFeishu !== 'function')
    return fail('当前环境没有飞书数据接口');
  if(!window.FeishuAPI || typeof window.FeishuAPI.getTenantToken !== 'function')
    return fail('飞书接口未就绪');
  if(!_canEdit()) return fail('当前身份没有编辑权限(仅组长可提交云端清理)');
  if(_delQSyncing) return { ok: false, submitted: false, pending: deleteQueuePending().length, reason: '上一次提交仍在进行' };
  _delQSyncing = true;
  try{
    let token = null;
    try{ token = await window.FeishuAPI.getTenantToken(); }
    catch(e){ return fail('飞书鉴权失败: ' + ((e && e.message) || e)); }
    if(!token) return fail('飞书鉴权未返回 token');
    let remote = null;
    try{ remote = await downloadJsonFromDataFeishu(token, DELETE_QUEUE_CLOUD_FILE); }
    catch(e){ return fail('云端队列读取失败(未上传, 避免覆盖其他设备的请求): ' + ((e && e.message) || e)); }
    const remoteItems = (remote && Array.isArray(remote.items)) ? remote.items : [];
    const merged = deleteQueueMerge(_delQStore(), remoteItems);
    _delQCache = merged;
    _delQSave();
    let submitted = false;
    if(JSON.stringify(merged) !== JSON.stringify(remoteItems)){
      try{
        await uploadJsonToDataFeishu(token, DELETE_QUEUE_CLOUD_FILE,
          JSON.stringify({ version: 1, updatedAt: Date.now(), items: merged }));
      }catch(e){
        return fail('队列上传失败: ' + ((e && e.message) || e));
      }
      submitted = true;
      _markMediaCloudAt();   // 云端清理队列变化同样属于"媒体状态变化"
    }
    _delQStatusWrite({
      lastAttemptAt: Date.now(), lastOkAt: Date.now(), lastReason: '',
      lastSubmitted: submitted, lastCount: merged.length
    });
    return { ok: true, submitted: submitted, pending: deleteQueuePending().length, reason: '' };
  }finally{
    _delQSyncing = false;
  }
}

/** 硬删除后合并上云(3 秒防抖); 离线/非组长静默跳过 */
function _scheduleDeleteQueueSync(){
  if(!_canEdit()) return;
  if(_delQTimer) clearTimeout(_delQTimer);
  _delQTimer = setTimeout(function(){
    _delQTimer = null;
    deleteQueueSync().catch(function(e){ console.warn('[资源库] 删除队列同步失败', e); });
  }, 3000);
}

/**
 * V10.35.16【真修复: 飞书不可用时删除队列永不收敛】
 * 旧实现 flushDeleteQueue 只做「把队列同步到飞书」, 由 CI 消费后物理删 COS。
 * 私有化/离线部署(没有飞书 AppSecret)时 deleteQueueSync 恒失败, 队列 100% 停在
 * pending: 用户看到"已排队删除", COS 对象却永远在, 资源库行也一直 pending。
 * 因为 STS 已授予 3 个前缀的 deleteObject, 客户端本就能直删; 这里先直删一次,
 * 删后 HEAD 确认 404 才置 done, 删不掉的(权限/中文 key 签名问题)继续留给 CI。
 * @returns {Promise<number>} 本次直删成功条数
 */
async function _directCosDeletePending(){
  var COS = window.TCG_COS;
  if(!COS || typeof COS.removeObjects !== 'function') return 0;
  if(!_cosReady()) return 0;
  const allow = function(p){ return /^(vehicle_images|vehicle_videos|media-library)\//.test(String(p || '')); };
  const pend = deleteQueuePending().filter(function(it){ return it && allow(it.path); });
  if(!pend.length) return 0;
  let doneN = 0;
  for(let i = 0; i < pend.length; i++){
    const it = pend[i];
    try{
      const r = await COS.removeObjects([it.path]);
      const failed = (r && r.failed) || [];
      if(failed.length) continue;
      /* 判定「确实已不存在」优先用 serverHead（服务端永久密钥 HEAD）。
       * V10.35.16 实测：客户端临时密钥 head 对中文目录 key 会误报 exists:true
       * （对象其实已删，服务端 list/HEAD 均查无此对象），拿它当判据 pending 永不收敛。 */
      let gone = null;
      if(typeof COS.serverHead === 'function'){
        try{
          const sh = await COS.serverHead(it.path);
          gone = !(sh && sh.exists);
        }catch(e){ gone = null; }
      }
      if(gone === null){
        try{
          const h = await COS.head(it.path);
          gone = !(h && h.exists);
        }catch(e){
          const msg = String((e && e.message) || e);
          gone = /404|NoSuchKey|Not Found/i.test(msg);
        }
      }
      if(gone !== true) continue;
      it.status = 'done';
      it.doneAt = Date.now();
      it.doneBy = 'client-cos';
      delete it.reason;
      doneN++;
    }catch(e){
      console.warn('[资源库] 客户端直删失败(继续交给 CI): ' + it.path, e);
    }
  }
  if(doneN){ _delQSave(); }
  return doneN;
}

/** 进入资源库时补一次: 先尝试客户端直删 COS, 再把余下请求补交云端 */
function flushDeleteQueue(){
  if(!deleteQueuePending().length) return Promise.resolve(false);
  return _directCosDeletePending().then(function(){
    if(!deleteQueuePending().length) return false;
    return deleteQueueSync();
  }).catch(function(e){
    console.warn('[资源库] 删除队列补交失败', e);
    return false;
  });
}

/**
 * V10.31.2: 应用备份文件里的媒体台账快照。
 * 备份此前只存车型 payload, 恢复后登记表/回收站/删除队列与备份时刻不一致:
 * 备份时已删的图会因登记表墓碑丢失而"复活", 回收站里能恢复的条目消失,
 * 排队中的云端清理请求也没了。这里按 LWW 合并(不用旧快照覆盖新操作)。
 * @param {{registry?:Object,trash?:Array,deleteQueue?:Array}} snap
 */
function applyBackupSnapshot(snap){
  const out = { registry: 0, trash: 0, queue: 0 };
  if(!snap || typeof snap !== 'object') return out;
  try{
    if(snap.registry && typeof snap.registry === 'object'){
      _regCache = registryMerge(_regStore(), snap.registry);
      _regSave();
      out.registry = Object.keys(snap.registry).length;
    }
  }catch(e){ console.warn('[备份] 登记表合并失败', e); }
  try{
    if(Array.isArray(snap.trash) && snap.trash.length){
      const byPath = {};
      _trashStore().concat(snap.trash).forEach(function(it){
        if(!it || !it.path) return;
        const prev = byPath[it.path];
        if(!prev || (Number(it.at) || 0) >= (Number(prev.at) || 0)) byPath[it.path] = it;
      });
      _trashStoreCache = Object.keys(byPath).map(function(k){ return byPath[k]; });
      _trashSave();
      out.trash = snap.trash.length;
    }
  }catch(e){ console.warn('[备份] 回收站合并失败', e); }
  try{
    if(Array.isArray(snap.deleteQueue) && snap.deleteQueue.length){
      _delQCache = deleteQueueMerge(_delQStore(), snap.deleteQueue);
      _delQSave();
      out.queue = snap.deleteQueue.length;
    }
  }catch(e){ console.warn('[备份] 删除队列合并失败', e); }
  try{ refresh(false); }catch(e){}
  try{ _scheduleRegistrySync(); _scheduleDeleteQueueSync(); }catch(e){}
  return out;
}

/* ---------------- 软/硬删除选择弹层 ---------------- */

/** 详情页发起替换时带上的车型(避免共享媒体再弹一次选车) */
let _replaceOwnerHint = null;

/** 详情页「替换」入口: 已知是哪台车的媒体, 直接锁定归属后走同一条替换链路 */
function detailReplace(path, vehicleId){
  if(!_canEdit()){ _toast('仅组长可替换资源'); return; }
  if(!path){ _toast('未选择资源'); return; }
  _replaceOwnerHint = (vehicleId == null) ? null : vehicleId;
  replaceFlow(path);
}

function ensureDeleteChoice(){
  let el = document.getElementById('ml-delete-choice');
  if(el) return el;
  el = document.createElement('div');
  el.id = 'ml-delete-choice';
  el.className = 'modal-overlay';
  el.innerHTML = '<div class="modal-sheet" style="max-height:78vh">' +
    '<div class="flex items-center justify-between px-4 py-3 border-b border-gray-100">' +
      '<div class="text-sm font-medium">这份媒体要如何处理</div>' +
      '<button onclick="MediaLibrary.closeDeleteChoice()" class="text-gray-400 text-xl leading-none">×</button>' +
    '</div>' +
    '<div class="p-4">' +
      '<div class="text-sm text-gray-800 break-all" id="ml-del-name"></div>' +
      '<div class="text-[11px] text-gray-400 mt-1 break-all" id="ml-del-path"></div>' +
      /* V10.35.24 需求4/5: 共享媒体必须在这里讲清「谁还在用」, 否则组长在资源库移出后,
         去车型详情看到图片还在(软删除不动 payload), 会误判成删除没生效/三端不同步。 */
      '<div id="ml-del-owners" class="hidden mt-3 text-[11px] leading-relaxed rounded-xl bg-amber-50 text-amber-700 px-3 py-2"></div>' +
      '<div class="mt-4 space-y-2">' +
        /* V10.35.30 需求5: 删除前先给「替换」这条路 —— 现场多数"删掉"其实是"传错了",
           换成新文件比删了再补传更省事, 而且旧文件不会丢, 交给回收站决定软删还是硬删。 */
        '<button onclick="MediaLibrary.replaceChosen()" ' +
          'class="w-full py-3 px-3 rounded-xl bg-emerald-50 text-left text-sm text-emerald-700">' +
          '<b>替换文件</b><span class="block text-[11px] text-emerald-500 mt-0.5">换成新的照片/视频；新文件上传成功后，原文件移入回收站，再由你决定软删除或硬删除</span></button>' +
        '<button onclick="MediaLibrary.softDeleteChosen()" ' +
          'class="w-full py-3 px-3 rounded-xl bg-blue-50 text-left text-sm text-blue-700">' +
          '<b>软删除</b><span class="block text-[11px] text-blue-500 mt-0.5">移入回收站，只解除引用；文件保留，可随时恢复</span></button>' +
        '<button onclick="MediaLibrary.hardDeleteChosen()" ' +
          'class="w-full py-3 px-3 rounded-xl bg-red-50 text-left text-sm text-red-700">' +
          '<b>硬删除</b><span class="block text-[11px] text-red-400 mt-0.5">彻底删除；COS、GitHub 与飞书云盘同步清理，不可恢复</span></button>' +
      '</div>' +
    '</div></div>';
  el.addEventListener('click', function(e){ if(e.target === el) closeDeleteChoice(); });
  document.body.appendChild(el);
  return el;
}

/** 「移出资源库」入口: 软/硬两个选项平级, 不设默认 */
function openDeleteChoice(path){
  if(!_canEdit()){ _toast('仅组长可移出资源库'); return; }
  if(!path){ _toast('未选择资源'); return; }
  const cf = _cloud && _cloud.byPath && _cloud.byPath[path];
  _delChoicePath = path;
  _delChoiceName = (cf && cf.name) || String(path).split('/').pop();
  const el = ensureDeleteChoice();
  const n = document.getElementById('ml-del-name');
  const p = document.getElementById('ml-del-path');
  if(n) n.textContent = _delChoiceName;
  if(p) p.textContent = path;
  const ov = document.getElementById('ml-del-owners');
  if(ov){
    const owners = _ownersOf(path) || [];
    if(owners.length){
      const names = owners.map(function(o){ return o.display || ('车型 ' + o.id); }).join('、');
      ov.textContent = '仍有 ' + owners.length + ' 个车型在用这张媒体：' + names +
        '。替换时需先选择算在哪台车；软删除只是让它在资源库列表里隐藏，车型详情的照片/视频板块仍会显示；彻底删除会同时从这些车型里摘除引用。';
      ov.classList.remove('hidden');
    }else{
      ov.textContent = '';
      ov.classList.add('hidden');
    }
  }
  el.classList.add('show');
}

function closeDeleteChoice(){
  const el = document.getElementById('ml-delete-choice');
  if(el) el.classList.remove('show');
  _delChoicePath = '';
  _delChoiceName = '';
}

function replaceChosen(){
  const path = _delChoicePath;
  closeDeleteChoice();
  if(path) replaceFlow(path);
}

function softDeleteChosen(){
  const path = _delChoicePath;
  closeDeleteChoice();
  if(path) deleteCloud(path);
}

function hardDeleteChosen(){
  const path = _delChoicePath;
  closeDeleteChoice();
  if(path) hardDelete(path);
}

/** 软删除: 只写墓碑(渲染层隐藏), 云端文件保留; 车型 payload 全程不动 */
function deleteCloud(path){
  if(!_canEdit()){ _toast('仅组长可移出资源库'); return; }
  const asset = allAssets().find(function(a){ return a.path === path; });
  const kind = (asset && asset.kind) || (_videoLike(path) ? 'video' : 'photo');
  const owners = _ownersOf(path);
  moveToTrash(path, 'user', kind, owners);
  /* 只写墓碑: 渲染层据此隐藏, 车型 payload 不动 → 不会被旧快照同步回来 */
  registryTombstone(path, 'user', owners, kind);
  closePreview();
  render();
  _scheduleRegistrySync();
  _toast('已移入回收站，可在回收站恢复');
}

async function loadCloudPreview(path){
  const cf = _cloud && _cloud.byPath && _cloud.byPath[path];
  const box = document.getElementById('ml-preview-body');
  if(!cf || !cf.token){ _toast('该文件没有云端句柄，请先核对云端'); return; }
  if(!box) return;
  box.innerHTML = '<div class="text-center text-xs text-gray-400 py-6">正在从云端读取…</div>';
  try{
    const isVideo = !/\.(jpe?g|png|webp|gif|bmp|heic)$/i.test(cf.name);
    let blob;
    if(typeof feishuDownloadFile === 'function'){
      const token = await window.FeishuAPI.getTenantToken();
      blob = await feishuDownloadFile(
        'https://open.feishu.cn/open-apis/drive/v1/files/' + cf.token + '/download',
        token, isVideo ? 'video/mp4' : 'image/jpeg', 120);
    }else{
      blob = await window.FeishuAPI.driveDownloadFile(cf.token);
    }
    const url = URL.createObjectURL(blob);
    box.innerHTML = (isVideo
        ? '<video src="' + url + '" controls autoplay playsinline referrerpolicy="no-referrer" class="w-full rounded-lg bg-black"></video>'
        : '<img loading="lazy" decoding="async" src="' + url + '" class="w-full rounded-lg" alt="">') +
      '<div class="mt-3 text-xs text-gray-500 break-all">路径：' + esc(path) + '</div>' +
      '<div class="mt-3"><button onclick="MediaLibrary.openDeleteChoice(\'' + esc(path) + '\')" ' +
        'class="w-full py-2 rounded-xl bg-red-50 text-sm text-red-600">移出资源库（软删除 / 硬删除）</button></div>';
  }catch(e){
    _toast('云端读取失败: ' + ((e && e.message) || e));
  }
}

/* ---------------- 渲染 ---------------- */

/**
 * 「车型 ↔ 资源」断链行（V10.26.5，纯函数，供单测）
 * 三个来源: 无主目录（删车/改名残留） / 改名失配（引用旧目录、文件在新目录） / 无素材车型
 */
function brokenRows(data){
  const d = data || {};
  const rows = [];
  (d.unownedFolders || []).forEach(function(u){
    rows.push({ path: 'vehicle_images/' + u.folder, title: u.folder, kind: 'photo', kindLabel: '无主目录', status: 'unowned',
      sizeText: (u.files || 0) + ' 个文件', vehicleText: '无车型引用（删车或改名残留）', vehicles: [] });
  });
  (d.renamedRefs || []).forEach(function(r){
    rows.push({ path: r.foundAt || r.declared, title: (r.fileName || ''), kind: 'photo', kindLabel: '改名失配', status: 'renamed',
      sizeText: '', vehicleText: r.display + ' → 文件在「' + (r.foundFolder || '?') + '」',
      vehicles: r.id ? [{ id: r.id, display: r.display }] : [] });
  });
  (d.vehiclesWithoutMedia || []).forEach(function(v){
    rows.push({ path: 'vehicle_images/<' + v.folder + '>', title: v.display, kind: 'photo', kindLabel: '无素材', status: 'nomedia',
      sizeText: '', vehicleText: '该车型还没有照片/视频', vehicles: v.id ? [{ id: v.id, display: v.display }] : [] });
  });
  return rows;
}

function esc(s){
  return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
  });
}

function chipHtml(f, st){
  const n = f.id === 'all' ? st.total
    : f.id === 'photo' ? st.photos
    : f.id === 'video' ? st.videos
    : (st[f.id] || 0);
  const active = _filter === f.id;
  return '<button data-ml-filter="' + f.id + '" onclick="MediaLibrary.setFilter(\'' + f.id + '\')" ' +
    'class="px-3 py-1.5 rounded-full text-xs whitespace-nowrap ' +
    (active ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 border border-gray-200') + '">' +
    esc(f.label) + '<span class="ml-1 opacity-70">' + n + '</span></button>';
}

function thumbHtml(a){
  const st = STATUS_META[a.status] || STATUS_META.ok;
  /* V10.26.5: 断链行(无主目录/改名失配/无素材)没有可显示的图, 用文字占位, 别放坏 <img> */
  if(a.status === 'unowned' || a.status === 'renamed' || a.status === 'nomedia'){
    const txt = a.status === 'unowned' ? '目录' : (a.status === 'renamed' ? '改名' : '无素材');
    return '<div class="w-12 h-12 rounded-lg bg-gray-100 flex items-center justify-center text-gray-400 text-[10px] shrink-0">' + txt + '</div>';
  }
  if(a.kind === 'video'){
    /* V10.31.2: 资源库视频此前只有一个灰色 ▶ 方块, 等于没有缩略图。
     * 统一走 mediaThumbBox: 立即出 SVG 封面, 进视口后异步换真实首帧。 */
    if(typeof mediaThumbBox === 'function'){
      var _vs = '';
      try{ _vs = _assetUrl(a.path); }catch(e){ _vs = a.path; }
      return mediaThumbBox(_vs, {display: (a.vehicles && a.vehicles[0] && a.vehicles[0].display) || '', label: '视频',
        title: a.title || '', boxCls: 'w-12 h-12 rounded-lg overflow-hidden bg-gray-100 shrink-0 relative', imgCls: 'w-full h-full object-cover'});
    }
    return '<div class="w-12 h-12 rounded-lg bg-gradient-to-br from-slate-700 to-slate-500 flex items-center justify-center text-white text-lg shrink-0">▶</div>';
  }
  if(a.status === 'missing' || a.status === 'orphan'){
    /* V10.31.2: 台账标记"缺失/无主"的行, 只要还带 path 就先尝试渲染缩略图。
     * 典型场景: 刚拉取下来的媒体尚未回填台账指纹, 文件其实在, 旧版直接显示
     * "无图"等于丢缩略图; 只有真的加载失败才由 onerror 换成文字占位。 */
    if(a.path){
      return '<img loading="lazy" decoding="async" src="' + esc(_assetUrl(a.path)) + '" alt="" ' +
        'class="w-12 h-12 rounded-lg object-cover bg-gray-100 shrink-0" ' +
        'onerror="this.replaceWith(Object.assign(document.createElement(\'div\'),{className:\'w-12 h-12 rounded-lg bg-gray-100 flex items-center justify-center text-gray-400 text-xs shrink-0\',textContent:\'无图\'}))">';
    }
    return '<div class="w-12 h-12 rounded-lg bg-gray-100 flex items-center justify-center text-gray-400 text-xs shrink-0">无图</div>';
  }
  return '<img loading="lazy" decoding="async" src="' + esc(_assetUrl(a.path)) + '" alt="" ' +
    'class="w-12 h-12 rounded-lg object-cover bg-gray-100 shrink-0" ' +
    'onerror="this.replaceWith(Object.assign(document.createElement(\'div\'),{className:\'w-12 h-12 rounded-lg bg-gray-100 flex items-center justify-center text-gray-400 text-xs shrink-0\',textContent:\'加载失败\'}))">';
}


/* V10.32.0 资源库行重构：旧版一行塞「文件名+车型路径+状态+云端+大小+已指纹+低清+查看」7 类信息，
 * 小屏上挤成一片、每行三行文字加 5 个徽标，横向还被"查看"按钮吃掉宽度。
 * 新结构：一行一个媒体 —— 大缩略图 + 标题 + 一行弱化元信息（车型 · 大小 · 云端）；
 * 只有异常状态（缺失/共享/未归类/断链…）才出徽标，正常行不再挂"正常"标签。
 * 整行可点预览，去掉独立"查看"按钮。 */
function rowHtml(a){
  const st = STATUS_META[a.status] || STATUS_META.ok;
  const title = a.title || String(a.path || '').split('/').pop();
  const abnormal = !!a.status && a.status !== 'ok' && a.status !== 'new';
  const meta = [];
  if(a.vehicleText) meta.push(esc(a.vehicleText));
  if(a.sizeText) meta.push(esc(a.sizeText));
  /* V10.35.25 需求4: 这两个记号现场没人看得懂, 挂 title 让人点开就知道含义
   * V10.35.27: 手机上 title 压根不弹(只能长按/无悬浮), 改成点一下直接出说明; title 留给桌面端 */
  /* V10.35.29 需求4: status=remote 的行本身就叫「云端」, 再挂一个「云端✓」
   * 会出现"云端 云端"两个重复标记(真机 上汽名爵 tcgv_104bb1ef84.mp4 即如此),
   * 组长看不出差别。云端记号只给"有本地引用的正常行"补。 */
  if(a.status !== 'remote' && a.cloudState === 'present') meta.push('<span title="云端有原件, 换台设备也能看" ' +
    'onclick="event.stopPropagation();MediaLibrary.explainTag(\'cloud-present\')">云端✓</span>');
  else if(a.cloudState === 'absent') meta.push('<span title="本机登记过, 但云端已无原件" ' +
    'onclick="event.stopPropagation();MediaLibrary.explainTag(\'cloud-absent\')">云端✗</span>');
  const tags = [];
  if(abnormal) tags.push('<span class="ml-tag ' + st.cls + '"' +
    (st.hint ? ' title="' + esc(st.hint) + '" onclick="event.stopPropagation();MediaLibrary.explainTag(\'' + esc(a.status) + '\')"' : '') +
    '>' + esc(st.label) + '</span>');
  if(a.status === 'new') tags.push('<span class="ml-tag ' + st.cls +
    '" title="只在这台手机, 还没上传到云端; 上传后换设备也能看" ' +
    'onclick="event.stopPropagation();MediaLibrary.explainTag(\'new\')">待入库</span>');
  /* V10.35.29 需求4: 同一段素材的多次上传(_2/_3)不是重复行, 标记出来让组长看懂 */
  if(a.variantTotal > 1) tags.push('<span class="ml-tag bg-cyan-50 text-cyan-700" ' +
    'onclick="event.stopPropagation();MediaLibrary.explainTag(\'variant\')">同源第' + a.variantIndex + '版</span>');
  if(a.lowRes) tags.push('<span class="ml-tag bg-fuchsia-50 text-fuchsia-700" ' +
    'onclick="event.stopPropagation();MediaLibrary.explainTag(\'lowRes\')">低清' + (a.resText ? ' ' + esc(a.resText) : '') + '</span>');
  return '<div class="ml-row' + (a.path === _focusPath ? ' is-focus' : '') + '" ' +
    'data-ml-key="' + esc(a.path) + '" ' +
    'onclick="MediaLibrary.preview(\'' + esc(a.path) + '\')">' +
      thumbHtml(a) +
      '<div class="ml-row-main">' +
        '<div class="ml-row-title">' + esc(title) + '</div>' +
        (meta.length ? '<div class="ml-row-sub">' + meta.join(' · ') + '</div>' : '') +
        (tags.length ? '<div class="ml-row-tags">' + tags.join('') + '</div>' : '') +
      '</div>' +
      '<svg class="ml-row-go" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6l6 6-6 6"/></svg>' +
    '</div>';
}

/* 静态索引(assets + orphans) + 车型实时引用 + 媒体登记表新增, 三者合并。
 * 资源库上传只进登记表, 所以台账必须并入登记表, 否则刚上传的图"消失到下次发版"。 */
/* V10.35.10【三向闭环一致性】同一份媒体, 不论从车型详情 / 资源库 / COS 页进来,
 * 台账上的"是否入库 / 是否在云端"必须给同一个答案。
 * 旧实现有两处口径分裂(端到端测出来的):
 *   ① liveAssetsOf() 对车型 photoPaths/videoPaths 里的每条引用固定 status:'new'
 *      → 详情上传写回 payload 的媒体永远显示「待入库」;
 *   ② cloudState 只用 _cloud.byPath 判定, 而这个表只在上传成功时增量写入,
 *      早先上传的对象一律被判「云端✗」, 哪怕它就在 COS 里。
 * 现在: 登记表(上传成功才登记, 未删除未清理)与 _cloud.byPath 都算"已知存在";
 * 只有真正跑过一次完整云端核对(_cloud.checked)且核对结果里没有, 才允许判 absent。 */
function _applyKnownCloudState(list){
  const rows = _regStore();
  const checked = !!(_cloud && _cloud.checked && _cloud.byPath);
  /* V10.35.20 需求4: 云端清单也按资产身份建索引。旧版只按完整 path 查,
   * 于是"索引里的裸名 tcgv_x.mp4"查不到"云端的 media-library/baseline/tcgv_x.mp4",
   * 被标成 absent/待入库, 而另一条同片子被标 present —— 就是"一个云端一个待入库"的双行来源。 */
  const cloudById = {};
  if(_cloud && _cloud.byPath){
    Object.keys(_cloud.byPath).forEach(function(k){ cloudById[_assetIdentity(k)] = _cloud.byPath[k]; });
  }
  const regById = {};
  Object.keys(rows).forEach(function(k){
    const r = rows[k];
    if(!r) return;
    const id = _assetIdentity(k);
    /* 同一资产多种形态: 只要有一条活着, 就算已登记 */
    if(!regById[id] || (!r.deletedAt && !r.purgedAt)) regById[id] = r;
  });
  return (list || []).map(function(a){
    if(!a || !a.path || !_libAssetPath(a.path)) return a;
    const id = _assetIdentity(a.path);
    const direct = rows[a.path];
    /* 当前 path 的登记行可能是墓碑, 但同一资产的另一种形态仍活着 —— 优先取活着的 */
    const rec = (direct && !direct.deletedAt && !direct.purgedAt) ? direct : (regById[id] || direct);
    const regOk = !!(rec && !rec.deletedAt && !rec.purgedAt);
    const inCloud = !!(cloudById[id] || (_cloud && _cloud.byPath && _cloud.byPath[a.path]));
    let next = a;
    if(regOk || inCloud){
      /* 浅拷贝再改: baseAssets 的元素多数是 _data.assets 的引用, 就地改会污染静态索引 */
      if(a.cloudState !== 'present' || (a.status === 'new' && regOk)){
        next = Object.assign({}, a, { cloudState: 'present' });
        if(regOk) next.registered = true;
        /* 已在云端且有登记的运行时引用不是"新增待入库", 归一成正常 */
        if(next.status === 'new') next.status = 'ok';
      }
    } else if(checked && a.cloudState !== 'absent'){
      next = Object.assign({}, a, { cloudState: 'absent' });
    }
    return next;
  });
}

function baseAssets(){
  const base = _data || {};
  const statics = (base.assets || []).concat(base.orphans || []);
  const vehicles = _vehicles();
  /* 车型未加载(或本页无车型数据)时只读静态索引, 不能按引用关系过滤掉全部行 */
  if(!vehicles.length) return _applyKnownCloudState(statics.slice());
  const live = liveAssetsOf(vehicles).concat(registryAssets(registryRows(), vehicles));
  return _applyKnownCloudState(mergeAssets(statics, live));
}

/**
 * V10.35.39【资源库"查询不到"】哈希资产名 → 人类可读原名的反查索引。
 * 资源库里绝大多数视频行的文件名是 `tcgv_<hash>.mp4`, 现场按车型中文名/原片名
 * 搜索时一个字都搜不到, 只能全量翻页。这里用 `MEDIA_DIRECT_ASSETS`(原名 → 哈希)
 * 反查, 把可读名挂到 aliasText 供 filterAssets 参与匹配。
 */
let _hashAliasIndex = null;
/* V10.35.39: 少数历史资产的哈希名不在 MEDIA_DIRECT_ASSETS 里(映射表只收有原始中文名的条目),
 * 但用户会按"车型 + 视频"口吻去资源库搜, 这里补一份人工可读名, 让按原名/车型名都能命中。 */
const _HASH_HUMAN_NAMES = {
  'tcgv_34bd98ed': '长安深蓝S7 S5 S05.mp4',
  'tcgv_9f6cfea': '比亚迪海狮SEALION 7 4.5s AWD.mp4',
  'tcgv_e6e7f70cf0': '零跑Leapmotor C10.mp4'
};
function _hashAliasIndexBuild(){
  const idx = {};
  try {
    if(typeof MEDIA_DIRECT_ASSETS !== 'undefined' && MEDIA_DIRECT_ASSETS){
      Object.keys(MEDIA_DIRECT_ASSETS).forEach(function(k){
        const h = String(MEDIA_DIRECT_ASSETS[k] || '').toLowerCase().replace(/\.(mp4|mov|m4v|webm)$/i, '');
        if(!h) return;
        (idx[h] = idx[h] || []).push(String(k));
      });
    }
    Object.keys(_HASH_HUMAN_NAMES).forEach(function(h){
      const k = String(h).toLowerCase();
      if(!idx[k]) idx[k] = [String(_HASH_HUMAN_NAMES[h])];
    });
  } catch(e){}
  return idx;
}
/** 扁平原名补上分隔符, 让"上汽名爵_ZS_HS"也能被"上汽名爵 ZS"命中 */
function _flattenNameReadable(name){
  return String(name || '').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
}
function _aliasTextOf(path){
  const name = String(path || '').split('/').pop();
  if(!name) return '';
  const key = name.toLowerCase().replace(/\.(mp4|mov|m4v|webm)$/i, '');
  const stem = key.replace(/_\d+$/, '');
  if(!_hashAliasIndex) _hashAliasIndex = _hashAliasIndexBuild();
  const hits = ((_hashAliasIndex[stem] || []).concat(_hashAliasIndex[key] || [])).slice(0, 4);
  return hits.map(_flattenNameReadable).join(' ');
}

function allAssets(){
  /* 回收站/永久删除/登记表墓碑的路径不再出现在台账与统计里 */
  const merged = baseAssets();
  /* V10.35.20 需求4: 云端孤儿行同样按资产身份与已有行去重, 否则同一段视频
   * 会以"云端对象"身份再插一行, 又变回"一个云端一个待入库"。 */
  const seen = {};
  merged.forEach(function(a){ if(a && a.path) seen[_assetIdentity(a.path)] = true; });
  const orphans = ((_cloud && _cloud.orphans) || []).filter(function(a){
    if(!a || !a.path) return false;
    const id = _assetIdentity(a.path);
    if(seen[id]) return false;
    seen[id] = true;
    return true;
  });
  const list = merged.concat(orphans).filter(function(a){
    return a && a.path && !isTrashed(a.path) && !isPurged(a.path) && !_regDead(a.path);
  });
  return _markVideoVariants(_applyKnownCloudState(list)).map(function(a){
    /* V10.35.39: 补 aliasText(哈希 → 原名可读名), 供搜索命中 */
    if(a && a.path && !a.aliasText){
      const t = _aliasTextOf(a.path);
      if(t) return Object.assign({}, a, { aliasText: t });
    }
    return a;
  });
}

/* ============================================================
 * V10.35.29 需求4【同一段视频出现两行: 一个"云端"一个"待入库"】
 * ------------------------------------------------------------
 * 现状: _assetIdentity 会把 tcgv_<hex>_2.mp4 认成合法哈希视频(而不是待入库),
 * 但它与 tcgv_<hex>.mp4 是两个**云端真实对象名**, 不能合并 —— 桶里确实存了两份。
 * 旧版对这种情况没有任何提示, 组长在"车辆详情 → 资源库"里看到同一段片子的两条记录,
 * 一条标「云端」一条标「云端✓」或「待入库」, 自然认为系统重复显示了。
 * 这里给同一 stem 的多版本打上"同源第 N 版"标记, 让现场一眼看出:
 * 是同一次素材的多次上传, 云端确实各存一份, 不是列表去重失败。
 * 注意: 只做标记, 绝不合并/删除 —— merge 掉会造成云端有对象但台账无对应行。
 * ============================================================ */
const _VIDEO_STEM_RE = new RegExp('^tcgv_([0-9a-f]{6,})(?:_(\\d+))?\\.' + _VIDEO_EXT_ALT + '$', 'i');
function _videoStem(path){
  const name = String(path || '').split('/').pop();
  const m = _VIDEO_STEM_RE.exec(name);
  if(!m) return '';
  return 'tcgv_' + String(m[1]).toLowerCase();
}
/** 给同一 stem 的多版本视频补 {variantStem, variantIndex, variantTotal}; 单版本不动 */
function _markVideoVariants(list){
  const arr = Array.isArray(list) ? list : [];
  const buckets = {};
  arr.forEach(function(a){
    if(!a || !a.path) return;
    if(!_videoLike(a.path)) return;
    const stem = _videoStem(a.path);
    if(!stem) return;
    (buckets[stem] = buckets[stem] || []).push(a);
  });
  Object.keys(buckets).forEach(function(stem){
    const group = buckets[stem];
    if(group.length < 2) return;
    /* 版本序按文件名里的 _N 排, 无后缀(主版本)算第 1 版 */
    group.sort(function(x, y){
      const nx = _VIDEO_STEM_RE.exec(String(x.path).split('/').pop()) || [];
      const ny = _VIDEO_STEM_RE.exec(String(y.path).split('/').pop()) || [];
      return (Number(nx[2] || 1)) - (Number(ny[2] || 1));
    });
    group.forEach(function(a, i){
      a.variantStem = stem;
      a.variantIndex = i + 1;
      a.variantTotal = group.length;
    });
  });
  return arr;
}

/* ============================================================
 * 车型详情页 ↔ 资源库 双向强关联 (V10.27.3)
 * ------------------------------------------------------------
 * 此前只有「资源库 → 车型」一个方向(资源库打开车型)。车型详情页仍直接
 * 渲染 photoPaths/videoPaths, 用户看不出这张图在资源库里是什么状态
 * (共享/云端/缺失/低清), 也无法从车型跳到对应资产 —— 两个视图各说各话。
 * 本段补上「车型 → 资源库」: 详情页媒体卡片挂状态徽标, 点按定位到台账行;
 * 台账页可按车型收窄, 也可从某条资产直接打开车型, 形成闭环。
 * ============================================================ */

/** 路径 → 合并后的资产(索引快照 + 车型实时引用) */
function indexMap(){
  const map = {};
  baseAssets().forEach(function(a){ if(a && a.path) map[a.path] = a; });
  return map;
}

/**
 * 单车型的资源库汇总(纯函数, 供详情页标题与测试)。
 * 只统计「当前车型确实引用」的资产, 口径与台账行一致。
 */
function vehicleSummary(id, list){
  const assets = Array.isArray(list) ? list : baseAssets();
  const out = { id: id, total: 0, photos: 0, videos: 0, ok: 0,
    shared: 0, remote: 0, missing: 0, lowRes: 0 };
  assets.forEach(function(a){
    if(!a) return;
    const owns = (a.vehicles || []).some(function(v){ return v && String(v.id) === String(id); });
    if(!owns) return;
    out.total++;
    if(a.kind === 'video') out.videos++; else out.photos++;
    if(a.status === 'missing') out.missing++;
    else if(a.status === 'shared') out.shared++;
    else if(a.status === 'remote') out.remote++;
    else out.ok++;
    if(a.lowRes) out.lowRes++;
  });
  return out;
}

/** 资产 → 详情页徽标文案/配色 */
function badgeOf(a){
  const meta = STATUS_META[a && a.status] || STATUS_META.ok;
  const text = (a && a.status === 'new') ? '待入库' : meta.label;
  let label = text;
  if(a && a.lowRes) label += ' · 低清';
  return { text: label, cls: meta.cls };
}

/** 详情页媒体卡片装饰: 叠加资源库状态徽标 + 板块汇总 + 跳转入口 */
function decorateVehicleMedia(vehicle){
  if(typeof document === 'undefined' || !document.getElementById) return;
  const host = document.getElementById('detail-content');
  if(!host || typeof host.querySelectorAll !== 'function') return;
  const v = vehicle;
  const paint = function(){
    const map = indexMap();
    host.querySelectorAll('[data-media-path]').forEach(function(tile){
      if(tile.querySelector('[data-media-badge]')) return;
      const p = tile.getAttribute('data-media-path');
      const a = map[p];
      if(!a) return;
      const b = badgeOf(a);
      /* V10.35.31 真机修复: 状态徽标只是信息展示, 旧版是 <button> 且盖在缩略图左上角,
         在 Android WebView 合成层上会抢走点击 —— 用户点缩略图想开大图时没反应。
         现在改成不接收指针事件的纯展示层, 点击一律穿透到缩略图(打开大图), 语义更直白。 */
      const btn = document.createElement('div');
      btn.setAttribute('data-media-badge', '1');
      btn.className = 'absolute top-1 left-1 px-1.5 py-0.5 rounded text-[10px] ' + b.cls;
      btn.style.zIndex = '20';
      btn.style.pointerEvents = 'none';
      btn.textContent = b.text;
      tile.appendChild(btn);
      /* V10.35.30 需求5: 详情页也能替换 —— 组长的发现路径几乎都在车型详情,
         让他先去资源库找同一条媒体再替换, 是把两步并成一步的反面。 */
      if(_canEdit() && !tile.querySelector('[data-media-replace]')){
        const rb = document.createElement('button');
        rb.type = 'button';
        rb.setAttribute('data-media-replace', '1');
        rb.className = 'absolute top-1 right-1 px-2 py-1 rounded text-[10px] bg-amber-50 text-amber-700';
        rb.textContent = '替换';
        /* V10.35.31 真机修复: 上一版把点击写在 onclick 属性上, 且依赖 backdrop-filter 做毛玻璃,
           Android WebView 上该按钮落在缩略图的合成层下方, 点下去命中的是缩略图(直接开大图),
           替换链路根本走不到文件选择器。这里改成显式定位 + 显式 pointer-events + addEventListener,
           并在 target 阶段就 stopPropagation, 保证点"替换"不会被缩略图的 onclick 抢走。 */
        rb.style.position = 'absolute';
        rb.style.zIndex = '30';
        rb.style.pointerEvents = 'auto';
        rb.addEventListener('click', function(ev){
          if(ev && ev.stopPropagation) ev.stopPropagation();
          if(ev && ev.preventDefault) ev.preventDefault();
          detailReplace(p, v && v.id);
        });
        tile.appendChild(rb);
      }
    });
    if(v && v.id != null){
      const ps = { total: 0, missing: 0, shared: 0, lowRes: 0 };
      const vs = { total: 0, missing: 0, shared: 0, lowRes: 0 };
      Object.keys(map).forEach(function(p){
        const a = map[p];
        if(!a || !(a.vehicles || []).some(function(x){ return x && String(x.id) === String(v.id); })) return;
        const s = a.kind === 'video' ? vs : ps;
        s.total++;
        if(a.status === 'missing') s.missing++;
        else if(a.status === 'shared') s.shared++;
        if(a.lowRes) s.lowRes++;
      });
      const label = function(s){
        const seg = [];
        if(s.total) seg.push(s.total + ' 项');
        if(s.missing) seg.push(s.missing + ' 缺失');
        if(s.shared) seg.push(s.shared + ' 共享');
        if(s.lowRes) seg.push(s.lowRes + ' 低清');
        return seg.join(' · ');
      };
      const pEl = host.querySelector('[data-media-summary="photo"]');
      if(pEl) pEl.textContent = label(ps);
      const vEl = host.querySelector('[data-media-summary="video"]');
      if(vEl) vEl.textContent = label(vs);
    }
  };
  if(_data){ paint(); return; }
  ensureIndex().then(paint).catch(function(){ /* 索引不可用时不打扰用户, 详情页照常可用 */ });
}

/** 从详情页跳到资源库并定位到该资产所在分页/行 */
function openPath(path){
  const p = String(path || '');
  if(!p) return;
  _focusPath = p;
  _vehicleFocus = null;
  _filter = 'all';
  _query = '';
  _page = 0;
  if(typeof showScreen === 'function') showScreen('screen-media-library');
  const go = function(){
    const list = filterAssets(allAssets(), 'all', '');
    const idx = list.findIndex(function(a){ return a && a.path === p; });
    if(idx >= 0) _page = Math.floor(idx / PAGE_SIZE);
    render();
  };
  if(_data){ go(); return; }
  ensureIndex().then(go).catch(function(e){
    _error = '资源索引加载失败：' + ((e && e.message) || e);
    render();
  });
}

/** 从详情页进入资源库并只看这台车的资产 */
function openForVehicle(id){
  const v = _vehicles().find(function(x){ return x && String(x.id) === String(id); });
  _vehicleFocus = { id: id, display: (v && v.display) || ('#' + id) };
  _focusPath = '';
  _filter = 'all';
  _query = '';
  _page = 0;
  /* V10.35.21 需求4/5: 车辆详情 → 资源库是最容易看到"2 个视频"的入口,
   * 进来先探测历史引用(只读), 有差异由用户点一下统一, 不静默改数据 */
  _refNormPending = _probeRefNorm();
  if(typeof showScreen === 'function') showScreen('screen-media-library');
  refresh(false);
}

/** 只读探测: 有多少条历史引用需要统一(不写盘) */
function _probeRefNorm(){
  try{
    const r = normalizeMediaRefs({ dryRun: true });
    return (r && r.changed) || 0;
  }catch(e){ return 0; }
}

/** 用户确认后执行引用统一(可回滚) */
function applyRefNormalize(){
  let r = null;
  try{ r = normalizeMediaRefs(); }catch(e){
    if(typeof showToast === 'function') showToast('统一失败：' + ((e && e.message) || e));
    return { ok:false, error:String((e && e.message) || e) };
  }
  _refNormPending = 0;
  const n = (r && r.changed) || 0;
  if(typeof showToast === 'function'){
    showToast(n ? ('已统一 ' + n + ' 条媒体引用') : '没有需要统一的引用');
  }
  try{ render(); }catch(e){}
  return r;
}

/** 资源库顶部提示条: 解释"一段视频为什么会出现两条", 并提供一键统一 */
function _refNormBannerHtml(){
  if(_trashMode || !_refNormPending) return '';
  return '<div style="margin:10px 12px 0;padding:10px 12px;border-radius:10px;background:#fffbeb;border:1px solid #fde68a;color:#92400e">' +
    '<div style="font-size:12px;line-height:1.6">' +
      '检测到 <b>' + _refNormPending + '</b> 条历史媒体仍按“本地文件名”登记，云端用的是统一真名，' +
      '同一段文件会被当成两个（一个云端、一个待入库）。' +
    '</div>' +
    '<div style="display:flex;gap:8px;margin-top:8px">' +
      '<button onclick="MediaLibrary.applyRefNormalize()" style="flex:1;padding:7px 0;border-radius:8px;background:#d97706;color:#fff;font-size:12px;font-weight:600">统一为云端真名</button>' +
      '<button onclick="MediaLibrary.dismissRefNorm()" style="padding:7px 12px;border-radius:8px;background:#fff;border:1px solid #fcd34d;color:#92400e;font-size:12px">稍后</button>' +
    '</div>' +
  '</div>';
}

/** 本次会话不再提示(不改数据) */
function dismissRefNorm(){
  _refNormPending = 0;
  try{ render(); }catch(e){}
}

function clearVehicleFocus(){
  _vehicleFocus = null;
  _page = 0;
  render();
}

function _scrollToFocus(){
  if(!_focusPath || typeof document === 'undefined' || !document.getElementById) return;
  const box = document.getElementById('ml-list');
  if(!box || typeof box.querySelectorAll !== 'function') return;
  Array.prototype.forEach.call(box.querySelectorAll('[data-ml-key]'), function(row){
    if(row.getAttribute('data-ml-key') === _focusPath && typeof row.scrollIntoView === 'function'){
      try { row.scrollIntoView({ block: 'center' }); } catch(e){ /* 老 WebView 不支持对象参数 */ }
    }
  });
}

function pagerHtml(total, pages){
  if(total <= PAGE_SIZE) return '';
  function btn(label, to, disabled){
    return '<button onclick="MediaLibrary.setPage(' + to + ')" ' + (disabled ? 'disabled ' : '') +
      'class="px-3 py-1.5 rounded-lg bg-white border border-gray-200 text-xs ' +
      (disabled ? 'text-gray-300' : 'text-blue-600') + '">' + label + '</button>';
  }
  return '<div id="ml-pager" class="px-4 mt-3 flex items-center justify-center gap-2">' +
    btn('上一页', _page - 1, _page <= 0) +
    '<span class="text-xs text-gray-500">' + (_page + 1) + ' / ' + pages + '</span>' +
    btn('下一页', _page + 1, _page >= pages - 1) +
    '</div>';
}

/* 当前筛选/搜索/车型收窄后的完整列表(分页与总数都以此为准) */
/* V10.35.28 需求4/5: "只看这台车"作用域内的资产 —— 统计卡与列表必须共用同一口径。
 * 旧版统计卡直接 statsOf(allAssets()), 于是从车辆详情进资源库时, 顶部写着"330 资产 / 52 视频",
 * 下面列表却只有 5 项, 组长会以为"这台车有两个视频"(其实就是全库数被当成了本车数)。 */
function scopedAssets(){
  const list = allAssets();
  if(!_vehicleFocus) return list;
  return list.filter(function(a){
    return a && (a.vehicles || []).some(function(x){ return x && String(x.id) === String(_vehicleFocus.id); });
  });
}
function filteredAssets(){
  let list = _filter === 'broken' ? brokenRows(_data) : filterAssets(allAssets(), _filter, _query);
  if(_vehicleFocus){
    list = list.filter(function(a){
      return (a.vehicles || []).some(function(x){ return x && String(x.id) === String(_vehicleFocus.id); });
    });
  }
  return list;
}

/* 计数 + 列表 + 分页; 搜索时只重画这一段, 避免整页重建导致输入框失焦 */

/** V10.35.24 需求4: 状态口径说明 —— 现场"一个在云端、一个待入库"看不懂, 把标签翻译成人话 */
let _legendDismissed = false;
let _legendDismissedKey = '';
/* V10.35.26 需求4: 图例"知道了"的失效指纹 —— 只对当时的缺口数量有效。
 * 旧版 _legendDismissed 一旦置 true 就整个会话不再提示, 组长关掉以后哪怕又冒出 70 项缺失,
 * 也再看不到口径说明, 只能重启 App。 */
function _legendKeyOf(list){
  const arr = Array.isArray(list) ? list : [];
  let m = 0, n = 0;
  arr.forEach(function(a){ if(!a) return; if(a.status === 'missing') m++; else if(a.status === 'new') n++; });
  return m + ':' + n;
}
/* 只有"缺口变多"才重新提示: 现场关掉说明后, 若只是清理掉一部分(数量变少)不该再弹一遍;
 * 但缺失从 3 变 70 还静默, 就等于把口径说明永久藏起来。 */
function _legendGrew(k){
  const a = String(k || '0:0').split(':');
  const b = String(_legendDismissedKey || '0:0').split(':');
  return (parseInt(a[0], 10) || 0) > (parseInt(b[0], 10) || 0) ||
         (parseInt(a[1], 10) || 0) > (parseInt(b[1], 10) || 0);
}
let _legendLastKey = '';
function _statusLegendHtml(list){
  const k = _legendKeyOf(list);
  if(_legendDismissed && _legendGrew(k)) _legendDismissed = false;
  if(_trashMode || _legendDismissed) return '';
  const arr = Array.isArray(list) ? list : [];
  const hasMissing = arr.some(function(a){ return a && a.status === 'missing'; });
  const hasNew = arr.some(function(a){ return a && a.status === 'new'; });
  /* V10.35.26 需求4/5: 云端✓ / 云端✗ 与"同一段视频只算一条"的说明也收到这里,
   * 保证资源库里所有记号只有一处口径, 不再出现两段图例打架。 */
  const hasAbsent = arr.some(function(a){ return a && a.cloudState === 'absent'; });
  if(!hasMissing && !hasNew && !hasAbsent) return '';
  /* 只在"真的渲染出图例"时记指纹: 正常页(不渲染)不能覆盖, 否则点「知道了」会记成 0:0,
   * 下一屏只要出现 1 项缺口就被当成"缺口变多"重新弹, 等于没关掉。 */
  _legendLastKey = k;
  const parts = [];
  /* 云端✓ 是正常态, 只要有列表就解释一句, 避免现场把✓当成"已备份完成" */
  parts.push('<b>云端✓</b>：云端有原件，换台设备也能看');
  if(hasMissing) parts.push('<b>缺失</b>：云端台账里查不到这条登记记录，不等于文件丢了，先点「更多 → 核对云端」再判断');
  if(hasNew) parts.push('<b>待入库</b>：只在这台手机有引用、还没上传，云端台账还没登记，上传后换设备也能看');
  if(hasAbsent) parts.push('<b>云端✗</b>：本机登记过，但云端已无原件');
  parts.push('同一段视频只算一条，不同来源已合并');
  return '<div style="margin:8px 12px 0;padding:9px 12px;border-radius:10px;background:#f3f4f6;color:#4b5563">' +
      '<div style="font-size:11px;line-height:1.7">' + parts.join('<br>') + '</div>' +
      '<button onclick="MediaLibrary.dismissLegend()" style="margin-top:6px;font-size:11px;color:#2563eb;background:none;padding:0">知道了</button>' +
    '</div>';
}

function dismissLegend(){
  _legendDismissed = true;
  _legendDismissedKey = _legendLastKey || '';
  try{ render(); }catch(e){}
}

/* V10.35.27: 手机端 title 不弹、图例点「知道了」后当场无处再查 —— 两种随时可查的入口:
 * ① 点行内任何状态标签/云端记号 → 直接弹这句话; ②「更多」里重看整段口径说明。 */
const CLOUD_HINTS = {
  'cloud-present': '云端有原件, 换台设备也能看(不代表已经备份完成)',
  'cloud-absent': '本机登记过这条, 但云端已经找不到原件: 先点「更多 → 核对云端」',
  /* V10.35.27: 「低清」不是 STATUS_META 里的状态, 单独一条, 否则点它没反应 */
  'lowRes': '画面分辨率偏低: 手机上看还行, 投屏或放大到大屏会糊, 建议重拍或换原件',
  /* V10.35.29 需求4: 同源多版本的解释 —— 现场最容易误判成"重复显示" */
  'variant': '同一段素材上传过多次, 云端各存一份(文件名带 _2/_3): 不是列表重复显示; 抖音等场景建议保留最终版, 其余可删'
};
function tagHint(key){
  if(CLOUD_HINTS[key]) return CLOUD_HINTS[key];
  const st = STATUS_META[key];
  return (st && st.hint) ? st.hint : '';
}
function explainTag(key){
  const h = tagHint(key);
  if(!h) return;
  showToast(h, { duration: 5200 });
}
/* 图例被关掉后重新展开: 只复位关闭态, 不改缺口指纹, 避免下次再被误判成"缺口变多" */
function showLegend(){
  _legendDismissed = false;
  _legendDismissedKey = '';
  _legendLastKey = '';
  try{ render(); }catch(e){}
}

function listBlockHtml(){
  /* 「断链」是纯派生的诊断行(无主目录/改名失配/无素材), 不参与媒体分页索引 */
  const shown = filteredAssets();
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  if(_page < 0) _page = 0;
  if(_page > pages - 1) _page = pages - 1;
  const cap = shown.slice(_page * PAGE_SIZE, _page * PAGE_SIZE + PAGE_SIZE);
  const empty = !cap.length
    ? '<div class="ml-empty">' +
      (_vehicleFocus
        ? '这台车还没有媒体资产（可在资源库上传，或补拍后重新生成索引）'
        : '没有匹配的资产' + (_query ? '（关键字：' + esc(_query) + '）' : '')) +
      '</div>'
    : '';
  return '' +
    '<div id="ml-count" class="ml-count">' +
      '共 ' + shown.length + ' 项' +
      (shown.length > PAGE_SIZE ? ' · 第 ' + (_page + 1) + '/' + pages + ' 页' : '') +
      ' · 索引生成 ' + esc(((_data && _data.generatedAt) || '').replace('T', ' ').slice(0, 16)) +
    '</div>' +
    _statusLegendHtml(shown) +
    '<div class="ml-list" id="ml-list">' + (cap.map(rowHtml).join('') || empty) + '</div>' +
    pagerHtml(shown.length, pages);
}


function bodyHtml(){
  if(_error){
    return '<div class="mx-4 mt-4 p-3 rounded-xl bg-red-50 text-red-600 text-sm">' + esc(_error) +
      '<button onclick="MediaLibrary.refresh(true)" class="ml-2 underline">重试</button></div>';
  }
  /* V10.35.13: 回收站 = 车型信息区 + 媒体区, 两类删除都能在此恢复 */
  if(_trashMode) return (typeof vehicleTrashHtml==='function'?vehicleTrashHtml():'') + trashHtml();
  if(!_data){
    return '<div class="mx-4 mt-6 text-center text-sm text-gray-400">' + (_loading ? '正在加载资源索引…' : '点击刷新加载') + '</div>';
  }
  /* V10.35.28 需求4: 统计卡跟随"只看这台车", 与列表同口径; 否则顶部 330/52 会和下面 5 项打架 */
  const scopeList = scopedAssets();
  const st = statsOf(scopeList, []);
  const broken = brokenRows(_data);
  /* 断链是车型与资源的关系问题, 只在全库视图里统计; 单车视图下显示全库断链会误导 */
  st.broken = _vehicleFocus ? 0 : broken.length;

  /* V10.32.0: 5 个小统计卡横排 → 一张主统计卡（资产/照片/视频三段）+ 仅异常时才出现的告警条。
   * 旧版把 资产/照片/视频/缺失/共享 平铺 5 格，字号被压到 10px，缺失与共享还用两种彩色抢注意力。 */
  const stats = '<div class="ml-stats">' +
      '<div class="ml-stat ml-stat-main"><b>' + st.total + '</b><span>' + (_vehicleFocus ? '本车资产' : '资产') + '</span></div>' +
      '<div class="ml-stat"><b>' + st.photos + '</b><span>照片</span></div>' +
      '<div class="ml-stat"><b>' + st.videos + '</b><span>视频</span></div>' +
    '</div>';
  /* V10.35.28 需求4: 明确写出统计范围, 组长不用猜"52 视频"是哪来的 */
  const scopeNote = _vehicleFocus
    ? '<div class="px-4 pt-2 text-xs text-gray-500">统计范围：仅「' + esc(_vehicleFocus.display) + '」这一台车 · 全库对照可点下方「全部」退出本车视图</div>'
    : '';

  const alerts = [];
  if(st.missing) alerts.push('<button class="ml-alert is-warn" onclick="MediaLibrary.setFilter(\'missing\')">缺失 ' + st.missing + ' 项</button>');
  if(st.shared) alerts.push('<button class="ml-alert is-info" onclick="MediaLibrary.setFilter(\'shared\')">共享 ' + st.shared + ' 项</button>');
  const alertsHtml = alerts.length ? '<div class="ml-alerts">' + alerts.join('') + '</div>' : '';

  /* V10.35.26 需求4: 图例只保留一处(列表上方 _statusLegendHtml)。
   * V10.35.25 在统计卡下方又拼过一条四段式图例, 与列表上方那条同时存在时,
   * 首次进资源库会出现两段互相重复的说明(一段讲云端✓/待入库, 一段讲缺失/待入库),
   * 现场只会更糊涂。这里删掉本处渲染, 全部口径统一到 _statusLegendHtml。 */

  return '' +
    stats + scopeNote + alertsHtml +
    /* V10.35.28 需求4: 「车型与资源对不上」是全库视图的诊断, 进了某台车的资源库就与本车无关,
       继续挂着会被读成"这台车有6处问题"。本车视图只看本车资产, 该类诊断回到全库再看。 */
    (!_vehicleFocus && broken.length
      ? '<div class="px-4 mt-2"><button onclick="MediaLibrary.setFilter(&quot;broken&quot;)" ' +
        'class="w-full text-left px-3 py-2 rounded-xl bg-amber-50 text-amber-800 text-xs leading-relaxed">' +
        '车型与资源有 ' + broken.length + ' 处对不上：' +
        (broken.filter(function(x){ return x.status === 'nomedia'; }).length) + ' 台无素材 · ' +
        (broken.filter(function(x){ return x.status === 'unowned'; }).length) + ' 个无主目录 · ' +
        (broken.filter(function(x){ return x.status === 'renamed'; }).length) + ' 条改名失配' +
        ((_data.stats && _data.stats.lowRes) ? ' · 低清 ' + _data.stats.lowRes + ' 项' : '') +
        '<span class="underline ml-1">点此查看</span></button></div>'
      : '') +
    /* 搜索与导出同一行；输入框吃掉剩余宽度，导出降级为图标按钮，不再和大输入框抢位置 */
    '<div class="ml-searchbar">' +
      '<input id="ml-search" value="' + esc(_query) + '" placeholder="搜索车型 / 文件名" ' +
        'oninput="MediaLibrary.setQuery(this.value)" class="ml-search">' +
    '</div>' +
    (_vehicleFocus
      ? '<div class="px-4 mt-2"><button onclick="MediaLibrary.clearVehicleFocus()" ' +
        'class="ml-tag bg-blue-50 text-blue-700">只看车型：' + esc(_vehicleFocus.display) + ' ×</button></div>'
      : '') +
    /* V10.32.2: 常用 5 项常驻, 其余收进「更多筛选」; 云端核对说明只在有结果或报错时出现, 不再常驻占一行 */
    '<div class="ml-filters flex gap-2 scroll-x pb-1">' +
      FILTERS.filter(function(f){ return f.hot; }).map(function(f){ return chipHtml(f, st); }).join('') +
      '<button onclick="MediaLibrary.toggleMoreFilters()" class="ml-chip-more' + (_moreFilters ? ' is-open' : '') + '">' +
        (_moreFilters ? '收起' : '更多') + '</button>' +
    '</div>' +
    (_moreFilters
      ? '<div class="ml-filters-more">' + FILTERS.filter(function(f){ return !f.hot; }).map(function(f){ return chipHtml(f, st); }).join('') +
          /* V10.35.27: 图例点过「知道了」后, 现场想再核对口径得有地方点 —— 入口放在这里, 不占常驻空间 */
          '<button onclick="MediaLibrary.showLegend()" class="ml-chip-more">状态说明</button>' +
        '</div>'
      : '') +
    ((_cloud || _cloudErr)
      ? '<div class="ml-cloud ' + (_cloudErr ? 'is-err' : '') + '">' +
          (_cloudErr ? esc(_cloudErr)
            : '云端 ' + _cloud.photos + ' 照 · ' + _cloud.videos + ' 视频 · 无台账 ' +
              (_cloud.orphans || []).filter(function(a){ return a && !isTrashed(a.path) && !isPurged(a.path); }).length +
              ' · ' + new Date(_cloud.at).toTimeString().slice(0, 5)) +
        '</div>'
      : '') +
    '<div id="ml-body">' + listBlockHtml() + '</div>' +
    '<div class="pb-6"></div>';
}


function render(){
  const el = document.getElementById('screen-media-library');
  if(!el) return;
  el.innerHTML = '' +
    /* 头部固定; 正文放进 .scroll-y flex-1 —— .screen 是 flex 列容器(overflow:hidden),
     * 直接子项默认 flex-shrink:1, 带 overflow 的行会被压塌(实测筛选条高度 4px)。
     * V10.32.0: 头部只留 标题/副标题 + 主操作 + 图标按钮, 订阅类操作全部下沉到次级工具条,
     *   避免窄屏标题被一排按钮挤没。 */
    '<div class="ml-head">' +
      (_trashMode
        /* V10.35.20 需求2: 回收站是独立视图 —— 必须有显式返回键, 否则从"我的"页进来只能靠系统返回 */
        ? '<button onclick="MediaLibrary.exitTrash()" aria-label="返回" class="ml-icon-btn">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-5 h-5"><path d="M15 18l-6-6 6-6"/></svg></button>' +
          '<div class="flex-1 min-w-0"><h2 class="text-lg font-bold">回收站</h2>' +
            '<p class="text-[11px] text-gray-400 mt-0.5 truncate">已删除的车型与媒体 · 可恢复或彻底删除</p></div>'
        : '<div class="flex-1 min-w-0"><h2 class="text-lg font-bold">资源库</h2>' +
          '<p class="text-[11px] text-gray-400 mt-0.5 truncate">照片 · 视频 · 缺失与共享台账</p></div>') +
      (!_trashMode && _canEdit() ? '<button onclick="MediaLibrary.uploadFlow()" class="ml-primary-btn">上传</button>' : '') +
      '<button onclick="MediaLibrary.refresh(true)" aria-label="刷新台账" class="ml-icon-btn">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4"><path d="M21 12a9 9 0 11-3-6.7M21 3v6h-6"/></svg></button>' +
      /* V10.32.2: 核对云端/回收站/清单收进「更多」, 头部只留上传 + 刷新, 首屏少一行工具栏 */
      '<button onclick="MediaLibrary.toggleMenu(event)" aria-label="更多操作" class="ml-icon-btn">' +
        '<svg viewBox="0 0 24 24" fill="currentColor" class="w-4 h-4"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg></button>' +
      '<div id="ml-menu" class="ml-menu hidden">' +
        '<button onclick="MediaLibrary.checkCloud();MediaLibrary.closeMenu()" class="ml-menu-item ' + (_cloudBusy ? 'is-busy' : '') + '">' + (_cloudBusy ? '核对中…' : '核对云端') + '</button>' +
        '<button onclick="MediaLibrary.toggleTrash();MediaLibrary.closeMenu()" class="ml-menu-item' + (_trashMode ? ' is-amber' : '') + '">' +
          (_trashMode ? '退出回收站' : '回收站') +
          ((trashCount() + (typeof vehicleTrashCount==='function'?vehicleTrashCount():0)) ? (' · ' + (trashCount() + (typeof vehicleTrashCount==='function'?vehicleTrashCount():0))) : '') + '</button>' +
        '<button onclick="MediaLibrary.exportMissing();MediaLibrary.closeMenu()" class="ml-menu-item">复制缺失清单</button>' +
      '</div>' +
    '</div>' +
    '<div class="flex-1 scroll-y min-h-0 pb-24">' + _refNormBannerHtml() + bodyHtml() + '</div>';
  /* 详情页跳转过来时, 把目标行滚到视口中间(高亮已在 rowHtml 里) */
  if(_focusPath) setTimeout(_scrollToFocus, 0);
  /* V10.31.2: 资源库视频缩略图延迟补真实首帧(进视口才抓, 限并发 2) */
  if(typeof hydrateVideoThumbs === 'function') setTimeout(function(){ hydrateVideoThumbs(el); }, 0);
}

/* ---------------- 预览弹层 ---------------- */

function ensurePreview(){
  let el = document.getElementById('ml-preview');
  if(el) return el;
  el = document.createElement('div');
  el.id = 'ml-preview';
  el.className = 'modal-overlay';
  el.innerHTML = '<div class="modal-sheet" style="max-height:86vh">' +
    '<div class="flex items-center justify-between px-4 py-3 border-b border-gray-100">' +
      '<div class="text-sm font-medium" id="ml-preview-title">预览</div>' +
      '<button onclick="MediaLibrary.closePreview()" class="text-gray-400 text-xl leading-none">×</button>' +
    '</div>' +
    '<div id="ml-preview-body" class="p-3 overflow-auto"></div>' +
    '</div>';
  el.addEventListener('click', function(e){ if(e.target === el) closePreview(); });
  document.body.appendChild(el);
  return el;
}

function preview(path){
  if(!_data) return;
  // 索引 + 车型实时引用 + 云端孤儿: 车型侧刚加/刚换的「新增」行也要能预览(此前只查静态索引会点不开)
  const all = allAssets();
  const a = all.find(function(x){ return x.path === path; });
  if(!a) return;
  _current = a;
  const cf = _cloud && _cloud.byPath && _cloud.byPath[a.path];
  const el = ensurePreview();
  document.getElementById('ml-preview-title').textContent = a.kindLabel + ' · ' + (STATUS_META[a.status] || {}).label;
  // 媒体是车型信息的补充: 文件缺失时给出明确占位, 不阻断预览面板的其他操作
  const _mediaFallback = function(what){
    return '<div style="display:none" class="text-center text-sm text-gray-500 py-8">' + what + '</div>';
  };
  /* V10.35.39: 视频一律走候选链(COS 真实对象键 → 官方多源 → 历史中文名),
   * 不再按登记状态决定"能不能播"——状态是台账口径, 播放是取链问题, 两者混用
   * 就是"COS 端能播、资源库端播不了"的直接原因。 */
  let videoCands = [];
  if(a.kind === 'video'){
    try { videoCands = _libVideoCands(a.path); } catch(e){ videoCands = []; }
  }
  const media = a.kind === 'video'
    ? '<video id="ml-preview-video" src="' + esc(videoCands.length ? videoCands[0].url : _assetUrl(a.path)) + '" ' +
        'controls playsinline referrerpolicy="no-referrer" class="w-full rounded-lg bg-black"></video>' +
      '<div id="ml-preview-vfallback" style="display:none" class="text-center text-sm text-gray-500 py-8">' +
        '视频无法加载（COS 与 Release 均取不到该对象）</div>'
    : (a.status === 'missing' || a.status === 'orphan'
        ? '<div class="text-center text-sm text-gray-500 py-8">' +
            (a.status === 'missing' ? '台账标记缺失' : '未归类孤儿') +
            (cf ? '，但云端实测存在该文件' : '，本地与云端均无此文件（需补拍/补传）') + '</div>'
        : '<img loading="lazy" decoding="async" src="' + esc(_assetUrl(a.path)) + '" class="w-full rounded-lg" alt="" ' +
          'onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'block\'">' +
          _mediaFallback('图片无法加载（本地与云端均缺失，车型信息本身不受影响）'));
  document.getElementById('ml-preview-body').innerHTML = media +
    '<div class="mt-3 text-xs text-gray-500 space-y-1">' +
      '<div>车型：' + esc(a.vehicleText || '—') + '</div>' +
      '<div class="break-all">路径：' + esc(a.path) + '</div>' +
      '<div>云端：' + (cf ? ('存在' + (cf.size ? ' · ' + humanSize(cf.size) : '')) : (_cloud ? '不存在' : '未核对')) + '</div>' +
      (a.kind === 'video' ? '<div id="ml-preview-cos" style="color:#6b7280">COS 对象：核对中…</div>' : '') +
      (a.sizeText ? '<div>大小：' + esc(a.sizeText) + '</div>' : '') +
      '<div>指纹：' + (a.sha256 ? '已记录' : '未记录（无法证明内容一致）') + '</div>' +
    '</div>' +
    '<div class="mt-3 flex gap-2">' +
      '<button onclick="MediaLibrary.copyPath()" class="flex-1 py-2 rounded-xl bg-gray-100 text-sm text-gray-700">复制路径</button>' +
      (_canEdit() && _cosManaged(a.path)
        ? '<button onclick="MediaLibrary.replaceFlow(\'' + esc(a.path) + '\')" class="flex-1 py-2 rounded-xl bg-amber-50 text-sm text-amber-700">替换文件</button>'
        : '') +
      (cf && (a.status === 'missing' || a.status === 'orphan')
        ? '<button onclick="MediaLibrary.loadCloudPreview(\'' + esc(a.path) + '\')" class="flex-1 py-2 rounded-xl bg-emerald-50 text-sm text-emerald-700">云端加载</button>'
        : '') +
      (a.vehicles && a.vehicles.length === 1
        ? '<button onclick="MediaLibrary.openVehicle(' + a.vehicles[0].id + ')" class="flex-1 py-2 rounded-xl bg-blue-50 text-sm text-blue-600">打开车型</button>'
        : '') +
    '</div>' +
    (cf && _canEdit()
      ? '<div class="mt-2"><button onclick="MediaLibrary.openDeleteChoice(\'' + esc(a.path) + '\')" ' +
        'class="w-full py-2 rounded-xl bg-red-50 text-sm text-red-600">移出资源库（软删除 / 硬删除）</button></div>'
      : '') +
    /* V10.35.24 需求5: 资源库这一端也能改归属, 与 COS 端同一入口同一实现, 避免三端各有一套 */
    (_canEdit()
      ? '<div class="mt-2"><button onclick="MediaLibrary.openReassign()" ' +
        'class="w-full py-2 rounded-xl bg-gray-100 text-sm text-gray-700">改归属车型</button></div>' +
        '<div id="ml-reassign"></div>'
      : '');
  /* V10.35.39: 挂候选链 —— 首源 404 自动切下一源, 全部失败才出占位 */
  if(a.kind === 'video'){
    _bindVideoCands(document.getElementById('ml-preview-video'),
      document.getElementById('ml-preview-vfallback'), videoCands, a.path);
    _verifyCosObjectOnPreview(a.path);
  }
  el.classList.add('show');
}

/**
 * V10.35.39: 预览时顺带核对 COS 真实对象是否存在。
 * 台账里的"云端✓"来自飞书清单/登记表口径, 与桶里对象是否存在是两件事 ——
 * 现场看到的"资源库显示云端有、点开播不了"多半就是 COS 侧对象缺失(404),
 * 或登记的是历史中文名对象。把结论直接打到预览面板上, 不用再开 COS 控制台比对。
 */
async function _verifyCosObjectOnPreview(path){
  const box = document.getElementById('ml-preview-cos');
  if(!box) return;
  if(!window.TCG_COS || typeof window.TCG_COS.head !== 'function') return;
  let key = String(path || '');
  try { key = _cosKeyFor(path) || key; } catch(e){}
  try{
    const r = await Promise.race([
      window.TCG_COS.head(key),
      new Promise(function(res){ setTimeout(function(){ res({ timeout: true }); }, 6000); })
    ]);
    if(r && r.exists){
      box.textContent = 'COS 对象：存在 · ' + key;
      box.style.color = '#059669';
    }else if(r && r.timeout){
      box.textContent = 'COS 对象：核对超时（网络或凭据）· ' + key;
      box.style.color = '#6b7280';
    }else{
      box.textContent = 'COS 对象：不存在(404) · ' + key + ' —— 该登记已失效，建议替换文件或移出资源库';
      box.style.color = '#dc2626';
    }
  }catch(e){
    box.textContent = 'COS 对象：无法核对（' + ((e && e.message) || e) + '）';
    box.style.color = '#6b7280';
  }
}

/** V10.35.24 需求5: 资源库端改归属 —— 复用 onCosObjectReassigned, 与 COS 端完全同一条链路 */
function openReassign(){
  const a = _current;
  const box = document.getElementById('ml-reassign');
  if(!a || !box) return;
  const cur = (a.vehicles && a.vehicles.length === 1) ? String(a.vehicles[0].id) : '';
  /* V10.35.24 修复: 这里必须用模块内部 _vehicles(), 不存在局部函数 vehiclesList()
   * （那是导出对象上的方法名）。真机上直接 ReferenceError, 沙箱测试因注入 mock 没抓到。 */
  const opts = _vehicles().map(function(v){
    const id = String(v.id);
    return '<option value="' + esc(id) + '"' + (id === cur ? ' selected' : '') + '>' +
      esc(v.display || id) + '</option>';
  }).join('');
  box.innerHTML = '<div style="margin-top:8px;padding:10px;border-radius:12px;background:#f9fafb">' +
      '<div style="font-size:12px;color:#374151;margin-bottom:6px">改挂到哪台车？只改归属登记，不动文件本身</div>' +
      '<select id="ml-reassign-sel" style="width:100%;padding:8px;border:1px solid #e5e7eb;border-radius:8px;font-size:13px">' +
        opts + '</select>' +
      '<div style="display:flex;gap:8px;margin-top:8px">' +
        '<button onclick="MediaLibrary.doReassign()" style="flex:1;padding:8px 0;border-radius:8px;background:#2563eb;color:#fff;font-size:13px">确认改归属</button>' +
        '<button onclick="document.getElementById(\'ml-reassign\').innerHTML=\'\'" style="padding:8px 12px;border-radius:8px;background:#fff;border:1px solid #e5e7eb;font-size:13px">取消</button>' +
      '</div></div>';
}

function doReassign(){
  const a = _current;
  if(!a) return;
  const sel = document.getElementById('ml-reassign-sel');
  const vid = sel ? parseInt(sel.value, 10) || 0 : 0;
  if(!vid){ _toast('请选择车型'); return; }
  const cur = (a.vehicles && a.vehicles.length === 1) ? String(a.vehicles[0].id) : '';
  if(cur && String(vid) === cur){ _toast('已经挂在这台车上了'); return; }
  const r = onCosObjectReassigned(a.path, vid);
  if(r && r.ok){
    /* V10.35.26 需求3/5: 与 COS 端同一提示口径 —— 新建登记必须说出来 */
    _toast(r.registeredNew
      ? ('该文件此前没有登记记录，已登记并挂到 ' + (r.display || vid))
      : ('已改归属到 ' + (r.display || vid)));
    try{ closePreview(); }catch(e){}
    try{ _scheduleRegistrySync(); }catch(e){}
    try{ render(); }catch(e){}
  } else {
    _toast('改归属失败：' + ((r && (r.detail || r.error)) || '未知原因'));
  }
}

function closePreview(){
  const el = document.getElementById('ml-preview');
  if(el) el.classList.remove('show');
  _current = null;
}

/* ---------------- 数据加载 ---------------- */

/* V10.26.0 修复: App 内(https://localhost / app:// / file://)读不到索引。
 *   根因1: fetch 在 file://(iOS app://) 协议下不可用;
 *   根因2: 旧打包脚本没把 media_library.json 拷进 www。
 * 兜底顺序: fetch → XHR(兼容 Cordova 自定义协议) → 线上 Pages 索引(需联网一次)。 */
const REMOTE_INDEX_URL = 'https://361087210.github.io/taicanggang-poweroff-guide/media_library.json';

function _parseJson(txt){
  try { return JSON.parse(txt); } catch(e){ throw new Error('索引格式异常'); }
}

function _fetchJson(url){
  return fetch(url, { cache: 'no-store' }).then(function(r){
    if(!r || !r.ok) throw new Error('HTTP ' + (r && r.status));
    return r.json();
  });
}

function _xhrJson(url){
  return new Promise(function(resolve, reject){
    const Xhr = (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest) ||
      (typeof window !== 'undefined' && window.XMLHttpRequest);
    if(!Xhr){ reject(new Error('XMLHttpRequest 不可用')); return; }
    const xhr = new Xhr();
    xhr.open('GET', url, true);
    xhr.onload = function(){
      if(xhr.status && (xhr.status < 200 || xhr.status >= 300)){ reject(new Error('HTTP ' + xhr.status)); return; }
      try { resolve(_parseJson(xhr.responseText)); } catch(e){ reject(e); }
    };
    xhr.onerror = function(){ reject(new Error('读取失败')); };
    xhr.send();
  });
}

function _remoteJson(){
  const url = REMOTE_INDEX_URL + '?v=' + Date.now();
  if(typeof httpFetch === 'function'){
    try { return Promise.resolve(httpFetch(url)); } catch(e){ return Promise.reject(e); }
  }
  return _fetchJson(url);
}

function loadIndex(){
  return _fetchJson(INDEX_URL + '?v=' + Date.now())
    .catch(function(){ return _xhrJson(INDEX_URL); })
    .catch(function(){ return _remoteJson(); });
}

/* ---------------- V10.33.5 索引云端跟进 ----------------
 * 现场根因("云端同步没打通"): 旧逻辑只在本地索引读不到时才用线上索引。
 * 而 media_library.json 是随 APK/IPA 打包的, 本地那份永远存在、永远优先,
 * 于是 CI 每 15 分钟重建并发布的新索引(已剔除删除项)永远进不了 App ——
 * 车型数据、COS、云端索引都更新了, 资源库界面却还是删之前的旧快照。
 * 修复: 先用本地索引秒开, 再后台比对线上索引的 generatedAt, 线上更新则替换并重渲染。 */
const INDEX_STAMP_KEY = 'tcg_ml_index_stamp';
let _idxCloudChecked = false;

function _indexStamp(j){
  return String((j && (j.generatedAt || j.updatedAt || j.timestamp)) || '');
}

/** V10.33.5: 只读诊断 —— 当前索引时间戳与条数(现场判断"为什么还是旧列表"用) */
function indexState(){
  return {
    generatedAt: _indexStamp(_data),
    assets: (_data && _data.assets) ? _data.assets.length : 0,
    stamp: (function(){ try{ return localStorage.getItem(INDEX_STAMP_KEY) || ''; }catch(e){ return ''; } })(),
    checked: _idxCloudChecked,
  };
}

async function pullCloudIndexIfNewer(opts){
  const force = !!(opts && opts.force);
  if(_idxCloudChecked && !force) return false;
  _idxCloudChecked = true;
  let remote = null;
  try{ remote = await _remoteJson(); }catch(e){ return false; }
  if(!remote || !Array.isArray(remote.assets)) return false;
  const rt = _indexStamp(remote);
  let lt = _indexStamp(_data);
  if(!lt){ try{ lt = localStorage.getItem(INDEX_STAMP_KEY) || ''; }catch(e){ lt = ''; } }
  if(lt && rt && rt <= lt) return false;      // 本地/已缓存的就是最新
  if(!rt && lt) return false;                  // 线上无时间戳时不冒险覆盖
  _data = remote;
  try{ localStorage.setItem(INDEX_STAMP_KEY, rt); }catch(e){}
  _loading = false;
  render();
  _toast('资源库索引已同步最新');
  return true;
}

/**
 * 索引加载(去重): 详情页装饰与台账页共用同一份索引, 不允许并发重复拉取。
 * @param {boolean} refetch 为 true 时强制重取(台账页「刷新」用)
 */
function ensureIndex(refetch){
  if(_data && !refetch) return Promise.resolve(_data);
  if(_indexPromise) return _indexPromise;
  _indexPromise = loadIndex()
    .then(function(j){
      if(!j || !Array.isArray(j.assets)) throw new Error('索引格式异常');
      /* V10.33.5: 「刷新」读到的是随包旧索引时, 不许把内存里更新的线上索引顶掉 ——
       * 否则用户点一次刷新就退回删除前的旧列表, 看起来就是"云端没同步"。 */
      const incoming = _indexStamp(j);
      const current = _indexStamp(_data);
      if(current && incoming && incoming < current){
        _indexPromise = null;
        try{ Promise.resolve().then(function(){ return pullCloudIndexIfNewer({ force: true }); }).catch(function(){}); }catch(e){}
        return _data;
      }
      _data = j; _indexPromise = null;
      /* 首屏用本地索引, 不阻塞; 随后后台跟进线上索引(一次会话一次) */
      try{ Promise.resolve().then(pullCloudIndexIfNewer).catch(function(){}); }catch(e){}
      return _data;
    }, function(e){
      _indexPromise = null; throw e;
    });
  return _indexPromise;
}

function refresh(force){
  if(_loading) return;
  /* V10.33.5: 用户点「刷新」时强制重新比对云端索引, 不能因为本会话已比对过就跳过 */
  if(force){
    try{ Promise.resolve().then(function(){ return pullCloudIndexIfNewer({ force: true }); }).catch(function(){}); }catch(e){}
  }
  if(_data && !force){ render(); return; }
  _loading = true; _error = '';
  render();
  ensureIndex(!!force)
    .then(function(){ _loading = false; render(); })
    .catch(function(e){
      _loading = false;
      _error = '资源索引加载失败：' + (e && e.message || e) + '（App 内本地索引缺失时会尝试线上索引，需联网一次）';
      render();
    });
}

/* 交互 */

function setFilter(id){
  const hit = FILTERS.filter(function(f){ return f.id === id; })[0];
  _filter = hit ? id : 'all';
  /* 选中的是折叠起来的筛选项时自动展开, 否则用户看不到当前筛选 */
  if(hit && !hit.hot) _moreFilters = true;
  _page = 0;
  _focusPath = '';
  render();
}

/* V10.32.2: 「更多筛选」展开/收起 */
function toggleMoreFilters(){
  _moreFilters = !_moreFilters;
  render();
}

/* V10.32.2: 头部「更多」菜单 */
function toggleMenu(e){
  if(e && e.stopPropagation) e.stopPropagation();
  const m = document.getElementById('ml-menu');
  if(!m) return;
  m.classList.toggle('hidden');
}

function closeMenu(){
  const m = document.getElementById('ml-menu');
  if(m) m.classList.add('hidden');
}

function setPage(n){
  const shown = filteredAssets();
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const p = Math.max(0, Math.min(pages - 1, parseInt(n, 10) || 0));
  if(p === _page) return;
  _page = p;
  _focusPath = '';
  render();
}

function setQuery(q){
  _query = String(q || '');
  _page = 0;
  _focusPath = '';
  const body = document.getElementById('ml-body');
  if(!_data || !body){ render(); return; }
  /* 只重画计数/列表/分页, 避免输入时整页重建导致输入框失焦 */
  body.innerHTML = listBlockHtml();
}

function copyText(text){
  if(navigator.clipboard && navigator.clipboard.writeText){
    return navigator.clipboard.writeText(text);
  }
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); } finally { document.body.removeChild(ta); }
  return Promise.resolve();
}

function copyPath(){
  if(!_current) return;
  copyText(_current.path).then(function(){
    if(typeof showToast === 'function') showToast('路径已复制');
  });
}

function exportMissing(){
  if(!_data) return;
  const text = missingListText((_data.assets || []).concat([]));
  if(text.split('\n').length <= 1){
    if(typeof showToast === 'function') showToast('没有缺失项');
    return;
  }
  copyText(text).then(function(){
    if(typeof showToast === 'function') showToast('缺失清单已复制（' + (text.split('\n').length - 1) + ' 条）');
  });
}

function openVehicle(id){
  closePreview();
  try {
    if(typeof showScreen === 'function') showScreen('screen-detail');
    if(typeof renderVehicleDetail === 'function') renderVehicleDetail(id);
    else if(typeof openVehicleDetail === 'function') openVehicleDetail(id);
  } catch(e){ console.warn('[资源库] 打开车型失败:', e && e.message); }
}

/* 页面进入时按需加载(showScreen 只加 class, 这里监听点击入口更稳) */
/* ============================================================
 * V10.35.21 需求4/5【引用规范化】: 把车型里"原件中文名"的视频引用
 * 改写成云端真实哈希资产名(裸名 tcgv_xxx.mp4, 与 media_library.json 索引一致)。
 * ------------------------------------------------------------------
 * 为什么必须做: 只把展示层按身份合并, 数据层仍是两套 path ——
 *   COS 页改名/删除走的是 baseline/tcgv_xxx.mp4, 而车型引用是中文原件名,
 *   一旦哪天映射表变动就断链; 更直接的是每次合并都在跑"隐式换算",
 *   三个入口各自算一遍, 迟早不一致。这里一次性把引用收敛到唯一真名。
 * 安全性:
 *   - 只在"能通过 _cosKeyFor() 确定映射到唯一哈希资产"时才改写, 猜不到的一律不动;
 *   - 同车出现"同身份重复"(原件名 + 哈希名并存)时折叠为一条, 不丢视频;
 *   - 改写前把原始 videoPaths 备份到 localStorage, 支持回滚;
 *   - 幂等: 第二次执行 changes 为空, 不写盘、不同步。
 * ============================================================ */
const REF_NORM_BACKUP_KEY = 'tcg_media_refs_backup_v103520';

function _canonicalVideoRef(p){
  const s = String(p || '');
  if(!s || !/^vehicle_videos\//.test(s) || !_videoLike(s)) return s;
  if(_VIDEO_HASH_RE.test(s.split('/').pop())) return s;
  let key = '';
  try{ key = _cosKeyFor(s); }catch(e){ key = ''; }
  const m = _CLOUD_VIDEO_KEY_RE.exec(key || '');
  /* V10.35.30【口径统一 C1】规范化必须产出"可删除路径"。
   * 旧版返回裸名 tcgv_x.mp4, 而 _isLibraryPath() 只认 vehicle_(images|videos)/ 与
   * media-library/baseline/*.mp4 —— 规范化把引用改成了资源库自己都不管理的形态:
   * 台账按 _assetIdentity 归并成 1 条, 视图按完整字符串去重仍显示 2 条。
   * 这里统一产出上传成功写回的 baseline 托管形态(与真实 COS key 完全一致)。 */
  return m ? ('media-library/baseline/' + m[1]) : s;
}

function normalizeMediaRefs(opts){
  const dryRun = !!(opts && opts.dryRun);
  const changes = [];
  const hit = [];
  _vehicles().forEach(function(v){
    const arr = Array.isArray(v.videoPaths) ? v.videoPaths : null;
    if(!arr || !arr.length) return;
    const seen = {};
    const next = [];
    let touched = false;
    arr.forEach(function(p){
      const np = _canonicalVideoRef(p);
      const idKey = _assetIdentity(np);
      if(seen[idKey]){
        touched = true;
        changes.push({ vehicleId: v.id, from: p, to: null, reason: 'duplicate-identity' });
        return;
      }
      seen[idKey] = 1;
      if(np !== p){
        touched = true;
        changes.push({ vehicleId: v.id, from: p, to: np, reason: 'canonicalize' });
      }
      next.push(np);
    });
    if(touched && !dryRun){
      if(!window.__TCG_REF_BACKUP__) window.__TCG_REF_BACKUP__ = {};
      window.__TCG_REF_BACKUP__[v.id] = arr.slice();
      v.videoPaths = next;
      hit.push(v);
    }
  });
  if(changes.length && !dryRun){
    try{ localStorage.setItem(REF_NORM_BACKUP_KEY, JSON.stringify(window.__TCG_REF_BACKUP__ || {})); }catch(e){}
    _cosPersistChanged(hit);
    try{ notifyMediaChange('refs-normalized'); }catch(e){}
  }
  return { ok: true, dryRun: dryRun, changed: changes.length, vehicles: hit.length, changes: changes };
}

/** 回滚引用规范化(现场兜底用): 从备份恢复 videoPaths */
function rollbackMediaRefs(){
  let bak = {};
  try{ bak = JSON.parse(localStorage.getItem(REF_NORM_BACKUP_KEY) || '{}') || {}; }catch(e){ bak = {}; }
  const hit = [];
  _vehicles().forEach(function(v){
    const old = bak[v.id];
    if(Array.isArray(old) && old.length){
      v.videoPaths = old.slice();
      hit.push(v);
    }
  });
  if(hit.length){
    _cosPersistChanged(hit);
    try{ notifyMediaChange('refs-rollback'); }catch(e){}
  }
  return { ok: true, vehicles: hit.length };
}

function open(){
  /* V10.33.2 需求2: 资源库台账含全车媒体路径/云端指纹, 仅组长可见 */
  if(typeof _canEdit==='function'&&!_canEdit()){
    if(typeof showToast==='function')showToast('资源库仅组长可用');
    return;
  }
  /* 从菜单进入 = 看全量台账, 清掉车型/资产定位的临时收窄 */
  _vehicleFocus = null;
  _focusPath = '';
  _page = 0;
  /* 上次离线/失败的硬删除请求, 进入资源库时补交一次 */
  flushDeleteQueue();
  /* V10.35.21 需求4/5: 进资源库先只读探测历史引用差异, 由组长点提示条统一,
   * 不静默改写车型数据(等价改写也走显式确认, 见 applyRefNormalize) */
  _refNormPending = _probeRefNorm();
  /* V10.35.20 需求2: 从底部 Tab 进入资源库一定是正常台账, 不能在回收站态里打转 */
  _trashMode = false;
  _trashBackToMy = false;
  if(typeof showScreen === 'function') showScreen('screen-media-library');
  refresh(false);
  /* V10.31.2: 登记表(媒体增删改)同样补交, 避免"上次没传上去就永久不同步" */
  flushRegistrySync();
}

/* ============================================================
 * V10.35.20 需求2: "我的"页回收站入口
 * ------------------------------------------------------------
 * 旧版回收站只能从资源库右上「更多」菜单进入, 组长现场找不到;
 * 且 toggleTrash() 是开关语义 —— 从"我的"页调用若当前已在回收站态,
 * 反而会退出, 表现为"点了没反应"。这里提供幂等的 openTrash():
 *   固定进入回收站态, 清掉车型/资产收窄, 直接拉一次台账。
 * ============================================================ */
function openTrash(){
  if(typeof _canEdit==='function'&&!_canEdit()){
    if(typeof showToast==='function')showToast('回收站仅组长可用');
    return false;
  }
  _vehicleFocus = null;
  _focusPath = '';
  _page = 0;
  _trashMode = true;
  _trashBackToMy = true;
  if(typeof showScreen === 'function') showScreen('screen-media-library');
  refresh(true);
  return true;
}

/** 关掉回收站并回到"我的"页(头部返回键用) */
function closeTrash(){
  _trashMode = false;
  _trashBackToMy = false;
  _page = 0;
  if(typeof showScreen === 'function') showScreen('screen-my');
  if(typeof updateMyInfo === 'function'){ try{ updateMyInfo(); }catch(e){} }
  try{ refreshBadges(); }catch(e){}
}

/** V10.35.20: 退出回收站 —— 来自"我的"页的返回"我的", 资源库内进入的回到资源库列表 */
function exitTrash(){
  if(_trashBackToMy) return closeTrash();
  _trashMode = false;
  _trashBackToMy = false;
  _page = 0;
  render();
  try{ refreshBadges(); }catch(e){}
}

/** "我的"页回收站角标: 媒体回收站 + 车型回收站 */
function myTrashCount(){
  let n = 0;
  try{ n += (typeof trashEntries==='function') ? (trashEntries()||[]).length : 0; }catch(e){}
  try{ n += (typeof vehicleTrashCount==='function') ? (vehicleTrashCount()||0) : 0; }catch(e){}
  return n;
}
function refreshBadges(){
  if(typeof document === 'undefined' || !document.getElementById) return 0;
  const el = document.getElementById('trash-badge-my');
  if(!el) return 0;
  const n = myTrashCount();
  el.textContent = String(n);
  /* css/app.css 里 .red-dot 默认 display:none, 靠 .show 显示 */
  el.classList.toggle('show', n > 0);
  const hint = document.getElementById('trash-hint-my');
  if(hint){
    hint.textContent = n > 0 ? ('已删除的车型与媒体 · ' + n + ' 项可恢复') : '已删除的车型与媒体 · 可恢复';
  }
  return n;
}
/** 全局壳: demo.html 菜单直接调 */
function openRecycleBin(){ return openTrash(); }

/* ============================================================
 * V10.35.30 需求5 「替换文件」（删除前的第三选项）
 * ------------------------------------------------------------
 * 现场诉求: 组长发现某个车型的照片/视频传错了, 现在的路只有"删掉再补传",
 *   删完车型详情会缺一块, 且旧文件被彻底删掉后无法反悔。
 * 新语义(与旧版原地覆盖不同):
 *   ① 新文件按正常上传通道入库(生成新键, COS 直传/飞书回退与资源库上传同一条链路);
 *   ② 旧文件**不覆盖、不物理删除** —— 写回收站记录 + 登记表墓碑, 视图立刻隐藏;
 *   ③ 旧文件是软删还是硬删, 由组长在回收站里决定(软删可恢复, 硬删才真正清 COS);
 *   ④ 全程先上传成功再动旧文件, 上传失败不动旧资产, 不会出现"换了一半"。
 * ============================================================ */

/** 文件 → 'photo' | 'video' | ''（替换必须同类型, 否则板块会错位） */
function _fileKind(file){
  const n = String((file && file.name) || '');
  const t = String((file && file.type) || '');
  if(/^video\//.test(t) || /\.(mp4|mov|m4v|webm|avi|mkv|3gp)$/i.test(n)) return 'video';
  if(/^image\//.test(t) || /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(n)) return 'photo';
  return '';
}

/**
 * 替换可行性判定（纯函数, 供单测）
 * @returns {{ok:boolean, reason:string, shared:boolean}}
 */
function planReplaceMedia(path, oldKind, newKind, ownerCount){
  if(!path) return { ok: false, reason: 'no-path', shared: false };
  if(!newKind) return { ok: false, reason: 'unknown-file', shared: false };
  if(oldKind && newKind !== oldKind) return { ok: false, reason: 'kind-mismatch', shared: false };
  return { ok: true, reason: '', shared: (Number(ownerCount) || 0) > 1 };
}

/** 替换失败原因 → 面向组长的中文说明 */
function replaceReasonText(reason, oldKind){
  const k = oldKind === 'video' ? '视频' : '照片';
  if(reason === 'kind-mismatch') return '替换文件类型不符：这里需要' + k + '，请重新选择';
  if(reason === 'unknown-file') return '无法识别该文件类型，请选择图片或视频';
  if(reason === 'no-path') return '未选择要替换的资源';
  return '无法替换：' + reason;
}

function replaceFlow(path){
  if(!_canEdit()){ _toast('仅组长可替换资源'); return; }
  if(!path){ _toast('未选择资源'); return; }
  const asset = allAssets().find(function(a){ return a.path === path; });
  const kind = (asset && asset.kind) || (_videoLike(path) ? 'video' : 'photo');
  let input = document.getElementById('ml-replace-input');
  if(!input){
    input = document.createElement('input');
    input.type = 'file';
    input.id = 'ml-replace-input';
    input.style.display = 'none';
    document.body.appendChild(input);
  }
  /* accept 跟着被替换的资产走: 替换视频只让选视频, 从入口就挡住类型错配 */
  input.accept = kind === 'video' ? 'video/*' : 'image/*';
  input.value = '';
  input.onchange = function(){
    const f = input.files && input.files[0];
    if(f) onReplaceFile(path, f);
  };
  input.click();
}

/** 多车型共用同一份媒体时, 让组长明确"这次替换算在哪台车上" */
function _pickVehicleForReplace(owners, cb){
  if(!owners.length){ cb(null); return; }
  if(owners.length === 1){ cb(owners[0]); return; }
  let el = document.getElementById('ml-replace-owner');
  if(!el){
    el = document.createElement('div');
    el.id = 'ml-replace-owner';
    el.className = 'modal-overlay';
    el.addEventListener('click', function(e){ if(e.target === el) el.classList.remove('show'); });
    document.body.appendChild(el);
  }
  el.innerHTML = '<div class="modal-sheet" style="max-height:70vh">' +
    '<div class="flex items-center justify-between px-4 py-3 border-b border-gray-100">' +
      '<div class="text-sm font-medium">这份媒体被多台车共用，替换算在哪台车</div>' +
      '<button onclick="document.getElementById(\'ml-replace-owner\').classList.remove(\'show\')" ' +
        'class="text-gray-400 text-xl leading-none">×</button>' +
    '</div>' +
    '<div class="p-3 space-y-2 overflow-auto">' +
      owners.map(function(o, i){
        return '<button data-replace-owner="' + i + '" class="w-full text-left px-3 py-2.5 rounded-xl bg-gray-50 text-sm text-gray-800">' +
          esc(o.display || ('车型' + o.id)) + '</button>';
      }).join('') +
    '</div></div>';
  el.querySelectorAll('[data-replace-owner]').forEach(function(btn){
    btn.onclick = function(){
      const i = Number(btn.getAttribute('data-replace-owner')) || 0;
      el.classList.remove('show');
      cb(owners[i] || null);
    };
  });
  el.classList.add('show');
}

/**
 * 换文件主体: 先上传新文件 → 成功后旧文件进回收站。
 * @param {string} path 被替换的旧路径(媒体登记表口径)
 * @param {File} file 新文件
 */
async function onReplaceFile(path, file){
  if(!_canEdit()){ _toast('仅组长可替换资源'); return; }
  if(!path || !file){ _toast(replaceReasonText('no-path')); return; }
  const asset = allAssets().find(function(a){ return a.path === path; });
  const oldKind = (asset && asset.kind) || (_videoLike(path) ? 'video' : 'photo');
  const newKind = _fileKind(file);
  const owners = _ownersOf(path, { baselineOnly: true });
  const plan = planReplaceMedia(path, oldKind, newKind, owners.length);
  if(!plan.ok){ _toast(replaceReasonText(plan.reason, oldKind)); return; }
  /* 车型归属: 基线引用优先; 只有登记表归属(纯上传资产)时退回登记行 */
  const reg = registryRow(path) || {};
  const candidates = owners.length ? owners : (reg.vehicleId != null
    ? [{ id: reg.vehicleId, display: reg.display || ('车型' + reg.vehicleId) }] : []);
  if(!candidates.length){ _toast('这份媒体没有归属车型，无法确定替换给谁'); return; }
  const hint = _replaceOwnerHint;
  _replaceOwnerHint = null;
  let pick = candidates;
  if(hint != null){
    const hit = candidates.filter(function(o){ return String(o.id) === String(hint); });
    if(hit.length) pick = hit;
  }
  /* 用 Promise 把"选归属车型 → 上传 → 旧件进回收站"整条链包起来,
   * 调用方 await onReplaceFile 就能拿到真正的完成时刻(测试与进度提示都依赖这点)。 */
  await new Promise(function(done){
    _pickVehicleForReplace(pick, function(owner){
      if(!owner){ done(); return; }
      const target = _vehicles().find(function(v){ return String(v.id) === String(owner.id); });
      if(!target){ _toast('归属车型已不存在，请先修正引用'); done(); return; }
      Promise.resolve(_doReplaceMedia(path, file, oldKind, target, owners)).then(done, function(){ done(); });
    });
  });
}

async function _doReplaceMedia(path, file, oldKind, target, owners){
  const before = Object.keys(registryRows());
  const prevTarget = _uploadTarget;
  let up = null;
  try{
    /* 复用资源库上传通道: COS 直传/飞书回退、判重、登记、云端标记、进度弹窗全部同一套实现。
     * 这里不重写一份上传逻辑, 否则又是一个"两个入口两种行为"的分裂点。
     * V10.35.31 需求5: acceptDuplicate —— 组长从相册选到的文件常常是库里已有的那张
     * (修正版重发、同名图再传)。旧实现把它当"重复跳过", 替换随即以"未新增资产"失败,
     * 现场表现就是"替换文件点了没反应 / 说重复"。现在命中既有资产时按规则复用。 */
    _uploadTarget = target;
    up = await onUploadFiles([file], { acceptDuplicate: true });
  }catch(e){
    up = null;
  }finally{
    _uploadTarget = prevTarget;
  }
  if(!up || (!up.ok && !(up.reuse && up.reuse.length))){
    _toast('替换失败：新文件没能上传，原文件保持不动');
    return;
  }
  const added = Object.keys(registryRows()).filter(function(p){ return before.indexOf(p) < 0; });
  let newPath = added.find(function(p){
    const r = registryRow(p) || {};
    return r.kind === oldKind && String(r.vehicleId) === String(target.id);
  }) || added[0] || '';
  let reused = false;
  if(!newPath && up.reuse && up.reuse.length){
    /* 复用只认"本车可用的同类型资产": 本车登记件、或已与本车共享的基线引用。
     * 别的车型的独享媒体不能被悄悄抢过来, 否则归属台账会错乱。 */
    const mine = up.reuse.filter(function(p){
      const r = registryRow(p) || {};
      if(r.kind !== oldKind) return false;
      if(String(r.vehicleId) === String(target.id)) return true;
      return _ownersOf(p, { baselineOnly: true }).some(function(o){ return String(o.id) === String(target.id); });
    });
    if(mine.length){ newPath = mine[0]; reused = true; }
    else{
      const r0 = registryRow(up.reuse[0]) || {};
      const owner = r0.display || (r0.vehicleId != null ? ('车型' + r0.vehicleId) : '其他车型');
      _toast('所选文件已在资源库里（归属' + owner + '，不是本车共享件），请换一张');
      return;
    }
  }
  if(!newPath){
    _toast('新文件与资源库里已有内容重复（未新增资产），原文件保持不动');
    return;
  }
  if(_assetIdentity(newPath) === _assetIdentity(path)){
    _toast('所选文件与当前文件内容相同，无需替换');
    return;
  }
  /* 旧文件: 进回收站 + 写墓碑 → 车型视图立刻只显示新文件;
   * 物理删除一律不在这一步做, 由组长在回收站里决定软删/硬删。 */
  const effectiveOwners = owners.length ? owners : [{ id: target.id, display: target.display }];
  moveToTrash(path, 'replaced', oldKind, effectiveOwners);
  registryTombstone(path, 'replaced', effectiveOwners, oldKind);
  _scheduleRegistrySync();
  try{ render(); }catch(e){}
  try{ notifyMediaChange('media-replaced'); }catch(e){}
  _toast(reused
    ? '已替换为资源库里相同内容的文件，原文件已移入回收站'
    : ('已替换为「' + String(file.name || '').slice(-20) + '」，原文件已移入回收站'));
}

/* ================= V10.33.0 需求3: COS 页人为干预 =================
 * 场景: 车型传错媒体 / 媒体挂错车型。组长要能在 COS 页直接删、改名、改归属，
 * 且这些动作必须同时落到「车型引用 + 媒体登记表 + 云端」，不能只在页面上消失。
 * 所有函数都返回 {ok, ...} 或 {ok:false, error}，调用方据此给真实提示，
 * 禁止把失败伪装成成功。 */

/** key → 'photo' | 'video'（按扩展名判定，和 COS 页一致） */
function _cosKindOf(key){
  return /\.(mp4|mov|m4v|webm)$/i.test(String(key || '')) ? 'video' : 'photo';
}

/** 从所有车型的 photoPaths/videoPaths 里摘掉该 key，返回受影响的车型数组 */
function _cosDetach(key){
  var hit = [];
  _vehicles().forEach(function(v){
    var changed = false;
    ['photoPaths', 'videoPaths'].forEach(function(f){
      var arr = v[f];
      if(Array.isArray(arr) && arr.some(function(p){ return _refSame(p, key); })){
        v[f] = arr.filter(function(p){ return !_refSame(p, key); });
        changed = true;
      }
    });
    if(changed) hit.push(v);
  });
  return hit;
}

/**
 * V10.33.3【三方打通】把某条媒体从所有车型的 payload 里真正摘除。
 *
 * 背景(踩坑): 资源库「彻底删除」与回收站「彻底删除」此前只写墓碑
 *   (registryTombstone/registryPurge) + 重渲染, 车型 payload 的
 *   photoPaths/videoPaths 里仍留着这条路径, 靠 mediaPathsFor() 用墓碑
 *   在视图层过滤掉。表现是"看起来删了", 但:
 *     ① 新设备/清除数据后墓碑没同步到 → 车型页出现死链(图直接 404);
 *     ② 云端车型快照、web-data、manifest 三方仍把它当引用, 死引用永久累积;
 *     ③ photoSections/photoLabels 与 photoPaths 按下标对齐, 只过滤不摘除时
 *        下标会整体错位, 后面每张图都顶着前一图的板块标签。
 *   因此"不可恢复的彻底删除"必须同步摘引用, 而不是只写墓碑。
 *
 * 与 _cosDetach 的区别: _cosDetach 只过滤数组(供改名/重分配复用), 本函数
 *   额外对齐 photoSections/photoLabels 并落盘标脏, 保证三方数据一致。
 *
 * @param {string} path 媒体路径
 * @returns {Array<object>} 受影响的车型(已持久化 + 标脏)
 */
function detachVehicleRefs(path){
  path = String(path || '').trim();
  if(!path) return [];
  var hit = [];
  _vehicles().forEach(function(v){
    var changed = false;
    ['photoPaths', 'videoPaths'].forEach(function(f){
      var arr = v[f];
      if(!Array.isArray(arr)) return;
      /* 倒序剔除, 保证每次 splice 后剩余下标仍然有效 */
      for(var i = arr.length - 1; i >= 0; i--){
        if(!_refSame(arr[i], path)) continue;
        arr.splice(i, 1);
        if(f === 'photoPaths'){
          if(Array.isArray(v.photoSections) && v.photoSections.length > i) v.photoSections.splice(i, 1);
          if(Array.isArray(v.photoLabels) && v.photoLabels.length > i) v.photoLabels.splice(i, 1);
        }
        changed = true;
      }
    });
    if(changed) hit.push(v);
  });
  if(hit.length) _cosPersistChanged(hit);
  return hit;
}

/* ============================================================
 * V10.35.20 需求5【车辆详情 / 资源库 / COS 三处互通统一】
 *
 * 旧版三个入口各管各的：详情页保存只重渲染详情，资源库删完只改自己的内存，
 * COS 页删完只刷自己的列表。结果同一份媒体在三处"在不在、归谁、什么状态"
 * 对不上，现场就会看到「一个在云端、一个待入库」这种割裂现象。
 *
 * 统一约定（唯一的写入口 + 唯一的刷新出口）：
 *   1) 增/删/改名/改归属/恢复/彻底删除 一律走本文件的台账函数；
 *   2) 台账写完后统一由 _cosPersistChanged → notifyMediaChange 广播；
 *   3) 广播只刷新当前可见的页面，避免隐藏页做无谓的云端列举。
 * 资产身份用 _assetIdentity()：视频按 tcgv_<hash> 文件名归一（业务上全局唯一），
 * 照片按完整路径，保证三处认的是"同一件东西"。
 * ============================================================ */
function notifyMediaChange(reason){
  var why = String(reason || 'media-change');
  function _visible(id){
    try{
      var el = document.getElementById(id);
      return !!(el && el.classList && el.classList.contains('active'));
    }catch(e){ return false; }
  }
  /* ① 资源库：打开中才重渲染（refresh 会拉起索引，不活跃时不打扰） */
  if(_visible('screen-media-library')){
    try{ refresh(false); }catch(e){ console.warn('[资源库] 变更后刷新失败', e && e.message); }
  }
  /* ② 车辆详情：正在看这台车才重渲染，徽标/汇总跟着资源库口径走 */
  try{
    if(_visible('screen-detail') && typeof _renderVehicleDetail === 'function' &&
       typeof state !== 'undefined' && state && state.currentVehicleId){
      _renderVehicleDetail(state.currentVehicleId);
    }
  }catch(e){ console.warn('[资源库] 详情页联动刷新失败', e && e.message); }
  /* ③ COS 浏览器：打开中才重列，否则会无谓地打云端接口 */
  try{
    if(_visible('screen-cos') && window.CosBrowser && typeof window.CosBrowser.refresh === 'function'){
      window.CosBrowser.refresh();
    }
  }catch(e){ console.warn('[资源库] COS 联动刷新失败', e && e.message); }
  /* ④ 我的页回收站角标 */
  try{ refreshBadges(); }catch(e){}
  /* V10.35.24 需求6: 只留"最后一次动作"喂不出复现步骤 —— 现场连点两三次操作后,
   * 反馈里只剩最后一句话。这里维护最近 8 条轨迹(只在内存, 不上行), 供反馈诊断生成步骤。 */
  try{
    window.TCG_LAST_MEDIA_CHANGE = { at: Date.now(), reason: why };
    var _tr = Array.isArray(window.TCG_MEDIA_TRACE) ? window.TCG_MEDIA_TRACE : [];
    _tr.push({ at: Date.now(), reason: why });
    if(_tr.length > 8) _tr = _tr.slice(_tr.length - 8);
    window.TCG_MEDIA_TRACE = _tr;
  }catch(e){}
}

/** 车型数据变了要落盘 + 标脏 + 触发上行同步，否则改动只活在内存里 */
function _cosPersistChanged(hit){
  (hit || []).forEach(function(v){
    if(typeof markLocalDirty === 'function') markLocalDirty(v.id, 'edit');
  });
  if(typeof persistVehicles === 'function') {
    Promise.resolve().then(function(){ return persistVehicles(); }).catch(function(){});
  }
  if(typeof window !== 'undefined' && typeof window.renderVehicles === 'function') {
    try { window.renderVehicles(); } catch(e){}
  }
  /* V10.33.4【云端同步真打通: 删除后必须把车型数据推上去】
   * 旧版只 markLocalDirty + persistVehicles, 不调度自动同步 ——
   * 云端 vehicle_sync_data.json 里的 photoPaths/videoPaths 仍指着已删的媒体,
   * 其他设备/重装后一拉就"复活", 现场表现就是「云端同步没打通」。
   * scheduleAutoSyncAfterSave 内部已做 canEdit/飞书配置/防抖/互斥判断, 组员端静默跳过。 */
  try{
    if(typeof scheduleAutoSyncAfterSave === 'function') scheduleAutoSyncAfterSave();
  }catch(e){ console.warn('[资源库] 删除后调度云端同步失败', e && e.message); }
  /* V10.35.20 需求5: 三处联动刷新统一从这里广播(详情/资源库/COS/我的角标) */
  try{ notifyMediaChange('vehicle-refs-changed'); }catch(e){}
}

/**
 * COS 页直接删除对象后同步台账与车型引用。
 * @param {string} key COS key
 * @returns {{ok:boolean, key?:string, owners?:Array, vehicles?:Array, error?:string}}
 */
function onCosObjectDeleted(key){
  key = String(key || '').trim();
  if(!key) return { ok: false, error: 'empty_key' };
  if(!_isMediaPath(key) && key.indexOf('media-library/') !== 0){
    return { ok: false, error: 'key_out_of_scope' };
  }
  var owners = _ownersOf(key);
  var kind = _cosKindOf(key);
  var hit = detachVehicleRefs(key);   /* 先摘引用(含板块/标签下标对齐)，再写墓碑，避免"删了又复活" */
  registryTombstone(key, 'cos_page_delete', owners, kind);
  registryPurge(key);                 /* 云端对象已不存在，登记表不能再让它复活 */
  _regSave();
  /* V10.33.3 三方打通: COS 页删除只删了对象本身, 仓库里的照片/视频资产与
   * media_library.json 索引不会跟着变 —— 资源库会留下"索引里有、点开 404"的幽灵项,
   * manifest 也仍把它算进资产。车辆目录下的 key 补投硬删队列, 由 CI(每15分钟)
   * git rm + 重建索引收敛。COS 对象已被删除, 消费端对 404 幂等, 不会重复删错。 */
  /* V10.35.17【三向闭环】baseline 视频(key=media-library/baseline/tcgv_xxx.mp4)
   * 与车型目录照片一样会在仓库/映射/Release 里留副本。旧条件只认
   * vehicle_images/vehicle_videos/，baseline 删除后资源库索引与映射永远残留；
   * 这里与后台白名单保持同一前缀集合，三个入口的删除语义才一致。 */
  if(/^(vehicle_(images|videos)\/|media-library\/baseline\/)/.test(key)){
    try{ enqueueHardDelete(key, kind, owners); _scheduleDeleteQueueSync(); }
    catch(e){ console.warn('[资源库] COS 删除补投队列失败', e); }
  }
  _cosPersistChanged(hit);
  try { _scheduleRegistrySync(); } catch(e){}
  /* V10.35.20 需求5: 台账/墓碑写完后必须再广播一次 —— detachVehicleRefs 内部的
   * 广播发生在墓碑写入之前, 那一刻资源库仍能看到旧行(会闪一下"幽灵项")。 */
  try{ notifyMediaChange('registry-written'); }catch(e){}
  return { ok: true, key: key, kind: kind, owners: owners, vehicles: hit.map(function(v){ return v.id; }) };
}

/**
 * COS 页改名/移动对象后：把车型引用与登记表一起搬到新 key。
 * @param {string} from 旧 key
 * @param {string} to   新 key
 */
/**
 * 车型数组里的旧 key 换成新 key，并去重。
 * V10.35.17【三向闭环】旧实现用 arr.map 简单替换：若目标 key 已被同车型引用，
 * 就会出现两条完全相同的 path（详情页重复卡片、photoSections/photoLabels 下标错位）。
 * 这里按"第一个 from/to 的位置保留一条 to，其余同 key 全部折叠"重建数组，
 * 照片的板块/标签同步重排，保证长度与 photoPaths 严格一致。
 */
function _renameRefInVehicle(v, from, to, kind){
  var field = kind === 'video' ? 'videoPaths' : 'photoPaths';
  var arr = Array.isArray(v[field]) ? v[field] : [];
  var fromIdx = arr.findIndex(function(p){ return _refSame(p, from); });
  if(fromIdx < 0) return false;
  var toIdx = arr.findIndex(function(p){ return _refSame(p, to); });
  var keepIdx = toIdx >= 0 ? Math.min(fromIdx, toIdx) : fromIdx;
  var secs = (kind !== 'video' && Array.isArray(v.photoSections)) ? v.photoSections : null;
  var labs = (kind !== 'video' && Array.isArray(v.photoLabels)) ? v.photoLabels : null;
  var nArr = [], nSecs = [], nLabs = [];
  arr.forEach(function(p, i){
    if(_refSame(p, from) || _refSame(p, to)){
      if(i === keepIdx){
        nArr.push(to);
        if(secs) nSecs.push(secs[i] || 'exterior');
        if(labs) nLabs.push(labs[i] || '');
      }
      return;
    }
    nArr.push(p);
    if(secs) nSecs.push(secs[i] || 'exterior');
    if(labs) nLabs.push(labs[i] || '');
  });
  v[field] = nArr;
  if(secs) v.photoSections = nSecs;
  if(labs) v.photoLabels = nLabs;
  return true;
}

function onCosObjectRenamed(from, to){
  from = String(from || '').trim();
  to = String(to || '').trim();
  if(!from || !to) return { ok: false, error: 'empty_key' };
  if(from === to) return { ok: true, from: from, to: to, vehicles: [] };
  var owners = _ownersOf(from);
  var kind = _cosKindOf(to);
  var hit = [];
  _vehicles().forEach(function(v){
    if(_renameRefInVehicle(v, from, to, kind)) hit.push(v);
  });
  var rows = _regStore();
  var prev = rows[from] || {};
  rows[to] = Object.assign({}, prev, {
    path: to, kind: kind, at: Date.now(),
    vehicles: owners || prev.vehicles || []
  });
  delete rows[to].deletedAt;
  delete rows[to].deletedReason;
  delete rows[to].purgedAt;
  registryPurge(from);
  _regSave();
  /* V10.35.17: 旧 key 在仓库/索引/映射里仍有副本，必须走硬删队列收敛，
   * 否则资源库会留下"索引里有、COS 已改名"的幽灵项。 */
  if(/^(vehicle_(images|videos)\/|media-library\/baseline\/)/.test(from)){
    try{ enqueueHardDelete(from, kind || _cosKindOf(from), owners); _scheduleDeleteQueueSync(); }
    catch(e){ console.warn('[资源库] COS 改名补投旧键清理失败', e && e.message); }
  }
  _cosPersistChanged(hit);
  try { _scheduleRegistrySync(); } catch(e){}
  /* V10.35.20 需求5: 台账/墓碑写完后必须再广播一次 —— detachVehicleRefs 内部的
   * 广播发生在墓碑写入之前, 那一刻资源库仍能看到旧行(会闪一下"幽灵项")。 */
  try{ notifyMediaChange('registry-written'); }catch(e){}
  return { ok: true, from: from, to: to, kind: kind, vehicles: hit.map(function(v){ return v.id; }) };
}

/**
 * 把某个 COS 对象的归属改到指定车型（组长纠正"车型 ↔ 媒体"错配的主力操作）。
 * 会从其它车型摘掉该 key，并在登记表里把 vehicleId/display 指向新车型。
 */
function onCosObjectReassigned(key, vehicleId){
  key = String(key || '').trim();
  if(!key) return { ok: false, error: 'empty_key' };
  var vid = String(vehicleId == null ? '' : vehicleId).trim();
  if(!vid) return { ok: false, error: 'empty_vehicle' };
  /* V10.35.20 需求3【改归属失败】: COS 面板的下拉来自 js/16-cos-browser.js 的 vehicles()
   * (优先 State.vehicles / window.state.vehicles), 而台账写入查的是本文件 _vehicles()
   * (优先词法 VEHICLES)。两个数组只要不是同一个实例, 就会出现"选得到却查不到"→
   * vehicle_not_found。这里先按 id 精确匹配, 再按 display/plate 兜底, 并把候选集数量
   * 写进 detail, 让现场能看到"下拉有几项 / 台账有几项"。 */
  var list = _vehicles();
  var v = list.find(function(x){ return String(x.id) === vid; });
  if(!v) v = list.find(function(x){ return String(x.display || '') === vid || String(x.plate || '') === vid; });
  if(!v){
    return {
      ok: false, error: 'vehicle_not_found',
      detail: '目标车型「' + vid + '」不在当前台账(' + list.length + ' 台)里, 请返回车型列表重新进入后再改归属'
    };
  }
  /* V10.35.20 需求3: kind 判定放宽到 _videoLike(含 avi/mkv/3gp), 与资源库展示口径一致;
   * 旧 _cosKindOf 只认 mp4/mov/m4v/webm, 会把 .MOV / .3gp 当照片挂进 photoPaths。 */
  var kind = _videoLike(key) ? 'video' : 'photo';
  /* V10.35.20 需求3: 摘除必须用 detachVehicleRefs —— 旧 _cosDetach 只过滤数组,
   * 不同步 photoSections/photoLabels, 照片被移走后后面每张图都顶着前一图的板块标签。 */
  var hit = detachVehicleRefs(key);
  var field = kind === 'video' ? 'videoPaths' : 'photoPaths';
  var arr = Array.isArray(v[field]) ? v[field].filter(function(p){ return !_refSame(p, key); }) : [];
  var baseLen = arr.length;
  v[field] = [key].concat(arr);
  if(kind === 'photo'){
    /* 分区/标签与 photoPaths 按下标严格对齐: 先按插入前长度裁剪, 再头部同步插入一项 */
    var secs = Array.isArray(v.photoSections) ? v.photoSections.slice(0, baseLen) : [];
    var labs = Array.isArray(v.photoLabels) ? v.photoLabels.slice(0, baseLen) : [];
    while(secs.length < baseLen) secs.push('exterior');
    while(labs.length < baseLen) labs.push('');
    secs.unshift('exterior');
    labs.unshift('');
    v.photoSections = secs;
    v.photoLabels = labs;
  }
  if(hit.indexOf(v) < 0) hit.push(v);
  var rows = _regStore();
  /* V10.35.26 需求3: 台账里没有这条登记时(COS 桶里存在但从未登记/登记被清),
   * 改归属会顺手建档。旧版静默写成 manual_fix, 事后无法区分"纠正既有登记"和"新建登记",
   * 一旦传入已删除的 key 就会留下幽灵行。这里显式标记来源并回传 registeredNew,
   * 由调用端提示"已登记并挂到 X", 现场能立刻发现异常。 */
  var _isNewRow = !rows[key];
  rows[key] = Object.assign({}, rows[key] || {}, {
    path: key, kind: kind, vehicleId: v.id, display: v.display || '',
    vehicles: [{ id: v.id, display: v.display || '' }],
    source: _isNewRow ? 'cos_register' : 'manual_fix', at: Date.now()
  });
  delete rows[key].deletedAt;
  delete rows[key].deletedReason;
  delete rows[key].purgedAt;
  _regSave();
  _cosPersistChanged(hit);
  try { _scheduleRegistrySync(); } catch(e){}
  /* V10.35.20 需求5: 台账/墓碑写完后必须再广播一次 —— detachVehicleRefs 内部的
   * 广播发生在墓碑写入之前, 那一刻资源库仍能看到旧行(会闪一下"幽灵项")。 */
  try{ notifyMediaChange('registry-written'); }catch(e){}
  return { ok: true, key: key, kind: kind, vehicleId: v.id, display: v.display || '',
    vehicles: hit.map(function(x){ return x.id; }), registeredNew: _isNewRow,
    detail: _isNewRow ? ('该文件此前没有登记记录, 已登记并挂到「' + (v.display || v.id) + '」') : '' };
}

window.MediaLibrary = {
  isBareVideoAsset: _isBareVideoAsset,
  cosKeyFor: _cosKeyFor,
  /* V10.35.20 需求3: 车型下拉与改归属写入共用同一数据源(消除 vehicle_not_found) */
  vehiclesList: function(){ return _vehicles(); },
  open: open,
  refresh: refresh,
  setFilter: setFilter,
  toggleMoreFilters: toggleMoreFilters,
  toggleMenu: toggleMenu,
  closeMenu: closeMenu,
  setQuery: setQuery,
  preview: preview,
  closePreview: closePreview,
  /* V10.35.24 需求4/5: 状态口径说明 + 资源库端改归属(与 COS 端同一条实现) */
  dismissLegend: dismissLegend,
  /* V10.35.27: 手机端点标签即出人话说明, 图例关掉后可随时重看 */
  explainTag: explainTag,
  tagHint: tagHint,
  showLegend: showLegend,
  openReassign: openReassign,
  doReassign: doReassign,
  copyPath: copyPath,
  exportMissing: exportMissing,
  openVehicle: openVehicle,
  /* V10.27.3 车型详情 ↔ 资源库双向联动 */
  openForVehicle: openForVehicle,
  openPath: openPath,
  clearVehicleFocus: clearVehicleFocus,
  decorateVehicleMedia: decorateVehicleMedia,
  vehicleSummary: vehicleSummary,
  /* V10.26.0 云端实测与资源管理 */
  loadIndex: loadIndex,
  checkCloud: checkCloud,
  uploadFlow: uploadFlow,
  onUploadFiles: onUploadFiles,
  deleteCloud: deleteCloud,
  /* V10.28.4 移出资源库: 软删除 / 硬删除 + 清理队列 */
  openDeleteChoice: openDeleteChoice,
  closeDeleteChoice: closeDeleteChoice,
  softDeleteChosen: softDeleteChosen,
  hardDeleteChosen: hardDeleteChosen,
  hardDelete: hardDelete,
  deleteQueueItems: deleteQueueItems,
  deleteQueuePending: deleteQueuePending,
  deleteQueueMerge: deleteQueueMerge,
  enqueueHardDelete: enqueueHardDelete,
  deleteQueueSync: deleteQueueSync,
  flushDeleteQueue: flushDeleteQueue,
  /* V10.33.4: 队列真实提交状态与一键重提(UI 不再靠猜) */
  deleteQueueStatus: deleteQueueStatus,
  retryDeleteQueue: retryDeleteQueue,
  /* V10.33.2: 供车型保存后判断"云端清理是否真的清了", 不再用 flush 的返回值猜语义 */
  /* 注意: deleteQueuePending() 返回的是「滞留项数组」, 对外只暴露数量 ——
   * 调用方(03-vehicles 保存后回查)拿数字比较, 若直接给数组, `left > 0`
   * 会恒为 false → 又变成"永远显示成功"的假象。 */
  pendingDeleteCount: function(){ return deleteQueuePending().length; },
  /* V10.28.0 回收站: 删除可恢复 */
  toggleTrash: toggleTrash,
  /* V10.35.20 需求2: 幂等进入回收站(供"我的"页入口调用) */
  openTrash: openTrash,
  closeTrash: closeTrash,
  exitTrash: exitTrash,
  myTrashCount: myTrashCount,
  refreshBadges: refreshBadges,
  openRecycleBin: openRecycleBin,
  render: render,   // V10.35.13: 车型回收站恢复后重绘
  restoreFromTrash: restoreFromTrash,
  purgeFromTrash: purgeFromTrash,
  trashVehicleMedia: trashVehicleMedia,
  trashCount: trashCount,
  trashEntries: trashEntries,
  isTrashed: isTrashed,
  moveToTrash: moveToTrash,
  loadCloudPreview: loadCloudPreview,
  setPage: setPage,
  /* V10.28.2 媒体登记表(运行时单一真源) */
  registryRows: registryRows,
  reloadRegistry: reloadRegistry,
  /* V10.35.20 需求5: 三处(详情/资源库/COS)变更后统一广播刷新 */
  notifyMediaChange: notifyMediaChange,
  assetIdentity: _assetIdentity,
  refSame: _refSame,
  normalizeMediaRefs: normalizeMediaRefs,
  rollbackMediaRefs: rollbackMediaRefs,
  applyRefNormalize: applyRefNormalize,
  dismissRefNorm: dismissRefNorm,
  refNormPending: function(){ return _refNormPending; },
  registryRow: registryRow,
  registryMerge: registryMerge,
  registryAdd: registryAdd,
  registryTombstone: registryTombstone,
  registryRestore: registryRestore,
  registryPurge: registryPurge,
  registryAssets: registryAssets,
  mediaPathsFor: mediaPathsFor,
  mediaMetaFor: mediaMetaFor,
  mediaRegistrySync: mediaRegistrySync,
  mediaRegistryPull: mediaRegistryPull,
  /* V10.31.2: 备份恢复 / 补交同步 */
  mediaRegistryDirty: mediaRegistryDirty,
  flushRegistrySync: flushRegistrySync,
  applyBackupSnapshot: applyBackupSnapshot,
  onVehicleMediaRemoved: onVehicleMediaRemoved,   // V10.31.2 需求3: 编辑页移除媒体 → 云端删除
  /* V10.33.0 需求3: COS 页增删改查与台账强关联 */
  /* V10.33.3: 供车型删除/资源库彻底删除时统一摘引用 */
  detachVehicleRefs: detachVehicleRefs,
  onCosObjectDeleted: onCosObjectDeleted,
  onCosObjectRenamed: onCosObjectRenamed,
  onCosObjectReassigned: onCosObjectReassigned,
  mediaCloudAt: mediaCloudAt,                     // V10.31.2 需求1: 媒体台账最近上云时间
  trashAll: function(){ return _trashStore().slice(); },
  /* 纯函数: 供单测直接引用 */
  filterAssets: filterAssets,
  statsOf: statsOf,
  humanSize: humanSize,
  missingListText: missingListText,
  liveAssetsOf: liveAssetsOf,
  mergeAssets: mergeAssets,
  /* V10.35.10: 三向闭环状态归一, 供单测与现场排查 */
  _applyKnownCloudState: _applyKnownCloudState,
  /* 仅单测/现场排查用: 注入云端快照(生产路径只由 checkCloud 写 _cloud) */
  _setCloudForTest: function(st){ _cloud = st || null; return _cloud; },
  _cloudSnapshot: function(){ return _cloud; },
  mediaPatchOf: mediaPatchOf,
  unlinkPathOf: unlinkPathOf,
  brokenRows: brokenRows,
  /* V10.29.2 COS 主源: 写链与展示助手 + 原地替换 */
  _cosReady: _cosReady,
  _cosBlockReason: _cosBlockReason,
  _cosManaged: _cosManaged,
  _assetUrl: _assetUrl,
  /* V10.35.39: 资源库视频候选链与别名检索, 供单测与现场排查直接调用 */
  _libVideoCands: _libVideoCands,
  _aliasTextOf: _aliasTextOf,
  /* V10.33.5: 供单测与现场排查直接调用 —— 视频删不掉就是这里算错键 */
  _cosKeyFor: _cosKeyFor,
  _cosDeleteVerified: _cosDeleteVerified,
  pullCloudIndexIfNewer: pullCloudIndexIfNewer,
  indexState: indexState,
  ensureIndex: ensureIndex,
  replaceFlow: replaceFlow,
  onReplaceFile: onReplaceFile,
  /* V10.35.30 需求5: 删除前置「替换文件」的纯逻辑与文案, 供单测直接引用 */
  replaceChosen: replaceChosen,
  detailReplace: detailReplace,
  planReplaceMedia: planReplaceMedia,
  replaceReasonText: replaceReasonText,
  _fileKind: _fileKind
};

})();
