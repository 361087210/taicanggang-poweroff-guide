/* ===========================================================
 * 模块: 06-media.js
 * 功能: 图片查看器/视频播放器/飞书云端图片视频/户外模式/模态框/侧栏/硬件反馈/等待文件就绪
 * 前置依赖 (defer顺序): 00-bootstrap.js, 01-state.js, 02-auth.js, 03-vehicles.js, 04-export.js, 05-sync.js
 * 源范围: demo.html L5653-L6376
 * 不变量: 函数名/签名100%保留,顶层function声明挂window供onclick裸调用
 * =========================================================== */
function imgLoadError(img){
  img.onerror=null;
  const src=img.getAttribute('src')||''; // V10.28.1: 本地→COS→飞书→缺失
  ((typeof imgFromCosCloud==='function')?imgFromCosCloud(img,src):Promise.resolve(false))
    .then(ok=>{ if(ok)return;
      imgFromFeishuCloud(img,src.split('/').pop()).then(ok2=>{ if(!ok2)showPhotoMissing(img); });
    });
}

/**
 * 【诚实空态】详情页照片格子: 文件真的缺失时替换整个格子, 而不是塞一张灰图。
 * 为什么要替换整格: 只换 img.src 的话, 格子仍是可点击的、右下角仍挂着
 * "前脸照片"标签, 视觉上像一个"照片将要出现"的位置 —— 用户无法判断是文件没了
 * 还是网络慢。实测 22 个车型 / 65 张属于"云端与本地都没有", 必须说清楚。
 */
function showPhotoMissing(img){
  const tile=img&&img.parentElement;
  if(!tile)return;
  tile.removeAttribute('onclick');
  tile.onclick=null;
  tile.style.cursor='default';
  tile.className='aspect-square rounded-xl overflow-hidden relative bg-gray-100 border border-dashed border-gray-300 flex flex-col items-center justify-center text-center px-1';
  tile.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="#9ca3af" stroke-width="1.5" style="width:26px;height:26px"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 3l18 18"/></svg>'+
    '<div style="font-size:12px;font-weight:600;color:#6b7280;margin-top:4px">照片缺失</div>'+
    '<div style="font-size:10px;color:#9ca3af;line-height:1.3;margin-top:2px">云端与本地<br>均无此文件</div>';
}

/**
 * 【诚实空态】列表卡片缩略图(64x48): 与详情格同理, 不塞灰图。
 * 缩略图极小, 文案压到「缺失」两字 + 一个划掉的相框图标。
 */
function showThumbMissing(img){
  const box=img&&img.parentElement;
  if(!box)return;
  box.classList.remove('overflow-hidden');
  box.classList.add('border','border-dashed','border-gray-300','flex','items-center','justify-center');
  box.innerHTML='<div class="flex flex-col items-center justify-center leading-none">'+
    '<svg viewBox="0 0 24 24" fill="none" stroke="#9ca3af" stroke-width="1.8" style="width:15px;height:15px"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 3l18 18"/></svg>'+
    '<span style="font-size:9px;color:#9ca3af;margin-top:2px">缺失</span></div>';
}

/** XML 文本转义(占位图内联 SVG 用, 防止车名里的 & < > 破坏 SVG) */
function _xmlEsc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}

/**
 * 【诚实空态】照片缺失占位(查看器大图用)。
 * V10.20.1: 旧版画的是"带车名的照片相框"装饰图, 看起来像一张"待加载的照片",
 * 用户无法判断是**文件真的不存在**还是网络慢。现改为明确写出缺失事实。
 *
 * 两种缺失必须区分文案(处理方式完全不同):
 *  - reason='missing' 登记了文件名, 但云端与本地都取不到 → 联系组长补传
 *  - reason='never'   该车型压根没登记过这张 → 需要重新拍摄并上传
 * @param {object} vehicle 车辆对象
 * @param {string} label   部位标签
 * @param {string} reason  'missing' | 'never'
 */
function _photoViewerMissingSvg(vehicle,label,reason){
  const title=reason==='never'?'该车型暂未上传照片':'照片文件缺失';
  const hint=reason==='never'?'车型数据中未登记此照片':'云端与本地均无此文件, 请联系组长补传';
  // 注意: 只在这里转义一次。name 若先 _xmlEsc 再拼进 sub 二次转义,
  // "&" 会变成 "&amp;amp;", 车名里的 < > 会显示成字面量 &lt;。
  const name=(vehicle&&vehicle.display)?vehicle.display:'';
  const sub=_xmlEsc([name,label].filter(Boolean).join(' · '));
  return 'data:image/svg+xml;utf8,'+encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">'+
    '<rect width="400" height="300" fill="#1a1a2e"/>'+
    '<g fill="none" stroke="#4b5563" stroke-width="2" stroke-linecap="round">'+
    '<rect x="152" y="92" width="96" height="72" rx="8"/><path d="M152 92l96 72M248 92l-96 72"/></g>'+
    '<text x="200" y="196" text-anchor="middle" fill="#d1d5db" font-size="17" font-family="sans-serif">'+title+'</text>'+
    '<text x="200" y="222" text-anchor="middle" fill="#6b7280" font-size="12" font-family="sans-serif">'+hint+'</text>'+
    (sub?'<text x="200" y="244" text-anchor="middle" fill="#4b5563" font-size="12" font-family="sans-serif">'+sub+'</text>':'')+
    '</svg>');
}

/* ===================== V10.25.3 照片候选路径回退 =====================
 * 背景: 迁移脚本把「被 ≥2 个车型引用」的文件移入 vehicle_images/_共享/, 而历史数据
 *   可能仍指向车型子目录; 浏览器端没有 fs, 无法像 Node 那样做"存在性优先"定位,
 *   只能按候选顺序逐个试。
 * 顺序: 原路径 → _共享/同名 → 顶层/同名(旧扁平布局)
 * 安全边界: 只试"同名不同目录", 绝不跨名猜测(断电教学照片看错车型有现场风险)。
 *           命中即停, 全失败才交给上层(飞书云端 → 诚实缺失)。
 */
/* V10.29.2: 该路径是否为 COS 托管资产(登记表 source=upload-cos/cos-upload)。
 * MediaLibrary 未加载(单测/极简页)时恒 false, 行为退化为原链, 保证可测性。 */
function _isCosManagedPath(p){
  try{
    return !!(p && typeof MediaLibrary!=='undefined' && MediaLibrary._cosManaged && MediaLibrary._cosManaged(p));
  }catch(e){ return false; }
}

function mediaCandidateSrcs(path){
  const out=[];
  if(!path)return out;
  out.push(path);
  try{
    const MP=(typeof TCG_MEDIA_PATHS!=='undefined'&&TCG_MEDIA_PATHS)?TCG_MEDIA_PATHS:null;
    if(MP&&MP.parseMediaPath){
      const p=MP.parseMediaPath(path);
      const fn=p&&p.fileName;
      if(fn){
        if(p.isNested){
          out.push(MP.PHOTO_TOP+'/'+MP.SHARED_FOLDER+'/'+fn);
          out.push(MP.PHOTO_TOP+'/'+fn);
        }else if(p.isTopOnly){
          out.push(MP.PHOTO_TOP+'/'+MP.SHARED_FOLDER+'/'+fn);
        }
      }
    }
  }catch(e){/* 约定模块缺失时退化为单源, 与旧行为一致 */}
  return out.filter((v,i)=>v&&out.indexOf(v)===i);
}

/** 按候选顺序加载照片; 全部失败时回调 onAllFail(由调用方决定云端回退/缺失态) */
function loadPhotoWithFallback(img,path,onAllFail){
  const cands=mediaCandidateSrcs(path);
  const origOnload=img.onload;
  let i=0;
  function attempt(){
    if(i>=cands.length){ img.onerror=null; if(onAllFail)onAllFail(); return; }
    img.onerror=function(){ attempt(); };
    img.onload=function(ev){ img.onerror=null; if(typeof origOnload==='function')origOnload.call(img,ev); };
    img.src=cands[i++];
  }
  attempt();
}

function openPhotoViewer(index){
  state.photoIndex=index;
  state.photoZoom=1;
  const img=document.getElementById('photo-viewer-img');
  const v=VEHICLES.find(x=>x.id===state.currentVehicleId);
  /* V10.28.2: 照片列表走「基线 + 媒体登记表」合并视图, 与详情页格子同序 */
  const meta=(typeof mediaViewMeta==='function')?mediaViewMeta(v,'photo'):{paths:(v&&v.photoPaths)||[],labels:[]};
  const photoPaths=meta.paths;
  const label=(meta.labels&&meta.labels[index])||`照片 ${index+1}`;
  document.getElementById('photo-viewer-label').textContent=label;
  if(v&&photoPaths[index]){
    const photoPath=photoPaths[index];
    // V10.16: 本地图加载成功后,分辨率不足时后台探测飞书云端高清版热替换
    img.onload=()=>{
      const fn=(photoPath||'').split('/').pop();
      _tryHdUpgrade(img,fn);
    };
    /* V10.25.3: 先走候选路径(原路径 → _共享/同名 → 顶层/同名),
     * 全失败再 COS 国内源(V10.28.1) → 飞书云端, 最后才是"照片缺失"的诚实空态。
     * V10.29.2: COS 托管资产主源直接走公有读直链; 失败仍进原回退链。 */
    const _pvPrimary=(_isCosManagedPath(photoPath)&&typeof mediaCosPhotoUrl==='function')?mediaCosPhotoUrl(photoPath):'';
    loadPhotoWithFallback(img,_pvPrimary||photoPath,()=>{
      imgFromCosCloud(img,photoPath).then(ok=>{
        if(ok)return;
        const fn=(photoPath||'').split('/').pop();
        imgFromFeishuCloud(img,fn).then(ok2=>{
          if(!ok2)img.src=_photoViewerMissingSvg(v,label,'missing');
        });
      });
    });
  }else{
    // 该车型根本没登记这一张(与"登记了但文件丢了"是两回事, 文案必须区分)
    img.src=_photoViewerMissingSvg(v,label,'never');
  }
  _pvReset();
  _pvBindGestures();
  document.getElementById('photo-viewer').classList.add('show');
}

function closePhotoViewer(){document.getElementById('photo-viewer').classList.remove('show');}

/* ===================== V10.16 照片手势引擎 =====================
 * 用户痛点: 照片无法放大查看指定位置(继电器/保险丝铭牌小字看不清)。
 * 引擎: 双指捏合缩放(1x~4x锚点跟随)+放大后单指拖拽平移+单击在
 * 点击位置1x↔2.5x切换;变换经 translate(tx,ty)scale(s) 应用,origin居中;
 * 平移越界钳制防拖丢;拖拽产生的click被抑制防误触缩放。
 */
const _pv={scale:1,tx:0,ty:0}; // 查看器当前变换状态
const _g={suppressClick:false,tapX:0,tapY:0,dragging:false,startX:0,startY:0,startTx:0,startTy:0,pinchDist0:0,pinchScale0:1};
let _pvBound=false;

function _pvApply(){
  const img=document.getElementById('photo-viewer-img');
  if(!img)return;
  img.style.transform=`translate(${_pv.tx}px,${_pv.ty}px) scale(${_pv.scale})`;
  state.photoZoom=_pv.scale; // 与既有state字段保持同步(A3拆分兼容)
  const badge=document.getElementById('photo-zoom-badge');
  if(badge){
    badge.style.display=_pv.scale>1?'':'none';
    badge.textContent=Math.round(_pv.scale*100)+'%';
  }
}
function _pvReset(){
  _pv.scale=1;_pv.tx=0;_pv.ty=0;
  _pvApply();
}
function _pvClampPan(){
  const img=document.getElementById('photo-viewer-img');
  const w=((img&&img.offsetWidth)||innerWidth)*_pv.scale;
  const h=((img&&img.offsetHeight)||innerHeight)*_pv.scale;
  const maxX=Math.max(0,(w-innerWidth)/2);
  const maxY=Math.max(0,(h-innerHeight)/2);
  _pv.tx=Math.min(maxX,Math.max(-maxX,_pv.tx));
  _pv.ty=Math.min(maxY,Math.max(-maxY,_pv.ty));
}
/** 锚点缩放: 保持屏幕点(ax,ay)处的图像内容视觉不动 */
function _pvZoomTo(s,ax,ay){
  s=Math.min(4,Math.max(1,s));
  const img=document.getElementById('photo-viewer-img');
  const cx=((img&&img.offsetWidth)||innerWidth)/2;
  const cy=((img&&img.offsetHeight)||innerHeight)/2;
  const k=s/_pv.scale;
  _pv.tx=(ax-cx)-(ax-cx-_pv.tx)*k;
  _pv.ty=(ay-cy)-(ay-cy-_pv.ty)*k;
  _pv.scale=s;
  _pvClampPan();
  _pvApply();
}
/** 点空白背景关闭(图片/按钮点击不冒泡关闭,各走其道) */
function photoViewerBgClick(e){
  if(e&&e.target&&e.target.id==='photo-viewer')closePhotoViewer();
}
/** 单击图片: 拖拽后的click被抑制;否则在点击位置1x↔2.5x切换 */
function cycleZoom(){
  if(_g.suppressClick){_g.suppressClick=false;return;}
  const img=document.getElementById('photo-viewer-img');
  const ax=_g.tapX||((img&&img.offsetWidth)||innerWidth)/2;
  const ay=_g.tapY||((img&&img.offsetHeight)||innerHeight)/2;
  if(_pv.scale>1)_pvReset();
  else _pvZoomTo(2.5,ax,ay);
}
function resetZoom(){_pvReset();}

function _pvBindGestures(){
  if(_pvBound)return;
  const img=document.getElementById('photo-viewer-img');
  if(!img)return;
  _pvBound=true;
  // 双指捏合缩放(锚点=捏合中点)
  img.addEventListener('touchstart',e=>{
    if(e.touches.length===2){
      _g.pinchDist0=_pinchDist(e.touches)||1;
      _g.pinchScale0=_pv.scale;
      _g.dragging=false;
      e.preventDefault();
    }else if(e.touches.length===1){
      _g.tapX=e.touches[0].clientX;_g.tapY=e.touches[0].clientY; // 记录单击位置
      _g.dragging=_pv.scale>1; // 仅放大后允许拖拽平移
      _g.startX=e.touches[0].clientX;_g.startY=e.touches[0].clientY;
      _g.startTx=_pv.tx;_g.startTy=_pv.ty;
    }
  },{passive:false});
  img.addEventListener('touchmove',e=>{
    if(e.touches.length===2&&_g.pinchDist0){
      const s=Math.min(4,Math.max(1,_g.pinchScale0*(_pinchDist(e.touches)/_g.pinchDist0)));
      const ax=(e.touches[0].clientX+e.touches[1].clientX)/2;
      const ay=(e.touches[0].clientY+e.touches[1].clientY)/2;
      _pvZoomTo(s,ax,ay);
      e.preventDefault();
    }else if(e.touches.length===1&&_g.dragging){
      const dx=e.touches[0].clientX-_g.startX;
      const dy=e.touches[0].clientY-_g.startY;
      if(Math.abs(dx)>3||Math.abs(dy)>3)_g.suppressClick=true;
      _pv.tx=_g.startTx+dx;_pv.ty=_g.startTy+dy;
      _pvClampPan();_pvApply();
      e.preventDefault();
    }
  },{passive:false});
  img.addEventListener('touchend',e=>{
    if(e.touches.length<2)_g.pinchDist0=0;
  },{passive:false});
  // 网页版鼠标: 记录点击位置(供cycleZoom锚点)
  img.addEventListener('pointerdown',e=>{
    if(e.pointerType!=='touch'){_g.tapX=e.clientX;_g.tapY=e.clientY;}
  },{passive:true});
}

function _pinchDist(t){
  const dx=t[0].clientX-t[1].clientX;
  const dy=t[0].clientY-t[1].clientY;
  return Math.sqrt(dx*dx+dy*dy);
}

/**
 * V10.16 智能高清升级: 本地图分辨率偏低时后台探测飞书云端同名原图。
 * 仅当云端版本natural尺寸更大才热替换(组长后传高清照片即时生效),
 * 否则静默维持现状;探测全程不阻塞、不打扰用户。
 * @param {HTMLImageElement} img - 已成功加载本地图的查看器img
 * @param {string} fileName - 照片文件名
 */
function _tryHdUpgrade(img,fileName){
  if(!fileName||!img.naturalWidth)return;
  /* V10.27.1: 阈值 700→1600——旧内置图多为 433px、旧上传为 1280px,
   * 都低于新上传标准(2560px), 统一探测云端高清版; 云端不更大时静默维持。 */
  if(img.naturalWidth>=1600&&img.naturalHeight>=1600)return; // 源已足够清晰
  _fetchFeishuImageBlobUrl(fileName).then(blobUrl=>{
    if(!blobUrl)return;
    const probe=new Image();
    probe.onload=()=>{
      if(probe.naturalWidth>img.naturalWidth||probe.naturalHeight>img.naturalHeight){
        img.src=blobUrl; // 命中更高清的云端原图,热替换(缓存LRU已登记)
        console.log('[照片]已升级云端高清版:',fileName,probe.naturalWidth+'x'+probe.naturalHeight);
      }
    };
    probe.src=blobUrl;
  }).catch(()=>{}); // 探测失败静默(本地版可用即可)
}

/**
 * V10.16: 仅取飞书云端图片的blob URL(不直接改img.src)。
 * 供智能高清升级探测复用;LRU缓存与下载链路与imgFromFeishuCloud一致。
 */
async function _fetchFeishuImageBlobUrl(fileName){
  const cfg=getFeishuCfg();
  if(!feishuCfgReady(cfg)||!fileName)return null;
  if(_feishuImgCache[fileName])return _feishuImgCache[fileName];
  const token=await getFeishuToken(cfg);
  const dataFolder=await getDataFolderToken(token);
  if(!dataFolder)return null;
  /* V10.25.1: 目录列表缓存强制失效——feishuListFiles 内置 30s 缓存(_feishuListCache)。
   * 本函数处于"读取刚上传/刚同步的云端照片"路径上,若沿用陈旧(空)列表,
   * "先顶层后逐子目录下钻"会失配→刚上传成功却提示照片缺失(30s 后自愈)。
   * 只失效本次涉及的目录键;沙箱/旧环境无该缓存对象时静默跳过。 */
  const _bustList=tk=>{try{if(typeof _feishuListCache!=='undefined'&&_feishuListCache)delete _feishuListCache['fl:'+tk];}catch(e){}};
  _bustList(dataFolder);
  const dataFiles=await feishuListFiles(token,dataFolder);
  if(!dataFiles)return null;
  const imgFolder=dataFiles.find(f=>f.type==='folder'&&f.name==='vehicle_images');
  if(!imgFolder)return null;
  _bustList(imgFolder.token);
  const imgFiles=await feishuListFiles(token,imgFolder.token);
  if(!imgFiles)return null;
  // V10.25: 媒体按车型名分子目录存放——先顶层(历史扁平文件兼容)后逐子目录下钻
  let target=imgFiles.find(f=>f.type==='file'&&f.name===fileName);
  if(!target){
    for(const sub of imgFiles.filter(f=>f.type==='folder')){
      _bustList(sub.token);
      const subFiles=await feishuListFiles(token,sub.token);
      target=(subFiles||[]).find(f=>f.type==='file'&&f.name===fileName);
      if(target)break;
    }
  }
  if(!target)return null;
  // V10.19.5: 统一门控下载(150ms最小间隔+并发上限3+限流99991400退避重试),
  //           取代裸 sendRequest/fetch——旧路径突发并发直接撞飞书QPS限流
  const blob=await feishuDownloadFile(`https://open.feishu.cn/open-apis/drive/v1/files/${target.token}/download`,token,'image/jpeg',60);
  if(!blob||blob.size<100)throw new Error('云端图片内容异常');
  const url=URL.createObjectURL(blob);
  const keys=Object.keys(_feishuImgCache);
  if(keys.length>=40){URL.revokeObjectURL(_feishuImgCache[keys[0]]);delete _feishuImgCache[keys[0]];}
  _feishuImgCache[fileName]=url;
  return url;
}

// ===================== VIDEO PLAYER =====================
/**
 * 视频播放器 - V5.3.5五源回退链(视频根源修复迭代)
 * 为什么重构: 43辆车的videoPaths引用vehicle_videos/*.mp4,但视频文件从未随
 * 项目分发(本地无/GitHub仓库无),CDN回退链接也必然404,真机上必然播放失败。
 * V5.3.5源链: ①本地APK内 → ②GitHub Release直链(免鉴权+Range流式,秒开可拖动)
 *          → ③飞书云端"APP数据备份/vehicle_videos"(组长通过APP上传的新视频)
 *          → ④GitHub jsDelivr CDN → ⑤诚实提示"视频待上传"+组长上传入口
 * ②优于③的原因: Release直链支持HTTP Range边下边播, 飞书方案需全量下载完才能播。
 * 不伪造视频: AI生成的假断电操作视频会误导现场作业,宁可明确提示待补充。
 */
/**
 * V5.9.0 视频播放会话守卫(问题2根治)
 * 根因: 五源回退链是长异步链(飞书分片下载可达分钟级),用户在加载完成前退出时,
 * 旧版closeVideoPlayer只清了"当前这一个"定时器与回调,仍在途的异步链完成后会
 * 再次调用tryPlaySource:重新挂载onerror/8秒定时器/设置src并play()——播放器状态
 * 被"复活",叠加WebView异常时'show'类未移除,表现为无法返回上一层+残留音频。
 * 方案: 会话号(_videoSession)机制(业界标准做法,等价于取消令牌):
 *  - openVideoPlayer开启新会话并捕获会话号,整条源链传递该会话号;
 *  - 所有异步续体(定时器/错误回调/飞书下载完成回调)执行前先校验会话号,
 *    会话已失效则直接终止,关闭后的源链彻底死透;
 *  - closeVideoPlayer递增会话号使所有在途回调全部失效。
 */
let _videoSession=0;
/* V10.35.36: 本地打包视频源开关。发版 APK 内不含任何视频文件, 该源只会带来一次
 * 必然失败的尝试(最坏 8 秒), 故默认关闭; 详见 openVideoPlayer -> playFromNetwork。 */
const MEDIA_LOCAL_ASSET_ENABLED=false;
let _currentVideoIndex=0; // V10.14.2: 当前播放视频索引(多视频支持)

/* ===================== 视频后台预取 (V10.16) =====================
 * 用户痛点: 首次点开视频需等待网络拉流(港口现场网络受限时可达8秒+)。
 * 方案: 详情页一打开即后台预取首个教学视频到磁盘缓存——用户阅读断电
 * 步骤的同时视频静默落盘,点开播放器时命中源⓪本地缓存秒开。
 * 边界: 仅预取有GitHub Release直链映射的视频(Range流式+免鉴权,预取
 * 成本低);未映射的新视频走飞书全量下载链路,不后台拉(成本高易失败)。
 */
let _prefetchedVideos=new Set(); // 本次会话已调度预取的文件名(防重复调度)
function prefetchVehicleVideo(){
  try{
    const v=VEHICLES.find(x=>x.id===state.currentVehicleId);
    const videoPaths=(typeof mediaViewPaths==='function')?mediaViewPaths(v,'video'):((v&&v.videoPaths)||[]);
    if(!videoPaths.length)return;
    const fileName=videoPaths[0].split('/').pop();
    if(!fileName||_prefetchedVideos.has(fileName))return;
    _prefetchedVideos.add(fileName);
    const directUrl=mediaDirectUrl(fileName);
    if(!directUrl)return;
    cacheFileUrl(CACHE_DIR_VIDEOS,fileName).then(cached=>{
      if(cached)return; // 已有磁盘缓存,无需预取
      console.log('[视频]详情页后台预取:',fileName);
      cacheUrlToDisk(directUrl,fileName); // 静默落盘,失败不影响任何流程
    }).catch(()=>{});
  }catch(e){/* 预取异常静默*/}
}

async function openVideoPlayer(videoIndex){
  videoIndex=videoIndex||0;
  const v=VEHICLES.find(x=>x.id===state.currentVehicleId);
  /* V10.28.2: 视频列表同样合并媒体登记表(资源库新上传的视频无需回写 payload) */
  const videoPaths=(typeof mediaViewPaths==='function')?mediaViewPaths(v,'video'):((v&&v.videoPaths)||[]);
  if(!v||!videoPaths.length){
    showToast('该车辆暂无视频');
    return;
  }
  if(videoIndex>=videoPaths.length)videoIndex=0;
  _currentVideoIndex=videoIndex;
  const session=++_videoSession; // 开启新播放会话,旧会话的源链自动失效
  document.getElementById('video-player').classList.add('show');
  // V10.14.2: 更新播放器内视频导航信息
  _updateVideoNav(videoPaths.length,videoIndex);
  const video=document.getElementById('video-element');
  // V10.18.0(反馈问题3): 播放器设置封面poster,避免未播放前黑屏/无封面(车型名可辨识)
  // V10.19.0: 封面生成收敛到 videoCoverDataUri(与详情页卡片共用同一真源,防漂移)
  const playLabel=(videoIndex===0?'断电教学视频':`补充视频${videoIndex}`);
  video.poster=videoCoverDataUri(v.display,playLabel);
  const cdnBase=`https://cdn.jsdelivr.net/gh/${GITHUB_REPO}@${GITHUB_BRANCH}`;
  const fileName=videoPaths[videoIndex].split('/').pop();
  // V10.19.0: 该车型对应的官方资产原名(组长上传改名后由 videoBaseNames 留档),
  // 供云端源不可用时的官方片别名回退使用
  const canonicalName=(v.videoBaseNames&&v.videoBaseNames[videoIndex])||'';

  // 清除旧的事件监听器与错误提示
  video.onerror=null;
  video.onloadeddata=null;
  /* V10.35.36: 每次播放重置源链尝试台账, 供失败空态显示诊断信息
   * (真机只报"无法播放"时, 需要区分是取链为空、COS 不可达还是解码失败) */
  video._diagSources=[];
  clearVideoError();

  // V10.4.0 问题2: 播放标记钩子——观看≥3秒或播放结束(ended)时标记"已播放",
  // 缓存管理列表据此显示「已播放」徽标;先移除上一会话的钩子防止监听器累积
  if(video._playedHook){
    video.removeEventListener('timeupdate',video._playedHook);
    video.removeEventListener('ended',video._playedHook);
  }
  video._playedHook=function(){
    if(session!==_videoSession)return; // 会话已失效,终止
    if(video.currentTime>=3||video.ended){
      if(markVideoAsPlayed(fileName)){
        video.removeEventListener('timeupdate',video._playedHook);
        video.removeEventListener('ended',video._playedHook);
      }
    }
  };
  video.addEventListener('timeupdate',video._playedHook,{passive:true});
  video.addEventListener('ended',video._playedHook,{passive:true});

  video.onloadeddata=function(){
    if(session!==_videoSession)return; // 会话已失效,不再处理
    const err=video.parentElement.querySelector('.video-error');
    if(err)err.remove();
  };

  // V10.2 问题1修复: 网络源链抽为独立函数,供磁盘缓存未命中/缓存损坏两条路径复用
  const playFromNetwork=()=>{
    // V10.19.0(反馈问题3·网页端完全不可播): 纯网页环境跳过源①。
    // 根因: 源①是相对路径 vehicle_videos/*.mp4,该目录从未随仓库分发(网页端
    // 与jsDelivr分支树内均不存在),在网页端必然404且要白白等一个播放源,
    // 首帧体验极差。App(Cordova)内该路径可能命中打包资源,故予以保留。
    /* V10.35.36【真机详情页黑屏根治】源①(本地打包路径)默认关闭。
     * 实测发版 APK(v10.35.35): assets/www 下 vehicle_videos/ 与 media-library/ 均为
     * 0 个文件 —— 该源 100% 失败; 而部分 ROM 上 file:// 缺失文件不触发 onerror,
     * 必须白等 tryPlaySource 的 8 秒超时才开始下一个源, 用户看到的就是"点开视频
     * 一直转圈/黑屏"。线上真正可播的只有 COS 与 Release 两个源, 这里直接进候选链。
     * 若将来把视频预打包进 APK, 把 MEDIA_LOCAL_ASSET_ENABLED 置 true 即可恢复源①。 */
    if(typeof MEDIA_LOCAL_ASSET_ENABLED!=='undefined'&&MEDIA_LOCAL_ASSET_ENABLED&&!_isWebStaticEnv()){
      // 源①: 本地APK内路径
      tryPlaySource(video,videoPaths[videoIndex],()=>{
        if(session!==_videoSession)return; // 用户已退出,终止源链
        _playReleaseOrCloud(video,fileName,cdnBase,videoPaths[videoIndex],session,canonicalName);
      },session);
      return;
    }
    _playReleaseOrCloud(video,fileName,cdnBase,videoPaths[videoIndex],session,canonicalName);
  };

  // V10.29.2: 源⓪ — COS 托管视频(资源库直传, 非 Release 资产)优先公有读直链;
  // 失败回原源链 playFromNetwork。COS 直传视频在本地/Release/jsDelivr 均无对应文件。
  const playSourceChain=()=>{
    if(_isCosManagedPath(videoPaths[videoIndex]) && typeof mediaCosPhotoUrl==='function'){
      const cosUrl=mediaCosPhotoUrl(videoPaths[videoIndex]);
      if(cosUrl){
        tryPlaySource(video,cosUrl,()=>{
          if(session!==_videoSession)return;
          playFromNetwork();
        },session);
        return;
      }
    }
    playFromNetwork();
  };

  // 源⓪: V10.2 问题1修复——本地磁盘持久缓存命中,file://直读秒开
  // 根因: 旧版仅内存objectURL缓存,App重启即失效,每次播放重新走网络加载
  const cachedUrl=await cacheFileUrl(CACHE_DIR_VIDEOS,fileName).catch(()=>null);
  if(session!==_videoSession)return; // 查询期间用户已退出
  if(cachedUrl){
    console.log('[视频]命中本地磁盘缓存:',fileName);
    tryPlaySource(video,cachedUrl,()=>{
      // 缓存文件损坏(写入中断等)→ 清理损坏文件并回退完整网络源链
      if(session!==_videoSession)return;
      console.warn('[视频]磁盘缓存损坏,回退网络源链');
      cacheDeleteFiles(CACHE_DIR_VIDEOS,[fileName]).catch(()=>{});
      playSourceChain();
    },session);
    return;
  }
  playSourceChain();
}

/**
 * V10.14.2: 更新视频播放器内的导航信息(当前序号/总数/切换按钮可见性)
 * @param {number} total - 视频总数
 * @param {number} current - 当前视频索引(0-based)
 */
function _updateVideoNav(total,current){
  const navEl=document.getElementById('video-nav-info');
  if(navEl){
    if(total>1){
      navEl.style.display='';
      navEl.textContent=`视频 ${current+1}/${total}`;
    }else{
      navEl.style.display='none';
    }
  }
  const prevBtn=document.getElementById('video-prev-btn');
  const nextBtn=document.getElementById('video-next-btn');
  if(prevBtn)prevBtn.style.display=total>1?'':'none';
  if(nextBtn)nextBtn.style.display=total>1?'':'none';
}

/**
 * V10.14.2: 切换视频(上一个/下一个)
 * 多视频支持——播放器内直接切换,无需关闭重开
 * @param {number} direction - -1=上一个, 1=下一个
 */
function switchVideo(direction){
  const v=VEHICLES.find(x=>x.id===state.currentVehicleId);
  const videoPaths=(typeof mediaViewPaths==='function')?mediaViewPaths(v,'video'):((v&&v.videoPaths)||[]);
  if(!v||videoPaths.length<=1)return;
  let newIdx=_currentVideoIndex+direction;
  if(newIdx<0)newIdx=videoPaths.length-1;
  if(newIdx>=videoPaths.length)newIdx=0;
  // 清理当前视频状态(复用closeVideoPlayer的清理逻辑,但不移除overlay)
  _videoSession++; // 使当前会话的所有异步回调失效
  const video=document.getElementById('video-element');
  if(video._currentTimer){clearTimeout(video._currentTimer);video._currentTimer=null;}
  video.onerror=null;
  video.onloadeddata=null;
  if(video._playedHook){
    video.removeEventListener('timeupdate',video._playedHook);
    video.removeEventListener('ended',video._playedHook);
  }
  try{video.pause();}catch(e){}
  video.removeAttribute('src');
  video.load();
  clearVideoError();
  const loadingEl=document.getElementById('video-loading');
  if(loadingEl)loadingEl.classList.remove('show');
  // 以新索引重新打开(复用openVideoPlayer的五源回退链)
  openVideoPlayer(newIdx);
}

/**
 * V10.19.0: 判定"只能依赖免鉴权静态直链"的运行环境(纯网页/无密钥)
 * App(Cordova)有原生HTTP层可直连飞书API;纯浏览器既无appSecret(CI不注入、
 * 且注入即泄露)又被CORS拦截,任何需要鉴权的源都必然失败 —— 此类环境应
 * 直接走GitHub Release静态直链(免鉴权+支持Range+无CORS),而不是逐个
 * 试错到"视频加载失败"空态。
 * 安全红线: 本函数只做环境判定,不引入也不依赖任何密钥。
 * @returns {boolean} true=纯网页静态环境(不可用飞书媒体源)
 */
function _isWebStaticEnv(){
  try{
    if(typeof window!=='undefined'&&window.cordova&&window.cordova.platformId)return false; // Cordova App
    if(typeof feishuCfgReady==='function'&&typeof getFeishuCfg==='function'){
      if(feishuCfgReady(getFeishuCfg()))return false; // 浏览器但已配置密钥,可直连云
    }
  }catch(e){/* 配置读取异常按静态环境处理,走最稳的静态源 */}
  return true;
}

/**
 * V10.19.0: 源②(Release精确直链)→ 未命中则进入飞书/CDN回退链
 * 从openVideoPlayer拆出,供"磁盘缓存损坏回退"与"网页端跳过源①"两条路径复用。
 * @param {HTMLVideoElement} video - 播放器元素
 * @param {string} fileName - 视频文件名
 * @param {string} cdnBase - jsDelivr CDN基址
 * @param {string} videoPath - 车型数据中的相对视频路径
 * @param {number} [session] - 播放会话号
 * @param {string} [canonicalName] - V10.19.0官方资产原名(上传改名后的留档)
 */
/**
 * V10.27.3: 按候选链逐个尝试, 失败才降级到下一个源
 * 为什么不再"只试 mediaDirectUrl 一个": 主源从 GitHub Release 扩展成
 *   "对象存储 CDN 主 + Release 备"之后, 单串 URL 会让主源故障直接落到飞书云端
 *   (网页端无密钥 → 一路失败到空态)。候选链让"主源坏、备源好"仍能播出。
 * 健康记忆: 每个源失败/成功都记账, 下次播放直接避开刚坏过的源(见 MEDIA_SOURCE_HEALTH)。
 * @param {HTMLVideoElement} video - 播放器元素
 * @param {Array<{sourceId:string,label:string,url:string}>} cands - 候选源链
 * @param {number} idx - 当前尝试下标
 * @param {Function} onAllFailed - 全部失败后的调用者回退逻辑
 * @param {number} [session] - 播放会话号
 * @param {string} fileName - 视频文件名(落盘缓存用)
 */
function _playCandidateChain(video,cands,idx,onAllFailed,session,fileName){
  if(session!==undefined&&session!==_videoSession)return;
  if(!cands||idx>=cands.length){onAllFailed();return;}
  const cand=cands[idx];
  tryPlaySource(video,cand.url,function(){
    if(typeof MEDIA_SOURCE_HEALTH!=='undefined'&&MEDIA_SOURCE_HEALTH.markFailed)MEDIA_SOURCE_HEALTH.markFailed(cand.sourceId);
    _playCandidateChain(video,cands,idx+1,onAllFailed,session,fileName);
  },session,function(){
    /* 成功即恢复主源优先: 故障恢复不必等 30 分钟 TTL */
    if(typeof MEDIA_SOURCE_HEALTH!=='undefined'&&MEDIA_SOURCE_HEALTH.markOk)MEDIA_SOURCE_HEALTH.markOk(cand.sourceId);
    cacheUrlToDisk(cand.url,fileName);
  });
}

/**
 * V10.35.37: 未映射视频的「COS 资源库原名」直链候选。
 * 桶内存在一批以中文原件名保存的历史视频对象(media-library/baseline/<原名>.mp4),
 * 它们既没有 tcgv_<hash> 资产名, 也不在 MEDIA_DIRECT_ASSETS 里。旧链路对这类视频
 * 取链为空, 直接跳飞书云端(真机无密钥必失败) → 详情页永远加载失败。
 * 这里按文件名(优先入参, 其次 videoPath 末段)拼一条公有读直链。
 * 说明: 只用于 COS 未托管(media-library/ 前缀)且无映射的情形; 命中 404 时
 * _playCandidateChain 会快速失败并回到原有回退链, 不影响既有优先级。
 * @param {string} fileName - 视频文件名
 * @param {string} [videoPath] - 车型数据里的视频路径(兜底取末段)
 * @returns {Array<{sourceId:string,label:string,url:string}>}
 */
function _cosLegacyVideoCands(fileName,videoPath){
  if(typeof mediaCosPhotoUrl!=='function')return [];
  const pick=function(v){
    const s=String(v||'').trim();
    if(!s)return '';
    return s.split('/').pop();
  };
  let bare=pick(fileName)||pick(videoPath);
  if(!bare)return [];
  try{ bare=decodeURIComponent(bare); }catch(e){/* 保持原样 */}
  if(!/\.(mp4|mov|m4v|webm)$/i.test(bare))return [];
  /* 已经是哈希资产名 → 有映射, 不该走这里 */
  if(/^tcgv_[0-9a-z]+(_\d+)?\.mp4$/i.test(bare))return [];
  const url=mediaCosPhotoUrl('media-library/baseline/'+bare);
  if(!url)return [];
  return [{sourceId:'cos-legacy',label:'COS资源库',url:url}];
}

function _playReleaseOrCloud(video,fileName,cdnBase,videoPath,session,canonicalName){
  // 源②: 直链候选链(V10.27.3: 对象存储 CDN 主 → GitHub Release 备)
  const cands=(typeof mediaDirectUrls==='function')?mediaDirectUrls(fileName):[];
  if(cands.length){
    // V10.2: 流式播放成功后异步抓取落盘,下次秒开(在 _playCandidateChain 内)
    _playCandidateChain(video,cands,0,function(){
      tryFeishuVideoSource(video,fileName,cdnBase,videoPath,session,canonicalName);
    },session,fileName);
  }else{
    // 未映射的视频(组长新上传)直接走飞书云端
    // V10.35.36: 取链为空本身就是最需要被看见的故障, 记入诊断台账
    try{ if(Array.isArray(video._diagSources))video._diagSources.push('no-direct-chain'); }catch(e){}
    /* V10.35.37【遗留中文对象兜底】桶里存在以中文原件名存在的历史视频对象
     * (media-library/baseline/<原名>.mp4, 公有读)。它们没有哈希资产名、也不在
     * MEDIA_DIRECT_ASSETS 里, 旧链路取链为空后只能去飞书云端(真机无密钥必失败)
     * → 详情页永远"视频加载失败"。这里补一条 COS 原名直链, 命中即播,
     * 未命中(404)会在候选链内快速失败并继续原有回退, 不改变原有优先级。 */
    const _legacyCands=(typeof _cosLegacyVideoCands==='function')?_cosLegacyVideoCands(fileName,videoPath):[];
    if(_legacyCands.length){
      _playCandidateChain(video,_legacyCands,0,function(){
        tryFeishuVideoSource(video,fileName,cdnBase,videoPath,session,canonicalName);
      },session,fileName);
      return;
    }
    tryFeishuVideoSource(video,fileName,cdnBase,videoPath,session,canonicalName);
  }
}

/**
 * 飞书云端视频源 + 官方片别名回退 + CDN回退链(V5.3.5从openVideoPlayer拆出)
 * 为什么拆分: 五源链嵌套过深违反单一职责,拆出后openVideoPlayer保持可读。
 * @param {HTMLVideoElement} video - 播放器元素
 * @param {string} fileName - 视频文件名
 * @param {string} cdnBase - jsDelivr CDN基址
 * @param {string} videoPath - 车型数据中的相对视频路径
 * @param {number} [session] - V5.9.0播放会话号(缺省视为当前会话,兼容旧调用点)
 * @param {string} [canonicalName] - V10.19.0: 官方资产原名(组长上传改名后的留档)
 */
function tryFeishuVideoSource(video,fileName,cdnBase,videoPath,session,canonicalName){
  if(session!==undefined&&session!==_videoSession)return; // 会话已失效(用户已退出),终止
  // 源③: 飞书云端(组长上传的真实视频)
  playFromFeishuCloud(video,fileName,session).then(ok=>{
    if(session!==undefined&&session!==_videoSession)return; // 下载期间用户已退出,丢弃结果
    if(ok)return;
    /* 源④: V10.19.0 官方Release资产别名回退(反馈问题3根治)
     * 根因: 组长上传/同步回写会把 videoPaths 改名为 "<车型display>_v<N>.mp4",
     *   与 MEDIA_DIRECT_ASSETS 的下划线扁平化键 100% 失配 → 源②被跳过 →
     *   网页端(无密钥)只能一路失败到"视频加载失败"空态。
     * 位置: 刻意放在飞书之后 —— 精确改名的新上传视频仍优先由飞书云端播出
     *   (组长新片不被旧官方片覆盖);仅当云端不可用(网页端/云目录丢失/弱网)
     *   才回退官方片,保证"至少有得看"。 */
    const aliasCands=(typeof mediaDirectUrlsAlias==='function')?mediaDirectUrlsAlias(fileName,canonicalName):[];
    if(aliasCands.length){
      _playCandidateChain(video,aliasCands,0,function(){
        if(session!==undefined&&session!==_videoSession)return;
        _tryCdnSource(video,fileName,cdnBase,videoPath,session);
      },session,fileName);
      return;
    }
    _tryCdnSource(video,fileName,cdnBase,videoPath,session);
  });
}

/**
 * 源⑤: GitHub jsDelivr CDN(仅当视频文件确实在仓库分支树内时可用)
 * 注: Release资产不在main分支文件树中,故该源对官方片必然404,仅作兼容保留。
 * @param {HTMLVideoElement} video - 播放器元素
 * @param {string} fileName - 视频文件名
 * @param {string} cdnBase - jsDelivr CDN基址
 * @param {string} videoPath - 车型数据中的相对视频路径
 * @param {number} [session] - 播放会话号
 */
function _tryCdnSource(video,fileName,cdnBase,videoPath,session){
  // V10.2: CDN流式播放成功后异步抓取落盘,下次秒开
  const cdnUrl=cdnBase+'/'+videoPath;
  tryPlaySource(video,cdnUrl,()=>{
    if(session!==undefined&&session!==_videoSession)return;
    // 源⑥: 全部失败 → 诚实提示 + 组长上传入口
    showVideoMissing(fileName,video);
  },session,()=>{cacheUrlToDisk(cdnUrl,fileName);});
}

/**
 * 尝试播放单个源,失败时回调fallback继续下一源
 * @param {HTMLVideoElement} video - 播放器元素
 * @param {string} src - 视频源地址
 * @param {Function} fallback - 该源失败后的回退函数
 * @param {number} [session] - V5.9.0播放会话号:关闭播放器后所有续体自动失效
 * @param {Function} [onReady] - V10.2可选:该源播放成功后的回调(用于流式源异步落盘预缓存)
 */
function tryPlaySource(video,src,fallback,session,onReady){
  // V5.9.0: 会话已失效(播放器已关闭)则本源与后续回退链全部终止
  if(session!==undefined&&session!==_videoSession)return;
  // V5.8.2: 显示加载状态指示器(方案3步骤三)
  const loadingEl=document.getElementById('video-loading');
  if(loadingEl)loadingEl.classList.add('show');
  let settled=false;
  const onErr=()=>{
    if(settled)return;settled=true;
    if(loadingEl)loadingEl.classList.remove('show');
    // V10.35.36: 记录本源失败现场(错误码 + 域名), 失败空态据此给出可回报的诊断
    try{
      if(Array.isArray(video._diagSources)&&video._diagSources.length<12){
        let host='';try{host=String(src).split('/')[2]||'';}catch(e){host='';}
        video._diagSources.push((video.error&&video.error.code||0)+'@'+host);
      }
    }catch(e){/* 诊断信息记录失败不影响回退 */}
    // V5.9.0: 会话已失效(用户已退出),不再继续回退链
    if(session!==undefined&&session!==_videoSession)return;
    console.warn('[视频]源加载失败,切换下一源:',src);
    fallback();
  };
  video.onerror=onErr;
  // 8秒超时保护: 部分ROM上onerror不触发,只有加载停滞
  const timer=setTimeout(onErr,8000);
  // V5.8.1: 将timer存到video元素上,closeVideoPlayer可统一清理
  video._currentTimer=timer;
  video.onloadeddata=()=>{
    clearTimeout(timer);settled=true;
    video._currentTimer=null;
    if(loadingEl)loadingEl.classList.remove('show');
    // V5.9.0: 会话已失效时连错误占位清理都不必做(容器已隐藏且会被close清理)
    if(session!==undefined&&session!==_videoSession)return;
    const err=video.parentElement.querySelector('.video-error');
    if(err)err.remove();
    // V10.2: 播放成功回调(会话守卫内),流式源在此触发异步落盘
    if(typeof onReady==='function'){try{onReady();}catch(e){console.warn('[视频]onReady回调异常:',e);}}
  };
  video.src=src;
  video.load();
  video.play().catch(()=>{/* 自动播放被阻止,用户手动点击播放 */});
}

/**
 * 从飞书云端"APP数据备份/vehicle_videos"下载视频并播放 - V5.3新增/V5.3.1分片重组
 * 组长上传的真实断电操作视频通过此通道分发到所有设备。
 * 云端两种形态(受飞书租户20MB单文件上限约束,大文件由同步工具按19MB切片):
 *   ① 完整文件 X.mp4 (≤19MB直传)
 *   ② 分片序列 X.mp4.part001 / .part002 / ... (按序下载重组后播放)
 * @param {HTMLVideoElement} video - 播放器元素
 * @param {string} fileName - 视频文件名
 * @returns {Promise<boolean>} 是否成功开始播放
 */
let _feishuVideoCache={name:null,url:null};

/* ===================== 照片飞书回退链(V5.3) =====================
 * 与视频回退链对称(问题4:查看照片时从飞书拉取):
 * 本地APK内图片缺失/加载失败时,自动按文件名从飞书云端
 * "APP数据备份/vehicle_images"拉取,命中后缓存objectURL复用。
 * 图片单文件小(≤500KB),无20MB分片问题;缓存上限40张防内存膨胀。
 */
let _feishuImgCache={}; // fileName -> objectURL

/* V10.20.1: 已删除 _imgPlaceholder()(通用"照片暂缺"灰图)。
 * 删除理由: 灰图无法区分"文件真的没了"和"网络慢/正在加载", 而这批照片
 * (22 个车型 / 65 张)实测是云端与本地都没有 —— 用灰图等于骗用户。
 * 现统一走 showPhotoMissing()(详情格)与 showThumbMissing()(列表缩略图)。
 * 若将来有人想加回灰图, 请先改测试 tests/test_v1037_honest_empty_state.js。 */

/**
 * 从 COS 公有读桶拉取单张照片(V10.28.1)
 * 为什么在飞书之前: 飞书云端要换 token + 全量下载, 国内节点 COS 直链能直接出图;
 *   但 COS 只上传了部分照片, 未命中必须**安静地**返回 false 交给飞书, 不能提示用户。
 * @param {HTMLImageElement} img - 目标图片元素
 * @param {string} relPath - 三段式相对路径(vehicle_images/<车型目录>/<文件名>)
 * @returns {Promise<boolean>} 是否命中(不存在/403/网络错误均视为未命中)
 */
function imgFromCosCloud(img,relPath){
  return new Promise(function(resolve){
    let url='';
    try{ url=(typeof mediaCosPhotoUrl==='function')?mediaCosPhotoUrl(relPath):''; }catch(e){ url=''; }
    /* 绝对 URL 说明这张图本来就是远端直链且刚失败, 重试同一条没有意义 */
    if(!url||mediaIsAbsoluteUrl(relPath)){ resolve(false); return; }
    const prevOnload=img.onload;
    img.onerror=function(){ img.onerror=null; resolve(false); };
    img.onload=function(ev){
      img.onerror=null;
      if(typeof prevOnload==='function')prevOnload.call(img,ev);
      resolve(true);
    };
    img.src=url;
  });
}

/**
 * 从飞书云端拉取单张照片并注入img元素
 * @param {HTMLImageElement} img - 目标图片元素
 * @param {string} fileName - 照片文件名(如 image1.jpeg)
 * @returns {Promise<boolean>} 是否命中云端
 */
async function imgFromFeishuCloud(img,fileName){
  try{
    // V10.16: 下载/LRU缓存链路抽至_fetchFeishuImageBlobUrl(与智能高清升级共用)
    const url=await _fetchFeishuImageBlobUrl(fileName);
    if(!url)return false;
    img.onerror=null;
    img.src=url;
    console.log('[照片]飞书云端源命中:',fileName);
    return true;
  }catch(e){
    console.warn('[照片]飞书云端源不可用:',e.message||e);
    feishuFailToast('图片'+(e.message||'加载失败')); // V5.3.4: 用户可见提示(诊断根因5)
    return false;
  }
}

/** 列表缩略图加载失败: 先试候选路径(车型目录 → _共享 → 顶层), 再试 COS/飞书云端,
 * 都未命中才显示"缺失"(诚实空态, 不再塞灰图)。 */
function thumbImgError(img){
  img.onerror=null;
  const orig=img.getAttribute('data-src')||img.getAttribute('src')||'';
  const fn=orig.split('/').pop();
  /* 沙箱/单测会把本函数单独抽出来跑, 那时 mediaCandidateSrcs 可能不在作用域内 ——
   * 用 typeof 守卫退化为"无候选", 保持可测性与向后兼容。 */
  const cands=(typeof mediaCandidateSrcs==='function'?mediaCandidateSrcs(orig):[])
    .filter(u=>u!==img.getAttribute('src'));
  let i=0;
  function next(){
    if(i>=cands.length){
      (typeof imgFromCosCloud==='function'?imgFromCosCloud(img,orig):Promise.resolve(false)).then(ok=>{
        if(ok)return;
        imgFromFeishuCloud(img,fn).then(ok2=>{ if(!ok2)showThumbMissing(img); });
      });
      return;
    }
    img.onerror=function(){ next(); };
    img.onload=function(){ img.onerror=null; };
    img.src=cands[i++];
  }
  next();
}

async function playFromFeishuCloud(video,fileName,session){
  const cfg=getFeishuCfg();
  if(!feishuCfgReady(cfg))return false; // V5.3.4: Secret缺失跳过(诊断根因1)
  try{
    // 命中缓存直接复用(同一视频反复打开不再重复拉取分片)
    if(_feishuVideoCache.name===fileName&&_feishuVideoCache.url){
      tryPlaySource(video,_feishuVideoCache.url,()=>false,session);
      return true;
    }
    const token=await getFeishuToken(cfg);
    const dataFolder=await getDataFolderToken(token);
    if(!dataFolder)return false;
    /* V10.25.1: 目录列表缓存强制失效——feishuListFiles 内置 30s 缓存(_feishuListCache)。
     * 组长刚上传完视频会立即 openVideoPlayer(读取路径),若沿用上传前的陈旧(空)列表,
     * "先顶层后逐子目录下钻"会失配→刚上传成功却提示"视频待补充"(30s 后自愈)。
     * 只失效本次涉及的目录键,保留其它缓存;沙箱/旧环境无该缓存对象时静默跳过。 */
    const _bustList=tk=>{try{if(typeof _feishuListCache!=='undefined'&&_feishuListCache)delete _feishuListCache['fl:'+tk];}catch(e){}};
    // 在数据文件夹下查找vehicle_videos子目录(懒创建仅查询)
    _bustList(dataFolder);
    const dataFiles=await feishuListFiles(token,dataFolder);
    if(!dataFiles)return false;
    const videoFolder=dataFiles.find(f=>f.type==='folder'&&f.name==='vehicle_videos');
    let cloudFiles=[];
    if(videoFolder){
      // V10.25: 视频按车型名分子目录存放——先收顶层文件(历史扁平布局兼容),
      //         再逐子目录下钻并合并,使完整文件命中与 .part 分片收集在
      //         两段(vehicle_videos/X.mp4)与三段(vehicle_videos/<车型名>/X.mp4)布局下均可用。
      _bustList(videoFolder.token);
      const topEntries=(await feishuListFiles(token,videoFolder.token))||[];
      cloudFiles=topEntries.filter(f=>f.type==='file');
      for(const sub of topEntries.filter(f=>f.type==='folder')){
        _bustList(sub.token);
        const subFiles=await feishuListFiles(token,sub.token);
        cloudFiles=cloudFiles.concat((subFiles||[]).filter(f=>f.type==='file'));
      }
    }
    let target=cloudFiles.find(f=>f.name===fileName);
    // 分片形态: X.mp4.part001..NNN,按数字序重组
    const partPrefix=fileName+'.part';
    const parts=cloudFiles.filter(f=>f.name.startsWith(partPrefix))
      .sort((a,b)=>parseInt(a.name.slice(partPrefix.length),10)-parseInt(b.name.slice(partPrefix.length),10));
    let rootHit=false;
    // V5.3.4修复(诊断根因2): 子目录未命中时回退项目根文件夹搜完整mp4
    // 根因: 云盘曾把17个完整MP4直接上传到项目根目录(而非vehicle_videos子目录),
    //       文件名与车型videoPaths完全匹配,但旧版只搜子目录,永远找不到,
    //       用户反复看到"视频待补充"而云端明明有视频。
    if(!target&&parts.length===0){
      _bustList(cfg.folder);
      const rootFiles=await feishuListFiles(token,cfg.folder);
      const rootTarget=rootFiles&&rootFiles.find(f=>f.type==='file'&&f.name===fileName);
      if(rootTarget){target=rootTarget;rootHit=true;}
    }
    const downloadBlob=async(fileToken)=>{
      // V10.19.5: 统一门控下载(150ms最小间隔+并发上限3+限流退避), 取代裸sendRequest/fetch;
      //           视频分片逐片下载时尤其需要门控——无节制并发是撞99991400的高发路径
      return await feishuDownloadFile(`https://open.feishu.cn/open-apis/drive/v1/files/${fileToken}/download`,token,'video/mp4',120);
    };
    let blob;
    if(target){
      // ① 完整文件直下(子目录命中或根目录回退命中)
      blob=await downloadBlob(target.token);
    }else if(parts.length>0){
      // ② 分片序列: 逐片下载重组(全程提示进度,避免用户以为卡死)
      console.log(`[视频]云端命中分片序列:${fileName} × ${parts.length}片`);
      const chunks=[];
      for(let i=0;i<parts.length;i++){
        // V5.9.0: 下载期间用户已退出则中止后续分片拉取(会话守卫)
        if(session!==undefined&&session!==_videoSession){
          console.log('[视频]用户已退出,中止分片下载');
          return false;
        }
        showToast(`正在从飞书拉取视频分片 ${i+1}/${parts.length}...`);
        chunks.push(await downloadBlob(parts[i].token));
      }
      blob=new Blob(chunks,{type:'video/mp4'});
    }else{
      return false; // 云端无此视频
    }
    if(!blob||blob.size<1024)throw new Error('云端视频内容异常');
    // V5.9.0: 下载完成但用户已退出——直接丢弃结果,不复活播放器(旧版此处
    // 会继续tryPlaySource设置src并play(),导致关闭后残留音频/加载态复活)
    if(session!==undefined&&session!==_videoSession){
      console.log('[视频]下载完成但播放会话已结束,丢弃');
      return false;
    }
    const url=URL.createObjectURL(blob);
    if(_feishuVideoCache.url)URL.revokeObjectURL(_feishuVideoCache.url); // 只保留最近1个,防内存膨胀
    _feishuVideoCache={name:fileName,url};
    // V10.2 问题1修复: 飞书下载的完整blob(含分片重组)落盘持久缓存,下次file://秒开
    // fire-and-forget: 落盘失败不影响本次播放
    cacheSaveBlob(CACHE_DIR_VIDEOS,fileName,blob).catch(()=>{});
    tryPlaySource(video,url,()=>false,session);
    console.log('[视频]飞书云端源命中:',fileName,target?(rootHit?'(根目录回退完整文件)':'(完整文件)'):`(分片重组${parts.length}片,${(blob.size/1048576).toFixed(1)}MB)`);
    if(rootHit)addSyncLog(`视频命中根目录回退源 · ${fileName}`,'blue'); // V5.3.4: 回退命中留痕,便于云盘整理后观察
    return true;
  }catch(e){
    console.warn('[视频]飞书云端源不可用:',e.message||e);
    feishuFailToast('视频'+(e.message||'加载失败')); // V5.3.4: 用户可见提示(诊断根因5)
    return false;
  }
}

/**
 * 显示"视频待上传"诚实占位 - 全部源失败时
 * 组长/管理员额外显示上传按钮,上传后全组设备立即可播
 * @param {string} fileName - 期望的视频文件名
 * @param {HTMLVideoElement} video - 播放器元素
 */
function showVideoMissing(fileName,video){
  clearVideoError();
  const container=video.parentElement;
  const isAdmin=state.currentUser&&state.currentUser.role==='admin'&&state.currentUser.status==='active';
  const div=document.createElement('div');
  div.className='video-error';
  div.style.cssText='position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);color:#fff;text-align:center;font-size:14px;max-width:90%;z-index:5;';
  // V10.17.0: 区分“待补充”与“源失效”两种空态(反馈问题3),组长额外看到
  // 重新上传入口: 云端目录丢失后旧文案“教学视频待补充”会误导组长以为从未传过
  /* V10.35.36: 增加一行极小的诊断信息(版本 + 每个失败源的错误码@域名)。
   * 现场只会说"视频播不了", 没有这一行就无法区分取链为空 / 网络不可达 / 解码失败。 */
  const diag=(video&&Array.isArray(video._diagSources))?video._diagSources:[];
  const ver=(typeof APP_VERSION!=='undefined')?APP_VERSION:'';
  const diagLine=diag.length
    ? '<div style="font-size:10px;color:#666;margin-top:8px;line-height:1.4;word-break:break-all;">诊断 v'+ver+': '+diag.join(' / ')+'</div>'
    : '';
  div.innerHTML='<div style="font-size:40px;margin-bottom:10px;">📹</div>教学视频加载失败'+
    '<div style="font-size:12px;color:#999;margin-top:6px;">该视频云端源暂不可用，现场请按图文步骤操作</div>'+
    diagLine+
    (isAdmin?`<button onclick="pickVideoFile()" style="margin-top:12px;padding:8px 20px;background:#2563eb;color:#fff;border:none;border-radius:8px;font-size:13px;">重新上传本车视频</button>`:'');
  container.appendChild(div);
}

/** 清除视频错误占位层 */
function clearVideoError(){
  const video=document.getElementById('video-element');
  const container=video?video.parentElement:null;
  const err=container?container.querySelector('.video-error'):null;
  if(err)err.remove();
}

/**
 * 组长选择本地视频文件并上传到飞书 - V5.3新增
 * 上传到"APP数据备份/vehicle_videos/<fileName>",其他设备播放时自动命中云端源
 * V10.10.0: 解除20MB硬拒绝——>16MB自动走飞书官方分片上传(上限500MB),
 *   随机文件名先经_sanitizeFeishuFileName清洗,防1061109合规拒绝
 */
function pickVideoFile(){
  const v=VEHICLES.find(x=>x.id===state.currentVehicleId);
  if(!v||!v.videoPaths||!v.videoPaths.length)return;
  // V10.18.0(反馈问题4): 上传文件名按车型名称命名,与照片/视频自动分离上传
  // 规则一致(<display>_v{序号}.mp4),便于人工在飞书云端辨识与管理。
  // V10.19.0: 索引越界保护——从未打开播放器(或切换过车型)时 _currentVideoIndex
  // 可能指向不存在的位置,导致文件名序号与回写位置错配。
  const idx=(_currentVideoIndex>=0&&_currentVideoIndex<v.videoPaths.length)?_currentVideoIndex:0;
  const baseName=_sanitizeFeishuFileName(v.display||('vehicle_'+v.id));
  const fileName=`${baseName}_v${idx+1}.mp4`;
  const input=document.createElement('input');
  input.type='file';
  input.accept='video/mp4,video/quicktime,video/webm';
  input.onchange=async()=>{
    const file=input.files&&input.files[0];
    if(!file)return;
    if(file.size>FEISHU_MULTIPART_MAX){
      showToast('视频超过500MB上限,请压缩后重传');
      return;
    }
    /* V10.31.1: 车型详情页的视频上传是"飞书云盘直传"路径，而飞书当前单文件上限只有
     * 20MB（分片不放行更大，实测 21MB 起即 1061043）。这里提前拦住并引导到
     * 资源库（COS 优先），避免用户传完几 MB 才失败、误以为软件崩溃。 */
    if(typeof feishuTooLarge==='function'&&feishuTooLarge(file.size)){
      const useCos=(typeof UploadCenter!=='undefined'&&UploadCenter.cosReady&&UploadCenter.cosReady());
      showToast(useCos?'飞书通道不支持该视频大小，请从「资源库」上传（自动走 COS）':feishuTooLargeText(file.size));
      return;
    }
    showToast(file.size>FEISHU_MULTIPART_THRESHOLD?'大视频将分片上传中...':'视频上传中...');
    try{
      const cfg=getFeishuCfg();
      if(!feishuCfgReady(cfg))throw new Error('飞书配置不完整: 请在设置中填写 App Secret'); // V5.3.4(诊断根因1)
      const token=await getFeishuToken(cfg);
      const dataFolder=await getDataFolderToken(token);
      if(!dataFolder)throw new Error('数据文件夹不可用');
      /* V10.25.1: 目录列表缓存强制失效——feishuListFiles 内置 30s 缓存(_feishuListCache)。
       * 本函数是"先查后建"的写入路径:若沿用创建前的陈旧(空)列表,子目录探测会失配→
       * 重复 create_folder(飞书可能报 1061044/参数错)→subToken 落空→降级为顶层扁平上传,
       * 与三段式布局不一致(幂等键与云端定位双双失配)。创建成功后同步失效父目录缓存,
       * 使紧随其后的上传与播放(openVideoPlayer)读到最新列表。
       * 只失效本次涉及的目录键,保留其它缓存不影响 QPS 治理收益;沙箱/旧环境静默跳过。 */
      const _bustList=tk=>{try{if(typeof _feishuListCache!=='undefined'&&_feishuListCache)delete _feishuListCache['fl:'+tk];}catch(e){}};
      // 确保vehicle_videos子目录存在(先查后建)
      let vfToken=null;
      _bustList(dataFolder);
      const exist=(await feishuListFiles(token,dataFolder)||[]).find(f=>f.type==='folder'&&f.name==='vehicle_videos');
      if(exist)vfToken=exist.token;
      if(!vfToken){
        const cr=await httpFetch('https://open.feishu.cn/open-apis/drive/v1/files/create_folder',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({name:'vehicle_videos',folder_token:dataFolder})});
        vfToken=(cr.data||{}).token;
        _bustList(dataFolder); // 新建后失效父目录陈旧列表
      }
      if(!vfToken)throw new Error('创建视频文件夹失败');
      // V10.25: 媒体按车型名分子目录存放——在vehicle_videos下确保本车型子目录存在(先查后建)。
      //         子目录名由单一真源TCG_MEDIA_PATHS.folderNameForVehicle派生,与照片上传、
      //         云端定位共用同一命名;沙箱内该真源不可见时自动降级为顶层(vfToken)上传。
      let uploadFolderToken=vfToken;
      const MP=(typeof TCG_MEDIA_PATHS!=='undefined'&&TCG_MEDIA_PATHS)?TCG_MEDIA_PATHS:null;
      if(MP){
        const subFolderName=MP.folderNameForVehicle(v);
        if(subFolderName&&subFolderName!=='vehicle_videos'){
          _bustList(vfToken);
          const vfFiles=await feishuListFiles(token,vfToken);
          const subExist=(vfFiles||[]).find(f=>f.type==='folder'&&f.name===subFolderName);
          if(subExist)uploadFolderToken=subExist.token;
          else{
            const cr2=await httpFetch('https://open.feishu.cn/open-apis/drive/v1/files/create_folder',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({name:subFolderName,folder_token:vfToken})});
            const subToken=(cr2.data||{}).token;
            if(subToken)uploadFolderToken=subToken;
            _bustList(vfToken); // 新建后失效父目录陈旧列表,防重复建目录
          }
        }
      }
      // V10.10.0: 智能路由——>16MB自动分片上传,附分片进度提示
      const res=await httpUploadFileSmart({token,fileName,folderToken:uploadFolderToken,blob:file,
        onProgress:(done,total)=>{if(total>1)showToast(`视频分片上传 ${done}/${total}...`);}});
      if(res.code!==0)throw new Error(res.msg||'飞书拒绝上传');
      showToast('视频上传成功,全组设备已可播放');
      addSyncLog(`视频上传成功 · ${fileName} · ${(file.size/1048576).toFixed(1)}MB`,'green');
      clearVideoError();
      // V10.19.0: 改名会破坏官方Release资产表的精确命中(键为下划线扁平化名),
      // 故在此留档原名到 videoBaseNames[index],供云端源不可用时回退官方片
      // (纯新增字段,旧版本客户端忽略,不影响既有数据兼容)。
      const prevName=(v.videoPaths[idx]||'').split('/').pop();
      if(prevName&&prevName!==fileName){
        if(!v.videoBaseNames)v.videoBaseNames={};
        v.videoBaseNames[idx]=prevName;
      }
      // V10.18.0(反馈问题4): 回写按车型命名的云端路径并持久化,确保本机与组员端一致
      v.videoPaths[idx]='vehicle_videos/'+fileName;
      // V10.25: 三段式覆盖写回(vehicle_videos/<车型名>/<fileName>),与云端子目录布局一致;
      //         沙箱内TCG_MEDIA_PATHS不可见时保持上面的两段式,向后兼容旧数据与旧客户端。
      if(MP){
        const relFolder=MP.folderNameForVehicle(v);
        if(relFolder)v.videoPaths[idx]=MP.videoRelPath(relFolder,fileName);
      }
      if(typeof persistVehicles==='function')persistVehicles();
      if(typeof renderVehicleDetail==='function')renderVehicleDetail(v.id);
      openVideoPlayer(idx);
    }catch(err){
      console.error('Video upload failed:',err);
      showToast('视频上传失败: '+(err.message||err));
      addSyncLog('视频上传失败: '+(err.message||err),'red');
    }
  };
  input.click();
}

function closeVideoPlayer(){
  // V5.9.0加固: ①先递增会话号使所有在途异步源链(定时器/错误回调/飞书下载
  // 完成回调)全部失效;②先移除'show'类再清理video——即使某ROM的WebView在
  // pause/load阶段抛异常,播放器也已确定关闭,返回键不会被卡死在"关闭播放器"
  // 这一层(旧版'show'移除放在函数末尾,中途异常会导致播放器关不掉+无法返回)
  _videoSession++;
  document.getElementById('video-player').classList.remove('show');
  try{
    // V10.4.0 问题5.1: 关闭播放器前先退出全屏态。
    // 根因: video进入全屏后WebView接管整个窗口,若只移除overlay不退出全屏,
    // 全屏黑屏残留且手势返回被WebView全屏层吞掉——表现为"退出全屏后无法手势返回"。
    // 退出全屏必须发生在移除src之前(部分ROM在无媒体源时exitFullscreen抛异常)。
    const fsEl=document.fullscreenElement||document.webkitFullscreenElement;
    if(fsEl){
      if(document.exitFullscreen){const p=document.exitFullscreen();if(p&&p.catch)p.catch(()=>{});}
      else if(document.webkitExitFullscreen)document.webkitExitFullscreen();
    }
    const video=document.getElementById('video-element');
    // V5.8.1: 清理tryPlaySource的8秒超时定时器,防止关闭后异步回调重新设置src并播放
    if(video._currentTimer){clearTimeout(video._currentTimer);video._currentTimer=null;}
    // V5.8.1: 清除事件回调,防止onerror/onloadeddata在src清空后仍被触发
    video.onerror=null;
    video.onloadeddata=null;
    // V10.4.0 问题2: 同步摘除播放标记钩子,防止关闭后timeupdate仍触发标记
    if(video._playedHook){
      video.removeEventListener('timeupdate',video._playedHook);
      video.removeEventListener('ended',video._playedHook);
    }
    video.pause();
    video.removeAttribute('src');
    video.load(); // 触发unload,确保释放媒体资源(部分浏览器仅src=''不释放)
  }catch(e){
    // 个别ROM的WebView在媒体态切换时可能抛异常:播放器已隐藏,此处仅记录
    console.warn('[视频]关闭时媒体清理异常(已忽略):',e&&e.message);
  }
  // V5.8.2: 隐藏加载状态指示器(方案3步骤三)
  const loadingEl=document.getElementById('video-loading');
  if(loadingEl)loadingEl.classList.remove('show');
  // 清除视频错误提示
  const container=document.getElementById('video-element');
  const c2=container?container.parentElement:null;
  const err=c2?c2.querySelector('.video-error'):null;
  if(err)err.remove();
  const errMsg=c2?c2.querySelector('.video-error-msg'):null;
  if(errMsg)errMsg.classList.remove('show');
}

function setVideoSpeed(speed){
  document.getElementById('video-element').playbackRate=parseFloat(speed);
}

/**
 * V10.4.0 问题5.1: 全屏切换修复
 * 旧版toggleFullscreen只进不出——进入全屏后按钮再点无反应,用户只能靠系统返回键
 * 退出全屏;而旧版backbutton又因cordova.js缺失从未注册,形成"全屏后无法返回"死局。
 * 现改为标准切换语义: 全屏中→退出全屏;非全屏→进入全屏。
 * 兼容: 标准Fullscreen API + webkit前缀(老WebView) + video原生的webkitEnterFullscreen。
 */
function toggleFullscreen(){
  const video=document.getElementById('video-element');
  const fsEl=document.fullscreenElement||document.webkitFullscreenElement;
  if(fsEl){
    // 退出全屏
    if(document.exitFullscreen){const p=document.exitFullscreen();if(p&&p.catch)p.catch(()=>{});}
    else if(document.webkitExitFullscreen)document.webkitExitFullscreen();
    return;
  }
  // 进入全屏
  if(video.requestFullscreen){const p=video.requestFullscreen();if(p&&p.catch)p.catch(()=>{});}
  else if(video.webkitEnterFullscreen)video.webkitEnterFullscreen();
}

// ===================== OUTDOOR MODE =====================
function toggleOutdoorMode(){
  state.outdoorMode=!state.outdoorMode;
  document.getElementById('app-root').classList.toggle('outdoor',state.outdoorMode);
  document.getElementById('toggle-outdoor').classList.toggle('on',state.outdoorMode);
  showToast(state.outdoorMode?'高对比度户外模式已开启':'户外模式已关闭');
}

// ===================== MODALS =====================
/* V10.33.0 需求4: 弹窗再也不允许「关不掉」。
 * 旧实现只加/移除 .show, 是否有关闭按钮完全看模板; 漏写关闭按钮的弹窗
 * (反馈结果、同步详情、AI 方案等) 用户只能杀进程。
 * 现统一: ① 点遮罩空白处关闭; ② ESC 关闭; ③ 若模板内没有关闭入口,
 * 自动在右上角补一个 × 。带 data-lock="1" 的弹窗(强制确认类)保持不可点遮罩关闭。 */
function _ensureModalDismissible(overlay,id){
  if(!overlay||overlay.__tcgDismissible) return;
  /* 兜底元素缺失 querySelector/addEventListener 时直接放弃增强, 不影响原弹窗 */
  if(typeof overlay.addEventListener!=='function'||typeof overlay.querySelector!=='function') return;
  overlay.__tcgDismissible=true;
  var locked=overlay.getAttribute('data-lock')==='1';
  if(!overlay.querySelector('.tcg-modal-x')){
    var x=document.createElement('button');
    x.type='button';
    x.className='tcg-modal-x';
    x.setAttribute('aria-label','关闭');
    x.innerHTML='&times;';
    x.onclick=function(ev){ if(ev&&ev.stopPropagation) ev.stopPropagation(); closeModal(id); };
    overlay.appendChild(x);
  }
  if(locked) return;
  overlay.addEventListener('click',function(ev){
    if(ev&&ev.target===overlay){ closeModal(id); }
  });
  if(!overlay.__tcgEscBound){
    overlay.__tcgEscBound=true;
    if(typeof document!=='undefined'){
      document.addEventListener('keydown',function(ev){
        if(ev&&(ev.key==='Escape'||ev.keyCode===27)&&overlay.classList.contains('show')){
          if(overlay.getAttribute('data-lock')==='1') return;
          closeModal(id);
        }
      });
    }
  }
}
function openModal(id){
  var el=document.getElementById(id);
  if(!el) return;
  _ensureModalDismissible(el,id);
  el.classList.add('show');
  /* V10.33.0 需求4: 老 WebView / 测试桩可能没有 setAttribute, 不能因此抛错挡住打开 */
  try{ if(el.setAttribute) el.setAttribute('aria-hidden','false'); }catch(e){}
}
function closeModal(id){
  var el=document.getElementById(id);
  if(!el) return;
  el.classList.remove('show');
  try{ if(el.setAttribute) el.setAttribute('aria-hidden','true'); }catch(e){}
}
/* 关闭当前所有弹窗(兜底出口, 供「关闭全部弹窗」按钮/异常恢复使用) */
function closeAllModals(){
  try{
    Array.prototype.forEach.call(document.querySelectorAll('.modal-overlay.show'),function(el){
      el.classList.remove('show');
      try{ if(el.setAttribute) el.setAttribute('aria-hidden','true'); }catch(e){}
    });
  }catch(e){}
  try{ if(window.TCGProgress&&TCGProgress.isOpen&&TCGProgress.isOpen()) TCGProgress.minimize(); }catch(e){}
}

function openSideMenu(){
  if(state.currentUser){
    document.getElementById('side-avatar').textContent=state.currentUser.name.charAt(0);
    document.getElementById('side-phone').textContent=state.currentUser.phone;
    document.getElementById('side-role').textContent=state.currentUser.role==='admin'?'组长':'组员';
  }
  /* V10.7.0 问题3: 组员端隐藏组员管理入口——车型页右上角菜单打开侧边栏时
   * 按角色裁剪菜单项。canEdit()=isLeader()=仅组长可见,组员只能看到
   * 数据中心/数据同步/个人中心/退出登录四项,组员管理入口完全不可见。
   * 「我的」页的menu-members入口在_activateScreen('screen-my')已有同款控制,
   * 此处补齐侧边菜单这条路径,两个入口的权限裁剪策略完全一致。 */
  const smm=document.getElementById('side-menu-members');
  if(smm)smm.style.display=canEdit()?'flex':'none';
  openModal('modal-side-menu');
}

function showConfirm(title,msg,callback){
  document.getElementById('confirm-title').textContent=title;
  document.getElementById('confirm-msg').textContent=msg;
  confirmCallback=callback;
  openModal('modal-confirm');
}

function confirmAction(){
  closeModal('modal-confirm');
  if(confirmCallback){confirmCallback();confirmCallback=null;}
  confirmCancelCallback=null;
}

function confirmCancelAction(){
  closeModal('modal-confirm');
  if(confirmCancelCallback){confirmCancelCallback();confirmCancelCallback=null;}
  confirmCallback=null;
}

// ===================== MEMBERS =====================
// V10.16.7 反馈修复: 组长端进入组员管理页时拉取云端全量用户表——
// 根因: pullApprovedStatusFromFeishu(fullMerge)仅在登录/改密/重置密码时触发,
// 组长换设备/重装后若登录时那次拉取失败(弱网/超时),本地USERS永远缺失
// 往期审批通过的组员(60秒轮询只拉pending申请不拉approved用户表),
// 表现为"往期申请注册成功的组员账号,组长端无法查看管理"。
// 此处组长视角下异步全量拉取(60秒防抖),拉回后重渲染列表。
let _memberCloudPullTs=0;
function pullApprovedForMembersView(){
  if(!(state.currentUser&&state.currentUser.role==='admin'))return;
  if(window.__TCG_WEB_MIRROR__)return; // 网页镜像端由09-web-sync.js的renderMemberList覆盖处理
  const now=Date.now();
  if(now-_memberCloudPullTs<60000)return; // 防抖: 60秒内不重复拉
  _memberCloudPullTs=now;
  if(typeof pullApprovedStatusFromFeishu!=='function')return;
  pullApprovedStatusFromFeishu(null,true).then(function(merged){
    if(merged)renderMemberList(); // 云端有新组员合并入库后立即重渲染
  }).catch(function(){});
}

function renderMemberList(){
  const c=document.getElementById('member-list');
  if(!c)return;
  pullApprovedForMembersView(); // V10.16.7: 组长端补拉云端全量用户表(防抖+异步)
  // V10.16.6 反馈修复: 网页端注册的组员(跨端自动通过,带hidden/crossPlatform标记)
  // 原V10.6.0逻辑将其从组长列表全部过滤,导致"注册过却查看不到无法管理"。
  // 现恢复显示并可管理(重置密码/删除),带"跨端"角标标识来源;
  // 审批静默策略不变(仍自动通过、不进待审队列)。
  const activeUsers=USERS.filter(u=>u.role==='user'&&u.status==='active');
  c.innerHTML=activeUsers.map(u=>{
    const crossBadge=u.crossPlatform?'<span class="px-1.5 py-0.5 text-xs bg-purple-100 text-purple-600 rounded ml-1">跨端</span>':'';
    return `
    <div class="flex items-center justify-between py-2 px-2 bg-gray-50 rounded-lg">
      <div class="min-w-0"><div class="text-sm text-gray-800 truncate">${esc(u.name)}${crossBadge}</div><div class="text-xs text-gray-400">${esc(u.phone)} · ${esc(u.created)}</div></div>
      <div class="flex gap-2 flex-shrink-0">
        <button onclick="resetMemberPass(${u.id})" class="text-xs text-blue-400">重置密码</button>
        <button onclick="deleteMember(${u.id})" class="text-xs text-red-400">删除</button>
      </div>
    </div>`;
  }).join('')||'<div class="text-center text-sm text-gray-400 py-4">暂无组员</div>';

  const pc=document.getElementById('pending-list');
  if(pc){
    // V10.6.0 问题2: 待审核队列同样排除跨网络申请(防御性,跨网络申请不应进入pending态)
    const pending=USERS.filter(u=>u.status==='pending'&&!u.hidden&&!u.crossPlatform);
    const pcount=document.getElementById('pending-count');
    if(pcount)pcount.textContent=pending.length?`(${pending.length})`:'';
    // V10.0: 增强待审核列表UI——显示完整注册信息,组长可清楚看到申请人详情
    // V10.1 问题3修复: 申请卡片支持点击展开完整详情(旧版无法查看申请详情),
    //                  展开/收起状态本地记忆,操作按钮区与详情区互不遮挡
    pc.innerHTML=pending.map(u=>{
      const timeStr=u.created||'未知';
      const roleStr=u.role==='admin'?'组长':(u.role==='user'?'组员':u.role||'未知');
      const expanded=state.pendingDetailOpen===u.id;
      return `
      <div class="py-3 px-3 bg-orange-50 rounded-lg border border-orange-200">
        <div class="flex items-start justify-between mb-2">
          <div class="flex-1 min-w-0 cursor-pointer" onclick="togglePendingDetail(${u.id})">
            <div class="flex items-center gap-2 mb-1">
              <span class="text-sm font-bold text-gray-900">${esc(u.name)}</span>
              <span class="px-1.5 py-0.5 text-xs bg-blue-100 text-blue-600 rounded">${esc(roleStr)}</span>
            </div>
            <div class="text-xs text-gray-600 mt-0.5">手机：${esc(u.phone)}</div>
            <div class="text-xs text-gray-400 mt-0.5">申请时间：${esc(timeStr)}</div>
            <div class="text-xs text-blue-500 mt-1.5 font-medium">${expanded?'收起详情 ▴':'点击展开详情 ▾'}</div>
          </div>
          <div class="flex flex-col gap-1.5 ml-2 flex-shrink-0">
            <button onclick="approveMember(${u.id})" class="px-3 py-1.5 text-xs text-white bg-green-500 rounded-lg font-medium active:bg-green-600">通过</button>
            <button onclick="rejectMember(${u.id})" class="px-3 py-1.5 text-xs text-red-600 bg-red-50 rounded-lg font-medium active:bg-red-100">拒绝</button>
          </div>
        </div>
        <div class="${expanded?'':'hidden'} pt-2 mt-1 border-t border-orange-200 text-xs text-gray-600 space-y-1 bg-white/60 rounded-lg px-2">
          <div class="font-medium text-gray-700 mb-1">注册申请详情</div>
          <div>申请人姓名：${esc(u.name)}</div>
          <div>联系电话：${esc(u.phone)}</div>
          <div>申请身份：${esc(roleStr)}</div>
          <div>申请时间：${esc(timeStr)}</div>
          <div>备注说明：${esc(u.remarks||'无')}</div>
          <div>申请来源：组员端APP自主注册（飞书云端推送）</div>
        </div>
      </div>`;
    }).join('')||'<div class="text-center text-sm text-gray-400 py-4">暂无待审核注册</div>';
  }
  updateMembersBadge(); // V10.1 问题3修复: 待审核数量变化时同步刷新入口红点
}

/**
 * V10.1 问题3修复: 待审核申请详情展开/收起
 * 旧版申请卡片信息固定展示且无详情入口,用户反馈"无法点击展开查看详情"。
 * 现点击卡片信息区展开完整注册信息,再点收起;展开状态存于state,重渲染后保持。
 * @param {number} id - 申请用户ID
 */
function togglePendingDetail(id){
  state.pendingDetailOpen=(state.pendingDetailOpen===id)?null:id;
  renderMemberList();
}

/**
 * V10.1 问题3修复: 组员管理红点通知
 * 有待审核注册时,「我的」页组员管理入口+侧边菜单组员管理入口显示红色数字角标,
 * 组长无需进入组员管理页即可感知新申请(60秒轮询/手动刷新/进入页面拉取后自动更新)。
 * 非组长账号强制隐藏角标。
 */
function updateMembersBadge(){
  const ids=['members-badge-my','members-badge-side'];
  if(!isLeader()){
    ids.forEach(i=>{const el=document.getElementById(i);if(el)el.classList.remove('show');});
    return;
  }
  const n=USERS.filter(u=>u.status==='pending').length;
  const text=n>99?'99+':String(n);
  ids.forEach(i=>{
    const el=document.getElementById(i);
    if(!el)return;
    el.textContent=text;
    el.classList.toggle('show',n>0);
  });
}

/**
 * V10.1 问题3修复: 审批操作触觉反馈(支持vibrate的Android设备)
 * 通过/拒绝/删除操作时短震动30ms,给用户即时物理反馈("点击后没收到反馈"补强)
 */
function hapticFeedback(){
  try{
    if(typeof navigator!=='undefined'&&typeof navigator.vibrate==='function')navigator.vibrate(30);
  }catch(e){console.debug('[Media]震动API失败(设备不支持vibrate,忽略):',e.message)}
}

/* ===================== 缓存管理 (V10.2 问题2) =====================
 * 「我的」页缓存管理弹层: 列出持久缓存中的已缓存视频(video_cache/)与
 * 已导出文档(exported_docs/),支持复选多选删除与一键清空。
 * 浏览器调试环境无持久目录时展示空态引导,不影响其他功能。
 */
let cacheSel=new Set(); // 选中项集合,格式 'video|文件名' / 'doc|文件名'

/**
 * V10.3 问题2: 等待Cordova文件插件就绪(最长timeoutMs)
 * 根因: 冷启动后立即打开缓存管理时,deviceready可能尚未触发,
 * resolveLocalFileSystemURL尚未注入→_cacheDirEntry返回null→列表恒空,
 * 用户误以为"本地已缓存的视频/文档无法加载"。
 * @param {number} [timeoutMs=3000] - 最长等待
 * @returns {Promise<void>}
 */
function _waitCordovaFileReady(timeoutMs){
  timeoutMs=timeoutMs||3000;
  return new Promise(resolve=>{
    if(window.resolveLocalFileSystemURL&&window.cordova&&window.cordova.file){resolve();return;}
    let done=false;
    const finish=()=>{if(!done){done=true;clearTimeout(timer);resolve();}};
    const timer=setTimeout(finish,timeoutMs);
    document.addEventListener('deviceready',finish,{once:true});
  });
}

/** 打开缓存管理弹层并刷新列表 */
