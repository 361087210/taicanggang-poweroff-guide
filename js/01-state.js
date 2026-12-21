/* ===========================================================
 * 模块: 01-state.js
 * 功能: state对象/confirm回调/navHistory+5封装/路由常量/_activateScreen/showScreen/goBack
 * 前置依赖 (defer顺序): 00-bootstrap.js
 * 源范围: demo.html L1803-L1946
 * 不变量: 函数名/签名100%保留,顶层function声明挂window供onclick裸调用
 * =========================================================== */
let state={screen:'screen-login',currentUser:null,viewMode:'tree',currentVehicleId:null,currentVehicleIndex:0,searchQuery:'',brandFilter:'all',selectedVehicles:new Set(),editingVehicle:null,isEditing:false,outdoorMode:false,expandedBrands:new Set(['saic']),recentVehicles:[],photoZoom:1,detailExporting:null,batchExporting:null,backupExporting:false,pendingDetailOpen:null};
// V10.16: 最近查看持久化恢复(tcg_recent_vehicles)——重启后自学习痕迹不丢
try{
  const _rv=JSON.parse(localStorage.getItem('tcg_recent_vehicles')||'[]');
  if(Array.isArray(_rv)&&_rv.length)state.recentVehicles=_rv.slice(0,5);
}catch(e){/* 损坏数据忽略,回退空列表 */}
let confirmCallback=null;
let confirmCancelCallback=null;
let navHistory=[];
// V10.12: 导航栈统一封装,杜绝散点直操作(曾导致 goBack 页面错乱)
// 用法: navPush/navPop 用于进出栈, navReset 用于清空, navRemove 清理特定屏幕残留
function navPush(id){
  if(LOGIN_FAMILY_SCREENS.includes(id))return;                        // 登录系页面不入栈
  navHistory.push(id);
  if(navHistory.length>1&&navHistory[navHistory.length-1]===navHistory[navHistory.length-2])navHistory.pop(); // 去连续重复(防御性)
  if(navHistory.length>20)navHistory=navHistory.slice(-20);          // 栈深度上限
}
function navPop(){return navHistory.pop();}
function navReset(){navHistory=[];}
function navRemove(id){navHistory=navHistory.filter(s=>s!==id);}
function navTop(){return navHistory[navHistory.length-1];}

// ===================== NAVIGATION =====================
function _activateScreen(id){
  document.querySelectorAll('.screen').forEach(s=>s.classList.remove('active'));
  // V5.7.1: 空元素防御——非法id时回退主Tab, 杜绝返回键因脏栈卡死
  const targetEl=document.getElementById(id)||document.getElementById('screen-vehicles');
  if(!targetEl){console.warn('无法激活页面:',id);return;}
  targetEl.classList.add('active','screen-slide');
  const tab=id.replace('screen-','');
  document.querySelectorAll('.nav-tab').forEach(t=>t.classList.remove('active'));
  // V10.31.0: 资源库提权为一级栏, 底部导航顺序 = 车型/数据/资源库/我的
  // V10.32.0: 新增 COS 一级页 → 车型/数据/资源库/COS/我的
  const navMap={'vehicles':0,'data':1,'media-library':2,'cos':3,'my':4};
  const navIdx=navMap[tab];
  if(navIdx!==undefined){
    const tabs=document.querySelectorAll('.nav-tab');
    if(tabs[navIdx])tabs[navIdx].classList.add('active');
  }
  state.screen=id;
  if(id==='screen-vehicles')renderVehicleList();
  if(id==='screen-data')renderDataList();
  if(id==='screen-my')renderMemberList();
  /* V10.35.25 需求4/5: 资源库是合并台账(静态索引 + 车型实时引用 + 媒体登记表),
   * 车型详情 / COS 页改过引用或归属后, 这里如果还用上次缓存, 就会出现"刚在 COS
   * 改完, 回资源库还是老样子"的三端不一致观感。每次进页面都用现有索引重算一次,
   * 不重新拉云端(COS 页自己的刷新负责拉), 用户操作零等待。 */
  if(id==='screen-media-library'&&window.MediaLibrary&&typeof MediaLibrary.refresh==='function'){
    try{ MediaLibrary.refresh(false); }catch(e){}
  }
  const showNav=['screen-vehicles','screen-data','screen-media-library','screen-cos','screen-my'].includes(id);
  document.getElementById('bottom-nav').style.display=showNav?'flex':'none';
  document.getElementById('fab-add').style.display=(id==='screen-vehicles'&&canEdit())?'flex':'none';
  if(id==='screen-my'){
    updateMyInfo();
    const memMenu=document.getElementById('menu-members');
    if(memMenu)memMenu.style.display=canEdit()?'flex':'none';
    _refreshCacheHint(); // V10.2: 进入「我的」页刷新缓存管理入口的大小提示
  }
  // V10.0: 组长打开组员管理页立即拉取云端注册申请(非静默,确保有反馈)
  if(id==='screen-members'&&isLeader()){
    pullPendingFromFeishu(false).then(()=>{
      renderMemberList();
    }).catch((e)=>{
      console.warn('[审核] 进入组员管理页拉取申请失败:',e);
      renderMemberList(); // 仍渲染本地缓存的用户列表
    });
  }
  if(id==='screen-password'){
    const acct=document.getElementById('pw-current-account');
    if(acct&&state.currentUser)acct.textContent=state.currentUser.phone;
  }
  if(id==='screen-sync'){
    loadFeishuConfig();
    renderSyncLog();
    // 按角色刷新同步按钮文案（修复静态HTML中模板表达式未渲染导致的字符串错乱）
    const t=document.getElementById('sync-upload-title'),d=document.getElementById('sync-upload-desc');
    if(t)t.textContent=canEdit()?'上传数据至飞书':'从飞书获取数据';
    if(d)d.textContent=canEdit()?'组长：将本地车型数据同步到飞书云':'组员：从飞书云端获取最新数据';
    // V10.3 问题4: 本地版本号动态渲染(旧版静态写死v5.1,升级后显示陈旧版本号)
    const lv=document.getElementById('sync-local-ver');
    if(lv)lv.textContent='v'+APP_VERSION;
    // V10.3 问题5.2: 飞书账号接口配置仅组长可见——组员端隐藏(组员不该也不需要
    // 触碰AppID/Secret等敏感配置,旧版对全员展示既泄露配置入口又造成界面噪音)
    const fc=document.getElementById('feishu-account-config');
    if(fc)fc.style.display=canEdit()?'block':'none';
    // V10.3 问题5.2: 进入同步中心即静默核查云端新数据(节流5分钟)
    checkCloudDataUpdate();
  }
  // V10.3 问题5.2: 进入数据中心静默核查云端新数据→同步入口红点
  if(id==='screen-data'){
    checkCloudDataUpdate();
  }
}

/**
 * 导航系统 - 维护页面历史栈,支持返回上一步
 * 主页面(vehicles/data/my)清除历史栈,子页面入栈
 * V5.7加固: ①连续重复页去重 ②栈深度上限20防泄漏 ③登录族页面不入栈
 */
// V10.31.0: 资源库(screen-media-library)提权为一级 Tab, 主Tab点击不进历史栈
// V10.32.0: COS 页与「我的」同级, 同为一级 Tab（返回键回主 Tab 时不会退栈）
const MAIN_TAB_SCREENS=['screen-vehicles','screen-data','screen-media-library','screen-cos','screen-my'];
/* V10.33.2 需求2: 资源库/COS 仅组长可用(组员既看不到入口, 也进不了页面) */
const LEADER_ONLY_SCREENS=['screen-media-library','screen-cos'];
const LOGIN_FAMILY_SCREENS=['screen-login','screen-register','screen-forgot'];
function showScreen(id){
  // R4 V10.19.3 纵深防御: 已登录用户不得进入登录族页面(注册/登录/忘记密码)。
  // 为什么: 注册页在"已登录"状态下本就不该可达; 此处统一收口, 防将来别处再把它暴露
  // 给已登录用户。不破坏正常流程——退出登录是"先清 currentUser(02-auth.js doLogout)
  // 再 showScreen('screen-login')", 故不会命中本守卫。
  if(state.currentUser&&LOGIN_FAMILY_SCREENS.includes(id)){
    id='screen-vehicles';
  }
  /* V10.33.2 需求2: 组长专属页纵深防御 —— 组员从底栏/车型详情/返回栈任何路径都进不去。
   * 放在 showScreen 而不是只在 open() 里判断: open() 只挡"主动点入口",
   * 挡不住详情页跳转、历史栈回退、深链恢复这些旁路。 */
  if(typeof LEADER_ONLY_SCREENS!=='undefined'&&LEADER_ONLY_SCREENS.includes(id)&&!(typeof isLeader==='function'&&isLeader())){
    if(typeof showToast==='function')showToast('该页面仅组长可用');
    id='screen-vehicles';
  }
  if(state.screen&&state.screen!==id){
    // V10.12: 散点push/去重/限深 → 交给navPush()统一封装(含登录族过滤)
    navPush(state.screen);
  }
  // 主Tab页面清除历史栈,避免跨Tab返回混乱 (仍保留显式判断)
  if(MAIN_TAB_SCREENS.includes(id)){
    navReset();
  }
  /* V10.35.24 需求6: 反馈诊断要靠"用户从哪一页进来"定位板块,
   * 但进入反馈页后 active 永远是 screen-feedback 本身 —— 切页前先记住来源,
   * 否则建议板块永远只能看到"问题反馈", 等于没有现场信息。 */
  if(id==='screen-feedback'&&state.screen&&state.screen!=='screen-feedback'){
    try{ window.__fbEntryScreen=state.screen; }catch(e){}
  }
  _activateScreen(id);
  /* V10.35.24 需求6: 反馈表单只在 initFeedbackPage() 渲染一次,
   * 之后无论从哪一页进来都不会重渲染 —— 建议条会一直停在"首次进入时"的结论上。
   * 这里只刷新建议条(不动用户已填内容), 让建议跟着来源页走。 */
  if(id==='screen-feedback'&&typeof window.refreshFeedbackSuggestion==='function'){
    try{ window.refreshFeedbackSuggestion(); }catch(e){}
  }
}

/**
 * 返回上一步 - V5.7统一分层返回逻辑(与硬件返回键完全一致)
 * 优先级: 照片查看器 → 视频播放器 → 弹层(侧边菜单/选择器/确认框) → 历史栈 → 智能主Tab
 * 修复: 旧版goBack直接弹栈,查看器/弹层打开时页面返回按钮会连跳两层,行为错乱
 */
function goBack(){
  // 1. 照片查看器打开 → 先关查看器
  const pv=document.getElementById('photo-viewer');
  if(pv&&pv.classList.contains('show')){closePhotoViewer();return;}
  // 2. 视频播放器打开 → 先关播放器
  const vp=document.getElementById('video-player');
  if(vp&&vp.classList.contains('show')){closeVideoPlayer();return;}
  // 3. 任一弹层打开 → 关闭最上层弹层
  const openModals=Array.from(document.querySelectorAll('.modal-overlay.show'));
  if(openModals.length>0){closeModal(openModals[openModals.length-1].id);return;}
  let target=navPop();
  if(!target){
    // 历史栈为空时,根据当前页面返回到主Tab
    const screen=state.screen;
    if(screen==='screen-detail'||screen==='screen-edit'){
      target='screen-vehicles';
    }else if(screen==='screen-sync'){
      target='screen-data';
    }else if(screen==='screen-members'||screen==='screen-password'||screen==='screen-feedback'||screen==='screen-about'){
      target='screen-my';
    }else{
      target='screen-vehicles';
    }
    // 直接返回主Tab,不需要再push历史
  }
  // V5.7: 历史栈不应弹出登录族页面(防御兜底,正常流程栈已清理)
  if(LOGIN_FAMILY_SCREENS.includes(target)){
    target='screen-vehicles';
  }
  // V5.7.1 铁壁防御: 栈内出现任何非法页面名(历史遗留无screen-前缀/已删除页面/脏数据)
  // 时直接回主Tab, 绝不让_activateScreen收到不存在的id导致返回键卡死
  if(!document.getElementById(target)){
    target='screen-vehicles';
  }
  /* R2 V10.19.3 结构性不变量: **无登录用户时, 任何返回路径都不得落到应用内页面**。
   * 根因回顾: 旧版空栈兜底固定回 screen-vehicles(主界面), 于是"注册页按返回"会把未登录
   * 用户送回主界面(并看到硬编码的占位身份)。此处统一收口, 兼顾"栈内残留已登录页"的脏栈
   * 场景(即使将来新增登录族页面, 也不会再复现同类问题)。已登录用户不受影响。 */
  if(!state.currentUser&&!LOGIN_FAMILY_SCREENS.includes(target)){
    target='screen-login';
  }
  _activateScreen(target);
}

// ===================== 状态守卫 (V10.13 A3-3) =====================
/**
 * 顶层可变数组的唯一合法写入门面(P1-2 状态越权治理)
 * 背景: VEHICLES 被 18 个函数直接 push/splice/赋索引, USERS 同样多点直写,
 * 不可追溯谁改的;角色权限位无 guard。
 * 设计(渐进式,不破不变量):
 *   - VEHICLES/USERS 仍为顶层数组(const引用+原地变更), 241个全局函数/117 onclick 零感知;
 *   - 读侧提供副本 getter(防外部误改内部数组);写侧收敛到命名API(增/改/删/替换);
 *   - 交互式写路径必须走 State API;只读代码不受影响。
 * 持久化约定: 单条增改删 API 内部调用 persistVehicles()/由调用方 saveUsers(USERS),
 * 批量/同步场景(pushVehicle/replaceVehicles/addUser)由调用方统一持久化一次。
 */
/* ===========================================================
 * V10.31.2 需求1: 本机"未上云改动"台账（双向同步的正确性前提）
 * -----------------------------------------------------------
 * 拉取走的是"云端为唯一真源"的镜像合并: 云端有则覆盖, 云端没有则删除本地。
 * 问题在于本地可能存在还没上传的改动 ——
 *   ① 现场断网新增的车型: 云端没有 → 反向差集把刚录的车删掉(直接丢数据)
 *   ② 本地刚删掉的车: 云端还在 → 又被拉回来"复活"
 *   ③ 本地改过的车: 云端旧值覆盖本地新值(返回列表发现改动没了)
 * 旧版没有任何"本机有未上传改动"的标记, 只能靠 timestamp 撞运气, 所以
 * "本地改完再去拉一次就白改"长期无法根治。这里记 add/edit/del 三种意图,
 * 拉取时按意图决定谁优先; 上云成功后整表清空(上传是全量镜像, 云端==本地)。
 * =========================================================== */
const LOCAL_DIRTY_KEY = 'tcg_local_dirty_vehicles';
let _localDirtyCache = null;
function _localDirtyStore(){
  if(_localDirtyCache) return _localDirtyCache;
  try{
    const raw = (typeof localStorage !== 'undefined') ? localStorage.getItem(LOCAL_DIRTY_KEY) : null;
    const obj = raw ? JSON.parse(raw) : {};
    _localDirtyCache = (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
  }catch(e){ _localDirtyCache = {}; }
  return _localDirtyCache;
}
function _localDirtySave(){
  try{
    if(typeof localStorage !== 'undefined') localStorage.setItem(LOCAL_DIRTY_KEY, JSON.stringify(_localDirtyStore()));
  }catch(e){ /* 配额满/隐私模式: 退化为内存态, 不阻断主流程 */ }
}
/**
 * 标记本机改动意图。同一条车 record 后写覆盖前写: 新增后再删 → del 优先于 add,
 * 避免"删了又被当成待新增的"重新塞回云端。
 * @param {number|string} id 车辆 id
 * @param {'add'|'edit'|'del'} type 意图
 */
function markLocalDirty(id, type){
  if(id===undefined||id===null) return;
  const st=_localDirtyStore();
  const key=String(id);
  const prev=st[key]&&st[key].t;
  let t=type;
  if(prev==='add'&&type==='del') t='del';
  else if(prev==='del'&&type==='add') t='add';
  st[key]={t:t,at:Date.now()};
  _localDirtySave();
}
/** 读取全部未上云意图: {id:{t,at}} */
function localDirtyMap(){ return _localDirtyStore(); }
/** 清空: 不传参=全清(上云成功后调用); 传 id 数组=只清这些 id */
function clearLocalDirty(ids){
  const st=_localDirtyStore();
  if(Array.isArray(ids)&&ids.length){
    ids.forEach(function(id){ delete st[String(id)]; });
  }else{
    Object.keys(st).forEach(function(k){ delete st[k]; });
  }
  _localDirtySave();
}

/* V10.32.0: 持久化串行队列
 * 背景: 连续保存/同步合并会并发 persistVehicles(), 多个 IndexedDB 事务互相排队甚至
 * 互相顶撞, 用户侧表现为"保存卡住"。改为一条链串行写入, 并对外暴露最后一次
 * 写入的 Promise(State.flushPersist), 让保存流程可以确认"已落盘"再报成功。
 * 队列挂在 State 自身(_persistChain/_enqueuePersist), 不再依赖模块级变量:
 * 部分回归测试只截取 State 对象源码单独执行, 队列若在外部会拿到 undefined。 */

const State={
  /** 只读副本: 修改副本不影响内部数组(替代直接引用VEHICLES的读侧用法) */
  get vehicles(){return VEHICLES.slice();},
  /** 只读副本: 同上(USERS) */
  get users(){return USERS.slice();},
  /** V10.32.0: 持久化串行队列尾(内部用, 不直接对外) */
  _persistChain:null,
  /** V10.32.0: 上一次写入是否仍未落盘(异步); 同步写入/无写入时为 false */
  _persistInFlight:false,
  /** V10.32.0: 队列序号, 用于只让最后一次写入重置在飞标记 */
  _persistSeq:0,
  /** V10.32.0: 入队一次落盘
   *  - 空闲时立即执行, 保留"调用即落盘"的既有语义(同步调用方/单测依赖)
   *  - 上一次写入仍在飞时排到队尾, 避免多个 IndexedDB 事务互相顶撞
   *  - 无 persistVehicles(单测沙箱)时安全降级, 不抛错 */
  _enqueuePersist(){
    const self=this;
    if(typeof persistVehicles!=='function')return Promise.resolve(false);
    const call=function(){
      let r;
      try{ r=persistVehicles(); }
      catch(e){
        console.warn('[持久化] 写入失败:',(e&&e.message)||e);
        self._persistInFlight=false;
        return Promise.resolve(false);
      }
      const isAsync=!!(r&&typeof r.then==='function');
      self._persistInFlight=isAsync;
      return isAsync?Promise.resolve(r):Promise.resolve(true);
    };
    const seq=++self._persistSeq;
    const p=self._persistInFlight?self._persistChain.then(call):call();
    self._persistChain=p.catch(function(e){
      console.warn('[持久化] 队列写入失败:',(e&&e.message)||e);
      return false;
    }).then(function(v){
      if(self._persistSeq===seq)self._persistInFlight=false;
      return v;
    });
    return self._persistChain;
  },
  /** V10.32.0: 等待当前持久化队列写完(保存流程用来确认已落盘) */
  flushPersist(){return (this._persistChain&&typeof this._persistChain.then==='function')?this._persistChain:Promise.resolve(true);},
  /**
   * 新增车辆(创建语义): id自增+必填兜底+拼音+入列+持久化
   * 与旧saveVehicle新增分支逐字段一致(含steps/keyFrame/keyContainer空兜底)
   * V10.19.1 缺陷修复: 字面量补回 photoSections/photoLabels/keyPhotoRemark
   *   (V10.15.5 板块化照片元数据)。此前这三个字段由 03-vehicles.js:900 传入却
   *   被逐字段字面量静默丢弃, 导致"新增车辆"选的板块(车钥匙/断电位置)与钥匙
   *   备注保存即丢, loadEditMedia 回读时 v.photoSections 为 undefined 而全部
   *   回退到 exterior; 编辑路径走 updateVehicle(Object.assign) 正常——新增与
   *   编辑不对称。补字段的同时加了下方透传, 杜绝同类字段再次静默丢失。
   * @param {object} data {brand,series,config,display,powerType,size,position,steps,keyFrame,keyContainer,remarks,photoPaths,videoPaths,photoSections,photoLabels,keyPhotoRemark}
   * @returns {object} 新建车辆对象(含id/pinyin/photos/videos计数)
   */
  addVehicle(data){
    /* 主键防碰撞: 旧版 maxId+1 在两台组长设备离线各新增时必然撞号,
     * 同步合并后 Object.assign 互相覆盖(串档), 媒体归属也会错配。
     * 改为"毫秒时间戳*1000 + 随机数"(约 1.8e15, 小于 MAX_SAFE_INTEGER,
     * 与既有 13 位数字 ID 完全兼容), 再与 maxId+1 取大保证单调递增、
     * 不与本机已有 ID 重复。 */
    const maxId=VEHICLES.reduce((m,v)=>Math.max(m,Number(v.id)||0),0);
    const newId=Math.max(Date.now()*1000+Math.floor(Math.random()*1000),maxId+1);
    const brandObj=BRANDS.find(b=>b.name===data.brand);
    const v={id:newId,brandId:brandObj?brandObj.id:'custom',brand:data.brand,series:data.series,config:data.config,display:data.display,powerType:data.powerType||'纯电',size:data.size,position:data.position,steps:data.steps&&data.steps.length?data.steps:['打开主驾驶车门，确认全部车窗关闭，取出车钥匙'],keyFrame:data.keyFrame&&data.keyFrame.length?data.keyFrame:['钥匙数量绑扎检查完'],keyContainer:data.keyContainer&&data.keyContainer.length?data.keyContainer:['车辆进箱无需收钥匙'],remarks:data.remarks,photos:data.photoPaths.length,photoPaths:data.photoPaths,videos:data.videoPaths.length,videoPaths:data.videoPaths,pinyin:getPinyin(data.display),photoSections:data.photoSections,photoLabels:data.photoLabels,keyPhotoRemark:data.keyPhotoRemark};
    /* 透传: 调用方传入但字面量未列出的字段一并保留(追加在末尾, 不改变既有键序)。
     * 只用 "字面量里没有的键" 判断, 因此 id/brandId/photos/videos/pinyin 等
     * 计算字段不会被入参覆盖。语义与 updateVehicle 的 Object.assign 对齐。
     * 注: 这里刻意用 `k in v` 而非 hasOwnProperty——`in` 会遍历原型链,
     * __proto__/constructor/toString 等键必然在链上命中而被跳过, 因此不存在
     * 原型污染风险(若改成 hasOwnProperty, 这些键反而会被写成自有属性)。
     * 另注: 不写 `data||{}` —— 上面 data.brand 已先对 null/undefined 抛错,
     * 加 ||{} 只会制造"已做空值防护"的假象(入参为空依然抛, 与修复前一致)。 */
    Object.keys(data).forEach(k=>{ if(!(k in v)) v[k]=data[k]; });
    VEHICLES.push(v);
    this._enqueuePersist(); // V10.6.0 问题4: 车辆数据立即持久化; V10.32.0 改走串行队列
    if(typeof markLocalDirty==='function')markLocalDirty(v.id,'add');   // V10.31.2: 未上云前禁止被云端镜像反删
    if(window.Audit&&window.Audit.track)window.Audit.track('vehicle.create','vehicle',v.id,{brand:v.brand,series:v.series,display:v.display});
    return v;
  },
  /**
   * 追加外部预构建车辆对象(同步拉取/备份导入场景, id由云端/备份自带)
   * 不逐条持久化——调用方合并完成后统一 persistVehicles() 一次
   * @returns {object} 追加的对象(便于链式计数)
   */
  pushVehicle(v){VEHICLES.push(v);return v;},
  /**
   * 原地整体替换(保持VEHICLES const引用不变,persistVehicles/渲染闭包均持此引用)
   * 用于启动快照恢复/云端权威数据拉取(正向+反向差集合并后)
   * @returns {number} 替换后的车辆总数
   */
  replaceVehicles(list){VEHICLES.length=0;list.forEach(v=>VEHICLES.push(v));return VEHICLES.length;},
  /**
   * 更新车辆: 找到即合并补丁+持久化;未找到返回null(不抛错,与旧 findIndex 卫语句语义一致)
   * @returns {object|null} 更新后的车辆对象
   */
  updateVehicle(id,patch){
    const v=VEHICLES.find(x=>String(x.id)===String(id));
    if(!v)return null;
    Object.assign(v,patch);
    this._enqueuePersist(); // V10.6.0 问题4: 同上; V10.32.0 改走串行队列
    if(typeof markLocalDirty==='function')markLocalDirty(id,'edit');   // V10.31.2: 未上云前禁止被云端旧值覆盖
    if(window.Audit&&window.Audit.track)window.Audit.track('vehicle.update','vehicle',id,{detail:Object.keys(patch||{}).join(',')});
    return v;
  },
  /**
   * 删除保护辅助(需求3第一阶段): 查询该车引用的媒体在唯一真源 manifest 中的共享情况
   * manifest 经 window.__MEDIA_MANIFEST__ 注入(构建期打包/运行时拉取), 缺失时返回空
   * (优雅降级, 不阻断删除)。按 fileName 扫描 manifest.vehicles 计算共享关系——
   * 同时覆盖照片(有 sha256)与视频(无 sha256), 比 assets.vehicleIds 更完整。
   * @param {number} id - 车辆 id
   * @returns {{shared:Array<string>, exclusive:Array<string>}} 共享/独享的 fileName 列表
   */
  mediaShare(id){
    const v=VEHICLES.find(x=>String(x.id)===String(id));
    if(!v)return {shared:[],exclusive:[],sharedVehicles:[]};
    const manifest=(typeof window!=='undefined'&&window.__MEDIA_MANIFEST__)||null;
    if(!manifest||!Array.isArray(manifest.vehicles))return {shared:[],exclusive:[],sharedVehicles:[]};
    // fileName -> 引用它的车辆 id 数组
    const owners={};
    for(const mv of manifest.vehicles){
      const names=[];
      (Array.isArray(mv.photos)?mv.photos:[]).forEach(p=>{if(p&&p.fileName)names.push(p.fileName);});
      (Array.isArray(mv.videos)?mv.videos:[]).forEach(vv=>{if(vv&&vv.fileName)names.push(vv.fileName);});
      names.forEach(n=>{(owners[n]=owners[n]||[]).push(mv.id);});
    }
    // 本车引用的 fileName 集合(photoPaths/videoPaths 的 basename)
    const mine={};
    (Array.isArray(v.photoPaths)?v.photoPaths:[]).forEach(p=>{mine[String(p).split('/').pop()]=1;});
    (Array.isArray(v.videoPaths)?v.videoPaths:[]).forEach(p=>{mine[String(p).split('/').pop()]=1;});
    const shared=[],exclusive=[],sharedVehicles=[];
    const svSet={};
    Object.keys(mine).forEach(fn=>{
      const others=(owners[fn]||[]).filter(x=>String(x)!==String(id));
      if(others.length>0){
        shared.push(fn);
        others.forEach(x=>{const k=String(x);if(!svSet[k]){svSet[k]=1;sharedVehicles.push(x);}});
      }else{
        exclusive.push(fn);
      }
    });
    return {shared,exclusive,sharedVehicles};
  },
  /**
   * 删除车辆: splice+持久化;未找到返回false
   * 需求3第一阶段删除保护: 删除前由调用方(confirmDeleteVehicle)经 State.mediaShare(id)
   * 查唯一真源 manifest——共享媒体弹「仅解除本车引用」、独享媒体弹「文件会保留，可在资源库清理」,
   * 无媒体/manifest 缺失则走通用确认。本方法保持纯同步删除语义, 签名不变。
   * @returns {boolean} 是否删除成功
   */
  removeVehicle(id){
    const idx=VEHICLES.findIndex(v=>String(v.id)===String(id));
    if(idx>-1){const removed=VEHICLES[idx];VEHICLES.splice(idx,1);this._enqueuePersist();
      if(typeof markLocalDirty==='function')markLocalDirty(id,'del');   // V10.31.2: 未上云前禁止被云端记录"复活"
      if(window.Audit&&window.Audit.track)window.Audit.track('vehicle.delete','vehicle',id,{brand:removed.brand,display:removed.display});return true;} // V10.6.0 问题4: 删除同步持久化
    return false;
  },
  /**
   * 追加用户(注册/审批合并/组员创建), 落盘由调用方 saveUsers(USERS) 统一控制
   * @returns {object} 追加的用户对象
   */
  addUser(u){USERS.push(u);if(window.Audit&&window.Audit.track)window.Audit.track('user.create','user',u.phone,{name:u.name,role:u.role});return u;},
  /**
   * 按手机号删除用户(云端删除传播/强制登出场景), 落盘由调用方 saveUsers(USERS) 控制
   * @returns {boolean} 是否删除成功
   */
  removeUser(phone){
    const idx=USERS.findIndex(u=>u.phone===phone);
    if(idx>-1){const removed=USERS[idx];USERS.splice(idx,1);if(window.Audit&&window.Audit.track)window.Audit.track('user.delete','user',phone,{name:removed.name,role:removed.role});if(typeof recordTombstone==='function')recordTombstone(phone,{src:'state'});return true;} // V10.24: 落墓碑, 防云端旧快照复活
    return false;
  },
  /**
   * 前端禁止角色提升(P1-2 tripwire): 用户角色只能由组长审批/云端镜像同步产生,
   * 任何试图在前端把组员提升为组长的调用都是攻击面——直接抛错拒绝。
   */
  promoteToLeader(){throw new Error('禁止前端提权: 用户角色只能由组长审批或云端同步产生');}
};

// ===================== LOGIN =====================
/**
 * 登录系统 - 支持会话持久化
 * 登录成功后保存用户信息到localStorage,下次启动自动恢复
 * 使用JSON序列化避免引用问题,退出时清除会话
 */
