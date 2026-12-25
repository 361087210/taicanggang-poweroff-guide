/* ===========================================================
 * 模块: 03-vehicles.js
 * 功能: renderBrandTags/搜索筛选/车辆列表渲染/详情/编辑/saveVehicle/分享/导出文本
 * 前置依赖 (defer顺序): 00-bootstrap.js, 01-state.js, 02-auth.js
 * 源范围: demo.html L2124-L2929
 * 不变量: 函数名/签名100%保留,顶层function声明挂window供onclick裸调用
 * =========================================================== */
/* V10.28.2 单一真源读取口: 正常页面由 00-bootstrap 提供 mediaViewPaths/Meta;
 * 单测或极简页未加载时退化为车型基线, 保证渲染不抛错。 */
/* V10.33.0 需求1 兜底: 极端情况下(13-media-library.js 未加载/加载失败)
 * 车型媒体移除仍需留下可追溯的待清理记录, 等资源库模块就绪后再投递
 * 到云端硬删除队列, 绝不因为一个模块没到就静默丢掉用户操作。 */
var TCG_ORPHAN_MEDIA_KEY='tcg_media_orphan_pending';
function _tcgQueueMediaCleanupFallback(paths){
  try{
    var arr=[];
    try{ arr=JSON.parse(localStorage.getItem(TCG_ORPHAN_MEDIA_KEY)||'[]'); }catch(e){ arr=[]; }
    if(!Array.isArray(arr)) arr=[];
    (paths||[]).forEach(function(p){
      if(typeof p!=='string'||!p) return;
      if(p.indexOf('data:')===0) return;
      if(arr.indexOf(p)<0) arr.push(p);
    });
    localStorage.setItem(TCG_ORPHAN_MEDIA_KEY, JSON.stringify(arr.slice(-500)));
    return arr.length;
  }catch(e){ console.warn('[车型] 待清理媒体记录失败',e&&e.message); return 0; }
}
function flushOrphanMediaQueue(){
  try{
    if(!(window.MediaLibrary&&typeof MediaLibrary.onVehicleMediaRemoved==='function')) return 0;
    var arr=[];
    try{ arr=JSON.parse(localStorage.getItem(TCG_ORPHAN_MEDIA_KEY)||'[]'); }catch(e){ return 0; }
    if(!Array.isArray(arr)||!arr.length) return 0;
    var n=MediaLibrary.onVehicleMediaRemoved(null, arr);
    /* 只有确实处理了才清空, 否则保留待下次(避免"以为清了其实没清") */
    if(n>0) localStorage.removeItem(TCG_ORPHAN_MEDIA_KEY);
    if(n){ try{ if(typeof MediaLibrary.flushDeleteQueue==='function') MediaLibrary.flushDeleteQueue(); }catch(e){} }
    return n;
  }catch(e){ console.warn('[车型] 待清理媒体回放失败',e&&e.message); return 0; }
}
function _mediaViewPaths(v,kind){
  if(typeof mediaViewPaths==='function')return mediaViewPaths(v,kind);
  const k=kind==='video'?'videoPaths':'photoPaths';
  return (v&&Array.isArray(v[k]))?v[k].slice():[];
}
/* V10.29.2: COS 托管资产(登记表 source=upload-cos/cos-upload)主源走公有读直链;
 * 非托管资产(基线/飞书)返回原路径, 行为不变。失败仍由 imgLoadError 回退链兜底。 */
/**
 * V10.35.0 兼容文件构造（Android WebView 的 File 是旧式 5 参 polyfill）。
 * 事故背景：Cordova 4.x WebView 里 `window.File` 为旧实现，`new File([blob],name,{type})`
 * 会把第一个参数当文件名 → 得到 name=[object Blob]、size=0 的"空文件"。
 * 分享链路（navigator.share({files:[file]})）因此在真机上要么被 canShare 拒绝，
 * 要么把 0 字节文件递给第三方 App（用户得到"空图/坏视频"）。
 * 这里先按标准构造并校验 name/size，不达标则退回 Blob + 定义 name/lastModified。
 * @param {Blob} blob 源数据
 * @param {string} name 文件名
 * @param {string} type 目标 MIME
 * @returns {File|Blob} 可被 canShare/share 接受的文件对象
 */
function makeCompatFile(blob,name,type){
  try{
    const f=new File([blob],name,{type:type});
    if(f&&f.size===blob.size&&String(f.name)===String(name))return f;
  }catch(e){/* 旧 polyfill 抛错 → 走 Blob 兜底 */}
  let b;
  try{ b=blob.slice(0,blob.size,type); }catch(e){ b=blob; }
  try{ Object.defineProperty(b,'name',{value:String(name),configurable:true}); }catch(e){}
  try{ Object.defineProperty(b,'lastModified',{value:Date.now(),configurable:true}); }catch(e){}
  return b;
}

function mediaPhotoSrc(p){
  try{
    if(p && typeof MediaLibrary!=='undefined' && MediaLibrary._cosManaged && MediaLibrary._cosManaged(p) &&
       typeof mediaCosPhotoUrl==='function'){
      const u=mediaCosPhotoUrl(p);
      if(u)return u;
    }
  }catch(e){}
  return p;
}
/* ===========================================================
 * V10.31.2 缩略图单一真源 (需求: 所有含图片/视频的页面都要有缩略图)
 * -----------------------------------------------------------
 * 旧状: 车型列表卡只在"有照片"时出缩略图; 最近查看完全没有缩略图; 资源库
 * 视频一律是一个灰色 ▶ 方块。用户看到的就是"这个页面没有缩略图/黑块"。
 * 现统一由 mediaThumbBox() 产出:
 *   - 图片: 懒加载 <img>, 失败走 thumbImgError 的本地→COS→飞书→缺失链;
 *   - 视频: 先给 SVG 封面(videoCoverDataUri, 永不黑屏), 再由
 *     hydrateVideoThumbs() 在进入视口后异步抓真实首帧覆盖, 抓不到保持封面;
 *   - 任何分支都不返回空容器, 布局永远不会塌陷。
 * =========================================================== */
var __vthumbCache = (typeof window!=='undefined' && window.__vthumbCache) ? window.__vthumbCache : (window.__vthumbCache = {});
var __vthumbBusy = 0;
var __vthumbQueue = [];

function _isVideoPath(p){
  if(!p) return false;
  if(/^data:video\//i.test(p)) return true;
  return /\.(mp4|mov|m4v|webm|avi|3gp|mkv)(\?|#|$)/i.test(String(p));
}

/** 视频真实首帧抓取(失败静默返回 null, 调用方保留 SVG 封面) */
function _grabVideoThumb(src, cb){
  var done = false;
  function finish(v){ if(done) return; done = true; try{ cb(v || null); }catch(e){} }
  var v;
  try{
    v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    v.playsInline = true;
    v.crossOrigin = 'anonymous';
    v.referrerPolicy = 'no-referrer';   /* V10.35.39: COS 桶配了防盗链, 带来源页面 Referer 会 403 */
    v.setAttribute('muted','');
    v.style.position = 'absolute';
    v.style.width = '1px';
    v.style.height = '1px';
    v.style.opacity = '0';
    v.style.pointerEvents = 'none';
    v.onloadeddata = function(){
      try{ v.currentTime = Math.min(0.15, (isFinite(v.duration) && v.duration > 0) ? v.duration / 10 : 0.1); }
      catch(e){ finish(null); }
    };
    v.onseeked = function(){
      try{
        var vw = v.videoWidth || 0, vh = v.videoHeight || 0;
        if(!vw || !vh) return finish(null);
        var w = Math.min(vw, 320);
        var h = Math.max(1, Math.round(w * vh / vw));
        var c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(v, 0, 0, w, h);
        finish(c.toDataURL('image/jpeg', 0.72));
      }catch(e){ finish(null); }
    };
    v.onerror = function(){ finish(null); };
    setTimeout(function(){ finish(null); }, 8000);   // 兜底: 弱网/跨域受限不死等
    if(document.body) document.body.appendChild(v);
    v.src = src;
    try{ v.load(); }catch(e){ finish(null); }
  }catch(e){ finish(null); }
  return { cancel: function(){ finish(null); try{ if(v && v.parentNode) v.parentNode.removeChild(v); }catch(e){} } };
}

function _vthumbPump(){
  while(__vthumbBusy < 2 && __vthumbQueue.length){
    (function(job){
      __vthumbBusy++;
      _grabVideoThumb(job.src, function(dataUrl){
        __vthumbBusy--;
        try{
          if(dataUrl){
            __vthumbCache[job.key] = dataUrl;
            job.imgs.forEach(function(img){
              if(img && img.isConnected){ img.src = dataUrl; img.setAttribute('data-vthumb-done','1'); }
            });
          }else{
            job.imgs.forEach(function(img){ if(img) img.setAttribute('data-vthumb-failed','1'); });
          }
        }catch(e){}
        _vthumbPump();
      });
    })(__vthumbQueue.shift());
  }
}

/**
 * 把 root 内所有 [data-vthumb] 占位图升级成真实首帧。
 * 只在元素进入视口时才抓帧(IntersectionObserver), 避免一次渲染几百条视频
 * 同时解码造成主线程卡死(这正是旧版"打开资源库就闪退"的成因之一)。
 */
function hydrateVideoThumbs(root){
  var scope = root || document;
  var nodes = [];
  try{ nodes = Array.prototype.slice.call(scope.querySelectorAll('img[data-vthumb]:not([data-vthumb-done]):not([data-vthumb-failed])')); }catch(e){ return; }
  if(!nodes.length) return;
  var IO = (typeof window!=='undefined' && window.IntersectionObserver) ? window.IntersectionObserver : null;
  nodes.forEach(function(img){
    var src = img.getAttribute('data-vthumb');
    if(!src) return;
    var key = src.length > 400 ? ('h:' + src.slice(0, 120) + ':' + src.length) : src;
    if(__vthumbCache[key]){ img.src = __vthumbCache[key]; img.setAttribute('data-vthumb-done','1'); return; }
    function enqueue(){
      var job = null;
      for(var i=0;i<__vthumbQueue.length;i++){ if(__vthumbQueue[i].key === key){ job = __vthumbQueue[i]; break; } }
      if(job){ job.imgs.push(img); }
      else { __vthumbQueue.push({ key: key, src: src, imgs: [img] }); }
      _vthumbPump();
    }
    if(IO){
      try{
        var obs = new IO(function(entries){
          entries.forEach(function(en){
            if(en.isIntersecting){ obs.disconnect(); enqueue(); }
          });
        }, { rootMargin: '120px' });
        obs.observe(img);
      }catch(e){ enqueue(); }
    }else{ enqueue(); }
  });
}

/**
 * 缩略图唯一出口。
 * @param {string} path 媒体路径(相对路径/COS key/data URI 均可)
 * @param {Object} [o] {display,label,boxCls,imgCls,title}
 * @returns {string} 容器 HTML(始终非空)
 */
function mediaThumbBox(path, o){
  o = o || {};
  var boxCls = o.boxCls || 'w-16 h-12 rounded-lg overflow-hidden flex-shrink-0 bg-gray-100 relative';
  var imgCls = o.imgCls || 'w-full h-full object-cover';
  var title = o.title || o.label || '';
  if(!path){
    // 无媒体的车型也必须占位, 否则卡片左右错位
    return '<div class="' + boxCls + ' flex items-center justify-center text-gray-300 text-[10px]">无图</div>';
  }
  if(_isVideoPath(path)){
    var cover = (typeof videoCoverDataUri === 'function')
      ? videoCoverDataUri(o.display || '', o.label || '视频')
      : 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120"><rect width="160" height="120" fill="#1e293b"/><polygon points="70,45 70,75 95,60" fill="#fff"/></svg>');
    var real = path;
    try{
      if(typeof mediaPhotoSrc === 'function') real = mediaPhotoSrc(path) || path;
    }catch(e){}
    /* V10.32.2: 抓首帧优先走 Release 公网直链。
     * COS 托管视频 mediaPhotoSrc 已给出公有读直链(real!==path), 保持优先;
     * 非托管(基线/飞书)相对路径在 Web 端受同源与跨域限制抓不到帧, 黑块就是这个原因,
     * 因此用同名映射换公网直链; 都拿不到才退回原路径。 */
    if(real === path && typeof mediaDirectUrl === 'function'){
      try{
        var _vfname = String(path).split('/').pop().split('?')[0];
        var _vrel = _vfname ? mediaDirectUrl(_vfname) : '';
        if(_vrel) real = _vrel;
      }catch(e){}
    }
    if(/^data:video\//i.test(real)) real = '';   // 未上云的 base64 视频不喂给 video 标签(会整段解码)
    var attr = real ? (' data-vthumb="' + esc(real) + '"') : '';
    return '<div class="' + boxCls + '">' +
      '<img src="' + cover + '" alt="' + esc(title || '视频封面') + '" class="' + imgCls + '"' + attr + ' referrerpolicy="no-referrer" loading="lazy" decoding="async">' +
      '<span class="absolute inset-0 flex items-center justify-center"><svg viewBox="0 0 24 24" class="w-5 h-5 text-white drop-shadow" fill="currentColor"><polygon points="9,6 19,12 9,18"/></svg></span>' +
      '</div>';
  }
  var src = path;
  try{ if(typeof mediaPhotoSrc === 'function') src = mediaPhotoSrc(path) || path; }catch(e){}
  return '<div class="' + boxCls + '">' +
    '<img src="' + esc(src) + '" data-src="' + esc(path) + '" alt="' + esc(title || '图片') + '" class="' + imgCls + '" referrerpolicy="no-referrer" loading="lazy" decoding="async" onerror="thumbImgError(this)">' +
    '</div>';
}

function _mediaViewMeta(v,kind){
  if(typeof mediaViewMeta==='function')return mediaViewMeta(v,kind);
  const paths=_mediaViewPaths(v,kind);
  const secs=(kind!=='video'&&v&&Array.isArray(v.photoSections))?v.photoSections:[];
  const labs=(kind!=='video'&&v&&Array.isArray(v.photoLabels))?v.photoLabels:[];
  return {paths:paths,sections:paths.map((_,i)=>secs[i]||'exterior'),labels:paths.map((_,i)=>labs[i]||'')};
}

function renderBrandTags(){
  const c=document.getElementById('brand-tags');
  let html=`<button onclick="setBrandFilter('all')" class="px-3 py-1 rounded-full text-xs font-medium whitespace-nowrap ${state.brandFilter==='all'?'bg-blue-600 text-white':'bg-gray-100 text-gray-600'}">全部</button>`;
  // V10.9.2 性能优化: 一次遍历统计各品牌车辆数,替代 O(n*m) 嵌套filter
  const brandCount={};
  const knownIds=new Set(BRANDS.map(b=>b.id));
  let otherCount=0;
  VEHICLES.forEach(v=>{
    if(knownIds.has(v.brandId)){
      brandCount[v.brandId]=(brandCount[v.brandId]||0)+1;
    }else{
      otherCount++;
    }
  });
  BRANDS.forEach(b=>{
    const count=brandCount[b.id]||0;
    html+=`<button onclick="setBrandFilter('${b.id}')" class="px-3 py-1 rounded-full text-xs font-medium whitespace-nowrap ${state.brandFilter===b.id?'bg-blue-600 text-white':'bg-gray-100 text-gray-600'}">${b.name}(${count})</button>`;
  });
  if(otherCount>0){
    html+=`<button onclick="setBrandFilter('__other__')" class="px-3 py-1 rounded-full text-xs font-medium whitespace-nowrap ${state.brandFilter==='__other__'?'bg-blue-600 text-white':'bg-gray-100 text-gray-600'}">其他(${otherCount})</button>`;
  }
  c.innerHTML=html;
}

function setBrandFilter(bid){state.brandFilter=bid;renderBrandTags();renderVehicleList();}

function setViewMode(mode){
  state.viewMode=mode;
  // V10.31.0: 与 demo.html 初始 class 对齐(text-xs/px-2.5/whitespace-nowrap),
  // 否则切换视图后按钮被改回大尺寸, 再次撑破窄屏容器导致"点得到滑不动"
  const btnBase='text-xs font-medium flex items-center gap-1 px-2.5 py-1.5 rounded-full whitespace-nowrap ';
  document.getElementById('btn-tree').className=btnBase+(mode==='tree'?'text-blue-600 bg-blue-50':'text-gray-500');
  document.getElementById('btn-flat').className=btnBase+(mode==='flat'?'text-blue-600 bg-blue-50':'text-gray-500');
  renderVehicleList();
}

function getFilteredVehicles(){
  // A3渲染/业务分离: 过滤逻辑下沉到纯函数filterVehicles(可独立单测), 本函数仅做state桥接
  return filterVehicles(state.searchQuery,state.brandFilter);
}

/* ===================== 排序自学习 (V10.16) =====================
 * 用户痛点: 现场高频车型与列表序位无关,每次都要搜索/翻找。
 * 方案: 查看车型详情即记频次(vehicle_view_counts本地持久化),
 * 列表按频次降序重排——高频车型自动前置,越用越顺手。
 * 数据不出设备,无隐私顾虑;上限200条防localStorage无界膨胀。
 */
const VEHICLE_VIEW_KEY='vehicle_view_counts';
function _loadViewCounts(){
  try{
    const c=JSON.parse(localStorage.getItem(VEHICLE_VIEW_KEY)||'{}');
    return c&&typeof c==='object'?c:{};
  }catch(e){return{};}
}
function recordVehicleView(id){
  try{
    const c=_loadViewCounts();
    const cur=c[id]||{n:0,ts:0};
    cur.n+=1;cur.ts=Date.now();
    c[id]=cur;
    const ids=Object.keys(c);
    if(ids.length>200){ // 超限时裁掉频次最低的记录,防localStorage无界膨胀
      ids.sort((a,b)=>((c[b].n||0)-(c[a].n||0))||((c[b].ts||0)-(c[a].ts||0)));
      ids.slice(200).forEach(k=>delete c[k]);
    }
    localStorage.setItem(VEHICLE_VIEW_KEY,JSON.stringify(c));
  }catch(e){/* 存储异常不影响查看主流程 */}
}

/**
 * 纯数据过滤(无state/DOM依赖,可独立单测) — A3渲染/业务分离(V10.13)
 * @param {string} keyword 搜索词(空=不过滤; 命中display/pinyin/series/brand/position)
 * @param {string} brandId 'all'|'__other__'(自定义品牌兜底)|具体品牌id
 * @returns {Array} 过滤后的车辆数组(VEHICLES子集,与旧实现同为引用过滤)
 */
function filterVehicles(keyword,brandId){
  let list=VEHICLES;
  if(brandId==='__other__'){
    const knownIds=new Set(BRANDS.map(b=>b.id));
    list=list.filter(v=>!knownIds.has(v.brandId));
  }else if(brandId!=='all'){
    list=list.filter(v=>v.brandId===brandId);
  }
  if(keyword){
    const q=keyword.toLowerCase();
    list=list.filter(v=>v.display.toLowerCase().includes(q)||v.pinyin.toLowerCase().includes(q)||v.series.toLowerCase().includes(q)||v.brand.toLowerCase().includes(q)||v.position.toLowerCase().includes(q));
  }
  // V10.16 排序自学习: 存在查看频次记录时按频次降序重排(高频车型前置)。
  // 复制数组排序,不改VEHICLES原始序;频次为0的车型保持原相对顺序(id序兜底)。
  // 注: 频次读取内联(保持本函数自包含纯函数性质,可脱离模块独立单测)。
  let counts={};
  try{
    const c=JSON.parse(localStorage.getItem('vehicle_view_counts')||'{}');
    if(c&&typeof c==='object')counts=c;
  }catch(e){counts={};}
  const tracked=Object.keys(counts).filter(k=>counts[k]&&counts[k].n>0);
  if(tracked.length>0){
    const cm={};tracked.forEach(k=>cm[k]=counts[k].n);
    list=[].concat(list).sort((a,b)=>((cm[b.id]||0)-(cm[a.id]||0))||(a.id-b.id));
  }
  return list;
}

// V10.9.2 代码优化: 搜索防抖——避免每次按键全量重绘DOM,低端机也流畅
let searchDebounceTimer=null;
function handleSearch(){
  if(searchDebounceTimer)clearTimeout(searchDebounceTimer);
  searchDebounceTimer=setTimeout(()=>{
    state.searchQuery=document.getElementById('search-input').value.trim();
    renderVehicleList();
  },150);
}

function toggleSearchMode(){
  showScreen('screen-vehicles');
  document.getElementById('search-input').focus();
}

function renderVehicleList(){
  renderBrandTags();
  const list=getFilteredVehicles();
  document.getElementById('vehicle-count-label').textContent=`共${list.length}条`;
  // Recent section
  const rs=document.getElementById('recent-section');
  if(state.searchQuery||state.brandFilter!=='all'){rs.style.display='none';}else{rs.style.display='';const rl=document.getElementById('recent-list');rl.innerHTML=state.recentVehicles.map(id=>{const v=VEHICLES.find(x=>x.id===id);if(!v)return'';
    /* V10.31.2: 最近查看此前只有文字, 是全站唯一完全没有缩略图的媒体载体页 */
    const _rp=_mediaViewPaths(v,'photo'),_rv=_mediaViewPaths(v,'video');
    const _rc=_rp.length?mediaThumbBox(_rp[0],{display:v.display,label:'照片',boxCls:'w-full h-20 rounded-lg overflow-hidden bg-gray-100 relative',imgCls:'w-full h-full object-cover'})
      :(_rv.length?mediaThumbBox(_rv[0],{display:v.display,label:'视频',boxCls:'w-full h-20 rounded-lg overflow-hidden bg-gray-100 relative',imgCls:'w-full h-full object-cover'}):'<div class="w-full h-20 rounded-lg bg-gray-100 flex items-center justify-center text-gray-300 text-[10px]">无素材</div>');
    return`<div onclick="openVehicleDetail(${v.id})" class="ds-recent bg-white rounded-2xl p-2 shadow-sm border border-gray-100 flex-shrink-0" style="width:156px;">${_rc}<div class="text-[13px] font-semibold text-gray-900 truncate mt-1.5">${esc(v.display)}</div><div class="text-[11.5px] text-gray-400 mt-0.5 truncate">${esc(v.position)}</div></div>`;}).join('');
    if(typeof hydrateVideoThumbs==='function')hydrateVideoThumbs(rl);}

  const c=document.getElementById('vehicle-list-container');
  if(list.length===0){c.innerHTML='<div class="text-center py-20 text-gray-400 text-sm">未找到匹配的车型</div>';return;}

  // A3渲染/业务分离: 过滤已在filterVehicles完成, 这里只委托纯DOM拼装
  c.innerHTML=renderVehicleCards(list);
  // V10.31.2: 列表里的视频封面进入视口后再抓真实首帧(不阻塞渲染)
  if(typeof hydrateVideoThumbs==='function')hydrateVideoThumbs(c);
}

/**
 * 纯DOM拼装(输入已过滤list,输出html字符串;无过滤/IO职责) — A3渲染/业务分离(V10.13)
 * 树形模式: 品牌×系列两级分组(V10.9.2一次遍历分组), 自定义品牌归入"其他品牌"兜底;
 * 平铺模式: 卡片流直出。展示态(viewMode/expandedBrands/brandFilter)从state读取。
 * @param {Array} list 已过滤的车辆数组(getFilteredVehicles产物)
 * @returns {string} html字符串
 */
function renderVehicleCards(list){
  if(state.viewMode!=='tree'){
    // Flat view
    return list.map((v,i)=>renderVehicleCard(v,i,'')).join('');
  }
  // Hierarchical view
  let html='';
  // V10.9.2 性能优化: 一次遍历按brandId+series两级分组,替代 O(n*m) 嵌套filter
  const brandMap={};
  const knownIds=new Set(BRANDS.map(b=>b.id));
  let otherVehicles=[];
  list.forEach(v=>{
    if(knownIds.has(v.brandId)){
      if(!brandMap[v.brandId])brandMap[v.brandId]={};
      if(!brandMap[v.brandId][v.series])brandMap[v.brandId][v.series]=[];
      brandMap[v.brandId][v.series].push(v);
    }else{
      otherVehicles.push(v);
    }
  });
  const brandsToShow=state.brandFilter==='all'?BRANDS:BRANDS.filter(b=>b.id===state.brandFilter);
  brandsToShow.forEach(b=>{
    const seriesMap=brandMap[b.id];
    if(!seriesMap)return;
    const brandCount=Object.values(seriesMap).reduce((s,a)=>s+a.length,0);
    const expanded=state.expandedBrands.has(b.id);
    html+=`<div class="mb-2">
      <div onclick="toggleBrand('${b.id}')" class="flex items-center justify-between py-2 px-1 cursor-pointer">
        <div class="flex items-center gap-2">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4 text-gray-400 transition-transform ${expanded?'rotate-90':''}"><path d="M9 6l6 6-6 6"/></svg>
          <span class="text-sm font-bold text-gray-900">${esc(b.name)}${b.en?'('+esc(b.en)+')':''}</span>
          ${b.note?`<span class="text-xs text-gray-300">— ${esc(b.note.substring(0,20))}${b.note.length>20?'...':''}</span>`:''}
        </div>
        <span class="text-xs text-gray-400">${brandCount}条</span>
      </div>`;
    if(expanded){
      Object.entries(seriesMap).forEach(([sName,svs])=>{
        html+=`<div class="ml-6 mb-1">
          <div class="flex items-center gap-2 py-1.5 px-1">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-3 h-3 text-gray-300"><path d="M6 9l6 6 6-6"/></svg>
            <span class="text-xs font-medium text-gray-700">${esc(sName)}</span>
            <span class="text-xs text-gray-400">${svs.length}条</span>
          </div>`;
        svs.forEach((v,i)=>{
          html+=renderVehicleCard(v,i,'ml-12');
        });
        html+='</div>';
      });
    }
    html+='</div>';
  });
  // V10.9.2 问题1: 自定义品牌(brandId不在BRANDS中)的车辆归入"其他品牌"分组,
  // 确保新增车型在分级列表中也能显示,不会因为品牌未登记而"消失"
  if(otherVehicles.length>0&&(state.brandFilter==='all'||state.brandFilter==='__other__')){
    const expanded=state.expandedBrands.has('__other__');
    const series={};
    otherVehicles.forEach(v=>{if(!series[v.series])series[v.series]=[];series[v.series].push(v);});
    html+=`<div class="mb-2">
      <div onclick="toggleBrand('__other__')" class="flex items-center justify-between py-2 px-1 cursor-pointer">
        <div class="flex items-center gap-2">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4 text-gray-400 transition-transform ${expanded?'rotate-90':''}"><path d="M9 6l6 6-6 6"/></svg>
          <span class="text-sm font-bold text-gray-900">其他品牌</span>
          <span class="text-xs text-gray-300">— 自定义品牌</span>
        </div>
        <span class="text-xs text-gray-400">${otherVehicles.length}条</span>
      </div>`;
    if(expanded){
      Object.entries(series).forEach(([sName,svs])=>{
        html+=`<div class="ml-6 mb-1">
          <div class="flex items-center gap-2 py-1.5 px-1">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-3 h-3 text-gray-300"><path d="M6 9l6 6 6-6"/></svg>
            <span class="text-xs font-medium text-gray-700">${esc(sName)}</span>
            <span class="text-xs text-gray-400">${svs.length}条</span>
          </div>`;
        svs.forEach((v,i)=>{
          html+=renderVehicleCard(v,i,'ml-12');
        });
        html+='</div>';
      });
    }
    html+='</div>';
  }
  return html;
}

function renderVehicleCard(v,i,ml){
  const ptClass='pt-'+v.powerType;
  const statusClass=v.id%5===0?'status-done':'status-pending';
  const statusText=v.id%5===0?'已完成':'未开始';
  const photoPaths=_mediaViewPaths(v,'photo'); // V10.28.2: 基线 + 资源库登记表
  const hasPhoto=photoPaths.length>0;
  const videoPaths=_mediaViewPaths(v,'video');
  /* V10.31.2: 只有视频没有照片的车型, 旧实现整块缩略图消失(卡片只剩文字)。
   * 现统一走 mediaThumbBox: 有照片出照片, 没照片出视频封面, 都没有出"无图"占位。 */
  const _thumbSrc=hasPhoto?photoPaths[0]:(videoPaths.length?videoPaths[0]:'');
  const _thumbKind=hasPhoto?'照片':'视频';
  const thumbHtml=_thumbSrc
    ?mediaThumbBox(_thumbSrc,{display:v.display,label:_thumbKind,title:v.display,boxCls:'w-[72px] h-[54px] rounded-xl overflow-hidden flex-shrink-0 bg-gray-100 relative',imgCls:'w-full h-full object-cover'})
    :'<div class="w-[72px] h-[54px] rounded-xl flex-shrink-0 bg-gray-100 flex items-center justify-center text-gray-300 text-[10px]">无图</div>';
  /* V10.35.31 全界面现代化: 卡片信息层级重排。
   * 旧版三行全是 12px(text-xs), 车名只比辅助信息大 2px, 73 台车连着滚时
   * 眼睛分不出"哪行是车名"; 同时行距 6px 让卡片彼此黏在一起。
   * 现为 车名15/600 → 位置12.5 → 状态12(色点+文字) 三档, 行距 10px。 */
  return `<div onclick="openVehicleDetail(${v.id})" class="${ml} ds-vcard bg-white rounded-2xl px-3 py-3 shadow-sm border border-gray-100 active:scale-[.985] transition-transform cursor-pointer mb-2.5 anim-up" style="animation-delay:${i*0.03}s">
    <div class="flex items-center gap-3">
      ${thumbHtml}
      <div class="flex-1 min-w-0">
        <div class="flex items-center gap-2">
          <span class="font-semibold text-gray-900 text-[15px] leading-snug truncate">${esc(v.display)}</span>
          <span class="ds-tag-plain ${ptClass} flex-shrink-0">${esc(v.powerType)}</span>
        </div>
        <div class="text-[12.5px] text-gray-500 mt-1 truncate">${esc(v.position)}</div>
        <div class="flex items-center justify-between mt-1.5 gap-2">
          <span class="ds-state ${statusClass}">${esc(statusText)}</span>
          <span class="text-[11.5px] text-gray-400 tabular-nums flex-shrink-0">${v.steps.length} 步${hasPhoto?` · ${photoPaths.length} 张图`:''}</span>
        </div>
      </div>
    </div>
  </div>`;
}

function toggleBrand(bid){
  if(state.expandedBrands.has(bid))state.expandedBrands.delete(bid);
  else state.expandedBrands.add(bid);
  renderVehicleList();
}

// ===================== VEHICLE DETAIL =====================
// V10.15.3: 照片部位标示不再按数组下标硬编码猜测(第0张=前脸/第1张=车尾...),
// 改为优先读取车辆数据中的 photoLabels 配置;未配置时显示通用「照片N」,避免"胡乱标记"。
function _photoLabel(v,i){
  // V10.28.2: 标签随媒体视图一起重排(墓碑剔除后下标不能错位)
  const labels=_mediaViewMeta(v,'photo').labels;
  if(labels&&labels[i])return labels[i];
  return `照片 ${i+1}`;
}
function _renderVehicleDetail(id){
  const v=VEHICLES.find(x=>String(x.id)===String(id));
  if(!v)return;
  state.currentVehicleId=v.id;
  state.currentVehicleIndex=VEHICLES.indexOf(v);
  if(!state.recentVehicles.includes(id)){state.recentVehicles.unshift(id);state.recentVehicles=state.recentVehicles.slice(0,5);}
  try{localStorage.setItem('tcg_recent_vehicles',JSON.stringify(state.recentVehicles));}catch(e){/* 持久化异常忽略 */} // V10.16: 最近查看重启保留
  document.getElementById('detail-index').textContent=`${state.currentVehicleIndex+1}/${VEHICLES.length}`;
  const ptClass='pt-'+v.powerType;
  const photoMeta=_mediaViewMeta(v,'photo');
  const photoPaths=photoMeta.paths;
  const photosHtml=(photoPaths.length)?photoPaths.map((src,i)=>`<div data-media-path="${esc(src)}" onclick="openPhotoViewer(${i})" class="aspect-square rounded-xl overflow-hidden cursor-pointer relative bg-gray-100"><img loading="lazy" decoding="async" src="${mediaPhotoSrc(src)}" class="w-full h-full object-cover" alt="车辆照片${i+1}" onerror="imgLoadError(this)"><span class="absolute bottom-1 left-1 text-xs text-white bg-black/50 px-1.5 rounded">${esc(_photoLabel(v,i))}</span></div>`).join(''):Array.from({length:v.photos},(_,i)=>`<div onclick="openPhotoViewer(${i})" class="aspect-square rounded-xl bg-gradient-to-br from-blue-100 to-indigo-100 flex items-center justify-center cursor-pointer relative"><svg viewBox="0 0 24 24" fill="none" stroke="#6366f1" stroke-width="1" class="w-8 h-8"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg><span class="absolute bottom-1 left-1 text-xs text-indigo-600 bg-white/70 px-1.5 rounded">${esc(_photoLabel(v,i))}</span></div>`).join('');
  // V10.14.2: 多视频支持——详情页视频区域从单视频改为多视频列表展示
  // V10.17.0 视频封面修复(反馈问题3): 旧版首帧无图且本地/CDN源失效时卡片全黑,
  // 仅剩播放键+纯色背景,用户误以为“视频坏了”。现双层封面策略:
  //  ①video preload=metadata自然首帧(源可达时浏览器自动渲染);本层
  //    onerror时静默摘除,不影响外层占位。
  //  ②SVG兜底封面(车辆名+播放标识): 源不可达时展示友车专属封面,
  //    不再黑屏;点击仍触发openVideoPlayer走四源回退链(App端可达时照常播放)。
  const videoPaths=_mediaViewPaths(v,'video');
  /* V10.31.2: 视频区统一走 mediaThumbBox 缩略图, 不再逐条实挂 <video preload="metadata">。
   * 旧版每个视频都挂 video 标签, 车型媒体数量放开后一次渲染 N 路元数据/首帧解码,
   * 已是详情页卡顿与"打开就闪退"的主要成因之一。
   * 现在仅渲染 SVG 封面 + [data-vthumb] 占位, 进视口后由 hydrateVideoThumbs()
   * 限并发换真实首帧; 点按仍走 openVideoPlayer 的四源回退播放。 */
  const videoHtml=videoPaths.length?`
    <div class="space-y-2">
      ${videoPaths.map((vp,i)=>{
        const label=i===0?'断电教学视频':`补充视频${i}`;
        return `<div data-media-path="${esc(vp)}" onclick="openVideoPlayer(${i})" class="aspect-video rounded-xl overflow-hidden cursor-pointer relative">
          ${mediaThumbBox(vp,{display:v.display,label:label,boxCls:'absolute inset-0 bg-gradient-to-br from-gray-800 to-gray-900',imgCls:'w-full h-full object-cover'})}
          <span class="absolute bottom-2 left-2 text-xs text-white drop-shadow">${esc(label)}</span>
          ${videoPaths.length>1?`<span class="absolute top-2 right-2 text-xs text-white bg-black/50 px-1.5 rounded">${i+1}/${videoPaths.length}</span>`:''}
        </div>`;
      }).join('')}
    </div>
  `:`<div class="aspect-video rounded-xl bg-gray-100 flex items-center justify-center text-gray-400 text-sm">暂无视频</div>`;
  
  document.getElementById('detail-content').innerHTML=`
    <div class="px-4 pt-4">
      <div class="flex items-center gap-2 mb-2">
        <h2 class="text-lg font-bold text-gray-900">${esc(v.display)}</h2>
        <span class="text-xs px-2 py-0.5 rounded-full ${ptClass} font-medium">${esc(v.powerType)}</span>
      </div>
    </div>
    <!-- Info card -->
    <div class="px-4 mt-2"><div class="bg-white rounded-2xl p-4 shadow-sm">
      <div class="grid grid-cols-2 gap-3">
        <div><div class="text-xs text-gray-400">车辆尺寸</div><div class="text-sm font-medium text-gray-800 mt-0.5">${esc(v.size||'未填写')}</div></div>
        <div><div class="text-xs text-gray-400">动力类型</div><div class="text-sm font-medium text-gray-800 mt-0.5">${esc(v.powerType)}</div></div>
        <div><div class="text-xs text-gray-400">品牌/车系</div><div class="text-sm font-medium text-gray-800 mt-0.5">${esc(v.brand)} / ${esc(v.series)}</div></div>
        <div><div class="text-xs text-gray-400">配置</div><div class="text-sm font-medium text-gray-800 mt-0.5">${esc(v.config)}</div></div>
      </div>
    </div></div>
    <!-- Power off position -->
    <div class="px-4 mt-3"><div class="bg-blue-50 rounded-2xl p-4 border border-blue-100">
      <div class="flex items-center gap-2 mb-1"><svg viewBox="0 0 24 24" fill="none" stroke="#2563eb" stroke-width="2" class="w-5 h-5"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg><span class="font-bold text-blue-900 text-sm">断电位置</span></div>
      <div class="text-sm text-blue-800">${esc(v.position)}</div>
    </div></div>
    <!-- Steps -->
    <div class="px-4 mt-3"><div class="bg-white rounded-2xl p-4 shadow-sm">
      <div class="flex items-center justify-between mb-3"><div class="flex items-center gap-2"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-5 h-5 text-gray-700"><path d="M9 11l3 3L22 4M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"/></svg><span class="font-bold text-gray-900 text-sm">断电步骤</span></div><span class="text-xs text-gray-400">已完成 0/${v.steps.length}</span></div>
      <div class="space-y-3">${v.steps.map((s,i)=>`<div class="flex items-start gap-3 anim-up" style="animation-delay:${i*0.06}s"><div class="step-circle">${i+1}</div><div class="text-sm text-gray-700 pt-1 flex-1">${esc(s)}</div></div>`).join('')}</div>
    </div></div>
    <!-- Key handling -->
    <div class="px-4 mt-3"><div class="bg-white rounded-2xl p-4 shadow-sm">
      <div class="flex items-center gap-2 mb-3"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-5 h-5 text-gray-700"><circle cx="7.5" cy="15.5" r="5.5"/><path d="M14 12l8-8M16 6l4 4M19 3l4 4"/></svg><span class="font-bold text-gray-900 text-sm">钥匙处理方式</span></div>
      <div class="flex border-b border-gray-200 mb-3" id="key-tabs">
        <button onclick="switchKeyTab('frame')" id="ktab-frame" class="flex-1 py-2 text-sm font-medium border-b-2 border-blue-500 text-blue-600">框架</button>
        <button onclick="switchKeyTab('container')" id="ktab-container" class="flex-1 py-2 text-sm font-medium border-b-2 border-transparent text-gray-400">集装箱</button>
      </div>
      <div id="key-frame-content" class="space-y-2">${v.keyFrame.map((s,i)=>`<div class="flex items-start gap-2"><div class="w-5 h-5 rounded-full bg-blue-100 text-blue-600 text-xs flex items-center justify-center flex-shrink-0 mt-0.5">${i+1}</div><div class="text-sm text-gray-700">${esc(s)}</div></div>`).join('')}</div>
      <div id="key-container-content" class="space-y-2 hidden">${v.keyContainer.map((s,i)=>`<div class="flex items-start gap-2"><div class="w-5 h-5 rounded-full bg-blue-100 text-blue-600 text-xs flex items-center justify-center flex-shrink-0 mt-0.5">${i+1}</div><div class="text-sm text-gray-700">${esc(s)}</div></div>`).join('')}</div>
      ${v.keyPhotoRemark?`<div class="mt-2 text-xs text-gray-500 bg-gray-50 rounded-lg px-2.5 py-1.5">车钥匙备注：${esc(v.keyPhotoRemark)}</div>`:''}
    </div></div>
    <!-- Photos -->
    ${(photoPaths.length||v.photos>0)?`<div class="px-4 mt-3"><div class="bg-white rounded-2xl p-4 shadow-sm"><div class="flex items-center justify-between mb-3"><div class="flex items-center gap-2 min-w-0"><span class="text-sm font-bold text-gray-700 shrink-0">车辆照片</span><span data-media-summary="photo" class="text-[11px] text-gray-400 truncate"></span></div><button onclick="MediaLibrary.openForVehicle(${v.id})" class="text-[11px] text-blue-600 shrink-0 px-1.5 py-1 -my-1 rounded active:bg-blue-50">资源库 ›</button></div><div class="grid grid-cols-2 gap-2">${photosHtml}</div></div></div>`:''}
    <!-- Video -->
    <div class="px-4 mt-3"><div class="bg-white rounded-2xl p-4 shadow-sm"><div class="flex items-center justify-between mb-3"><div class="flex items-center gap-2 min-w-0"><span class="text-sm font-bold text-gray-700 shrink-0">${videoPaths.length>1?`视频演示(${videoPaths.length}个)`:videoPaths.length===1?'视频演示':'视频演示'}</span><span data-media-summary="video" class="text-[11px] text-gray-400 truncate"></span></div><button onclick="MediaLibrary.openForVehicle(${v.id})" class="text-[11px] text-blue-600 shrink-0 px-1.5 py-1 -my-1 rounded active:bg-blue-50">资源库 ›</button></div>${videoHtml}</div></div>
    <!-- Remarks -->
    ${v.remarks?`<div class="px-4 mt-3"><div class="bg-amber-50 rounded-2xl p-4 border border-amber-100"><div class="flex items-center gap-2"><svg viewBox="0 0 24 24" fill="none" stroke="#d97706" stroke-width="2" class="w-5 h-5"><path d="M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/></svg><span class="font-bold text-amber-900 text-sm">备注</span></div><div class="text-sm text-amber-800 mt-1">${esc(v.remarks)}</div></div></div>`:''}
    <!-- Export buttons -->
    <!-- V5.9.0 问题1: Word/PDF/Excel重定义为两步分享(①生成含照片文档②系统分享面板);原"分享"明确为文字分享 -->
    <div class="px-4 mt-4 mb-6">
      <div class="grid ${canEdit()?'grid-cols-3':'grid-cols-2'} gap-2">
        <button onclick="exportSingle('word')" id="btn-detail-export-word" class="flex flex-col items-center gap-1 py-2.5 bg-blue-50 text-blue-600 rounded-xl text-xs font-medium disabled:opacity-50">Word分享</button>
        <button onclick="exportSingle('pdf')" id="btn-detail-export-pdf" class="flex flex-col items-center gap-1 py-2.5 bg-red-50 text-red-600 rounded-xl text-xs font-medium disabled:opacity-50">PDF分享</button>
        <button onclick="exportSingle('excel')" id="btn-detail-export-excel" class="flex flex-col items-center gap-1 py-2.5 bg-green-50 text-green-600 rounded-xl text-xs font-medium disabled:opacity-50">Excel分享</button>
        <button onclick="shareVehicleDetail()" class="flex flex-col items-center gap-1 py-2.5 bg-purple-50 text-purple-600 rounded-xl text-xs font-medium">文字分享</button>
        ${canEdit()?`<button onclick="openEditVehicle(${v.id})" class="flex flex-col items-center gap-1 py-2.5 bg-gray-50 text-gray-600 rounded-xl text-xs font-medium">编辑</button><button onclick="confirmDeleteVehicle(${v.id})" class="flex flex-col items-center gap-1 py-2.5 bg-red-50 text-red-500 rounded-xl text-xs font-medium">删除</button>`:''}

      </div>
    </div>
  `;
  /* 详情页媒体 ↔ 资源库强关联: 叠加资源库状态徽标/汇总, 并允许点按定位台账行 */
  if(typeof MediaLibrary!=='undefined'&&MediaLibrary&&typeof MediaLibrary.decorateVehicleMedia==='function'){
    MediaLibrary.decorateVehicleMedia(v);
  }
  /* V10.31.2: 视频封面进视口再抓真实首帧(限并发 2), 不随渲染同步解码 */
  try{ if(typeof hydrateVideoThumbs==='function') hydrateVideoThumbs(document.getElementById('detail-content')); }catch(e){}
}

function openVehicleDetail(id){
  recordVehicleView(id); // V10.16: 排序自学习埋点(高频车型自动前置)
  prefetchVehicleVideo(); // V10.16: 详情页打开即后台预取首个教学视频(阅读步骤与视频加载并行)
  _renderVehicleDetail(id);
  showScreen('screen-detail');
  document.getElementById('bottom-nav').style.display='none';
  document.getElementById('fab-add').style.display='none';
}

/**
 * V5.8.1 侧滑手势返回 - 车辆详情页专用
 * 用户从屏幕左边缘向右滑动时触发goBack(),与Android原生侧滑返回一致
 * 仅在screen-detail页面生效,不影响视频播放器/照片查看器(它们有自己的关闭逻辑)
 */
let _swipeStartX=0,_swipeStartY=0,_swipeActive=false;
document.addEventListener('touchstart',e=>{
  if(state.screen!=='screen-detail')return;
  // 视频播放器/照片查看器打开时不拦截手势
  const vp=document.getElementById('video-player');
  const pv=document.getElementById('photo-viewer');
  if((vp&&vp.classList.contains('show'))||(pv&&pv.classList.contains('show')))return;
  const t=e.touches[0];
  // 仅左边缘30px范围内触发
  if(t.clientX<=30){
    _swipeStartX=t.clientX;
    _swipeStartY=t.clientY;
    _swipeActive=true;
  }
},{passive:true});
document.addEventListener('touchmove',e=>{
  if(!_swipeActive)return;
  // 纵向滑动不触发(避免与列表滚动冲突)
  const t=e.touches[0];
  if(Math.abs(t.clientY-_swipeStartY)>Math.abs(t.clientX-_swipeStartX))return;
},{passive:true});
document.addEventListener('touchend',e=>{
  if(!_swipeActive){return;}
  _swipeActive=false;
  const t=e.changedTouches[0];
  const dx=t.clientX-_swipeStartX;
  const dy=Math.abs(t.clientY-_swipeStartY);
  // 水平滑动>80px且纵向偏移<50px时触发返回
  if(dx>80&&dy<50){
    goBack();
  }
},{passive:true});

function switchKeyTab(tab){
  const f=document.getElementById('ktab-frame'),c=document.getElementById('ktab-container');
  const fc=document.getElementById('key-frame-content'),cc=document.getElementById('key-container-content');
  if(tab==='frame'){f.className='flex-1 py-2 text-sm font-medium border-b-2 border-blue-500 text-blue-600';c.className='flex-1 py-2 text-sm font-medium border-b-2 border-transparent text-gray-400';fc.classList.remove('hidden');cc.classList.add('hidden');}
  else{c.className='flex-1 py-2 text-sm font-medium border-b-2 border-blue-500 text-blue-600';f.className='flex-1 py-2 text-sm font-medium border-b-2 border-transparent text-gray-400';cc.classList.remove('hidden');fc.classList.add('hidden');}
}

function prevVehicle(){if(state.currentVehicleIndex>0){state.currentVehicleIndex--;_renderVehicleDetail(VEHICLES[state.currentVehicleIndex].id);}}
function nextVehicle(){if(state.currentVehicleIndex<VEHICLES.length-1){state.currentVehicleIndex++;_renderVehicleDetail(VEHICLES[state.currentVehicleIndex].id);}}

// ===================== 字段选项模块化 (V10.15.5 反馈2) =====================
// 断电位置 / 钥匙处理方式 / 断电步骤 依据数据库内容+默认种子生成选项,
// 单选/多选点选, 并支持增删改(持久化到 localStorage), 便于编辑车型详情。
const FIELD_OPTION_DEFAULTS={
  position:['前机盖','后备箱','主驾驶底部','副驾驶底部','后排腿托','无需断电'],
  keyframe:[],
  keycontainer:[],
  step:[]
};
const FIELD_OPTION_LABELS={position:'断电位置',keyframe:'钥匙-框架处理方式',keycontainer:'钥匙-集装箱处理方式',step:'断电步骤'};
let FIELD_OPTIONS=null;
let _editFieldSel={position:'',keyframe:[],keycontainer:[]};
function getFieldOptions(){
  if(FIELD_OPTIONS!==null)return FIELD_OPTIONS;
  const o=JSON.parse(JSON.stringify(FIELD_OPTION_DEFAULTS));
  // 以当前数据库内容为种子(自动补全已录入过的值)
  VEHICLES.forEach(v=>{
    if(v&&typeof v.position==='string'&&v.position.trim())o.position.push(v.position.trim());
    (v.keyFrame||[]).forEach(s=>{if(s&&String(s).trim())o.keyframe.push(String(s).trim());});
    (v.keyContainer||[]).forEach(s=>{if(s&&String(s).trim())o.keycontainer.push(String(s).trim());});
    (v.steps||[]).forEach(s=>{if(s&&String(s).trim())o.step.push(String(s).trim());});
  });
  Object.keys(o).forEach(k=>o[k]=[...new Set(o[k])]);
  FIELD_OPTIONS=o;
  // 叠加用户增删改过的持久化选项
  try{
    const saved=JSON.parse(localStorage.getItem('tcg_field_options')||'null');
    if(saved&&typeof saved==='object'){
      Object.keys(saved).forEach(k=>{if(saved[k]&&Array.isArray(saved[k]))FIELD_OPTIONS[k]=saved[k];});
    }
  }catch(e){/*忽略*/}
  return FIELD_OPTIONS;
}
// V10.15.6 账号级字段选项云同步: 本地持久化仍是基础, 组长增删改后自动上传云端共享。
function _saveFieldOptionsLocal(){try{localStorage.setItem('tcg_field_options',JSON.stringify(FIELD_OPTIONS));}catch(e){}}
function persistFieldOptions(){
  _saveFieldOptionsLocal();
  // V10.15.6 组长增删改后自动上传云端(账号级共享, 失败静默保留本地, 下次改动重试)
  if(FIELD_OPTIONS&&typeof uploadFieldOptionsToFeishu==='function'){uploadFieldOptionsToFeishu();}
}
// V10.15.6 应用云端字段选项(登录/拉取数据时调用): 默认种子+数据库内容为基底, 云端为权威自定义层
function applyCloudFieldOptions(options){
  if(!options||typeof options!=='object')return;
  const o=JSON.parse(JSON.stringify(FIELD_OPTION_DEFAULTS));
  (VEHICLES||[]).forEach(v=>{
    if(v&&typeof v.position==='string'&&v.position.trim())o.position.push(v.position.trim());
    (v.keyFrame||[]).forEach(s=>{if(s&&String(s).trim())o.keyframe.push(String(s).trim());});
    (v.keyContainer||[]).forEach(s=>{if(s&&String(s).trim())o.keycontainer.push(String(s).trim());});
    (v.steps||[]).forEach(s=>{if(s&&String(s).trim())o.step.push(String(s).trim());});
  });
  Object.keys(o).forEach(k=>o[k]=[...new Set(o[k])]);
  // 云端为权威自定义层覆盖(账号级共享, 跨设备一致)
  Object.keys(options).forEach(k=>{if(options[k]&&Array.isArray(options[k]))o[k]=options[k].slice();});
  FIELD_OPTIONS=o;
  _saveFieldOptionsLocal();
}
function addToFieldOptions(cat,val){val=(val||'').trim();if(!val)return false;const o=getFieldOptions();if(o[cat].includes(val))return false;o[cat].push(val);persistFieldOptions();return true;}
function removeFromFieldOptions(cat,val){val=String(val||'').trim();const o=getFieldOptions();const i=o[cat].indexOf(val);if(i<0)return false;o[cat].splice(i,1);persistFieldOptions();return true;}

// 编辑表单: 初始化分模块字段状态并同步视图
function initEditFieldSel(v){
  _editFieldSel={position:(v&&v.position)?String(v.position):'',keyframe:[...(v&&v.keyFrame?v.keyFrame:[])],keycontainer:[...(v&&v.keyContainer?v.keyContainer:[])]};
  const bp=document.getElementById('edit-position');
  if(bp)bp.textContent=_editFieldSel.position||'请选择断电位置';
  renderFieldTags('keyframe');
  renderFieldTags('keycontainer');
}
function renderFieldTags(cat){
  const map={keyframe:'edit-keyframe-tags',keycontainer:'edit-keycontainer-tags'};
  const el=document.getElementById(map[cat]);if(!el)return;
  const arr=_editFieldSel[cat]||[];
  el.innerHTML=arr.length?arr.map((s,i)=>`<span class="inline-flex items-center gap-1 px-3 py-1.5 bg-blue-50 text-blue-700 rounded-lg text-xs">${esc(s)}<button onclick="_removeFieldTag('${cat}',${i})" class="text-red-400">&times;</button></span>`).join(''):'<span class="text-xs text-gray-400">暂无，点击下方添加</span>';
}
function _removeFieldTag(cat,i){
  const arr=_editFieldSel[cat]||[];arr.splice(i,1);_editFieldSel[cat]=arr;renderFieldTags(cat);
}
// 打开选项选择器(position单选=即点即选; 其余多选=可复选)
let _fieldPickerCtx=null;
function openFieldPicker(cat){
  _fieldPickerCtx=cat;
  const o=getFieldOptions()[cat]||[];
  const title=FIELD_OPTION_LABELS[cat]||'选项';
  const multi=(cat!=='position');
  const cur=multi?(_editFieldSel[cat]||[]):(_editFieldSel.position?[_editFieldSel.position]:[]);
  document.getElementById('selector-content').innerHTML=`
    <div class="sticky top-0 bg-white px-5 py-3 border-b border-gray-100 flex items-center justify-between rounded-t-2xl">
      <h3 class="font-bold text-gray-900">选择${title}</h3><button onclick="closeModal('modal-selector')" class="text-gray-400 text-xl">&times;</button>
    </div>
    <div>${o.map((opt,i)=>`<div class="bs-item flex items-center justify-between" onclick="pickFieldOption(${i})"><span class="text-sm">${esc(opt)}</span>${cur.includes(opt)?'<span class="text-blue-500 text-sm">✓</span>':''}</div>`).join('')}</div>
    <div class="p-3"><button onclick="openFieldOptionManage('${cat}')" class="w-full mb-2 py-2.5 bg-blue-50 text-blue-600 rounded-xl text-sm font-medium">＋ 新增选项</button>
    <button onclick="closeModal('modal-selector')" class="w-full py-2.5 bg-gray-100 text-gray-600 rounded-xl text-sm font-medium">取消</button></div>
  `;
  openModal('modal-selector');
}
function pickFieldOption(idx){
  const cat=_fieldPickerCtx;if(!cat)return;
  const opt=getFieldOptions()[cat][idx];if(opt==null)return;
  if(cat==='position'){_editFieldSel.position=opt;const bp=document.getElementById('edit-position');if(bp)bp.textContent=opt;closeModal('modal-selector');return;}
  if(cat==='step'){addStepWith(opt);closeModal('modal-selector');return;}
  const arr=_editFieldSel[cat]||[];const i=arr.indexOf(opt);
  if(i>=0)arr.splice(i,1);else arr.push(opt);
  _editFieldSel[cat]=arr;renderFieldTags(cat);openFieldPicker(cat); // 重绘勾选状态
}
function addStepWith(opt){
  const c=document.getElementById('steps-container');if(!c)return;
  const d=document.createElement('div');
  d.className='flex gap-2';
  d.innerHTML=`<input type="text" class="flex-1 px-3 py-2 bg-gray-50 rounded-lg border border-gray-200 text-sm outline-none" value="${esc(opt)}"><button onclick="this.parentElement.remove()" class="px-2 text-red-400">✕</button>`;
  c.appendChild(d);
}
// 管理选项: 增删改(新增/删除, 修改=删旧增新)
let _manageCat=null;
function openFieldOptionManage(cat){
  _manageCat=cat;
  const o=getFieldOptions()[cat]||[];
  const title=FIELD_OPTION_LABELS[cat]||'选项';
  document.getElementById('selector-content').innerHTML=`
    <div class="sticky top-0 bg-white px-5 py-3 border-b border-gray-100 flex items-center justify-between rounded-t-2xl">
      <h3 class="font-bold text-gray-900">管理${title}选项</h3><button onclick="closeModal('modal-selector')" class="text-gray-400 text-xl">&times;</button>
    </div>
    <div class="max-h-[50vh] overflow-y-auto">
      ${o.map((opt,i)=>`<div class="bs-item flex items-center justify-between"><span class="text-sm">${esc(opt)}</span><button onclick="_delOption(${i})" class="text-red-400 text-sm ml-4 flex-shrink-0">删除</button></div>`).join('')}
    </div>
    <div class="p-3 space-y-2">
      <div class="flex gap-2"><input id="manage-option-input" type="text" placeholder="新增${title}选项" class="flex-1 px-3 py-2 bg-gray-50 rounded-lg border border-gray-200 text-sm outline-none"><button onclick="_addOption()" class="px-4 py-2 bg-blue-500 text-white rounded-lg text-sm flex-shrink-0">添加</button></div>
      <button onclick="closeModal('modal-selector')" class="w-full py-2.5 bg-gray-100 text-gray-600 rounded-xl text-sm font-medium">完成</button>
    </div>
  `;
  openModal('modal-selector');
}
function _addOption(){
  const cat=_manageCat;if(!cat)return;
  const input=document.getElementById('manage-option-input');
  const val=(input&&input.value?input.value:'').trim();
  if(!val){showToast('请输入选项内容');return;}
  if(addToFieldOptions(cat,val)){showToast('已添加');openFieldOptionManage(cat);}else{showToast('该选项已存在');}
}
function _delOption(idx){
  const cat=_manageCat;if(!cat)return;
  const o=getFieldOptions()[cat];const val=o[idx];
  if(val==null)return;
  if(removeFromFieldOptions(cat,val)){showToast('已删除');openFieldOptionManage(cat);}
}

// ===================== EDIT VEHICLE =====================
function openEditVehicle(id){
  if(!canEdit()){showToast('组员账号无编辑权限');return;}
  state.isEditing=!!id;
  const v=id?VEHICLES.find(x=>String(x.id)===String(id)):null;
  document.getElementById('edit-title').textContent=id?'编辑车辆':'添加车辆';
  document.getElementById('edit-content').innerHTML=`
    <div class="space-y-4">
      <div class="bg-white rounded-2xl p-4 shadow-sm">
        <div class="text-sm font-bold text-gray-700 mb-3">车型信息</div>
        <div class="space-y-3">
          <div class="flex items-center justify-between"><label class="text-sm text-gray-600">品牌</label><div class="flex items-center gap-2"><button onclick="openSelector('brand')" id="sel-brand" class="text-sm text-gray-800 px-3 py-1.5 bg-gray-50 rounded-lg min-w-[120px] text-right">${v?esc(v.brand):'请选择品牌'}</button><button onclick="openCatalogManager('brand')" class="text-xs text-blue-500">管理</button></div></div>
          <div class="flex items-center justify-between"><label class="text-sm text-gray-600">车系</label><div class="flex items-center gap-2"><button onclick="openSelector('series')" id="sel-series" class="text-sm text-gray-800 px-3 py-1.5 bg-gray-50 rounded-lg min-w-[120px] text-right">${v?esc(v.series):'请选择车系'}</button><button onclick="openCatalogManager('series')" class="text-xs text-blue-500">管理</button></div></div>
          <div class="flex items-center justify-between"><label class="text-sm text-gray-600">配置</label><div class="flex items-center gap-2"><button onclick="openSelector('config')" id="sel-config" class="text-sm text-gray-800 px-3 py-1.5 bg-gray-50 rounded-lg min-w-[120px] text-right">${v?esc(v.config):'请选择配置'}</button><button onclick="openCatalogManager('config')" class="text-xs text-blue-500">管理</button></div></div>
          <div><label class="text-xs text-gray-500 mb-1 block">显示名称</label><input id="edit-display" type="text" placeholder="例如：比亚迪海豹EV" value="${v?esc(v.display):''}" class="w-full px-3 py-2.5 bg-gray-50 rounded-xl border border-gray-200 text-sm outline-none focus:border-blue-500"></div>
          <div><label class="text-xs text-gray-500 mb-1 block">车辆尺寸（长×宽×高 mm）</label><input id="edit-size" type="text" placeholder="例如：4125*1770*1570" value="${v?esc(v.size):''}" class="w-full px-3 py-2.5 bg-gray-50 rounded-xl border border-gray-200 text-sm outline-none focus:border-blue-500"></div>
          <div class="flex items-center justify-between"><label class="text-sm text-gray-600">动力类型</label><button onclick="openSelector('power')" id="sel-power" class="text-sm text-gray-800 px-3 py-1.5 bg-gray-50 rounded-lg min-w-[120px] text-right">${v?esc(v.powerType):'请选择'}</button></div>
        </div>
      </div>
      <div class="bg-white rounded-2xl p-4 shadow-sm">
        <div class="text-sm font-bold text-gray-700 mb-3">断电信息</div>
        <div class="space-y-3">
          <div class="flex items-center justify-between"><label class="text-sm text-gray-600">断电位置 <span class="text-red-500">*</span></label><div class="flex items-center gap-2"><button onclick="openFieldPicker('position')" id="edit-position" class="text-sm text-gray-800 px-3 py-1.5 bg-gray-50 rounded-lg min-w-[120px] text-right">请选择断电位置</button><button onclick="openFieldOptionManage('position')" class="text-xs text-blue-500">管理</button></div></div>
          <div>
            <label class="text-xs text-gray-500 mb-1 block">钥匙-框架处理方式</label>
            <div id="edit-keyframe-tags" class="flex flex-wrap gap-1.5 mb-2"></div>
            <button onclick="openFieldPicker('keyframe')" class="w-full py-2 border-2 border-dashed border-gray-200 rounded-lg text-sm text-gray-400">＋ 选择框架处理方式</button>
            <div class="mt-1 text-right"><button onclick="openFieldOptionManage('keyframe')" class="text-xs text-blue-500">管理选项</button></div>
          </div>
          <div>
            <label class="text-xs text-gray-500 mb-1 block">钥匙-集装箱处理方式</label>
            <div id="edit-keycontainer-tags" class="flex flex-wrap gap-1.5 mb-2"></div>
            <button onclick="openFieldPicker('keycontainer')" class="w-full py-2 border-2 border-dashed border-gray-200 rounded-lg text-sm text-gray-400">＋ 选择集装箱处理方式</button>
            <div class="mt-1 text-right"><button onclick="openFieldOptionManage('keycontainer')" class="text-xs text-blue-500">管理选项</button></div>
          </div>
        </div>
      </div>
      <div class="bg-white rounded-2xl p-4 shadow-sm">
        <div class="text-sm font-bold text-gray-700 mb-3">断电步骤</div>
        <div id="steps-container" class="space-y-2">
          ${v?v.steps.map((s,i)=>`<div class="flex gap-2"><input type="text" class="flex-1 px-3 py-2 bg-gray-50 rounded-lg border border-gray-200 text-sm outline-none" value="${esc(s)}"><button onclick="this.parentElement.remove()" class="px-2 text-red-400">✕</button></div>`).join(''):''}
        </div>
        <div class="flex gap-2 mt-2">
          <button onclick="addStep()" class="flex-1 py-2 border-2 border-dashed border-gray-200 rounded-lg text-sm text-gray-400">+ 添加步骤</button>
          <button onclick="openFieldPicker('step')" class="flex-1 py-2 border-2 border-dashed border-blue-200 rounded-lg text-sm text-blue-500">从选项添加</button>
        </div>
        <div class="mt-1 text-right"><button onclick="openFieldOptionManage('step')" class="text-xs text-blue-500">管理步骤选项</button></div>
      </div>
      <div class="bg-white rounded-2xl p-4 shadow-sm">
        <div class="text-sm font-bold text-gray-700 mb-3">媒体资源</div>
        <div class="space-y-4">
          <div>
            <label class="text-xs text-gray-500 mb-1 block">车辆外观（车头/车尾/侧面/尾标，数量不限）</label>
            <div class="flex gap-2 flex-wrap">
              <label class="px-3 py-2 bg-blue-50 text-blue-600 rounded-lg text-xs font-medium cursor-pointer flex items-center gap-1">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>
                拍照
                <input type="file" accept="image/*" capture="environment" class="hidden" onchange="handlePhotoSelect(this,'camera','exterior')">
              </label>
              <label class="px-3 py-2 bg-green-50 text-green-600 rounded-lg text-xs font-medium cursor-pointer flex items-center gap-1">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
                相册选图
                <input type="file" accept="image/*" multiple class="hidden" onchange="handlePhotoSelect(this,'gallery','exterior')">
              </label>
            </div>
            <div class="text-xs text-gray-400 mt-1">点击照片可标记部位（车头/车尾/侧面/尾标），高清压缩不损分辨率</div>
            <div id="photo-preview-exterior" class="grid grid-cols-3 gap-2 mt-2"></div>
          </div>
          <div>
            <label class="text-xs text-gray-500 mb-1 block">车钥匙照片（数量不限）</label>
            <div class="flex gap-2 flex-wrap">
              <label class="px-3 py-2 bg-blue-50 text-blue-600 rounded-lg text-xs font-medium cursor-pointer flex items-center gap-1">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>
                拍照
                <input type="file" accept="image/*" capture="environment" class="hidden" onchange="handlePhotoSelect(this,'camera','key')">
              </label>
              <label class="px-3 py-2 bg-green-50 text-green-600 rounded-lg text-xs font-medium cursor-pointer flex items-center gap-1">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
                相册选图
                <input type="file" accept="image/*" multiple class="hidden" onchange="handlePhotoSelect(this,'gallery','key')">
              </label>
            </div>
            <input id="edit-key-photo-remark" type="text" placeholder="备注：例如 1把遥控钥匙 + 1把机械钥匙" value="${v?(v.keyPhotoRemark||''):''}" class="w-full px-3 py-2 bg-gray-50 rounded-lg border border-gray-200 text-sm outline-none mt-2">
            <div id="photo-preview-key" class="grid grid-cols-3 gap-2 mt-2"></div>
          </div>
          <div>
            <label class="text-xs text-gray-500 mb-1 block">断电位置照片（数量不限）</label>
            <div class="flex gap-2 flex-wrap">
              <label class="px-3 py-2 bg-blue-50 text-blue-600 rounded-lg text-xs font-medium cursor-pointer flex items-center gap-1">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>
                拍照
                <input type="file" accept="image/*" capture="environment" class="hidden" onchange="handlePhotoSelect(this,'camera','position')">
              </label>
              <label class="px-3 py-2 bg-green-50 text-green-600 rounded-lg text-xs font-medium cursor-pointer flex items-center gap-1">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
                相册选图
                <input type="file" accept="image/*" multiple class="hidden" onchange="handlePhotoSelect(this,'gallery','position')">
              </label>
            </div>
            <div class="text-xs text-gray-400 mt-1">展示断电操作实际位置，便于现场对照</div>
            <div id="photo-preview-position" class="grid grid-cols-3 gap-2 mt-2"></div>
          </div>
          <div>
            <label class="text-xs text-gray-500 mb-1 block">视频资源</label>
            <div class="flex gap-2 flex-wrap">
              <label class="px-3 py-2 bg-purple-50 text-purple-600 rounded-lg text-xs font-medium cursor-pointer flex items-center gap-1">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4"><path d="M23 7l-7 5 7 5V7zM1 5h15v14H1z"/></svg>
                选择视频
                <input type="file" accept="video/*" multiple class="hidden" onchange="handleVideoSelect(this)">
              </label>
              <label class="px-3 py-2 bg-gray-50 text-gray-600 rounded-lg text-xs font-medium cursor-pointer flex items-center gap-1">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-4 h-4"><path d="M15 10l4.76-2.06a1 1 0 011.24.5v7.12a1 1 0 01-1.24.5L15 14"/><rect x="1" y="5" width="14" height="14" rx="2"/></svg>
                拍摄视频
                <input type="file" accept="video/*" capture="environment" class="hidden" onchange="handleVideoSelect(this)">
              </label>
            </div>
            <div class="text-xs text-gray-400 mt-1">可从相册选择视频或拍摄视频</div>
            <div id="video-preview" class="space-y-2 mt-2"></div>
          </div>
        </div>
      </div>
      <div class="bg-white rounded-2xl p-4 shadow-sm">
        <div><label class="text-xs text-gray-500 mb-1 block">注意事项（可选）</label><input id="edit-remarks" type="text" placeholder="例如：放干燥剂" value="${v?v.remarks:''}" class="w-full px-3 py-2.5 bg-gray-50 rounded-xl border border-gray-200 text-sm outline-none focus:border-blue-500"></div>
      </div>
    </div>
  `;
  state.editingVehicle=v;
  showScreen('screen-edit');
  document.getElementById('bottom-nav').style.display='none';
  document.getElementById('fab-add').style.display='none';
  // V10.15.5 反馈2-1: 断电位置/钥匙处理方式字段选项模块化,初始化选择器状态并同步视图
  initEditFieldSel(v);
  loadEditMedia(v);
}

function addStep(){
  const c=document.getElementById('steps-container');
  const d=document.createElement('div');
  d.className='flex gap-2';
  d.innerHTML='<input type="text" class="flex-1 px-3 py-2 bg-gray-50 rounded-lg border border-gray-200 text-sm outline-none" placeholder="步骤描述"><button onclick="this.parentElement.remove()" class="px-2 text-red-400">✕</button>';
  c.appendChild(d);
}

// ===================== PHOTO/VIDEO HANDLING =====================
// V10.15.5 反馈2-2: 照片分板块上传(车辆外观/车钥匙/断电位置), 高清压缩不损分辨率。
// 保持 photoPaths 为扁平数组向后兼容(列表/详情/导出/同步均依赖), 新增 photoSections/photoLabels 元数据。
/* V10.31.2 需求4: 新增车型不再限制媒体数量。
 * 旧实现每板块硬编码 limit:5, 第 6 张起直接 toast 拒绝 —— 现场补拍(多角度/多钥匙/
 * 多个断电点)根本传不进去。现 limit 语义改为 0 = 不限, 保留字段只为兼容旧调用;
 * 真正需要的保护是"分批压缩 + 让出主线程", 由 handlePhotoSelect 负责, 而不是砍数量。 */
const PHOTO_SECTIONS=[
  {key:'exterior',label:'车辆外观',limit:0,slots:['车头','车尾','侧面','尾标']},
  {key:'key',label:'车钥匙',limit:0},
  {key:'position',label:'断电位置',limit:0}
];
let editPhotos=[];
let editVideos=[];

/* V10.31.2 需求4: 不再按板块截断数量; 改为逐张串行压缩, 每张之间让出主线程。
 * 旧实现 forEach 里并发发起 N 个 compressImage(2400px canvas), 一次选 20 张就是
 * 20 个 2400×1800 canvas 同时驻留, 低配平板直接 OOM 白屏 —— 这也是"弹窗/进度条
 * 之后软件崩溃"的常见诱因之一。串行 + 让位后, 数量不设上限也不会把内存打爆。 */
function handlePhotoSelect(input,source,section){
  const files=Array.from(input.files||[]);
  if(!files.length)return;
  const sec=PHOTO_SECTIONS.find(s=>s.key===section)||PHOTO_SECTIONS[0];
  const imgs=files.filter(f=>f&&f.type&&f.type.startsWith('image/'));
  input.value='';   // 先清空, 避免用户再次点选同一批文件时 onchange 不触发
  if(!imgs.length){showToast('请选择图片文件');return;}
  if(imgs.length>12)showToast(`${sec.label}：共 ${imgs.length} 张，正在分批处理…`);
  let done=0;
  function next(){
    if(done>=imgs.length){ renderPhotoPreview(sec.key); return; }
    const file=imgs[done];
    // V10.15.5 反馈2-2: 提高压缩尺寸/质量(1280/0.8→1600/0.9),避免分辨率损耗过重
    compressImage(file,2400,0.92).then(function(dataUrl){
      editPhotos.push({name:file.name,data:dataUrl,section:sec.key,label:''});
      done++;
      /* V10.31.2 需求4/5: 数量不限后, 逐张全量重排 DOM 是 O(n²),
       * 几十张现场补拍会让编辑页卡到像死机; 改为每 4 张刷一次 + 收尾必刷。 */
      if(done%4===0||done===imgs.length)renderPhotoPreview(sec.key);
      // 每张之间让出一次宏任务, 让浏览器有机会回收 canvas 与 GC 上一张 dataURL
      setTimeout(next, 0);
    }).catch(function(e){
      console.warn('[照片] 压缩失败, 跳过:',file&&file.name,e);
      done++;
      setTimeout(next, 0);
    });
  }
  next();
}

function compressImage(file,maxSize,quality){
  return new Promise((resolve)=>{
    const reader=new FileReader();
    reader.onload=(e)=>{
      const img=new Image();
      img.onload=()=>{
        let{width,height}=img;
        if(width>maxSize||height>maxSize){
          if(width>height){height=Math.round(height*maxSize/width);width=maxSize;}
          else{width=Math.round(width*maxSize/height);height=maxSize;}
        }
        const canvas=document.createElement('canvas');
        canvas.width=width;canvas.height=height;
        canvas.getContext('2d').drawImage(img,0,0,width,height);
        resolve(canvas.toDataURL('image/jpeg',quality));
      };
      img.src=e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

// 部位标签循环(仅外观板块): 车头→车尾→侧面→尾标
function cyclePhotoLabel(gi){
  const p=editPhotos[gi];if(!p)return;
  const sec=PHOTO_SECTIONS.find(s=>s.key===p.section);
  const slots=sec&&sec.slots;
  if(!slots||!slots.length)return;
  const cur=p.label||'';
  const idx=slots.indexOf(cur);
  p.label=slots[(idx+1)%slots.length];
  renderPhotoPreview(p.section);
}
// 非外观板块的默认标签(供详情页 photoLabels 展示)
function _defaultPhotoLabel(section){
  if(section==='key')return '车钥匙';
  if(section==='position')return '断电位置';
  return '';
}
function renderPhotoPreview(section){
  const sec=PHOTO_SECTIONS.find(s=>s.key===section);
  const c=document.getElementById('photo-preview-'+section);
  if(!c)return;
  const slots=sec&&sec.slots;
  const items=editPhotos.map((p,i)=>({p,i})).filter(x=>x.p.section===section);
  c.innerHTML=items.length?items.map(({p,i})=>{
    const slotHtml=(slots&&slots.length)?`<button onclick="cyclePhotoLabel(${i})" class="absolute bottom-1 left-1 text-[10px] px-1.5 rounded bg-black/60 text-white">${esc(p.label||'标记部位')}</button>`:'';
    return `<div class="relative aspect-square rounded-lg overflow-hidden bg-gray-100">
      <img src="${p.data}" loading="lazy" decoding="async" class="w-full h-full object-cover" onclick="viewPhoto(${i})">
      <button onclick="removePhoto(${i})" class="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/60 text-white text-xs flex items-center justify-center">&times;</button>
      ${slotHtml}
    </div>`;
  }).join(''):'<div class="col-span-3 text-center text-xs text-gray-400 py-4">暂无照片</div>';
}

function removePhoto(idx){
  const section=editPhotos[idx]&&editPhotos[idx].section;
  editPhotos.splice(idx,1);
  renderPhotoPreview(section);
}

function viewPhoto(idx){
  const viewer=document.getElementById('photo-viewer');
  const img=viewer.querySelector('img');
  img.src=editPhotos[idx].data;
  state.photoZoom=1;
  img.style.transform='scale(1)';
  viewer.classList.add('show');
}

/* V10.31.2 需求4: 视频同样不限制数量(旧实现只取 files[0], 一次只能加 1 个)。
 * 逐个 FileReader 串行读取, 读完立刻让位; 单文件 200MB 上限保留为"防爆内存"的
 * 技术护栏(与数量无关), 超限给出明确提示而不是静默丢弃。 */
function handleVideoSelect(input){
  const files=Array.from(input.files||[]);
  if(!files.length)return;
  input.value='';
  const vids=files.filter(f=>f&&f.type&&f.type.startsWith('video/'));
  if(!vids.length){showToast('请选择视频文件');return;}
  const HARD_MAX=200*1024*1024;
  let i=0;
  function next(){
    while(i<vids.length && vids[i].size>HARD_MAX){ i++; showToast('「'+vids[i-1].name+'」超过 200MB，已跳过'); }
    if(i>=vids.length){ renderVideoPreview(); return; }
    const file=vids[i++];
    const reader=new FileReader();
    reader.onload=function(e){
      editVideos.push({name:file.name,data:e.target.result,size:file.size});
      renderVideoPreview();
      setTimeout(next, 0);   // 让出主线程, 避免连续大文件 base64 常驻
    };
    reader.onerror=function(){ showToast('「'+file.name+'」读取失败，已跳过'); setTimeout(next,0); };
    reader.readAsDataURL(file);
  }
  next();
}

function renderVideoPreview(){
  const c=document.getElementById('video-preview');
  if(!c)return;
  /* V10.31.2 需求2/5: 编辑页视频预览改用统一缩略图。
   * 旧实现每个视频挂一个 <video src=dataURI>, 数量不再限制后等于同时解码 N 个视频,
   * 是"进度条/弹窗阶段直接崩掉"的内存来源之一; 现在只出 1 张缩略图(首帧或兜底封面)。 */
  c.innerHTML=editVideos.map((v,i)=>`
    <div class="relative bg-gray-100 rounded-lg p-2 flex items-center gap-2">
      ${(typeof mediaThumbBox==='function')
        ? mediaThumbBox(v.data,{display:v.name||'视频',label:'视频',boxCls:'w-20 h-14 rounded overflow-hidden bg-gray-200 shrink-0 relative',imgCls:'w-full h-full object-cover'})
        : '<div class="w-20 h-14 rounded bg-gray-200 shrink-0 flex items-center justify-center text-gray-400 text-[10px]">视频</div>'}
      <div class="flex-1 min-w-0"><div class="text-xs text-gray-700 truncate">${esc(v.name)}</div><div class="text-xs text-gray-400">${v.size?((v.size/1024/1024).toFixed(1)+'MB'):'已上云'}</div></div>
      <button onclick="removeVideo(${i})" class="w-6 h-6 rounded-full bg-red-50 text-red-500 text-xs flex items-center justify-center">&times;</button>
    </div>
  `).join('');
  if(typeof hydrateVideoThumbs==='function')hydrateVideoThumbs(c);
}

function removeVideo(idx){
  editVideos.splice(idx,1);
  renderVideoPreview();
}

function loadEditMedia(v){
  editPhotos=[];
  editVideos=[];
  // V10.15.5 反馈2-2: 按 photoSections/photoLabels 元数据恢复各板块照片,保持扁平 photoPaths 兼容
  // V10.28.2: 编辑看到的是「基线 + 资源库登记表」的合并视图
  if(v&&(Array.isArray(v.photoPaths)||Array.isArray(v.videoPaths))){
    const photoMeta=_mediaViewMeta(v,'photo');
    const videoPaths=_mediaViewPaths(v,'video');
    if(photoMeta.paths.length)editPhotos=photoMeta.paths.map((p,i)=>({name:'existing',data:p,section:photoMeta.sections[i]||'exterior',label:photoMeta.labels[i]||''}));
    if(videoPaths.length)editVideos=videoPaths.map(p=>({name:'existing',data:p,size:0}));
  }
  PHOTO_SECTIONS.forEach(s=>renderPhotoPreview(s.key));
  renderVideoPreview();
  const remarkEl=document.getElementById('edit-key-photo-remark');
  if(remarkEl&&v&&v.keyPhotoRemark){remarkEl.value=v.keyPhotoRemark;}
}

async function saveVehicle(){
  const display=document.getElementById('edit-display').value.trim();
  // V10.15.5 反馈2-1: 断电位置/钥匙处理方式改为模块化选项,从_editFieldSel读取而非自由文本
  const position=(_editFieldSel&&_editFieldSel.position)?_editFieldSel.position:'';
  if(!display||!position){showToast('请填写显示名称和断电位置');return;}
  const size=document.getElementById('edit-size').value.trim();
  if(size&&!/^\d+\*\d+\*\d+$/.test(size)){showToast('尺寸格式错误，请使用数字*数字*数字格式');return;}
  /* V10.26.6 强关联守卫: 显示名唯一。
   * 为什么: 媒体目录名 = sanitize(display), 两台车同名 → 同一目录 → 照片/视频串档,
   *   且资源库会把它们归到同一个 folder 上, 事后极难拆。改名撞名同样拦。 */
  const _dup = (typeof VEHICLES!=='undefined'?VEHICLES:[]).find(function(x){
    return x && x.display===display && (!state.isEditing || !state.editingVehicle || x.id!==state.editingVehicle.id);
  });
  if(_dup){showToast('已存在同名车型「'+display+'」，请改用其它名称');return;}
  const brand=document.getElementById('sel-brand').textContent.trim();
  const series=document.getElementById('sel-series').textContent.trim();
  const config=document.getElementById('sel-config').textContent.trim();
  const powerType=document.getElementById('sel-power').textContent.trim();
  const keyFrame=_editFieldSel&&_editFieldSel.keyframe?[..._editFieldSel.keyframe]:[];
  const keyContainer=_editFieldSel&&_editFieldSel.keycontainer?[..._editFieldSel.keycontainer]:[];
  const steps=Array.from(document.querySelectorAll('#steps-container input')).map(i=>i.value.trim()).filter(Boolean);
  const remarks=document.getElementById('edit-remarks').value.trim();
  const photoPaths=editPhotos.map(p=>p.data);
  // V10.15.5 反馈2-2: 板块化照片——photoPaths 保持扁平数组向后兼容,新增 photoSections/photoLabels 元数据
  const photoSections=editPhotos.map(p=>p.section);
  const photoLabels=editPhotos.map(p=>p.label||_defaultPhotoLabel(p.section));
  const keyPhotoRemark=document.getElementById('edit-key-photo-remark').value.trim();
  const videoPaths=editVideos.map(v=>v.data);
  /* V10.31.1 需求13.3: 车型新增/编辑属数据变动, 统一进度弹窗 + 成功/失败通知 */
  const P=window.TCGProgress||null;
  /* V10.32.0 修复"保存要等 4 分钟": 之前阶段名写「调度云端同步」并在本地写完就
   * 直接标 done, 用户以为同步已经成功; 云端真实进度又在另一个 dock 弹窗里,
   * 两边时间不一致时看起来就像同步坏了。改为明确区分「本地落盘」与「排队上云」,
   * 并给看门狗 120s(超时文案同步改写, 不再吓人)。 */
  if(P)P.open({title:state.isEditing?'保存车型修改':'新增车型',subtitle:display,stages:['写入本地数据','排队云端同步'],timeoutMs:120000});
  /* V10.33.0 需求1: 上次保存时若媒体库模块尚未就绪, 移除的媒体会落在兜底队列里。
   * 每次保存先回放一遍, 保证"编辑页删掉的媒体"最终一定会推到云端删除队列,
   * 不会因为一次时序问题永久留在云端。 */
  try{ flushOrphanMediaQueue(); }catch(e){}
  try{
  /* V10.33.0 需求1: 保存前快照旧媒体集合必须用「合并视图」而不是车型基线。
   * 旧实现的坑: 编辑页展示的是 _mediaViewPaths(基线 + 资源库登记表合并),
   * 但快照只取 vehicle.photoPaths/videoPaths。登记表里登记过、基线里没有的
   * 媒体(历史迁移/COS 上传回填/组长手工补录)在编辑页被删掉时根本进不了
   * _removed → 云端不删、media_registry 不清、组员端继续显示。用户感知就是
   * 「车型上传了错误的媒体, 改了车型媒体, 云端没有同步删除」。
   * 现在快照 = 合并视图 ∪ 基线, 去重保序, 任何在编辑页可见的媒体都能被识别。 */
  const _oldMedia=(function(){
    if(!(state.isEditing&&state.editingVehicle)) return [];
    const v=state.editingVehicle;
    const out=[];const seen=Object.create(null);
    function add(list){
      (list||[]).forEach(function(p){
        if(typeof p!=='string'||!p) return;
        if(seen[p]) return;
        seen[p]=1;out.push(p);
      });
    }
    try{ add(_mediaViewPaths(v,'photo')); }catch(e){}
    try{ add(_mediaViewPaths(v,'video')); }catch(e){}
    add(v.photoPaths);add(v.videoPaths);
    return out;
  })();
  if(state.isEditing&&state.editingVehicle){
    const v=state.editingVehicle;
    const brandObj=BRANDS.find(b=>b.name===brand);
    // A3状态守卫: 编辑更新走State API(合并+持久化); 逐字段与旧直写等价
    State.updateVehicle(v.id,{
      display,size,position,brand,series,config,powerType,keyFrame,keyContainer,
      steps,remarks,pinyin:getPinyin(display),
      photos:photoPaths.length,photoPaths,videos:videoPaths.length,videoPaths,
      photoSections,photoLabels,keyPhotoRemark,
      // V10.9.2 问题1: 编辑时也更新brandId——之前只改品牌名称不改分组ID,
      // 导致分级列表分组错乱,改了品牌还在旧组里
      brandId:brandObj?brandObj.id:'custom'
    });
  }else{
    // A3状态守卫: 新增走State API(id自增+兜底+拼音+入列+持久化)
    State.addVehicle({brand,series,config,display,powerType,size,position,steps,keyFrame,keyContainer,remarks,photoPaths,videoPaths,photoSections,photoLabels,keyPhotoRemark});
  }
    /* V10.31.2 需求3: 被移除的已上云媒体 → 墓碑 + 回收站 + 云端删除队列,
     * 否则云端文件与资源库条目永久残留(用户感知就是"删了没同步到云端")。 */
    try{
      if(!(state.isEditing&&state.editingVehicle)) throw 0;   // 新增车型无"被移除"语义
      const _newSet=new Set([].concat(photoPaths||[], videoPaths||[]).map(String));
      const _removed=_oldMedia.filter(function(p){
        return typeof p==='string' && p && p.indexOf('data:')!==0 && !_newSet.has(p);
      });
      if(_removed.length){
        if(!(window.MediaLibrary&&typeof MediaLibrary.onVehicleMediaRemoved==='function')){
          /* 不允许静默失败: 用户以为删了, 云端还留着 */
          console.warn('[车型] MediaLibrary 未就绪, 媒体移除未同步云端', _removed);
          showToast('媒体移除已记录，云端清理将在下次同步执行');
          try{ _tcgQueueMediaCleanupFallback(_removed); }catch(e){}
        }else{
          const _q=MediaLibrary.onVehicleMediaRemoved(state.editingVehicle.id, _removed);
          /* V10.33.0 需求1: 立即把删除队列推上云, 不等 15 分钟 CI 轮询,
           * 让「改车型媒体」与「云端删除」在时间上强相关, 避免用户回看还
           * 能看到旧媒体(中间态)。失败不影响保存, 由定时任务兜底。 */
          try{
            if(window.MediaLibrary&&typeof MediaLibrary.flushDeleteQueue==='function'){
              /* V10.33.2 修复「进度条显示上云成功、实际没删」:
               * 旧版只 catch 打日志, UI 早就弹了"已同步"。现在推送后回查队列,
               * 仍有滞留项就地提示(队列会在下次联网/进资源库时自动重试)。 */
              Promise.resolve(MediaLibrary.flushDeleteQueue()).then(function(r){
                try{
                  var left=(typeof MediaLibrary.pendingDeleteCount==='function')?MediaLibrary.pendingDeleteCount():0;
                  /* V10.33.4: flush 现在回传 {ok, submitted, pending, reason}。
                   * 未提交必须说清原因, 不能再用「暂未完成」糊过去 —— 否则用户
                   * 以为在排队, 实际云端队列里没有这条请求, COS 永远不会删。 */
                  if(!r||r.ok!==true){
                    showToast('云端清理未提交：'+((r&&r.reason)||'未知原因')+(left?'，'+left+' 项已存本机队列':''));
                  }else if(left>0){
                    showToast('云端删除处理中，'+left+' 项已排队重试');
                  }else{
                    showToast('云端清理已提交，15 分钟内完成核验');
                  }
                }catch(e2){}
              }).catch(function(e){console.warn('[车型] 删除队列即时上云失败',e&&e.message);});
            }
          }catch(e){}
          if(_q) showToast('已移除的 '+_q+' 项媒体将同步清理云端');
          else if(_removed.length) showToast('媒体已从本车移除（共享媒体保留文件）');
        }
      }
    }catch(_rmErr){
      console.warn('[车型] 移除媒体同步失败',_rmErr);
      /* 关键: 失败必须让用户知道, 否则就是"云端未同步删除"的复发点 */
      showToast('媒体已从车型移除，云端清理待重试：'+(_rmErr&&_rmErr.message?_rmErr.message:'未知错误'));
    }
  }catch(_saveErr){
    console.error('[车型] 保存失败:',_saveErr);
    showToast('保存失败: '+(_saveErr&&_saveErr.message?_saveErr.message:'未知错误'));
    if(P)P.fail('保存失败',_saveErr);
    return;
  }
  editPhotos=[];editVideos=[];
  /* V10.32.2 修复「保存后干等数秒才动」: 界面反馈(刷新列表/跳转)与自动同步调度先做,
   * 落盘确认只挡在「保存成功」之前。旧实现把最多 2.5s 的落盘等待放在最前面,
   * 用户点保存后列表不动、页面不跳, 体感就是"保存卡住/假死"。
   * V10.7.0 问题2: 保存即调度自动同步——8秒防抖窗口合并连续保存,
   * 检出未上云的base64照片/视频才执行完整上传管线(照片降采样→分离上传→
   * 路径替换→JSON上云→更新通知落云),组长无需再手动点"上传同步"。
   * 组员端无上传权限/飞书未配置时函数内部静默跳过,不产生任何干扰。 */
  scheduleAutoSyncAfterSave();
  renderBrandTags();
  renderVehicleList();
  if(state.isEditing&&state.currentVehicleId){
    // V5.7修复: 编辑保存后返回详情页。旧版直接showScreen会把screen-edit压入历史栈,
    // 导致详情页按返回键又回到编辑表单(返回逻辑错乱的直接根源)。
    // 现改为: 从栈中移除编辑页后直接激活详情页,返回键正确回到列表页
    navRemove('screen-edit');
    _renderVehicleDetail(state.currentVehicleId);
    _activateScreen('screen-detail');
    document.getElementById('bottom-nav').style.display='none';
    document.getElementById('fab-add').style.display='none';
  }else{
    // 新增车辆后返回列表页
    showScreen('screen-vehicles');
  }
  /* V10.32.0/V10.32.2: 等一次真实落盘(最多 2.5s)再报成功, 避免"已保存"其实还没写进
   * IndexedDB。判断用 typeof State 而不是 window.State —— State 是顶层 const,
   * 不会挂到 window 上, 旧写法在真机永远为 false, 等于"落盘确认"从未生效。 */
  if(P){P.stage('写入本地数据','active');P.set(92,'正在确认本地写入…');}
  try{
    if(typeof State!=='undefined'&&State&&typeof State.flushPersist==='function'){
      await Promise.race([
        State.flushPersist(),
        new Promise(function(r){ setTimeout(r,2500); })
      ]);
    }
    if(P){P.stage('写入本地数据','done');P.stage('排队云端同步','active');P.set(97,'本地已保存，云端同步在后台排队…');}
    showToast('保存成功');
    if(P)P.success('保存成功','「'+display+'」已保存；云端同步在后台继续，可在「数据」页查看进度与结果');
  }catch(_flushErr){
    console.warn('[车型] 等待落盘超时(不影响保存)',_flushErr);
    showToast('已保存到本机内存，写入本地存储较慢');
    if(P)P.fail('本地写入较慢','数据已保存在内存中，请稍后重启确认；若反复出现请截图反馈');
  }
}

function confirmDeleteVehicle(id){
  // 需求3第一阶段删除保护: 删除前查唯一真源 manifest(State.mediaShare),
  // 共享媒体弹「仅解除本车引用」、独享媒体弹「仅删车型信息，文件保留」,
  // 无媒体/manifest 缺失回退通用不可撤销文案(保持旧确认语义)。
  const share=State.mediaShare(id);
  let msg='确定删除该车辆信息？此操作不可撤销。';
  if(share.shared.length>0){msg=`该媒体被 ${share.sharedVehicles.length} 车共用，仅解除本车引用`;}
  /* V10.26.6 文案纠正: 删除车型**不会**删除任何照片/视频文件(仅解除引用)。
   *   媒体是车型信息的补充: 文件留着不会影响其它车型, 也可在资源库「核对云端」里再清理;
   *   旧文案写"将同时删除云端照片/视频", 与实际行为不符, 会让人不敢删/误以为已清理。 */
  else if(share.exclusive.length>0){msg='仅删除车型信息，照片/视频文件会保留（可在资源库清理）';}
  showConfirm('删除车辆',msg,()=>{
    // V10.28.0: 独享媒体先移入回收站(只解除引用、云端文件保留), 共享媒体保持不动
    try{
      const v=VEHICLES.find(x=>String(x.id)===String(id));
      if(v&&window.MediaLibrary&&typeof MediaLibrary.trashVehicleMedia==='function'){
        MediaLibrary.trashVehicleMedia(id,v.display);
      }
    }catch(e){ console.warn('[车型] 媒体入回收站失败:',e&&e.message); }
    // A3状态守卫: 删除走State API(splice+持久化), 返回bool保持原idx>-1卫语句语义
    const _P=window.TCGProgress||null;
    const _delV=VEHICLES.find(x=>String(x.id)===String(id));
    /* V10.35.13: 删除前先把车型完整快照写入车型回收站(不改变原删除语义),
     * 恢复时按原 id 回插, 避免重新发号导致媒体归属错挂。 */
    try{
      if(_delV&&window.VehicleTrash&&typeof VehicleTrash.push==='function'){
        VehicleTrash.push(_delV,{reason:'vehicle_delete'});
      }
    }catch(e){ console.warn('[车型] 写入车型回收站失败:',e&&e.message); }
    if(_P)_P.open({title:'删除车型',subtitle:(_delV&&_delV.display)||'',stages:['移除车型信息','刷新列表']});
    if(State.removeVehicle(id)){
      showToast('删除成功');
      if(_P){_P.stage('移除车型信息','done');_P.stage('刷新列表','done');_P.success('删除成功','车型信息已删除，媒体文件保留（可在资源库清理）');}
      renderBrandTags();renderVehicleList();goBack();
    }else{
      if(_P)_P.fail('删除失败','未找到该车型或已被删除');
    }
  });
}

// ===================== SELECTOR (Bottom Sheet) =====================
/* V10.33.0 需求5: 品牌/车系/配置下拉改为「字典合并视图」
 * 旧实现: 品牌读硬编码 BRANDS、车系只读现有车型、+新增只改 DOM 文本不落盘,
 * 用户加了品牌/车系, 退出编辑页就消失, 云端更不会有 → 「只保留在本地」。
 * 现在统一走 Catalog.list(): 内置项 + 云端合并后的自定义项(带墓碑),
 * 新增/改名/删除直接在字典管理面板完成, 并自动同步云端。 */
function _catalogBrandOf(el){
  var raw=(el&&el.textContent||'').replace(/\(.*\)/,'').trim();
  return raw;
}
function _catalogFor(type){
  try{
    if(window.Catalog&&typeof Catalog.list==='function'){
      if(type==='series'){
        var b=document.getElementById('sel-brand');
        return Catalog.list('series', _catalogBrandOf(b));
      }
      if(type==='config'){
        var s=document.getElementById('sel-series');
        return Catalog.list('config', s?s.textContent.trim():'');
      }
      return Catalog.list(type);
    }
  }catch(e){ console.warn('[车型] 字典读取失败,回退内置', e&&e.message); }
  if(type==='brand')return BRANDS.map(b=>b.name);
  if(type==='series')return [...new Set(VEHICLES.map(v=>v.series))];
  if(type==='config')return ['低配','中配','高配','标准','PRO','PLUS','EV','DM-i','PHEV'];
  return ['燃油','纯电','混动','插混','氢燃料'];
}
function openCatalogManager(type){
  try{
    if(window.Catalog&&typeof Catalog.openManager==='function'){
      var parent='';
      if(type==='series'){ var b=document.getElementById('sel-brand'); parent=_catalogBrandOf(b); if(!parent||parent.indexOf('请选择')>=0){ showToast('请先选择品牌'); return; } }
      if(type==='config'){ var s=document.getElementById('sel-series'); parent=s?s.textContent.trim():''; }
      Catalog.openManager(type,parent);
      return;
    }
  }catch(e){ console.warn('[车型] 字典管理打开失败', e&&e.message); }
  showToast('字典模块未加载');
}
function openSelector(type){
  let items=[],title='';
  /* 注意: 这里刻意先用变量接住字典结果再展开, 避免 `...函数()` 的写法
   * 被 check_dead_code 的前置断言漏判(它排除了紧贴 `.` 的标识符)。 */
  if(type==='brand'){
    title='选择品牌';
    var _brandList=_catalogFor('brand');
    var _brandItems=_brandList.map(function(n){var en='';try{if(typeof BRANDS!=='undefined'){var b=BRANDS.filter(function(x){return x.name===n;})[0];if(b&&b.en)en='('+b.en+')';}}catch(e){}return n+en;});
    items=_brandItems.concat(['+新增品牌...']);
  }
  else if(type==='series'){title='选择车系';var _seriesList=_catalogFor('series');items=_seriesList.concat(['+新增车系...']);}
  else if(type==='config'){title='选择配置';var _configList=_catalogFor('config');items=_configList.concat(['+新增配置...']);}
  else if(type==='power'){title='选择动力类型';items=['燃油','纯电','混动','插混','氢燃料'];}
  document.getElementById('selector-content').innerHTML=`
    <div class="sticky top-0 bg-white px-5 py-3 border-b border-gray-100 flex items-center justify-between rounded-t-2xl">
      <h3 class="font-bold text-gray-900">${title}</h3><button onclick="closeModal('modal-selector')" class="text-gray-400 text-xl">&times;</button>
    </div>
    <div>${items.map(i=>`<div class="bs-item ${i.startsWith('+')?'text-blue-500':''}" onclick="selectItem('${type}','${i}')"><span class="text-sm">${i}</span></div>`).join('')}</div>
    <div class="p-3"><button onclick="closeModal('modal-selector')" class="w-full py-2.5 bg-gray-100 text-gray-600 rounded-xl text-sm font-medium">取消</button></div>
  `;
  openModal('modal-selector');
}

function selectItem(type,item){
  if(item.startsWith('+')){
    const label=type==='brand'?'品牌':type==='series'?'车系':'配置';
    const input=prompt('请输入新的'+label+'名称（保存后会同步云端）：');
    if(input&&input.trim()){
      const name=input.trim();
      let parent='';
      if(type==='series'){ const b=document.getElementById('sel-brand'); parent=_catalogBrandOf(b); }
      else if(type==='config'){ const s=document.getElementById('sel-series'); parent=s?s.textContent.trim():''; }
      try{
        if(window.Catalog&&typeof Catalog.add==='function') Catalog.add(type,name,parent);
        else throw new Error('字典模块未加载');
        if(type==='brand')document.getElementById('sel-brand').textContent=name;
        else if(type==='series')document.getElementById('sel-series').textContent=name;
        else if(type==='config')document.getElementById('sel-config').textContent=name;
        showToast('已新增并加入同步队列');
      }catch(e){
        /* 已存在也算可用: 同名直接选中, 不阻断填写 */
        if(/已存在/.test(e&&e.message||'')){
          if(type==='brand')document.getElementById('sel-brand').textContent=name;
          else if(type==='series')document.getElementById('sel-series').textContent=name;
          else if(type==='config')document.getElementById('sel-config').textContent=name;
          showToast('该'+label+'已存在，已选中');
        }else{
          showToast((e&&e.message)||'新增失败');
        }
      }
    }
    closeModal('modal-selector');
    return;
  }
  if(type==='brand')document.getElementById('sel-brand').textContent=item.replace(/\(.*\)/,'');
  else if(type==='series')document.getElementById('sel-series').textContent=item;
  else if(type==='config')document.getElementById('sel-config').textContent=item;
  else if(type==='power')document.getElementById('sel-power').textContent=item;
  closeModal('modal-selector');
}

// ===================== SHARE =====================
/**
 * 检测Cordova原生社交分享插件是否可用
 * 原生分享可调起系统分享面板,直接分享文件到微信/QQ/钉钉等主流应用
 * @returns {boolean} 原生插件是否可用
 */
function hasNativeShare(){
  return !!(window.plugins&&window.plugins.socialsharing&&typeof window.plugins.socialsharing.shareWithOptions==='function');
}

/**
 * 将Blob转换为base64 Data URL - 原生分享插件要求文件以此格式传入
 * @param {Blob} blob - 文件二进制数据
 * @returns {Promise<string>} base64 Data URL字符串
 */
function blobToDataURL(blob){
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onloadend=()=>resolve(reader.result);
    reader.onerror=()=>reject(new Error('文件读取失败'));
    reader.readAsDataURL(blob);
  });
}

async function shareVehicleDetail(){
  const v=VEHICLES.find(x=>x.id===state.currentVehicleId);
  if(!v)return;
  const shareText=getVehicleShareText(v);
  // V10.4.0 问题1加固: 冷启动后立即点分享时,插件可能尚未就绪(deviceready未触发),
  // 等待最多3秒再判定,避免误降级到剪贴板(用户观感=分享面板调不起)
  if(window.cordova&&!hasNativeShare()){
    await new Promise(res=>{
      let done=false;
      const timer=setTimeout(()=>{if(!done){done=true;res();}},3000);
      document.addEventListener('deviceready',()=>{if(!done){done=true;clearTimeout(timer);res();}},{once:true});
    });
  }
  // 优先原生分享: 调起系统分享面板(微信/QQ/钉钉/短信等均可接收)
  if(hasNativeShare()){
    window.plugins.socialsharing.share(shareText,v.display+' 断电指导',null,null,()=>{},()=>{
      // 原生失败时降级到Web Share API
      if(navigator.share){navigator.share({title:v.display+' 断电指导',text:shareText}).catch(()=>{});}
      else{showToast('分享取消');}
    });
    return;
  }
  const shareData={title:v.display+' 断电指导',text:shareText};
  if(navigator.share){
    try{await navigator.share(shareData);}catch(e){if(e.name!=='AbortError')showToast('分享取消');}
  }else if(navigator.clipboard&&navigator.clipboard.writeText){
    try{await navigator.clipboard.writeText(shareText);showToast('已复制断电信息到剪贴板');}catch(e){showToast('分享功能不可用');}
  }else{
    // V10.15.10 execCommand降级: 旧浏览器/非HTTPS环境剪贴板API不可用时的保底
    try{
      const ta=document.createElement('textarea');
      ta.value=shareText;ta.style.position='fixed';ta.style.opacity='0';
      document.body.appendChild(ta);ta.select();
      const ok=document.execCommand('copy');
      document.body.removeChild(ta);
      if(ok){showToast('已复制断电信息到剪贴板');return;}
    }catch(e){console.warn('[分享] execCommand复制失败:',e.message);}
    showToast('当前环境不支持分享');
  }
}

/**
 * 分享文件 - 三级降级策略确保微信/QQ/钉钉等主流应用均可接收
 * 1. Cordova原生socialsharing插件: 直接调起系统分享面板(最可靠)
 * 2. Web Share API Level 2: 新版WebView支持的系统分享
 * 3. 浏览器下载: 兜底方案
 * V5.8: 新增可选title参数(对齐APK方案)——原生分享面板标题统一为
 *       "选择保存或分享方式"语境,与新版安装包(V1.8 React版)行为一致
 * @param {Blob} blob - 文件二进制数据
 * @param {string} filename - 文件名(含扩展名)
 * @param {string} mimeType - MIME类型
 * @param {string} [title] - 分享面板标题(缺省用文件名)
 */
/**
 * V10.3 分享文件——仅系统级分享,移除下载兜底(问题1)
 * 需求: 数据分享必须调起系统分享面板分享到应用外部,不准降级为浏览器下载。
 * 链路: ① Web Share API(navigator.share,等价原生Intent.ACTION_SEND)
 *       ② Cordova socialsharing插件(file://URI→原生分享面板)
 *       全部失败→明确报错提示,绝不静默降级下载。
 * @param {Blob} blob - 要分享的二进制数据
 * @param {string} filename - 文件名（含扩展名）
 * @param {string} mimeType - MIME类型
 * @param {string} [title] - 分享面板标题
 * @returns {Promise<boolean>} true=分享面板已调起, false=系统分享不可用(已提示用户)
 */
async function shareFile(blob,filename,mimeType,title){
  // 输入验证
  if(!blob||!(blob instanceof Blob)){showToast('分享失败：数据无效');return false;}
  if(blob.size===0){showToast('分享失败：文件为空');return false;}
  if(!filename||typeof filename!=='string'){showToast('分享失败：文件名无效');return false;}
  // V10.2 问题2配套: 导出文档统一落盘登记到持久缓存exported_docs/
  // 所有导出点(批量导出/车辆详情/备份)经此函数分发,单点登记零调用方改动;
  // fire-and-forget: 落盘失败不影响分享流程
  if(window.cordova){cacheSaveBlob(CACHE_DIR_DOCS,filename,blob,{kind:(filename.split('.').pop()||'').toLowerCase()}).catch(()=>{});}
  // 修正MIME(确保与文件扩展名一致,避免微信识别异常)
  const ext=(filename.split('.').pop()||'dat').toLowerCase();
  let fixedMime=mimeType||'application/octet-stream';
  if(ext==='docx'&&!/wordprocessingml/.test(mimeType||''))fixedMime='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if(ext==='xlsx'&&!/spreadsheetml/.test(mimeType||''))fixedMime='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if(ext==='doc'&&!/msword/.test(mimeType||''))fixedMime='application/msword';
  if(ext==='pdf')fixedMime='application/pdf';
  if(ext==='json')fixedMime='application/json';
  if(ext==='csv')fixedMime='text/csv;charset=utf-8';
  console.log('[分享] 开始分享:',filename,'大小:',(blob.size/1024).toFixed(1)+'KB','MIME:',fixedMime);

  /* V10.5.0 问题2根因修复: 分享链路顺序反转(原生插件优先)
   * 根因: 旧版Web Share API优先——Android WebView的navigator.share在多数版本仅
   * 支持纯文本(Web Share Level 2文件分享在WebView中长期未开放),files参数被静默
   * 丢弃,分享面板虽弹出但只带出text字段(文件名),第三方应用收不到文件本体——
   * 即用户反馈的"只显示数据名称文本,没有真正把数据分享到第三方"。
   * 修复: Cordova环境下原生socialsharing插件优先(真实文件落盘→file://URI→
   * 原生Intent.ACTION_SEND带STREAM附件,微信/QQ/钉钉/飞书稳定接收);
   * Web Share API降为浏览器环境主链路/Cordova原生失败后的保底,
   * 且必须canShare({files})明确校验通过才调用,杜绝文本-only静默降级。 */
  if(window.cordova){
    // 等待deviceready(首次调用可能早于插件就绪)
    if(!hasNativeShare()){
      await new Promise(res=>{
        let done=false;
        const timer=setTimeout(()=>{if(!done){done=true;res();}},3000);
        document.addEventListener('deviceready',()=>{if(!done){done=true;clearTimeout(timer);res();}},{once:true});
      });
    }
    if(hasNativeShare()){
      try{
        let shareFiles=null;
        // 写真实文件分享(file://路径),微信/QQ/钉钉稳定识别
        if(window.resolveLocalFileSystemURL&&window.cordova&&window.cordova.file){
          try{
            const safeName=filename.replace(/[\/\\:*?"<>|]/g,'_');
            const fileUrl=await writeBlobToCache(safeName,blob);
            shareFiles=[fileUrl];
            console.log('[分享] 文件已写入缓存:',fileUrl);
          }catch(e){
            console.warn('[分享] 缓存写入失败,尝试base64:',e.message);
          }
        }
        if(!shareFiles){
          const dataUrl=await blobToDataURL(blob);
          shareFiles=[dataUrl.replace(/^data:[^;]*;/,`data:${fixedMime};`)];
        }
        if(!shareFiles||!shareFiles[0]){throw new Error('无有效分享文件');}
        console.log('[分享] 调用socialsharing(原生面板),文件:',filename);
        await new Promise((resolve,reject)=>{
          window.plugins.socialsharing.shareWithOptions(
            {message:filename,subject:filename,title:title||filename,dialogTitle:'选择分享方式',files:shareFiles},
            ()=>{console.log('[分享] socialsharing回调成功');resolve();},
            err=>{console.error('[分享] socialsharing失败:',JSON.stringify(err));reject(err);}
          );
        });
        return true; // 分享面板已调起(文件已附带给第三方应用)
      }catch(e){
        if(e==='canceled'){console.log('[分享] 用户取消');return true;}
        console.warn('[分享] 原生插件失败,降级Web Share API:',e);
      }
    }
  }

  // Web Share API(浏览器环境主链路/Cordova原生失败保底)
  // V10.5.0: 必须canShare({files})明确校验文件可分享才调用——
  // 旧版"无canShare直接盲调"分支正是文本-only分享的来源,已删除
  if(typeof navigator.share==='function'&&typeof navigator.canShare==='function'){
    try{
      /* V10.35.0: 旧 File 构造在 Android WebView 产出 size=0 的空文件 → 改走兼容构造 */
      const file=makeCompatFile(blob,filename,fixedMime);
      if(navigator.canShare({files:[file]})){
        await navigator.share({files:[file],title:title||filename,text:filename});
        console.log('[分享] Web Share API成功(文件已校验可分享)');
        return true;
      }
      // canShare({files})=false: 该环境不支持文件分享,不盲目调用(否则退化成纯文本分享)
      console.warn('[分享] 当前环境Web Share API不支持文件分享,跳过');
    }catch(e){
      if(e&&e.name==='AbortError'){
        console.log('[分享] 用户取消分享');
        return true; // 面板弹出了但用户取消,仍算成功调起
      }
      console.warn('[分享] Web Share API失败:',e&&e.message);
    }
  }

  // V10.15.10 网页版下载降级链: 系统分享不可用时,降级为浏览器下载
  // 降级顺序: <a download> → window.open(blob) → msSaveBlob(旧Edge) → 提示用户
  console.warn('[分享] 系统分享面板不可用,降级为浏览器下载:',filename);
  try{
    const blobUrl=URL.createObjectURL(blob);
    // 方式1: <a download> 原生下载(Chrome/Safari/Firefox桌面与移动版均支持)
    if('download' in document.createElement('a')){
      const a=document.createElement('a');
      a.href=blobUrl;
      a.download=filename;
      a.style.display='none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      console.log('[分享] 降级: <a download> 已触发下载');
      showToast('文件已开始下载，可在浏览器下载列表中查看');
      setTimeout(()=>URL.revokeObjectURL(blobUrl),5000);
      return true;
    }
    // 方式2: window.open 新窗口打开(部分WebView不支持download属性时的备选)
    try{
      window.open(blobUrl,'_blank');
      console.log('[分享] 降级: window.open 已打开新窗口');
      showToast('文件已在新窗口打开，请另存为');
      return true;
    }catch(e){
      console.warn('[分享] window.open 降级失败:',e.message);
    }
  }catch(e){
    console.error('[分享] 下载降级失败:',e.message);
  }
  // 方式3: navigator.msSaveBlob(旧版Edge/IE)
  if(navigator.msSaveBlob){
    try{
      navigator.msSaveBlob(blob,filename);
      console.log('[分享] 降级: msSaveBlob 已触发下载');
      showToast('文件已开始下载');
      return true;
    }catch(e){
      console.warn('[分享] msSaveBlob 失败:',e.message);
    }
  }
  // 全链路失败
  console.error('[分享] 所有下载方式均不可用',filename);
  showToast('下载失败：当前浏览器不支持文件保存，请更换浏览器');
  return false;
}

function getVehicleShareText(v){
  return `${v.display} - 断电指导\n品牌：${v.brand} / ${v.series}\n配置：${v.config}\n动力类型：${v.powerType}\n断电位置：${v.position}\n\n断电步骤：\n${v.steps.map((s,i)=>(i+1)+'. '+s).join('\n')}\n\n备注：${v.remarks||'无'}`;
}

