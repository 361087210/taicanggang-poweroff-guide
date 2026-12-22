/* ===========================================================
 * 模块: 05-sync.js
 * 功能: Pending审批轮询/Member守护/备份/JSON上传下载/doSyncUpload/doSyncDownload/日志/导入导出配置
 * 前置依赖 (defer顺序): 00-bootstrap.js, 01-state.js, 02-auth.js, 03-vehicles.js, 04-export.js
 * 源范围: demo.html L4131-L5652
 * 不变量: 函数名/签名100%保留,顶层function声明挂window供onclick裸调用
 * =========================================================== */
async function syncPendingToFeishu(user){
  const cfg=getFeishuCfg();
  if(!feishuCfgReady(cfg,true))return;
  try{
    // V5.4: 注册申请上传飞书时含哈希密码（组长审批后需同步给组员）
    // 密码已在本地注册时哈希化（salt$hash格式），同步到飞书安全无明文泄露风险
    // V10.4.0 问题5.2: 增加source来源标识——组长端据此区分本端申请(人工审批)
    // 与跨端申请(React版APK等,静默自动处理),见pullPendingFromFeishu
    const pendingData={type:'pending_registration',source:'tcg-cordova',appVersion:'v'+APP_VERSION,user:{id:user.id,name:user.name,phone:user.phone,password:user.password,role:user.role,status:user.status,created:user.created,linkKey:user.linkKey},timestamp:new Date().toISOString()};
    const jsonStr=JSON.stringify(pendingData,null,2);
    const blob=new Blob([jsonStr],{type:'application/json'});
    const token=await getFeishuToken(cfg,2);
    await httpUploadFile({token,fileName:`pending_reg_${user.phone}.json`,folderToken:await getDataSubFolderToken(token,cfg.pendingSub),blob});
    console.log('注册申请已同步到飞书:',`pending_reg_${user.phone}.json`);
    showToast('注册申请已推送，请等待组长审核');
  }catch(err){
    console.error('Sync pending to Feishu failed:',err);
    // V5.7: 失败时清缓存自动重试一次(文件夹token失效自愈)
    try{
      const token=await getFeishuToken(cfg,1);
      invalidateDataFolderCache();
      const pendingData={type:'pending_registration',source:'tcg-cordova',appVersion:'v'+APP_VERSION,user:{id:user.id,name:user.name,phone:user.phone,password:user.password,role:user.role,status:user.status,created:user.created,linkKey:user.linkKey},timestamp:new Date().toISOString()};
      const blob=new Blob([JSON.stringify(pendingData,null,2)],{type:'application/json'});
      await httpUploadFile({token,fileName:`pending_reg_${user.phone}.json`,folderToken:await getDataSubFolderToken(token,cfg.pendingSub),blob});
      showToast('注册申请已推送(重试成功)，请等待组长审核');
      return;
    }catch(e2){/* 重试仍失败,走提示 */}
    showToast('申请推送失败('+err.message+')，请检查网络后重试');
  }
}

/**
 * V5.7: 注册后激活守望——组员端轮询云端审批结果
 * 机制: 组长端拉取申请进入pending态,组长手动通过后回推approved_users.json。
 *       组员注册后本函数每12秒拉一次云端用户表(最多10次/2分钟),检测到自己
 *       status=active时本地激活并提示可登录——把"审批通过"的闭环终点做到
 *       组员可感知,而不是等用户盲试登录。
 * V10.8.0: 回退V10.7.0自动通过,恢复人工审批;守望机制不变(仍检测active态)。
 * 容错: 任一轮网络失败静默跳过;超时未激活则保持pending,登录时doLogin仍会
 *       现场拉取一次审批状态兜底(V5.3.1闭环),不额外打扰用户。
 */
let _regWatchTimer=null;
function watchRegistrationActivation(user){
  if(_regWatchTimer)clearInterval(_regWatchTimer);
  let attempts=0;
  _regWatchTimer=setInterval(async()=>{
    attempts++;
    const local=USERS.find(u=>u.phone===user.phone);
    if(!local||local.status==='active'){ // 已激活(云端拉取或其他路径)
      clearInterval(_regWatchTimer);_regWatchTimer=null;
      if(local&&local.status==='active'){
        showToast('✅ 您的账号已激活，请登录');
      }
      return;
    }
    // V10.17.0: 组长已拒绝→停止守望,拒绝通知由pull链路的
    // pushRegistrationRejectionNotice统一触发,不再无效轮询
    if(local.status==='rejected'){
      clearInterval(_regWatchTimer);_regWatchTimer=null;
      // V10.18.0: 检测被拒立即弹窗/Toast通知申请端(此前仅停轮询不通知,
      // 用户盲等直到下次登录才看到"未通过"文案,反馈问题1闭环补强)
      if(typeof pushRegistrationRejectionNotice==='function')pushRegistrationRejectionNotice(local);
      return;
    }
    if(attempts>10){ // 2分钟守望窗口
      clearInterval(_regWatchTimer);_regWatchTimer=null;
      return;
    }
    try{
      const approved=await pullApprovedStatusFromFeishu(user);
      if(approved){
        clearInterval(_regWatchTimer);_regWatchTimer=null;
        showToast('✅ 您的账号已激活，请登录');
      }
    }catch(e){console.debug("[PendingPoll]轮询请求网络抖动跳过(下轮重试):",e&&e.message||String(e))}
  },12000);
}

/**
 * V10.17.0: 注册申请被拒通知 - 反馈问题1闭环修复
 * 根因: 组长拒绝后仅回推云端rejected状态,旧版组员端只合并active不合并rejected,
 *      组员永远停在“审核中”,被拒了都不知道,还反复登录无效重试。
 * 机制: pullApprovedStatusFromFeishu检测到云端权威表own用户为rejected且本地
 *      尚未同步时调用本函数: ①本地通知插件可用时发系统通知(点按拉起APP);
 *      ②不可用时降级Toast;③同步日志留痕。通知后组员登录时将收到
 *      “未通过审核”的明确文案,不再误报“审核中”。
 * @param {Object} user - 被拒用户(USERS内引用)
 */
function pushRegistrationRejectionNotice(user){
  try{
    const name=(user&&user.name)||'组员';
    console.log('[审批] 注册申请已被组长拒绝:',name);
    addSyncLog(`注册申请未通过审核(${name})`,'red');
    const notify=window.cordova&&window.cordova.plugins&&window.cordova.plugins.notification&&window.cordova.plugins.notification.local;
    if(notify&&typeof notify.schedule==='function'){
      notify.schedule({
        title:'注册审核结果',
        text:'您的注册申请未通过组长审核，如有疑问请联系组长',
        foreground:true,
        smallIcon:'res://ic_popup_reminder'
      });
      showToast('您的注册申请未通过审核');
    }else{
      showToast('您的注册申请未通过审核，请联系组长');
    }
  }catch(e){
    console.warn('[审批] 拒绝通知发送异常(不影响状态同步):',e&&e.message);
    try{showToast('您的注册申请未通过审核');}catch(e2){/* 双保险 */}
  }
}

/* ===================== 组员注册申请拉取 · A3四刀切(V10.13) =====================
 * 原 pullPendingFromFeishu 165行单函数(网络IO+业务规则+持久化+渲染 4职责混合,P1-4)
 * 拆为四个单一职责函数, pullPendingFromFeishu 退化为编排薄壳:
 *   ① fetchPendingFromCloud  网络IO: 双位置列目录→下载→解析→载荷校验
 *   ② applyApprovalRules     业务规则: 跨网络默认通过(即消费即删)/本端人工审批/已拒绝保留
 *   ③ writePendingsToStorage 持久化: 有变更才saveUsers落盘
 *   ④ refreshMemberUI        渲染+通知: 组员列表/徽标/Toast/系统通知/同步日志
 * 行为归并说明(自愈重试分支与主分支原有3处漂移, 统一按主分支语义):
 *   - 自愈分支原仅列"注册申请"子目录 → 统一为双位置兼容读取(与主分支一致);
 *   - 自愈分支原本端pending申请处理后就删云端文件 → 统一为保留(由组长审批动作
 *     approveMember触发删除);规则幂等,云端残留不会重复计数;
 *   - 自愈分支跨网络申请修改USERS但未计数→cnt=0时saveUsers/云端回推被整体跳过
 *     的潜在丢档 → 统一计数(crossSilentCount),落盘/回推不再丢失。
 * 不变量: pullPendingFromFeishu(silent) 签名/返回值(新拉取数量) 100%兼容。 */

/**
 * fetch超时signal兼容垫片 - V10.15.10
 * 根因: 部分环境(测试沙箱jsdom/旧WebView polyfill)中AbortController与fetch
 * 来自不同realm,signal传入fetch即抛
 * "RequestInit: Expected signal to be an instance of AbortSignal"——
 * V10.9.0引入的AbortController超时在此类环境反而导致下载链路全断。
 * 策略: ①无AbortController环境直接裸fetch(仅失去超时保护);
 *       ②带signal首试,signal兼容性TypeError时去signal重试一次
 *        (仅匹配AbortSignal字样,真网络TypeError照常抛出,GET幂等安全)。
 * @param {string} url 请求地址
 * @param {object} [opts] fetch选项(不得自带signal)
 * @param {number} [timeoutMs] 超时毫秒,默认60s
 * @returns {Promise<Response>} fetch响应
 */
async function fetchSignalSafe(url,opts,timeoutMs){
  opts=opts||{};
  if(typeof AbortController!=='function')return fetch(url,opts);
  const ctrl=new AbortController();
  const tid=setTimeout(function(){ctrl.abort();},timeoutMs||60000);
  try{
    const res=await fetch(url,Object.assign({},opts,{signal:ctrl.signal}));
    clearTimeout(tid);return res;
  }catch(e){
    clearTimeout(tid);
    if(e&&e.name==='AbortError')throw e; // 超时照常抛,由调用方语义处理
    // 注意: 不能用 instanceof TypeError——跨realm错误对象(jsdom/undici混跑)
    // 的原型链不同,instanceof恒false; e.name为字符串属性,跨realm可靠
    if(e&&e.name==='TypeError'&&/AbortSignal/i.test(String(e.message||''))){
      console.warn('[fetch] signal跨realm不兼容,去signal重试:',url.slice(0,80));
      return fetch(url,opts); // 降级: 失去超时保护但保住功能
    }
    throw e;
  }
}

/**
 * ① 网络IO: 收集全部注册申请文件并下载解析(无业务规则/无渲染)
 * 读取位置: ①"APP数据备份/注册申请"(V5.7新位置) ②"APP数据备份"根(V5.3-V5.6旧位置)
 * 兼容性: 组员手机上仍运行旧版APP时,申请文件上传在旧位置,新版组长APP同样能收到
 * @param {object} cfg 飞书配置(getFeishuCfg产物)
 * @param {object} [opts] {retryToken:boolean} 自愈重试场景: token获取带重试标记(缓存失效)
 * @returns {Promise<Array>} 合法申请载荷数组(仅 type==='pending_registration'&&user)
 */
async function fetchPendingFromCloud(cfg,opts){
  const token=await getFeishuToken(cfg,opts&&opts.retryToken?1:0);
  // 收集新旧两个位置的全部申请文件(按文件名去重,新位置优先)
  let pendingFiles=[];
  try{
    const newSub=await getDataSubFolderToken(token,cfg.pendingSub);
    pendingFiles.push(...(await feishuListFiles(token,newSub)||[]));
  }catch(e){console.warn('新位置(注册申请)读取跳过:',e.message);}
  try{
    const dataRoot=await getDataFolderToken(token);
    const rootFiles=(await feishuListFiles(token,dataRoot)||[]);
    pendingFiles.push(...rootFiles);
  }catch(e){console.warn('旧位置(数据区根)读取跳过:',e.message);}
  const seen=new Set();
  pendingFiles=pendingFiles.filter(f=>{
    if(!f.name||!f.name.startsWith('pending_reg_')||!f.name.endsWith('.json'))return false;
    if(seen.has(f.name))return false;
    seen.add(f.name);
    return true;
  });
  const payloads=[];
  for(const file of pendingFiles){
    try{
      // 原生HTTP下载文本(V10.9.0: timeout 60秒防止弱网挂起)
      let dlText;
      if(window.cordova&&window.cordova.plugin&&window.cordova.plugin.http){
        dlText=await new Promise((resolve,reject)=>{
          window.cordova.plugin.http.sendRequest(`https://open.feishu.cn/open-apis/drive/v1/files/${file.token}/download`,{method:'GET',headers:{Authorization:'Bearer '+token},timeout:60},res=>resolve(res.data),err=>reject(new Error(String(err.error||'下载失败'))));
        });
      }else{
        // 原生fetch下载文本(V10.9.0超时60s防弱网挂起;V10.15.10改用signal兼容垫片)
        const r=await fetchSignalSafe(`https://open.feishu.cn/open-apis/drive/v1/files/${file.token}/download`,{headers:{Authorization:'Bearer '+token}},60000);
        dlText=await r.text();
      }
      const pendingData=JSON.parse(dlText);
      if(pendingData.type==='pending_registration'&&pendingData.user)payloads.push(pendingData);
    }catch(e){continue;}
  }
  return payloads;
}

/**
 * ② 业务规则: 逐条裁决申请并就地更新USERS(不落盘/不渲染)
 * V10.6.0 问题2根因: 跨网络组员申请"不显示+默认通过"——
 *   判定: 载荷无source标识或source非本端('tcg-cordova')即为跨网络申请。
 *   ①默认通过: 以active+crossPlatform+hidden标记upsert进USERS(hidden使全部UI不可见,
 *     但仍随approved_users.json同步,保持跨端登录闭环);
 *   ②不显示: 不弹Toast、不推通知、不写同步日志UI、不进组员列表;
 *   ③即消费即删: 处理完立即删除云端申请文件,杜绝重复消费与目录堆积。
 * V10.6.0(回退): 本端申请恢复人工审批——进入pending态由组长手动通过/拒绝;
 *   云端申请文件保留,由组长审批动作(approveMember)触发删除;已拒绝账号不自动复活。
 * @param {Array} pendings fetchPendingFromCloud产出的合法载荷数组
 * @returns {Promise<{newCount:number,crossSilentCount:number,changed:boolean}>}
 */
async function applyApprovalRules(pendings){
  let newCount=0;
  // V10.6.0 问题2: 跨网络组员申请计数(完全隐形: 不显示+默认通过+云端文件即消费即删)
  let crossSilentCount=0;
  for(const pendingData of pendings||[]){
    try{
      const isCrossPlatform=pendingData.source!=='tcg-cordova';
      const existingUser=USERS.find(u=>u.phone===pendingData.user.phone);
      if(isCrossPlatform){
        const u=pendingData.user;
        u.crossPlatform=true;
        u.hidden=true;
        u.status='active'; // 默认通过
        if(!existingUser){
          State.addUser(u);
          crossSilentCount++;
        }else if(existingUser.status!=='active'||!existingUser.crossPlatform||!existingUser.hidden){
          existingUser.status='active';
          existingUser.crossPlatform=true;
          existingUser.hidden=true;
          crossSilentCount++;
        }
        // 即消费即删: 清理云端申请文件(幂等,失败不影响主流程)
        try{await deletePendingFileFromFeishu(u.phone);}catch(e){console.warn("[ApprovalCleanup]云端pending申请文件删除失败(下轮重试): phone=%s err=%s stack=%s",u.phone,e.message,e.stack)}
      }else{
        const u=pendingData.user;
        if(!existingUser){
          u.status='pending'; // 人工审批
          State.addUser(u);
          newCount++;
        }else if(existingUser.status==='pending'){
          // 已在待审列表,不重复计数
        }else if(existingUser.status==='rejected'){
          // 组长曾明确拒绝过的账号: 保留拒绝状态,不自动复活
          console.log('[组员管理] 已拒绝账号的新申请保留拒绝状态:',pendingData.user.phone);
        }
      }
    }catch(e){continue;}
  }
  return {newCount,crossSilentCount,changed:(newCount>0||crossSilentCount>0)};
}

/**
 * ③ 持久化: 有变更才把USERS整体序列化落盘(无渲染职责)
 * @param {object} result applyApprovalRules产出
 * @returns {boolean} 是否发生了落盘
 */
function writePendingsToStorage(result){
  if(!result||!result.changed)return false;
  saveUsers(USERS);
  return true;
}

/**
 * ④ 渲染+通知: 组员列表/红点徽标刷新与Toast/系统通知/同步日志(无IO职责)
 * @param {object} result applyApprovalRules产出
 * @param {boolean} silent 静默模式(轮询): 仅Toast+同步日志,不推系统通知
 * @param {boolean} selfHeal 自愈重试路径: 沿用原自愈文案(仅Toast)
 * @returns {boolean} 是否发生了渲染
 */
function refreshMemberUI(result,silent,selfHeal){
  if(!result||!result.changed)return false;
  renderMemberList();
  updateMembersBadge();
  if(result.newCount>0){
    // V10.6.0(回退): 本端申请进入待审列表,组长手动审批
    if(selfHeal){
      showToast(`📥 收到${result.newCount}条新注册申请，请审核`);
    }else if(silent){
      showToast(`📥 收到${result.newCount}条新的组员注册申请`);
      addSyncLog(`轮询发现${result.newCount}条新注册申请`,'blue');
    }else{
      showToast(`从飞书拉取${result.newCount}条待审核注册`);
      leaderNotify('新注册待审批', `收到${result.newCount}条新注册申请，请尽快处理`);
      addSyncLog(`从飞书拉取${result.newCount}条待审核注册`,'blue');
    }
  }
  if(result.crossSilentCount>0){
    // V10.6.0 问题2: 跨网络申请完全隐形——不弹Toast/不推通知/不写同步日志UI,
    // 仅console留痕供开发排查(需求原文"应用端不显示跨网络组员的申请")
    console.log('[组员管理] 跨网络申请已默认通过(不显示):',result.crossSilentCount,'条');
    // V10.6.0: 跨网络自动通过后回推云端用户表(去抖5秒)
    _debouncePushApprovedUsers();
  }
  return true;
}

/**
 * 从飞书拉取待审核注册(编排薄壳) - V5.7双位置兼容读取
 * 流程: ①fetchPendingFromCloud(IO) → ②applyApprovalRules(规则)
 *      → ③writePendingsToStorage(持久化) → ④refreshMemberUI(渲染+通知)
 * 失败自愈: 缓存失效场景一次性重试(invalidateDataFolderCache + token重试标记)
 * @param {boolean} silent - 静默模式(轮询时不弹Toast)
 * @returns {Promise<number>} 新拉取的待审核数量
 */
async function pullPendingFromFeishu(silent){
  const cfg=getFeishuCfg();
  if(!feishuCfgReady(cfg))return 0;
  try{
    const result=await applyApprovalRules(await fetchPendingFromCloud(cfg));
    writePendingsToStorage(result);
    refreshMemberUI(result,silent);
    return result.newCount+result.crossSilentCount;
  }catch(err){
    console.error('Pull pending from Feishu failed:',err);
    // V5.7: 一次性自愈重试(缓存失效场景)
    try{
      invalidateDataFolderCache();
      const result2=await applyApprovalRules(await fetchPendingFromCloud(cfg,{retryToken:true}));
      writePendingsToStorage(result2);
      refreshMemberUI(result2,silent,true);
      return result2.newCount+result2.crossSilentCount;
    }catch(e2){return 0;}
  }
}

/**
 * 审批通过后删除云端申请文件 - V5.7新增
 * 避免同一申请被多台组长设备重复处理,也保持云端"注册申请"目录干净
 */
async function deletePendingFileFromFeishu(phone){
  const cfg=getFeishuCfg();
  if(!feishuCfgReady(cfg))return;
  try{
    const token=await getFeishuToken(cfg);
    const fileName=`pending_reg_${phone}.json`;
    // 双位置清理(新子目录+旧数据区根)
    const locations=[];
    try{locations.push(await getDataSubFolderToken(token,cfg.pendingSub));}catch(e){console.debug("[PullPending]新pending子目录token读取失败(回退旧位置):",e.message)}
    try{locations.push(await getDataFolderToken(token));}catch(e){console.debug("[PullPending]根目录token读取失败(仅旧位置链路可用):",e.message)}
    for(const loc of locations){
      const olds=(await feishuListFiles(token,loc)||[]).filter(f=>f.name===fileName);
      for(const f of olds){
        await httpFetch(`https://open.feishu.cn/open-apis/drive/v1/files/${f.token}?type=file`,{method:'DELETE',headers:{Authorization:'Bearer '+token}});
      }
    }
  }catch(err){console.warn('云端申请文件清理跳过:',err.message);}
}

/**
 * V10.6.0: 去抖回推云端用户表
 * 跨网络组员申请自动通过后需回推approved_users.json(跨端登录闭环);
 * 可能一秒内连续命中多次,直接逐条pushApprovedUsersToFeishu会产生N次全量上传。
 * 去抖5秒: 窗口期内多次触发只执行最后一次,网络开销归一。
 * 失败静默(下轮轮询的自动通过路径会再次触发),不阻塞审批主流程。
 */
let _pushApprovedTimer=null;
function _debouncePushApprovedUsers(){
  if(!isLeader())return; // 仅组长端有权回推云端权威用户表
  if(_pushApprovedTimer)clearTimeout(_pushApprovedTimer);
  _pushApprovedTimer=setTimeout(()=>{
    _pushApprovedTimer=null;
    pushApprovedUsersToFeishu().catch(err=>{
      console.warn('[组员管理] 自动通过后回推云端用户表失败(下轮重试):',err&&err.message);
    });
  },5000);
}

/**
 * V10.7.0问题1已回退: 此函数已禁用——不再自动通过历史pending用户。
 * V10.6.0策略: 本端申请保持pending态等待组长人工审批。
 * 保留空函数体避免旧引用报错(如有遗漏的调用点)。
 */
function autoApproveLegacyPendingUsers(){
  return; // V10.8.0: 回退为空操作
}

/**
 * 上传审批结果到飞书 - V5.7数据分仓版
 * 存放位置: "APP数据备份/审批结果/approved_users.json"
 * V5.7说明: 恢复同步密码哈希(salt$hash格式,SHA-256不可逆,与本地存储完全同级安全,
 *           云端不含任何明文密码)。V5.6曾完全剔除密码字段,导致组员在换手机/新设备
 *           登录时本地无账号无哈希,永远"账号不存在"——跨设备闭环被切断。
 * @returns {Promise<boolean>}
 */
async function pushApprovedUsersToFeishu(){
  const cfg=getFeishuCfg();
  if(!feishuCfgReady(cfg))return false;
  // V10.15.13: 推送前强制fullMerge拉云端最新——根治整表覆盖竞态:
  // 组长在旧设备审批/删除组员时,本机USERS表可能缺其他组员刚改的新密码,
  // 整表覆盖云端会把别人的新密码冲回旧值,导致改密者换设备登录失败。
  // fullMerge按pw_ts仲裁保留本机新密码+新审批状态,并补充云端新增的其他用户。
  // (本机已改的密码因pw_ts最新不会被云端旧哈希覆盖;本机已改的active状态不会被云端pending回滚)
  try{ await pullApprovedStatusFromFeishu(null, true); }catch(e){console.warn('[Push] fullMerge拉取失败,使用本地表推送:',e.message);}
  try{
    const token=await getFeishuToken(cfg);
    // V5.7: 含哈希密码(salt$hash不可逆,云端无明文),支撑组员新设备登录闭环
    // V10.15.11: users行含pw_ts(账号级最近改密时间,ms)——拉取端据此仲裁密码新旧
    const payload={type:'approved_users',version:'v'+APP_VERSION,timestamp:new Date().toISOString(),users:USERS.map(u=>({id:u.id,name:u.name,phone:u.phone,password:u.password||'',pw_ts:u.pw_ts||0,role:u.role,status:u.status,created:u.created,linkKey:u.linkKey||''})),
      // V10.24 问题2: 随表下发删除名单(墓碑手机号)——跨设备传播"已注销"事实,
      // 其他设备拉取后并入本地墓碑, 阻断云端旧快照把已删账号复活。
      deleted:(typeof TOMBSTONES!=='undefined'?TOMBSTONES.map(t=>t.phone):[])};
    await uploadJsonToDataFeishu(token,'approved_users.json',JSON.stringify(payload),cfg.approvedSub);
    // 迁移清理: 删除旧位置(数据区根)同名文件,防止读到陈旧审批结果
    try{
      const dataRoot=await getDataFolderToken(token);
      const olds=(await feishuListFiles(token,dataRoot)||[]).filter(f=>f.type==='file'&&f.name==='approved_users.json');
      for(const f of olds){
        await httpFetch(`https://open.feishu.cn/open-apis/drive/v1/files/${f.token}?type=file`,{method:'DELETE',headers:{Authorization:'Bearer '+token}});
      }
    }catch(e){console.warn('旧位置审批文件清理跳过:',e.message);}
    addSyncLog('审批结果已同步到飞书(审批结果/)','green');
    return true;
  }catch(err){
    console.error('Push approved users failed:',err);
    addSyncLog('审批结果同步失败: '+err.message,'red');
    return false;
  }
}

/**
 * 从云端拉取审批结果并合并到本地用户表 - V5.7增强
 * 同时服务于两个场景:
 *   1) pending组员登录时检查自己是否已被组长通过(原V5.3.1逻辑)
 *   2) 全量合并云端用户(新设备登录发现账号/多设备状态同步)
 * @param {Object} [userParam] - 指定用户(登录时state.currentUser尚未赋值)
 * @param {boolean} [fullMerge] - true=全量合并云端用户到本地(新设备登录用)
 * @returns {Promise<boolean>} 指定用户是否已被批准(fullMerge时返回是否拉取成功)
 */
async function pullApprovedStatusFromFeishu(userParam,fullMerge){
  const who=userParam||state.currentUser;
  const cfg=getFeishuCfg();
  if(!feishuCfgReady(cfg)||( !who&&!fullMerge))return false;
  try{
    const token=await getFeishuToken(cfg);
    // V5.7: 优先读新位置(审批结果/),回退旧位置(数据区根)
    let data=null;
    try{
      data=await downloadJsonFromDataFeishu(token,'approved_users.json',cfg.approvedSub);
    }catch(e){console.warn('新位置(审批结果)读取失败,回退旧位置:',e.message);}
    if(!data){
      try{data=await downloadJsonFromDataFeishu(token,'approved_users.json');}catch(e){console.debug('[ApprovalPull]旧位置(根)approved_users.json不存在(首次运行正常):',e.message)}
    }
    if(!data||!data.users)return false;
    // V10.24 问题2: 先并入云端删除名单(跨设备传播), 保证本轮循环即可拦截复活
    if(typeof mergeCloudTombstones==='function')mergeCloudTombstones(data.deleted);
    let me=null;
    for(const cu of data.users){
      if(!cu||!cu.phone)continue;
      const local=USERS.find(u=>u.phone===cu.phone);
      if(!local){
        // V10.24 问题2: 命中墓碑(本机注销或云端已标删)→ 拒绝把已删账号重新入库(根治"删除后复活")
        if(typeof isPhoneTombstoned==='function'&&isPhoneTombstoned(cu.phone))continue;
        // V5.7: 云端有而本地无(新设备/其他组长审批过)→合并入库,支撑跨设备登录
        // V10.18.0 反馈问题1(往期账号不可见): 往期版本注册账号云端status可能为空/旧值
        // (如'approved'/'normal'/'verified'), 旧逻辑只接纳active/pending/rejected,
        // 导致这些历史组员永不入库, 组长端"无法查看处理"。现将空/未知status归一为
        // active入库; 仅归一空/未知值, 绝不把pending/rejected误归一为active(防误显/误放行)。
        const LEGACY_OK = !cu.status || cu.status==='approved' || cu.status==='normal' || cu.status==='verified';
        if(cu.status==='active'||cu.status==='pending'||cu.status==='rejected'||LEGACY_OK){
          const norm = (cu.status==='active'||cu.status==='pending'||cu.status==='rejected') ? cu.status : 'active';
          State.addUser(Object.assign({}, cu, {status: norm})); // A3状态守卫
        }
      }else{
        // V10.15.11: 密码跨设备仲裁(账号级pw_ts取新者)——
        // 设备A改密已推云端(pw_ts新)→设备B拉取采纳新哈希,旧密码立即失效;
        // 本机刚改密未推成功(本机pw_ts新)→本机优先,不被云端旧哈希回滚。
        // V10.15.14: 严格大于改为大于等于——旧版本改密不写pw_ts(=0),
        // 云端pw_ts=0、本地pw_ts=0时 cuTs>loTs 为false,新密码永不被采纳,
        // 换设备登录必报"密码错误"。改为>=后,相等时以云端权威源为准(改密
        // 推送即上云,云端恒为最新真源),旧设备/新设备均能拿到新密码。
        // 安全性: 本机刚改密时本地pw_ts=Date.now()>云端旧pw_ts(0),
        // cuTs>=loTs为false,本地新密码不被回滚,推送的还是新密码。
        if(cu.password&&String(cu.password).indexOf('$')>=0&&String(cu.password)!==String(local.password||'')){
          const cuTs=Number(cu.pw_ts)||0,loTs=Number(local.pw_ts)||0;
          if(cuTs>=loTs){local.password=cu.password;local.pw_ts=cuTs;}
        }
        /* P0 脱敏: 透传云端 linkKey(新注册/迁移账号的连接键), 供本机回推与镜像匹配 */
        if(cu.linkKey&&String(cu.linkKey)!==String(local.linkKey||'')){local.linkKey=cu.linkKey;}
        // 本地已有: 云端状态更新时同步(仅状态与审批信息,密码以本地为准避免覆盖)
        // V10.17.0: rejected状态同步补齐——旧版只合并active,组长拒绝后组员端
        // 永远停在"审核中",申请被拒了都不知道(反馈问题1根因A)。现active与
        // rejected双向同步,与组长端applyApprovalRules的"已拒绝不复活"语义对齐。
        if(local.status!==cu.status&&(cu.status==='active'||cu.status==='rejected')){
          local.status=cu.status;
        }
      }
      if(who&&cu.phone===who.phone)me=cu;
    }
    saveUsers(USERS);
    if(fullMerge)return true;
    // V10.17.0: rejected落地检查——云端权威表里我是rejected而本地还不是,
    // 同步状态并触发"申请未通过"精准通知(旧版此场景返回false,组员盲猜)
    if(me&&me.status==='rejected'){
      const local=USERS.find(u=>u.phone===me.phone);
      if(local&&local.status!=='rejected'){
        local.status='rejected';
        saveUsers(USERS);
        if(typeof pushRegistrationRejectionNotice==='function')pushRegistrationRejectionNotice(local);
      }
      return false;
    }
    if(me&&me.status==='active'){
      const local=USERS.find(u=>u.phone===me.phone);
      if(local&&local.status!=='active'){
        local.status='active';
        saveUsers(USERS);
        showToast('🎉 您的注册申请已被组长通过,现已可正常使用');
        return true;
      }
      return local&&local.status==='active';
    }
    return false;
  }catch(err){return false;}
}

/**
 * 组长注册申请轮询器 - V5.3新增 / V5.7增强
 * 1) 登录成功后每60秒静默拉取一次,跨网络/跨设备也能及时收到申请
 * 2) V5.7: App从后台切回前台(resume)时立即拉取一次——组长切回APP即可秒收申请,
 *    不必等待最长60秒的轮询窗口(两台手机跨网络场景实测痛感最明显的等待)
 */
let pendingPollTimer=null;
function startPendingPolling(){
  if(pendingPollTimer)clearInterval(pendingPollTimer);
  pendingPollTimer=setInterval(()=>{
    if(state.currentUser&&state.currentUser.role==='admin'&&state.currentUser.status==='active'){
      pullPendingFromFeishu(true);
    }
  },60000);
  // V5.7: 前台切回立即拉取(去抖:10秒内重复resume不重复拉)
  if(!window.__tcgResumeBound){
    window.__tcgResumeBound=true;
    document.addEventListener('resume',()=>{
      if(state.currentUser&&state.currentUser.role==='admin'&&state.currentUser.status==='active'){
        const now=Date.now();
        if(now-(window.__tcgLastPullTs||0)>10000){
          window.__tcgLastPullTs=now;
          pullPendingFromFeishu(true);
        }
      }
    });
  }
}
function stopPendingPolling(){if(pendingPollTimer){clearInterval(pendingPollTimer);pendingPollTimer=null;}}

/**
 * ===================== V10.3 问题3/5.1: 组员账号存活守卫 =====================
 * 需求: 组长删除组员账号后,组员端必须立刻收到通知并退出应用。
 * 背景: 旧版deleteMember仅在组长本机删除并推送approved_users.json到飞书,
 *       组员端登录会话(tcg_session)与本地用户表(tcg_users)毫不知情,
 *       组员可无限期继续使用已删除的账号——账号生命周期出现"幽灵态"。
 * 方案: 组员登录后启动60秒轮询+resume即时核查,从飞书拉取云端权威用户表,
 *       发现①账号不在表中(被删除)或②status≠active(被停用)时,
 *       弹通知(本地通知插件可用时发系统通知)+清会话+强制退回登录页。
 * 防误判: 仅在云端用户表成功拉取且结构合法时判定;网络失败/云端无数据时
 *         跳过本轮,绝不因网络抖动误踢在线组员。
 */
let memberGuardTimer=null;
let memberGuardBusy=false;

/**
 * 拉取云端用户表并核查当前组员账号是否仍存活
 * @returns {Promise<boolean>} true=账号存活/本轮跳过; false=已判定账号被删并触发强制退出
 */
async function checkMemberAccountAlive(){
  if(!state.currentUser||state.currentUser.role!=='user')return true;
  if(memberGuardBusy)return true; // 上一轮未完成,跳过(防重入叠发请求)
  memberGuardBusy=true;
  try{
    const cfg=getFeishuCfg();
    if(!feishuCfgReady(cfg))return true; // 未配置同步:跳过(不误踢离线环境)
    const token=await getFeishuToken(cfg);
    // 优先新位置(审批结果/),回退旧位置(数据区根)——与pullApprovedStatusFromFeishu一致
    let data=null;
    try{data=await downloadJsonFromDataFeishu(token,'approved_users.json',cfg.approvedSub);}catch(e){console.debug('[ApprovalPull]新位置(审批结果/)approved_users.json不存在(回退旧位置):',e.message)}
    if(!data){
      try{data=await downloadJsonFromDataFeishu(token,'approved_users.json');}catch(e){console.debug('[ApprovalPull]旧位置approved_users.json也不存在(首次运行正常):',e.message)}
    }
    // 云端无有效用户表→本轮跳过,不能作为"账号已删"的证据
    if(!data||!Array.isArray(data.users)||!data.users.length)return true;
    const me=data.users.find(u=>u&&u.phone===state.currentUser.phone);
    if(me&&me.status==='active')return true; // 账号存活
    // ---- 账号已被组长删除或停用:判定成立,强制退出 ----
    const reason=me?'您的账号已被组长停用':'您的账号已被组长删除';
    await forceLogoutAsDeleted(reason);
    return false;
  }catch(err){
    console.warn('[组员守卫] 核查失败(下轮重试):',err&&err.message);
    return true; // 网络异常:跳过本轮
  }finally{
    memberGuardBusy=false;
  }
}

/**
 * 账号被删/停用后的强制退出:通知→清理→回登录页
 * @param {string} reason - 展示给用户的原因文案
 */
async function forceLogoutAsDeleted(reason){
  // 防重复触发(轮询与resume可能同秒命中)
  if(window.__tcgKicked)return;
  window.__tcgKicked=true;
  stopMemberGuardPolling();
  stopPendingPolling();
  // 清会话+本地账号记录,下次启动restoreSession直接失败回登录页
  localStorage.removeItem('tcg_session');
  // A3状态守卫: 删除走State API(按手机号)
  if(State.removeUser(state.currentUser.phone)){saveUsers(USERS);}
  // 系统级通知(应用在前台时插件会以内嵌横幅弹出,后台时走系统通知栏)
  leaderNotify('账号已删除',reason+',应用已退出,如需使用请联系组长重新开通。');
  state.currentUser=null;
  navReset();
  // 关闭全部弹层再回登录页,避免残留遮罩
  document.querySelectorAll('.modal-overlay.show').forEach(m=>m.classList.remove('show'));
  showScreen('screen-login');
  showToast(reason+',已退出应用');
}

/**
 * 启动组员账号存活守卫(登录成功/会话恢复时由组员角色触发)
 * 60秒周期轮询 + resume前台即时核查(与组长申请轮询同节奏)
 */
function startMemberGuardPolling(){
  if(memberGuardTimer)clearInterval(memberGuardTimer);
  memberGuardTimer=setInterval(()=>{
    if(!state.currentUser||state.currentUser.role!=='user'||window.__tcgKicked){
      stopMemberGuardPolling();
      return;
    }
    checkMemberAccountAlive();
  },60000);
  // resume即时核查(复用去抖窗口,10秒内重复resume不重复核查)
  if(!window.__tcgMemberResumeBound){
    window.__tcgMemberResumeBound=true;
    document.addEventListener('resume',()=>{
      if(state.currentUser&&state.currentUser.role==='user'&&!window.__tcgKicked){
        const now=Date.now();
        if(now-(window.__tcgMemberGuardTs||0)>10000){
          window.__tcgMemberGuardTs=now;
          checkMemberAccountAlive();
        }
      }
    });
  }
  // 启动即查一次(登录瞬间就校验,被删账号立即拦截)
  checkMemberAccountAlive();
}
function stopMemberGuardPolling(){if(memberGuardTimer){clearInterval(memberGuardTimer);memberGuardTimer=null;}}

/* V10.31.0: 备份防重入 —— 旧版连点「开始备份」会并发上传同名文件,
 * 飞书返回 1062005 版本冲突, 用户侧表现为"备份偶发失败"。 */
/* 说明: 本仓库的 E2E 沙箱按"命名块"抽取函数源码执行, 模块级声明与内部 helper
 * 都不在抽取范围内(实测会抛 ReferenceError), 因此防重入标志必须在函数内自包含地读写 window。 */

/* V10.31.2 需求1【时间显示统一用本机时区】
 * 云端列表 / 备份记录 / 同步日志里凡是给用户看的时间, 一律走这里。
 * 禁止再用 toISOString() —— 它是 UTC, 北京用户会看到比实际早 8 小时的时间,
 * 从而误判"哪份是最新备份"并恢复错档。 */
function _fmtLocalDT(v){
  const ms=Number(v)||0;
  if(ms<=0)return '时间未知';
  const d=new Date(ms);
  if(isNaN(d.getTime()))return '时间未知';
  const p=function(n){return (n<10?'0':'')+n;};
  return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+
    p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds());
}

/* 备份体量体检: 若把 base64 媒体塞进了 vehicles/users, JSON 会膨胀到几十 MB,
 * 上传必然超时甚至 OOM(用户反馈"同步媒体时崩溃"的同类成因), 提前告警而不是等失败。 */
function _backupSizeHint(size){
  if(size>16*1024*1024)return '⚠️ 备份体积 '+(size/1048576).toFixed(1)+'MB, 上传可能超时';
  if(size>4*1024*1024)return '备份体积 '+(size/1048576).toFixed(1)+'MB, 请保持网络稳定';
  return '备份体积 '+Math.max(1,Math.round(size/1024))+'KB';
}

async function doBackup(){
  if((typeof window!=='undefined'&&window.__tcgBackupBusy)){ showToast('备份正在进行，请稍候'); return; }
  const dest=document.querySelector('input[name="backup-dest"]:checked');
  const target=dest?dest.value:'local';
  const P=(typeof window!=='undefined'&&window.TCGProgress)?window.TCGProgress:null;
  try{if(typeof window!=='undefined')window.__tcgBackupBusy=true;}catch(e){};
  /* V10.31.2 需求1【备份文件名精确到秒】
   * 旧名只有日期(vehicle_backup_2026-12-15.json): 同一天备份两次就是两个同名文件,
   * 云端列表里只能靠大小/时间猜哪份是刚备份的; 恢复时点错就回到几小时前的数据。
   * 改用本地时区到秒, 同一天多次备份名字各不相同, 列表按时间倒序即可一眼选最新。
   * 注意: 不能用 toISOString().slice(0,10) 取日期 —— 那是 UTC 日期, 北京 00:00-08:00
   * 备份会写成"昨天", 与用户在界面上看到的日期差一天。 */
  const _bkNow=new Date();
  const _bkPad=function(n){return (n<10?'0':'')+n;};
  const _bkDate=_bkNow.getFullYear()+'-'+_bkPad(_bkNow.getMonth()+1)+'-'+_bkPad(_bkNow.getDate());
  const _bkTime=_bkPad(_bkNow.getHours())+_bkPad(_bkNow.getMinutes())+_bkPad(_bkNow.getSeconds());
  const filename=`vehicle_backup_${_bkDate}_${_bkTime}.json`;
  try{
    /* V10.32.2 彻查: 备份里可能含 base64 媒体与截图, 上传阶段只回调文本进度,
     * 旧的 240s 无进展看门狗会把正常上传判成超时并中止 —— 统一放宽到 600s。 */
    if(P)P.open({title:'备份数据',subtitle:'正在整理本地数据…',timeoutMs:600000,
      stages: target==='local'?'整理数据 写入本地'.split(' '):'整理数据 获取飞书凭据 上传备份'.split(' ')});
    /* V10.31.2 修复【云端备份无法恢复】
     * 旧代码写出的备份是 {version,timestamp,vehicleCount,vehicles,users},
     * **没有 type 字段**; 而 handleImportBackup 只认
     * type==='sync_config_backup' / 'vehicle_poweroff_backup' / 裸数组。
     * 现场后果: 从云端备份列表点"恢复"必然报"备份文件中没有车辆数据"——
     * 备份能生成、永远恢复不了, 就是用户说的"备份拉取依然有问题"。
     * 这里补上 type, 并附带媒体台账/回收站/删除队列快照, 避免恢复后
     * 媒体状态与备份时刻不一致(删掉的图复活、新增的图丢失)。 */
    let _mediaSnap=null;
    try{
      const _ML=(typeof MediaLibrary!=='undefined'&&MediaLibrary)?MediaLibrary:null;
      if(_ML){
        _mediaSnap={
          registry:(typeof _ML.registryRows==='function')?_ML.registryRows():{},
          /* 用 trashAll: 回收站里已彻底删除(purged)的记录也是媒体状态, 丢了会导致旧图复活 */
          trash:(typeof _ML.trashAll==='function')?_ML.trashAll():((typeof _ML.trashEntries==='function')?_ML.trashEntries():[]),
          deleteQueue:(typeof _ML.deleteQueueItems==='function')?_ML.deleteQueueItems():[]
        };
      }
    }catch(e){console.warn('[备份] 媒体快照采集跳过',e);}
    const backupData={
      type:'vehicle_poweroff_backup',
      version:'v'+APP_VERSION,
      timestamp:new Date().toISOString(),
      vehicleCount:VEHICLES.length,
      vehicles:VEHICLES,
      users:USERS
    };
    if(_mediaSnap)backupData.media=_mediaSnap;
    const jsonStr=JSON.stringify(backupData,null,2);
    const blob=new Blob([jsonStr],{type:'application/json'});
    if(P){ P.set(15,'已整理 '+VEHICLES.length+' 条车型 · '+_backupSizeHint(blob.size)); P.stage('整理数据','done'); }

    if(target==='local'){
      /* V10.6.0 问题3根因修复: 本地备份不再调起分享控件
       * 根因: 旧版本地备份走shareFile()——该函数职责是"分享到第三方",
       * 必然调起系统分享面板,与"本地备份=仅保存在本地对应文件夹"语义冲突。
       * 修复: 改走saveBlobToLocalFolder()直写「下载/太仓港断电指导」目录,
       * 全程无分享面板;保存成功提示具体目录,失败明确报错。 */
      if(P){ P.stage('写入本地','active'); P.set(45,'正在写入本地目录…'); }
      let saved=null, perr=null;
      try{ saved=await saveBlobToLocalFolder(blob,filename); }catch(e){ perr=e; }
      if(saved){
        /* 无 TCGProgress 时(旧缓存包/测试沙箱)必须有 toast 兜底, 否则"备份成功但零反馈" */
        if(P){ P.stage('写入本地','done'); P.success('本地备份完成','保存位置：'+saved.label+'/'+filename); }
        else showToast('本地备份完成：'+saved.label+'/'+filename);
        addBackupHistory('local',filename,VEHICLES.length,blob.size);
        addSyncLog(`本地备份完成 · ${VEHICLES.length}条 · ${saved.label}/`,'green');
      }else{
        const msg=perr&&perr.message?perr.message:'无法写入本地存储目录';
        if(P){ P.stage('写入本地','fail'); P.fail('本地备份失败', msg); }
        else showToast('本地备份失败：'+msg);
        addSyncLog('本地备份失败 · '+msg,'red');
      }
      return;
    }

    /* ---- 飞书云端备份 ---- */
    const cfg=getFeishuCfg();
    if(!feishuCfgReady(cfg,true)){
      if(P)P.fail('飞书配置未就绪','缺少 AppID/AppSecret，请先到「数据同步」页填写或使用官方安装包');
      return;
    }
    /* V5.7: 备份属用户操作数据,上传至"APP数据备份/备份文件"子文件夹,与项目产物彻底分离 */
    let lastErr=null;
    for(let attempt=0;attempt<2;attempt++){
      try{
        if(P){ P.stage('获取飞书凭据', attempt?'active':'done'); P.set(attempt?55:35, attempt?'凭据缓存失效，正在重新获取…':'正在获取飞书访问凭据…'); }
        const token=await getFeishuToken(cfg, attempt);
        if(attempt)invalidateDataFolderCache();
        if(P){ P.stage('获取飞书凭据','done'); P.stage('上传备份','active'); P.set(attempt?70:60,'正在上传备份到飞书云盘…'); }
        const up=await httpUploadFile({token,fileName:filename,folderToken:await getDataSubFolderToken(token,cfg.backupSub),blob});
        // V10.22 修复: 飞书业务错误码(权限/文件名/父目录失效等)是"返回"而非"抛错",
        // 必须显式校验, 否则真失败也弹「备份完成」假成功
        if(up&&up.code!==undefined&&up.code!==0)throw new Error(up.msg||up.code||'上传失败');
        if(P){ P.stage('上传备份','done'); P.success('云端备份完成','已存入 APP数据备份/备份文件/'+filename); }
        else showToast('云端备份完成：'+filename);
        addBackupHistory('feishu',filename,VEHICLES.length,blob.size);
        addSyncLog(`飞书备份完成 · ${VEHICLES.length}条 · ${filename}`,'green');
        return;
      }catch(e2){
        /* V10.31.0: 重试分支保留第二次(更接近真实原因)的错误, 不再用首次泛化错误覆盖 */
        const err=e2;
        lastErr=err;
        // V5.7: 缓存失效自愈重试一次(第二次仍失败则如实报错)
      }
    }
    const _beMsg=lastErr&&lastErr.message?lastErr.message:String(lastErr);
    if(P){ P.stage('上传备份','fail'); P.fail('云端备份失败', _beMsg); }
    else showToast('云端备份失败：'+_beMsg);
    addSyncLog('飞书备份失败: '+(lastErr&&lastErr.message?lastErr.message:String(lastErr)),'red');
  }catch(e){
    if(P)P.fail('备份失败', e); else showToast('备份失败：'+((e&&e.message)||e));
    addSyncLog('备份异常: '+(e&&e.message?e.message:String(e)),'red');
  }finally{
    try{if(typeof window!=='undefined')window.__tcgBackupBusy=false;}catch(e){};
  }
}

// ===================== SYNC =====================
function loadFeishuConfig(){
  // V10.18.0: 启动时把本地 version.json 的 feishuConfig(含chatId)缓存到
  // localStorage 的 tcg_version_feishu_config,供 notifyRegistrationResult 读取飞书群
  // 通知 chatId(零配置生效)。此前该键从未被写入,导致 version.json.chatId 形同虚设,
  // 组长拒绝注册时群通知永远静默跳过(反馈问题1根因之一)。
  if(!window.__tcgFeishuCfgCached){
    window.__tcgFeishuCfgCached=true;
    try{
      if(typeof fetch==='function'){
        fetch('version.json',{cache:'no-store'}).then(r=>r.ok?r.json():null).then(j=>{
          if(j&&j.feishuConfig){
            const prev=JSON.parse(localStorage.getItem('tcg_version_feishu_config')||'{}');
            const merged=Object.assign({},prev,j.feishuConfig);
            localStorage.setItem('tcg_version_feishu_config',JSON.stringify(merged));
          }
        }).catch(()=>{});
      }
    }catch(e){/* 离线/不可达忽略 */}
  }
  /* V10.14.1 修复【组员端"飞书配置不完整"误报】: 配置解析改走 getFeishuCfg() 统一出口。
   * 根因: 此处直读 localStorage——组员端本地从未保存过 feishu_config,appSecret 恒取
   * DEFAULT_FEISHU_CONFIG 空串 → cfgReady 恒 false → 三色横幅误报"未注入同步凭据";
   * getFeishuCfg() 优先消费构建期注入秘钥的闭包缓存(_INJECTED_SECRETS_CACHE),
   * 组员零配置场景仍返回完整可用配置(与 syncPendingToFeishu 等8处既有出口对齐)。 */
  const cfg=getFeishuCfg();
  // 安全+UX保留: Secret 输入框仅回显用户手动保存值(注入秘钥只在闭包内存中供同步
  // 链路使用,不落DOM可读值);interval 为用户偏好(数字类型不参与秘钥解析),保留回显
  const saved=JSON.parse(localStorage.getItem('feishu_config')||'{}');
  const a=document.getElementById('feishu-appid');if(a)a.value=cfg.appId||'';
  const s=document.getElementById('feishu-secret');if(s)s.value=saved.appSecret||'';
  const f=document.getElementById('feishu-folder');if(f)f.value=cfg.folder||'';
  const iv=document.getElementById('feishu-interval');if(iv)iv.value=saved.interval||cfg.interval||30;
  const st=document.getElementById('feishu-status');
  // --- V10.14.0 修复C【组员零配置横幅】: 按角色+配置就绪度显横幅 ---
  const banner = document.getElementById('feishu-role-banner');
  const isMemberNow = state.currentUser && state.currentUser.role !== 'admin';
  const cfgReady = !!(cfg.appId && cfg.appSecret);
  // 横幅与输入框样式(零配置提示)
  if(banner){
    banner.classList.remove('hidden');
    if(isMemberNow){
      if(cfgReady){
        banner.className = 'mb-3 rounded-xl px-3 py-2.5 text-xs leading-relaxed border border-green-200 bg-green-50 text-green-700';
        banner.innerHTML = '<span class="font-semibold">✅ 组员账号：云端配置已内置，无需手动填写</span><br>安装包已加密注入飞书同步凭据，可直接从「数据同步」页面拉取组长发布的最新车辆手册。<span class="text-green-600">若同步失败请更新至最新官方安装包。</span>';
      }else{
        banner.className = 'mb-3 rounded-xl px-3 py-2.5 text-xs leading-relaxed border border-amber-200 bg-amber-50 text-amber-700';
        banner.innerHTML = '<span class="font-semibold">⚠️ 组员账号：当前安装包未注入同步凭据</span><br>请前往<span class="font-medium">Release 下载官方签名安装包</span>重新安装（无需注册新账号）。未签名开发构建/手动安装的调试 APK 不含云端凭据，将无法拉取云端车辆数据。';
      }
    }else{
      // 组长/未登录: 仍然显示一段简短说明,不打扰
      banner.className = 'mb-3 rounded-xl px-3 py-2.5 text-xs leading-relaxed border border-blue-200 bg-blue-50 text-blue-700';
      banner.innerHTML = '<span class="font-semibold">🛠 组长管理员设置区：</span>此处可切换飞书应用（自建租户场景）。普通组员无需修改本页任何内容，安装包已内置默认同步凭据。';
    }
  }
  // 组员端：AppSecret/Token输入框改为只读(视觉+交互不可编辑),保存按钮隐藏
  const inputs = [a, s, f];
  const saveBtn = document.querySelector('button[onclick="saveFeishuConfig()"]');
  inputs.forEach(inp => {
    if(!inp) return;
    if(isMemberNow){ inp.setAttribute('readonly','readonly'); inp.classList.add('bg-gray-100','cursor-not-allowed'); inp.classList.remove('focus:border-blue-500'); }
    else{ inp.removeAttribute('readonly'); inp.classList.remove('bg-gray-100','cursor-not-allowed'); inp.classList.add('focus:border-blue-500'); }
  });
  if(iv){
    if(isMemberNow){ iv.setAttribute('disabled','disabled'); iv.classList.add('bg-gray-100','cursor-not-allowed'); }
    else{ iv.removeAttribute('disabled'); iv.classList.remove('bg-gray-100','cursor-not-allowed'); }
  }
  if(saveBtn){
    if(isMemberNow){ saveBtn.classList.add('hidden'); }
    else{ saveBtn.classList.remove('hidden'); }
  }
  if(st)st.textContent=_feishuStatusText(cfg);
  const cv=document.getElementById('sync-cloud-ver');
  /* V10.35.24 需求1: 原来只看 appId 就写"已连接", 与自检的"AppSecret 缺失"直接打架,
   * 现场会认定自检坏了。云连接文案同样要求凭据完整。 */
  if(cv){
    if(feishuCfgReady(cfg,false)) cv.textContent='已连接 · v'+APP_VERSION;
    else if(cfg&&cfg.appId) cv.textContent='未连接 · 缺 App Secret';
    else cv.textContent='未连接';
  }
}

/**
 * 飞书配置状态三态文案(V10.35.24 需求1)
 * 旧文案只有"已配置 ✓ / 未配置"两态, 而 appId 常由内置默认补齐、Secret 才是真正门槛,
 * 于是出现"界面显示已配置 ✓、同步自检显示 AppSecret 缺失"的自相矛盾。
 */
function _feishuStatusText(cfg){
  if(feishuCfgReady(cfg,false)) return '飞书账号已配置 ✓';
  if(cfg&&cfg.appId) return '仅 AppID 可用 · 缺 App Secret（备份/大文件同步不可用）';
  return '未配置飞书账号';
}

function saveFeishuConfig(){
  // V10.14.0 修复C-深度防御: 组员账号禁止写入飞书配置(即使前端被调试验证绕过)
  // 组员写入会污染localStorage,使getFeishuCfg的pick()优先取错值并遮蔽注入秘钥缓存
  if(state.currentUser && state.currentUser.role!=='admin'){
    showToast('组员账号无需手动配置飞书同步，已内置官方凭据');
    return;
  }
  const appId=document.getElementById('feishu-appid').value.trim();
  const appSecret=document.getElementById('feishu-secret').value.trim();
  const folder=document.getElementById('feishu-folder').value.trim();
  const interval=parseInt(document.getElementById('feishu-interval').value)||30;
  if(!appId||!appSecret){showToast('请填写飞书 App ID 和 App Secret');return;}
  // V10.14.0 修复C: 写入_writer='admin'标记,getFeishuCfg在成员端识别此配置是可信的
  // V10.16.3: appSecret 加密存储为 appSecretEnc, 不写明文
  const encSecret = (typeof _encryptSecret === 'function') ? _encryptSecret(appSecret) : appSecret;
  const cfg={appId,appSecretEnc:encSecret,folder,interval,updatedAt:new Date().toISOString(),_writer:'admin'};
  localStorage.setItem('feishu_config',JSON.stringify(cfg));
  const st=document.getElementById('feishu-status');
  if(st)st.textContent=_feishuStatusText(getFeishuCfg());
  const cv=document.getElementById('sync-cloud-ver');
  if(cv)cv.textContent='已连接 · v'+APP_VERSION;
  showToast('飞书配置已保存');
  addSyncLog('飞书账号配置已更新','blue');
}

/**
 * 获取飞书Token - 支持自动重试 + 原生HTTP(V5.3)
 * @param {Object} cfg - 飞书配置
 * @param {number} retries - 重试次数
 * @returns {Promise<string>} tenant_access_token
 */
async function getFeishuToken(cfg,retries){
  retries=retries||2;
  let lastErr;
  for(let i=0;i<=retries;i++){
    try{
      const data=await httpFetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:{app_id:cfg.appId,app_secret:cfg.appSecret}
      });
      if(data.tenant_access_token)return data.tenant_access_token;
      lastErr=new Error('飞书认证失败: '+(data.msg||''));
    }catch(e){
      lastErr=e;
      console.warn('飞书Token获取失败,重试'+(i+1)+'/'+(retries+1)+':',e.message);
      if(i<retries)await new Promise(r=>setTimeout(r,1000*(i+1)));
    }
  }
  throw lastErr;
}

/**
 * 上传JSON到飞书指定文件夹 - 底层通用函数(V5.3)
 * @param {string} token - tenant_access_token
 * @param {string} folderToken - 目标文件夹token
 * @param {string} docName - 文件名
 * @param {string} jsonStr - JSON字符串
 */
async function uploadJsonToFolder(token,folderToken,docName,jsonStr){
  /* V10.31.2 关键修复【"先删后传"会把云端唯一副本删空】
   * 旧实现: 上传前把同名旧文件全部 DELETE, 再传新版。
   * 现场后果(实测可复现): 弱网/群空间限流时 3 次上传全失败, 云端从
   * "有上一版数据"直接变成"一条都没有", 拉取端报"云端无数据", 组员端丢库;
   * 媒体台账(media_registry.json)、删除队列也走同一函数, 被清空后
   * 表现为"删除没同步到云端""媒体登记表回滚成 1 条"。
   * 新顺序: 先记下旧档 token -> 上传新档 -> 成功后只删旧档 token。
   * 上传失败则云端旧档原样保留, 抛错由上层提示本次失败, 下次重试即可。 */
  let oldTokens=[];
  try{
    oldTokens=(await feishuListFiles(token,folderToken)||[])
      .filter(f=>f.name===docName)
      .map(f=>f.token)
      .filter(Boolean);
  }catch(e){console.warn('读取云端旧档列表跳过',e);}
  // 上传新文件,支持重试
  let lastErr;
  for(let attempt=0;attempt<3;attempt++){
    try{
      const blob=new Blob([jsonStr],{type:'application/json'});
      const upData=await httpUploadFile({token,fileName:docName,folderToken,blob});
      if(upData.code!==0&&upData.code!==undefined)throw new Error(upData.msg||'上传失败');
      lastErr=null;
      break;
    }catch(e){
      lastErr=e;
      console.warn('上传失败,重试'+(attempt+1)+'/3:',e.message);
      if(attempt<2)await new Promise(r=>setTimeout(r,1500*(attempt+1)));
    }
  }
  if(lastErr) throw lastErr;
  /* 上传已成功, 再清理本次上传前存在的同名旧档(历史多档堆积一并收敛)。
   * 只按"上传前快照"删除, 不会误删刚传的新档; 失败仅告警, 不影响本次结果。 */
  for(const ft of oldTokens){
    try{
      await httpFetch(`https://open.feishu.cn/open-apis/drive/v1/files/${ft}?type=file`,{method:'DELETE',headers:{Authorization:'Bearer '+token}});
    }catch(e){console.warn('清理云端旧档失败(不阻断)',e&&e.message);}
  }
  return true;
}

/**
 * 从飞书指定文件夹下载JSON - 底层通用函数(V5.3)
 * @param {string} token - tenant_access_token
 * @param {string} folderToken - 目标文件夹token
 * @param {string} docName - 文件名
 */
async function downloadJsonFromFolder(token,folderToken,docName){
  const files=await feishuListFiles(token,folderToken);
  if(!files)throw new Error('获取文件列表失败');
  // V5.3.2防御性修复: 产物区可能存在同名多档(历史同步缺陷遗留),
  // 飞书列表接口不保证返回顺序, find取首个会不确定地命中旧档;
  // 改为取 modified_time 最新一份, 与"保留最新"的清理约定一致
  const matches=files.filter(f=>f.name===docName);
  if(!matches.length)return null;
  const target=matches.reduce((a,b)=>((parseInt(b.modified_time||0,10)||0)>(parseInt(a.modified_time||0,10)||0)?b:a));
  return downloadJsonByFileToken(token,target.token);
}

/**
 * 按 file token 下载并解析 JSON(V10.28.4)
 * 为什么需要: 备份目录存在同名多档(如 vehicle_backup_2026-10-03.json 两份),
 * 按文件名取 modified_time 最新那份会永远命中新的, 恢复不到较早副本;
 * 云端备份恢复因此按 token 精确定位。
 */
async function downloadJsonByFileToken(token,fileToken){
  // 统一的健壮JSON解析: 兼容 原生插件自动解析对象 / 字符串(含UTF-8 BOM) / ArrayBuffer(二进制流按UTF-8解码)
  // 修复: 中文JSON经原生HTTP下载后字符串错乱/解析失败被误报为"云端无数据"
  const robustParse=(raw)=>{
    if(raw==null)return null;
    if(typeof raw==='object'&&!(raw instanceof ArrayBuffer)&&!(raw instanceof Uint8Array))return raw;
    let text=raw;
    if(raw instanceof ArrayBuffer||raw instanceof Uint8Array)text=new TextDecoder('utf-8').decode(raw);
    if(typeof text!=='string')return null;
    if(text.charCodeAt(0)===0xFEFF)text=text.slice(1);// 去BOM
    text=text.replace(/^\uFEFF/,'').trim();
    if(!text)return null;
    return JSON.parse(text);
  };
  // 原生HTTP下载
  // V10.9.0: 增加timeout:120秒——视频分离上传后JSON虽已轻量化,但弱网下仍需防无限挂起
  if(window.cordova&&window.cordova.plugin&&window.cordova.plugin.http){
    return await new Promise((resolve,reject)=>{
      window.cordova.plugin.http.sendRequest(`https://open.feishu.cn/open-apis/drive/v1/files/${fileToken}/download`,{method:'GET',headers:{Authorization:'Bearer '+token},responseType:'text',timeout:120},res=>{
        try{resolve(robustParse(res.data));}catch(e){reject(new Error('数据解析失败(编码异常): '+e.message));}
      },err=>{
        const msg=String(err.error||'下载失败');
        reject(new Error(msg.includes('timeout')||msg.includes('timed out')?'数据下载超时(120s),请检查网络后重试':msg));
      });
    });
  }
  // V10.9.0: fetch路径增加AbortController超时——浏览器fetch默认无超时,弱网下可能永久挂起
  // V10.15.10: 改用fetchSignalSafe垫片(signal跨realm兼容,超时语义不变)
  try{
    const dlRes=await fetchSignalSafe(`https://open.feishu.cn/open-apis/drive/v1/files/${fileToken}/download`,{headers:{Authorization:'Bearer '+token}},120000);
    if(!dlRes.ok)throw new Error('下载HTTP '+dlRes.status);
    const dlText=await dlRes.text();
    return robustParse(dlText);
  }catch(e){
    if(e.name==='AbortError')throw new Error('数据下载超时(120s),请检查网络后重试');
    throw e;
  }
}

/**
 * 上传JSON到"APP数据备份"指定分类子文件夹 - V5.7数据分仓
 * @param {string} token - tenant_access_token
 * @param {string} docName - 文件名
 * @param {string} jsonStr - JSON字符串
 * @param {string} [subName] - 分类子文件夹名(注册申请/审批结果/同步数据/备份文件),空=数据区根
 * @returns {Promise<boolean>} 是否成功
 */
async function uploadJsonToDataFeishu(token,docName,jsonStr,subName){
  let folderToken=subName?await getDataSubFolderToken(token,subName):await getDataFolderToken(token);
  if(!folderToken)throw new Error('数据文件夹不可用');
  try{
    return await uploadJsonToFolder(token,folderToken,docName,jsonStr);
  }catch(e){
    // V5.7自愈: 缓存token失效(换应用/文件夹重建)时清缓存重试一次
    console.warn('上传失败,失效缓存重试:',e.message);
    invalidateDataFolderCache();
    folderToken=subName?await getDataSubFolderToken(token,subName):await getDataFolderToken(token,true);
    if(!folderToken)throw new Error('数据文件夹不可用');
    return await uploadJsonToFolder(token,folderToken,docName,jsonStr);
  }
}

/**
 * 从"APP数据备份"指定分类子文件夹下载JSON - V5.7数据分仓
 * @param {string} token - tenant_access_token
 * @param {string} docName - 文件名
 * @param {string} [subName] - 分类子文件夹名,空=数据区根
 * @returns {Promise<Object|null>} 解析后JSON,未找到返回null
 */
async function downloadJsonFromDataFeishu(token,docName,subName){
  let folderToken=subName?await getDataSubFolderToken(token,subName):await getDataFolderToken(token);
  if(!folderToken)throw new Error('数据文件夹不可用');
  try{
    return await downloadJsonFromFolder(token,folderToken,docName);
  }catch(e){
    console.warn('下载失败,失效缓存重试:',e.message);
    invalidateDataFolderCache();
    folderToken=subName?await getDataSubFolderToken(token,subName):await getDataFolderToken(token,true);
    if(!folderToken)throw new Error('数据文件夹不可用');
    return await downloadJsonFromFolder(token,folderToken,docName);
  }
}

/* ===================== V10.15.6 账号级字段选项云同步 =====================
 * 遗留风险#3(V10.15.5): 字段选项(断电位置/钥匙处理方式/断电步骤)用户增删改
 * 仅持久化到 localStorage['tcg_field_options'], 换机/重装后不共享。
 * 方案: 走飞书「偏好设置」子目录 field_options.json, 组长端增删改后自动上传,
 *       组长/组员登录或拉取数据时下载覆盖本地——账号级共享, 跨设备闭环。
 * 权限: 仅组长(admin)上传; 全员可下载(只读,组员端本就不展示编辑入口)。
 * 文件: {type:'field_options', appVersion, updatedBy, updatedAt,
 *        options:{position[],keyframe[],keycontainer[],step[]}} (快照式全量)。 */
const FIELD_OPTION_CLOUD_FILE='field_options.json';

/**
 * 上传字段选项到飞书「偏好设置」子目录(V10.15.6)
 * 仅组长且已登录、字段选项已初始化时上传; 失败静默(数据保留本地,下次改动重试)。
 * @returns {Promise<boolean>} 是否成功
 */
async function uploadFieldOptionsToFeishu(){
  const cfg=getFeishuCfg();
  if(!feishuCfgReady(cfg))return false;
  // 仅组长上传; state未初始化(未登录)视为不可上传
  if(typeof state==='undefined'||!state.currentUser||state.currentUser.role!=='admin')return false;
  if(typeof FIELD_OPTIONS==='undefined'||!FIELD_OPTIONS)return false; // 尚未初始化
  try{
    const token=await getFeishuToken(cfg,2);
    const payload={
      type:'field_options',
      appVersion:'v'+APP_VERSION,
      updatedBy:(state.currentUser&&state.currentUser.name)||'组长',
      updatedAt:new Date().toISOString(),
      options:JSON.parse(JSON.stringify(FIELD_OPTIONS))
    };
    await uploadJsonToDataFeishu(token,FIELD_OPTION_CLOUD_FILE,JSON.stringify(payload,null,2),cfg.prefSub);
    console.log('[字段选项云同步] 已上传:',cfg.prefSub+'/'+FIELD_OPTION_CLOUD_FILE);
    return true;
  }catch(err){
    console.warn('[字段选项云同步] 上传失败(保留本地):',err&&err.message);
    return false;
  }
}

/**
 * 下载字段选项(飞书「偏好设置」子目录, V10.15.6)
 * 未找到/格式非法返回 null; 网络失败返回 null(不抛异常, 静默降级)。
 * @returns {Promise<Object|null>} options:{position[],keyframe[],keycontainer[],step[]} 或 null
 */
async function downloadFieldOptionsFromFeishu(){
  const cfg=getFeishuCfg();
  if(!feishuCfgReady(cfg))return null;
  try{
    const token=await getFeishuToken(cfg,2);
    const data=await downloadJsonFromDataFeishu(token,FIELD_OPTION_CLOUD_FILE,cfg.prefSub);
    if(!data||data.type!=='field_options'||!data.options||typeof data.options!=='object')return null;
    return data.options;
  }catch(err){
    console.debug('[字段选项云同步] 云端无数据/拉取失败:',err&&err.message);
    return null;
  }
}

/**
 * 从云端拉取字段选项并应用到本地(V10.15.6)
 * 登录/会话恢复/同步拉取共用: 成功则覆盖本地自定义层(账号级共享), 无数据则静默保持现状。
 * @returns {Promise<boolean>} 是否成功应用
 */
async function syncFieldOptionsFromCloud(){
  const opts=await downloadFieldOptionsFromFeishu();
  if(opts&&typeof applyCloudFieldOptions==='function'){
    applyCloudFieldOptions(opts);
    console.log('[字段选项云同步] 已应用云端字段选项');
    return true;
  }
  return false;
}

/**
 * 从飞书下载JSON(项目根目录,兼容旧调用) - 增强版: 支持重试
 * @param {Object} cfg - 飞书配置
 * @param {string} docName - 文件名
 * @returns {Promise<Object|null>} 解析后的JSON对象
 */
async function downloadJsonFromFeishu(cfg,docName){
  const token=await getFeishuToken(cfg,2);
  let lastErr;
  for(let attempt=0;attempt<3;attempt++){
    try{
      return await downloadJsonFromFolder(token,cfg.folder,docName);
    }catch(e){
      lastErr=e;
      console.warn('下载失败,重试'+(attempt+1)+'/3:',e.message);
      if(attempt<2)await new Promise(r=>setTimeout(r,1500*(attempt+1)));
    }
  }
  throw lastErr;
}

/**
 * 下载同步数据(带位置迁移兼容) - V5.7数据分仓版
 * 读取优先级: ①"APP数据备份/同步数据"(V5.7新位置) ②"APP数据备份"根(V5.3.4-5.6)
 *           ③项目根目录(V5.3.3及更早历史位置)
 * 任何年代的云端数据都能读到,升级用户无感迁移
 * @param {Object} cfg - 飞书配置
 * @returns {Promise<Object|null>} 同步数据JSON,各处均无返回null
 */
async function downloadSyncDataMigrated(cfg){
  const token=await getFeishuToken(cfg,2);
  let lastErr;
  for(let attempt=0;attempt<3;attempt++){
    try{
      let data=null;
      try{
        data=await downloadJsonFromDataFeishu(token,'vehicle_sync_data.json',cfg.syncSub);
      }catch(e){console.warn('新位置(同步数据/)读取失败,回退:',e.message);}
      if(!data){
        try{data=await downloadJsonFromDataFeishu(token,'vehicle_sync_data.json');}catch(e){console.debug('[SyncDownload]旧位置vehicle_sync_data.json不存在(回退):',e.message)}
      }
      if(!data)data=await downloadJsonFromFolder(token,cfg.folder,'vehicle_sync_data.json');
      return data;
    }catch(e){
      lastErr=e;
      console.warn('同步数据下载失败,重试'+(attempt+1)+'/3:',e.message);
      if(attempt<2)await new Promise(r=>setTimeout(r,1500*(attempt+1)));
    }
  }
  throw lastErr;
}

/* ===================== V10.6.0 问题4: 车辆照片分离上传 =====================
 * 根因: 组长本地新增车辆时,现场拍摄的照片以base64 dataURL存于photoPaths。
 *   旧版doSyncUpload把整个VEHICLES(含数MB/张的base64)直接JSON化上传——
 *   ①单张照片2-5MB,两三张即让JSON膨胀到10MB+,飞书上传超时/失败,
 *     表现为"新增数据无法同步到飞书";
 *   ②即使侥幸传成功,组员拉取的JSON也巨大无比,下载解析缓慢易断。
 * 方案: 上传前把dataURL照片分离——降采样归一为JPEG→单独上传至云端
 *   "APP数据备份/vehicle_images"目录→photoPaths原位替换为云端相对路径
 *   (与内置数据同构)→JSON只含轻量路径。组员拉取后走既有
 *   imgFromFeishuCloud展示链,照片自然可见,数据闭环。
 * 幂等: 文件名=车辆id+序号+内容哈希,重复上传命中云端同名文件即跳过,
 *   不产生冗余副本;本地photoPaths同步替换并持久化,二次上传零流量。 */

/** djb2字符串哈希(文件名去重标识,非安全用途) */
function _strHashDjb2(str){
  let h=5381;
  for(let i=0;i<str.length;i++){h=((h<<5)+h+str.charCodeAt(i))>>>0;}
  return h;
}

/**
 * 照片上传前归一化: 任意格式dataURL→长边≤maxEdge的JPEG dataURL
 * 统一JPEG既控制体积(原图2-5MB→约150-300KB),又规避飞书对webp的兼容问题
 * @param {string} dataUrl - 原始照片dataURL
 * @param {number} [maxEdge=1280] - 长边像素上限
 * @returns {Promise<string>} JPEG dataURL,失败时原样返回
 */
async function _normalizePhotoForUpload(dataUrl,maxEdge){
  try{
    const img=await new Promise((res,rej)=>{const i=new Image();i.onload=()=>res(i);i.onerror=()=>rej(new Error('decode'));i.src=dataUrl;});
    const limit=maxEdge||2560;
    const scale=Math.min(limit/Math.max(img.width,1),limit/Math.max(img.height,1),1);
    const c=document.createElement('canvas');
    c.width=Math.max(1,Math.round(img.width*scale));
    c.height=Math.max(1,Math.round(img.height*scale));
    c.getContext('2d').drawImage(img,0,0,c.width,c.height);
    return c.toDataURL('image/jpeg',0.9);
  }catch(e){
    console.warn('[同步]照片归一化失败,原样上传:',e.message||e);
    return dataUrl;
  }
}

/**
 * 分离上传全部车辆中的base64照片至飞书vehicle_images目录
 * 上传成功的照片其photoPaths原位替换为'vehicle_images/文件名'(与内置数据同构)
 * @param {string} token - tenant_access_token
 * @param {Array} vehicles - 车辆数组(原地修改photoPaths)
 * @returns {Promise<{replaced:number,uploaded:number,failed:number,skipped:number}>} 统计
 *   replaced=本地路径被重写(base64→云端路径,含跳过项); uploaded=真正新上传云端的项数
 */
/**
 * V10.31.0 崩溃治理: 媒体上传"项间让位"
 * 背景(用户第17条「同步数据媒体时有时崩溃」): 照片/视频按 base64 串行上传,
 *   每项都要临时构造 atob 二进制串 + Uint8Array + Blob,峰值可达数百 MB;
 *   旧实现循环体之间没有任何让出点,上一项的临时对象引用未断、GC 又拿不到
 *   执行窗口,连续多张/多段时内存单调爬升,最终 WebView 直接 OOM 崩溃(非 JS 报错,
 *   所以现有 window.onerror / unhandledrejection 捕获不到,用户只看到"闪退")。
 * 处理: 每项结束显式断开大对象引用 + 让出一次宏任务,给 GC 回收窗口。
 */
function _mediaYield(){
  return new Promise(function(resolve){ setTimeout(resolve,0); });
}

/* ===========================================================
 * V10.35.0 车型详情媒体「COS 优先」写入策略（三向同步一致性的服务端侧前提）
 * -----------------------------------------------------------
 * 事故/缺陷背景（安卓模拟器三向实测）：
 *  - 测试一（车型详情新增照片/视频）同步后 media_*.json 里是 vehicle_images/...、
 *    vehicle_videos/... 飞书相对路径，COS 里一个对象都没有；
 *  - 同一批媒体在资源库按车型能查到，但云端状态是"待入库"、缩略图"加载失败"；
 *  - 资源库上传（prefer:'cos'）因 STS 401 全部回退飞书，COS 同样为空；
 *  - 于是"车型详情 → 资源库 → COS"这条链只在飞书侧闭环，COS 永远落后一步。
 * 结果：换机/组员端拿不到同一份媒体，COS 页看不到自己刚传的东西，三向看似都"有"却互不一致。
 *
 * 修法（不改数据模型，只改落点优先级）：
 *  1) COS 就绪时，车型详情新增媒体一律先落 COS（与资源库上传同一 key 规则），
 *     成功后写回 media-library/baseline/... key 并登记 source='upload-cos'；
 *  2) COS 不可用/失败 → 保留原有飞书上传路径（不阻断，不丢文件）；
 *  3) 连续 2 次失败即熔断，本次同步内剩余文件直接走飞书，避免每张图都白跑一次 STS。
 * =========================================================== */
var _SYNC_COS_MEMO = { fails: 0 };
function _syncCosMemoReset() { _SYNC_COS_MEMO.fails = 0; }
function _syncCosReady() {
  if (_SYNC_COS_MEMO.fails >= 2) return false;   // 已熔断
  try {
    var UC = (typeof UploadCenter !== 'undefined' && UploadCenter && typeof UploadCenter.upload === 'function') ? UploadCenter : null;
    if (UC && typeof UC.cosReady === 'function') return !!UC.cosReady();
    if (typeof MediaLibrary !== 'undefined' && MediaLibrary && typeof MediaLibrary._cosReady === 'function') return !!MediaLibrary._cosReady();
  } catch (e) { /* 判定失败即视为不可用，回退飞书 */ }
  return false;
}
function _syncCosMark(ok) {
  if (ok) { _SYNC_COS_MEMO.fails = 0; return; }
  _SYNC_COS_MEMO.fails++;
}

/* 车型详情媒体上 COS：与资源库上传共用 key 规则与登记格式，保证两端口径完全一致。
 * @returns {{ok:boolean,path:string,error:string}} 失败不抛错（由调用方回退飞书） */
async function _syncMediaToCos(opts) {
  var blob = opts.blob, kind = opts.kind, name = opts.name, v = opts.v, relPath = opts.relPath;
  try {
    var cosKey = '';
    if (window.TCG_COS && typeof window.TCG_COS.buildKey === 'function') {
      try {
        cosKey = (kind === 'video')
          ? window.TCG_COS.buildKey({ category: 'video', name: name, assetName: 'tcgv_' + opts.hash + '.mp4' })
          : window.TCG_COS.buildKey({ category: 'photo', relPath: relPath || '', name: name });
      } catch (_ke) { cosKey = ''; }
    }
    /* buildKey 缺失/旧包时用与飞书同构的相对路径兜底（list 前缀白名单允许 vehicle_images/ 等） */
    if (!cosKey) cosKey = (kind === 'video') ? ('media-library/baseline/tcgv_' + opts.hash + '.mp4') : (relPath || name);

    var UC = (typeof UploadCenter !== 'undefined' && UploadCenter && typeof UploadCenter.upload === 'function') ? UploadCenter : null;
    var r = UC ? await UC.upload({ blob: blob, name: name, kind: kind, prefer: 'cos', cosKey: cosKey, relPath: relPath || '' }) : null;
    var okFlag = !!(r && r.ok), path = (r && r.path) || cosKey;
    if (!okFlag) {
      /* UploadCenter 缺失（旧缓存/单块加载）时直连 COS，保证能力不退化 */
      await window.TCG_COS.upload({ key: cosKey, blob: blob, mime: (kind === 'video' ? 'video/mp4' : 'image/jpeg') });
      okFlag = true; path = cosKey;
    }
    if (!okFlag) throw new Error((r && r.error) || 'COS 上传失败');
    try {
      if (typeof MediaLibrary !== 'undefined' && MediaLibrary && MediaLibrary.registryAdd) {
        MediaLibrary.registryAdd({ path: path, kind: kind, vehicleId: v.id, display: v.display || '', source: 'upload-cos' });
      }
    } catch (_re) { console.warn('[同步]COS 媒体登记失败(对象已传,登记可下轮补齐):', _re && _re.message || _re); }
    _syncCosMark(true);
    return { ok: true, path: path, error: '' };
  } catch (e) {
    _syncCosMark(false);
    return { ok: false, path: '', error: (e && e.message) || String(e) };
  }
}

async function syncUploadVehiclePhotos(token,vehicles,onItem){
  /* V10.25.2 统计口径修复: 原 replaced 在 if/else 之外无条件自增,导致"云端命中跳过"的
   * 项也被计入上传数(2个待传项→日志"替换2 跳过2"=4次计数),对外提示(照片N张)与
   * 通知文件 photoCount 均虚报上传量。现拆分: replaced=本地路径被重写项数(幂等持久化
   * 判定用), uploaded=真正新上传项数(对外提示/统计用), 跳过项仅计 skipped。 */
  /* V10.31.0: 增加 errors(前3条失败原因), 供同步结果弹窗/日志定位"上云异常"根因 */
  const stat={replaced:0,uploaded:0,failed:0,skipped:0,errors:[]};
  // 预检: 是否存在待上传的base64照片(无则零开销直通)
  const pending=[];
  vehicles.forEach(v=>{
    (v.photoPaths||[]).forEach((p,i)=>{
      if(/^data:image\//i.test(p))pending.push({v,i});
    });
  });
  if(!pending.length)return stat;
  /* V10.35.5【三向测试回归修复】飞书目录不再是硬前置。
   * 旧实现无条件 getDataSubFolderToken(token,'vehicle_images'), 拿不到就抛错,
   * 于是"COS 就绪但飞书未配置"的机器上照片一张都传不出去(测试一的直接断点)。
   * 现在: 有 token 才准备飞书目录; 没有 token 且 COS 就绪时纯 COS 上传;
   * 两条通道都没有才抛错。 */
  let folder='';
  if(token){
    try{ folder=await getDataSubFolderToken(token,'vehicle_images'); }
    catch(e){ console.warn('[SyncUpload]飞书 vehicle_images 目录准备失败:',e.message||e); folder=''; }
  }
  const _cosReadyNow=(typeof _syncCosReady==='function')?_syncCosReady():false;
  if(!folder&&!_cosReadyNow)throw new Error('vehicle_images目录不可用');
  /* V10.25: 媒体按车型名分子目录存放(vehicle_images/<车型名>/文件)。
   * 单一真源 TCG_MEDIA_PATHS 在浏览器/Cordova 由 00-media-paths.js 挂载为裸全局,
   * 此处用 typeof 兜底:沙箱(单块加载)或旧环境不可见时自动降级为顶层扁平布局,
   * 保持对旧数据与旧客户端的向后兼容。 */
  const MP=(typeof TCG_MEDIA_PATHS!=='undefined'&&TCG_MEDIA_PATHS)?TCG_MEDIA_PATHS:null;
  // 云端已有文件清单(幂等判定: 同名即已上传过,跳过)。
  // V10.25: 三段式布局下文件位于车型子目录内,故需同时收集顶层与各子目录文件,
  //   否则幂等键失配→重复上传(云端冗余副本 + 组员端无谓流量)。
  /* V10.25.3(本次): 幂等键必须带"作用域"(车型子目录)。
   * 旧实现把所有子目录的文件名倒进同一个 Set, 于是 A 车型目录里的 image1.jpeg
   * 会让 B 车型的 image1.jpeg 被判为"已上传"而跳过 —— 该传的没传(缺失);
   * 若解析时又按名字命中 A 的文件, 就变成"显示别人的图"(张冠李戴)。
   * 现改为 key = "子目录名/文件名", 顶层文件 key = "文件名"(作用域为空)。 */
  const _cloudKey=(scope,name)=>(scope?scope+'/':'')+name;
  let cloudNames=new Set();
  const subFolderTokens={}; // 车型子目录名→token(首次列表时缓存,避免每个车型重复探测)
  /* V10.25.1: 目录列表缓存强制失效——feishuListFiles 内置 30s 缓存(_feishuListCache)。
   * 本函数处于"创建车型子目录→上传→按同名判定幂等"的写入路径上,若沿用创建前的
   * 陈旧(空)列表,会导致幂等键失配→重复上传(云端冗余副本+组员端无谓流量+配额浪费)。
   * 只失效本次涉及的目录键,保留其它目录缓存,不影响 99991400 限流治理的 QPS 收益。
   * 沙箱(单块加载)或旧环境无该缓存对象时静默跳过,仅退化为可能读到 30s 内旧数据。 */
  const _bustList=tk=>{try{if(typeof _feishuListCache!=='undefined'&&_feishuListCache)delete _feishuListCache['fl:'+tk];}catch(e){}};
  if(folder){ _bustList(folder); }
  if(folder)try{
    const topEntries=await feishuListFiles(token,folder);
    (topEntries||[]).forEach(f=>{if(f.type==='file')cloudNames.add(_cloudKey('',f.name));});
    for(const sub of (topEntries||[]).filter(f=>f.type==='folder')){
      if(!sub||!sub.token)continue;
      subFolderTokens[sub.name]=sub.token;
      try{
        _bustList(sub.token);
        (await feishuListFiles(token,sub.token)||[]).forEach(f=>{if(f.type==='file')cloudNames.add(_cloudKey(sub.name,f.name));});
      }catch(e2){console.warn('[SyncUpload]vehicle_images子目录列表跳过:',e2.message||e2);}
    }
  }catch(e){console.warn('[SyncUpload]vehicle_images云端列表API失败(全部降级为重传,幂等兜底):',e.message,e.stack)}
  // V10.25: 车型子目录 find-or-create(先查缓存→再创建)。任何一步失败均降级为顶层 folder,
  //   保证上传不因目录布局问题中断;沙箱/旧环境无真源时 MP 为 null 直接返回顶层。
  /* V10.25.1(本次): 车型子目录创建失败时**不再静默降级到顶层**。
   * 旧行为: 创建失败 → 返回顶层 token → 照片全部堆在 vehicle_images/ 根目录,
   *   正是"飞书端分布散乱"的直接来源(而且没有任何告警, 只有 console 一行)。
   * 新行为: 先重试(可能只是其他设备刚建好导致同名冲突) → 仍失败则抛错,
   *   由外层 catch 记为 failed 并保留本地 base64 下轮重试; 宁可这次没传,
   *   也不要在云端留下一个无法归属的散文件。 */
  async function _ensureVehicleSubFolder(subName){
    if(!folder)return '';            // V10.35.5: 飞书不可用(纯 COS 通道), 不建目录
    if(!MP||!subName)return folder;
    if(subFolderTokens[subName])return subFolderTokens[subName];
    for(let attempt=1;attempt<=2;attempt++){
      try{
        const cr=await httpFetch('https://open.feishu.cn/open-apis/drive/v1/files/create_folder',{
          method:'POST',
          headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
          body:JSON.stringify({name:subName,folder_token:folder})
        });
        const tk=(cr&&cr.data&&cr.data.token)||'';
        if(tk){subFolderTokens[subName]=tk;return tk;}
      }catch(e){
        console.warn('[SyncUpload]创建车型子目录失败(第'+attempt+'次):',e.message||e);
        /* 常见原因: 目录已存在(另一台设备刚创建) —— 重新列表确认一次 */
        try{
          _bustList(folder);
          const ents=await feishuListFiles(token,folder);
          const hit=(ents||[]).find(f=>f.type==='folder'&&f.name===subName);
          if(hit&&hit.token){subFolderTokens[subName]=hit.token;return hit.token;}
        }catch(e2){console.warn('[SyncUpload]复列目录失败:',e2.message||e2);}
      }
      await new Promise(r=>setTimeout(r,300));
    }
    throw new Error('车型子目录不可用(拒绝降级顶层以免云端散乱): '+subName);
  }
  const _total=pending.length; let _done=0;
  for(const {v,i} of pending){
    let raw=v.photoPaths[i];   // V10.31.0: let 以便上传后断开引用
    try{
      // V10.25: 定位/创建本车型子目录(失败降级顶层),照片上传至该目录
      const wantSub=(MP&&MP.folderNameForVehicle)?MP.folderNameForVehicle(v):'';
      const uploadFolderToken=await _ensureVehicleSubFolder(wantSub);
      /* V10.25.3: 幂等作用域跟随"实际落盘的目录" —— 子目录创建失败会降级到顶层,
       * 此时作用域必须为空, 否则会用子目录键去查顶层文件, 判定失效导致重复上传。 */
      const scopeName=(uploadFolderToken===folder)?'':wantSub;
      const norm=await _normalizePhotoForUpload(raw,2560);
      const mm=/^data:image\/(png|jpe?g|webp);base64,(.*)$/.exec(norm);
      if(!mm){stat.failed++;continue;}
      const hash=_strHashDjb2(mm[2]).toString(16);
      // V10.17.0: 按车型名称命名(用户需求4)——旧规则 user_v{id}_p{i}_{hash}.jpeg
      // 无法人工辨识,现改为 "车型名称_p{序号}_{hash}.jpeg"(保留短哈希防同名冲突,
      // 幂等语义不变: 同车同序同内容 → 同名文件,云端命中即跳过)。
      // 车型名经 _sanitizeFeishuFileName 清洗(上传时再洗一次,此处预清洗保证幂等键稳定)
      const baseName=_sanitizeFeishuFileName(v.display||('vehicle_'+v.id),60).replace(/\.[^.]+$/,'');
      const fileName=`${baseName}_p${i+1}_${hash}.jpeg`;
      /* V10.35.0: COS 优先落点。车型详情新增照片过去无条件走飞书, 导致同一批媒体
       * 在 COS 侧永远缺失(测试一: 资源库可见但 COS 无对象)。现在 COS 就绪即先传 COS。 */
      let cosPathInner='';
      if(cloudNames.has(_cloudKey(scopeName,fileName))){
        stat.skipped++; // 该车型目录下已有同内容照片,仅替换本地路径
      }else{
        // V10.31.0: Uint8Array 构造 Blob 后立即释放,避免 u8+Blob 双份常驻
        let u8=_b64ToU8(mm[2]);
        let blob=new Blob([u8],{type:'image/jpeg'});
        u8=null;
        if(_syncCosReady()){
          const _relP=(MP&&MP.photoRelPath&&wantSub)?MP.photoRelPath(wantSub,fileName):('vehicle_images/'+fileName);
          const _cr=await _syncMediaToCos({blob:blob,name:fileName,kind:'photo',v:v,relPath:_relP,hash:hash});
          if(_cr.ok){
            cosPathInner=_cr.path;
            stat.uploaded++;
          }else{
            /* COS 失败不阻断: 记原因(供结果弹窗定位)后继续走飞书, 文件不丢 */
            if(stat.errors.length<3)stat.errors.push((v.display||('车型'+v.id))+' 第'+(i+1)+'张 COS: '+_cr.error);
            console.warn('[同步]照片 COS 上传失败, 回退飞书:',_cr.error);
          }
        }
        if(!cosPathInner){
          /* V10.35.5: 飞书目录不可用(纯 COS 通道)时不要再尝试飞书上传,
           * 直接抛出可读原因, 让上层"保留本地 base64 下轮重试"的语义生效。 */
          if(!folder)throw new Error('飞书通道不可用(未配置 App Secret)，COS 上传失败，照片已保留本地待重试');
          // V10.10.0: 智能路由(小文件upload_all/超限自动分片),文件名先清洗
          const up=await httpUploadFileSmart({token,fileName:_sanitizeFeishuFileName(fileName),folderToken:uploadFolderToken,blob});
          blob=null;
          if(up&&up.code!==0&&up.code!==undefined){
            /* V10.31.0: 把飞书错误码翻译为可操作的中文(容量满/目录满/权限缺失等),
             * 旧实现只 throw 原始 msg, 用户只能看到"照片失败N项"却不知为何。 */
            let _hint='';
            try{if(typeof feishuErrText==='function')_hint=feishuErrText(up);}catch(_e){}
            throw new Error(_hint||up.msg||'照片上传失败');
          }
          cloudNames.add(_cloudKey(scopeName,fileName));
          stat.uploaded++; // ★仅真实新上传计入对外统计
        }
        blob=null;
      }
      if(cosPathInner){
        /* COS 托管: 写回对象 key。登记行 source='upload-cos' → mediaPhotoSrc 走 COS 直链,
         * 资源库行 cloudState 判为 present, 三端看到的是同一份对象。 */
        v.photoPaths[i]=cosPathInner;
      }else{
        v.photoPaths[i]='vehicle_images/'+fileName;
        // V10.25: 三段式覆盖写回(vehicle_images/<车型名>/<fileName>),与云端子目录布局一致;
        //   沙箱内TCG_MEDIA_PATHS不可见时保持上面的两段式,向后兼容旧数据与旧客户端。
        if(MP){
          const relFolder=MP.folderNameForVehicle(v);
          if(relFolder)v.photoPaths[i]=MP.photoRelPath(relFolder,fileName);
        }
      }
      stat.replaced++;
    }catch(e){
      stat.failed++;
      /* V10.31.0: 保留前3条真实原因, 供结果弹窗/同步日志展示 */
      if(stat.errors.length<3)stat.errors.push((v.display||('车型'+v.id))+' 第'+(i+1)+'张: '+(e.message||e));
      console.warn('[同步]照片上传失败(保留本地base64,下轮重试):',e.message||e);
    }finally{
      raw=null;                    // V10.31.0: 断开对整段 base64 的引用,GC 可立即回收
      _done++;
      if(typeof onItem==='function'){try{onItem(_done,_total,stat);}catch(_e){}}
      /* V10.31.0: 项间让位,抑制连续大图 OOM; helper 缺失(部分加载/旧沙箱)时退化为等价匿名让位 */
      if(typeof _mediaYield==='function'){await _mediaYield();}else{await new Promise(function(_r){setTimeout(_r,0);});}
    }
  }
  console.log(`[同步]照片分离上传完成: 新传${stat.uploaded} 跳过${stat.skipped} 失败${stat.failed}(本地路径重写${stat.replaced})`);
  return stat;
}

/**
 * V10.9.0 问题1: 车辆视频分离上传——与照片分离上传同构
 * 根因: V10.6.0仅分离了照片(base64→云端路径),视频仍以data:video/;base64,留在videoPaths。
 *   单段现场拍摄视频base64编码后常达10-50MB,JSON膨胀至数十MB——
 *   ①飞书upload_all虽能传(V10.8.0 multipart修复),但生成的JSON文件巨大,
 *     组员端download接口下载超时/内存溢出,表现为"收到通知但拉取失败";
 *   ②即使侥幸下载成功,JSON.parse在移动端WebView内存受限下直接OOM崩溃。
 * 方案: 上传前把data:video base64分离——直接转Blob→单独上传至云端
 *   "APP数据备份/vehicle_videos"目录→videoPaths原位替换为云端相对路径
 *   (与内置数据同构)→JSON只含轻量路径。组员拉取后走既有视频展示链。
 * 幂等: 文件名=车辆id+序号+内容哈希,重复上传命中云端同名文件即跳过,
 *   不产生冗余副本;本地videoPaths同步替换并持久化,二次上传零流量。
 * @param {string} token - tenant_access_token
 * @param {Array} vehicles - 车辆数组(原地修改videoPaths)
 * @returns {Promise<{replaced:number,uploaded:number,failed:number,skipped:number}>} 统计
 *   replaced=本地路径被重写(base64→云端路径,含跳过项); uploaded=真正新上传云端的项数
 */
async function syncUploadVehicleVideos(token,vehicles,onItem,onChunk){
  /* V10.25.2 统计口径修复: 与照片段同构——原 replaced 在 if/else 之外无条件自增,
   * "云端命中跳过"项同时计入 skipped 与 replaced,对外提示与通知虚报上传量。
   * 现拆分: replaced=本地路径被重写项数(幂等持久化判定用),
   *   uploaded=真正新上传项数(对外提示/统计用), 跳过项仅计 skipped。
   * V10.31.0: 增加 errors(前3条失败原因), 供同步结果弹窗/日志定位"上云异常"根因。 */
  const stat={replaced:0,uploaded:0,failed:0,skipped:0,errors:[]};
  // 预检: 是否存在待上传的base64视频(无则零开销直通)
  const pending=[];
  vehicles.forEach(v=>{
    (v.videoPaths||[]).forEach((p,i)=>{
      if(/^data:video\//i.test(p))pending.push({v,i});
    });
  });
  if(!pending.length)return stat;
  // V10.9.0: vehicle_videos目录(与vehicle_images并列,数据分仓)
  /* V10.35.5: 与照片段同构——飞书 token/目录不再是硬前置, COS 就绪即可独立上云。 */
  let folder='';
  if(token){
    try{ folder=await getDataSubFolderToken(token,'vehicle_videos'); }
    catch(e){ console.warn('[SyncUpload]飞书 vehicle_videos 目录准备失败:',e.message||e); folder=''; }
  }
  const _cosReadyNowV=(typeof _syncCosReady==='function')?_syncCosReady():false;
  if(!folder&&!_cosReadyNowV)throw new Error('vehicle_videos目录不可用');
  /* V10.25: 视频按车型名分子目录存放(vehicle_videos/<车型名>/文件)。
   * 单一真源 TCG_MEDIA_PATHS 在浏览器/Cordova 由 00-media-paths.js 挂载为裸全局,
   * 此处用 typeof 兜底:沙箱(单块加载)或旧环境不可见时自动降级为顶层扁平布局,
   * 保持对旧数据与旧客户端的向后兼容。 */
  const MP=(typeof TCG_MEDIA_PATHS!=='undefined'&&TCG_MEDIA_PATHS)?TCG_MEDIA_PATHS:null;
  // 云端已有文件清单(幂等判定: 同名即已上传过,跳过)。
  // V10.25: 三段式布局下文件位于车型子目录内,故需同时收集顶层与各子目录文件,
  //   否则幂等键失配→重复上传(云端冗余副本 + 组员端无谓流量)。
  let cloudNames=new Set();
  const subFolderTokens={}; // 车型子目录名→token(首次列表时缓存,避免每个车型重复探测)
  /* V10.25.1: 目录列表缓存强制失效——同照片段,写入路径上的幂等判定必须看到最新列表,
   * 否则创建子目录前的陈旧(空)列表会导致重复上传。仅失效本次涉及的目录键。 */
  const _bustList=tk=>{try{if(typeof _feishuListCache!=='undefined'&&_feishuListCache)delete _feishuListCache['fl:'+tk];}catch(e){}};
  if(folder){ _bustList(folder); }
  /* V10.31.0: 幂等键补作用域, 与照片段 V10.25.3 对齐——
   * 旧实现把各车型子目录文件名倒进同一个 Set, A 车型目录里的同名视频会让
   * B 车型的同类文件被误判"已上传"而跳过(该传没传/张冠李戴)。 */
  const _cloudKey=(scope,name)=>(scope?scope+'/':'')+name;
  if(folder)try{
    const topEntries=await feishuListFiles(token,folder);
    (topEntries||[]).forEach(f=>{if(f.type==='file')cloudNames.add(_cloudKey('',f.name));});
    for(const sub of (topEntries||[]).filter(f=>f.type==='folder')){
      if(!sub||!sub.token)continue;
      subFolderTokens[sub.name]=sub.token;
      try{
        _bustList(sub.token);
        (await feishuListFiles(token,sub.token)||[]).forEach(f=>{if(f.type==='file')cloudNames.add(_cloudKey(sub.name,f.name));});
      }catch(e2){console.warn('[SyncUpload]vehicle_videos子目录列表跳过:',e2.message||e2);}
    }
  }catch(e){console.warn('[SyncUpload]vehicle_videos云端列表API失败(全部降级为重传,幂等兜底):',e.message,e.stack)}
  // V10.25: 车型子目录 find-or-create(先查缓存→再创建)。任何一步失败均降级为顶层 folder,
  //   保证上传不因目录布局问题中断;沙箱/旧环境无真源时 MP 为 null 直接返回顶层。
  async function _ensureVehicleVideoSubFolder(subName){
    if(!folder)return '';            // V10.35.5: 飞书不可用(纯 COS 通道), 不建目录
    if(!MP||!subName)return folder;
    if(subFolderTokens[subName])return subFolderTokens[subName];
    try{
      const cr=await httpFetch('https://open.feishu.cn/open-apis/drive/v1/files/create_folder',{
        method:'POST',
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
        body:JSON.stringify({name:subName,folder_token:folder})
      });
      const tk=(cr&&cr.data&&cr.data.token)||'';
      if(tk){subFolderTokens[subName]=tk;return tk;}
    }catch(e){console.warn('[SyncUpload]vehicle_videos子目录创建失败(降级顶层):',e.message||e);}
    return folder;
  }
  const _total=pending.length; let _done=0;
  for(const {v,i} of pending){
    let raw=v.videoPaths[i];   // V10.31.0: let 以便上传后断开引用
    try{
      // V10.25: 定位/创建本车型子目录(失败降级顶层),视频上传至该目录
      const _wantSub=(MP&&MP.folderNameForVehicle)?MP.folderNameForVehicle(v):'';
      const uploadFolderToken=await _ensureVehicleVideoSubFolder(_wantSub);
      /* V10.31.0: 作用域跟随实际落盘目录(降级顶层时为空), 与照片段一致 */
      const scopeName=(uploadFolderToken===folder)?'':_wantSub;
      // data:video/mp4;base64,XXXX → 提取MIME和base64数据
      const mm=/^data:video\/([a-z0-9]+);base64,(.*)$/i.exec(raw);
      if(!mm){stat.failed++;continue;}
      const mime=mm[1].toLowerCase();
      let b64=mm[2];   // V10.31.0: let, 用完立即断开(mm 仍持有引用, 故同时清 mm[2])
      const hash=_strHashDjb2(b64).toString(16);
      // 文件名: V10.17.0 改为按车型名称命名(用户需求4)——
      // "车型名称_v{序号}_{hash}.mp4"(旧: user_v{id}_v{i}_{hash}.mp4);
      // 保留短哈希防同名冲突,幂等语义不变(同车同序同内容→同名跳过重传)
      const baseName=_sanitizeFeishuFileName(v.display||('vehicle_'+v.id),60).replace(/\.[^.]+$/,'');
      const fileName=`${baseName}_v${i+1}_${hash}.mp4`;
      /* V10.31.1: cosPathInner 需在 else 块外可见——COS 分支成功后要靠它写回车型 payload
       * （块内声明会导致写回阶段 ReferenceError，M6 用例真实暴露过）。 */
      let cosPath='';
      let cosPathInner='';
      if(cloudNames.has(_cloudKey(scopeName,fileName))){
        stat.skipped++; // 云端已有同内容视频,仅替换本地路径
      }else{
        // V10.31.0: Uint8Array → Blob 后立即置空,避免 50MB 级视频双份常驻导致 OOM
        let u8=_b64ToU8(b64);
        mm[2]=null; b64=null;
        let blob=new Blob([u8],{type:'video/'+mime});
        u8=null;
        /* V10.31.1: 飞书单文件真实上限 20MB（分片不放行更大，实测 21MB 起即 1061043）。
         * 超限时不再"必然失败"，而是改走 COS 主源 + 写媒体登记表：
         *  - COS 对象 key 走 TCG_COS.buildKey(category:video) 单一真源，
         *    即 media-library/baseline/tcgv_<hash>.mp4，与资源库上传完全同构；
         *  - 登记行 source='upload-cos' → MediaLibrary._cosManaged() 为真 →
         *    车型媒体视图、资源库、组员端都会按 MEDIA_COS_BASE 公有读直链播放；
         *  - COS 未就绪时给出"为什么不能上云"的具体原因，不再白传一遍。 */
        /* V10.35.0: 旧逻辑只在"超过飞书 20MB"时才考虑 COS —— 于是小视频永远进不了 COS,
         * 与资源库上传(优先 COS)口径不一致, 三向实测里 COS 侧始终为空。
         * 现改为「COS 就绪即优先」; COS 不可用且文件超飞书上限时, 仍按原样明确报错
         * (不静默丢帧), 未超限则回落飞书普通上传。 */
        const _tooLarge=(typeof feishuTooLarge==='function')&&feishuTooLarge(blob.size);
        if(_syncCosReady()){
          const _cr=await _syncMediaToCos({blob:blob,name:fileName,kind:'video',v:v,relPath:'',hash:hash});
          if(_cr.ok){
            cosPathInner=_cr.path;
            stat.uploaded++;
          }else if(_tooLarge){
            throw new Error('大视频 COS 上传失败: '+_cr.error+'；文件超过飞书 20MB 上限, 无法回落飞书');
          }else{
            if(stat.errors.length<3)stat.errors.push((v.display||('车型'+v.id))+' 第'+(i+1)+'个视频 COS: '+_cr.error);
            console.warn('[同步]视频 COS 上传失败, 回退飞书:',_cr.error);
          }
        }else if(_tooLarge){
          throw new Error((typeof feishuTooLargeText==='function'?feishuTooLargeText(blob.size):'文件超过飞书 20MB 上限')+'；当前 COS 主源未就绪，大视频无法上云');
        }
        if(!cosPathInner){
          /* V10.35.5: 飞书目录不可用(纯 COS 通道)时不再尝试飞书上传。 */
          if(!folder)throw new Error('飞书通道不可用(未配置 App Secret)，COS 上传失败，视频已保留本地待重试');
          if(blob.size>FEISHU_MULTIPART_THRESHOLD){
            showToast(`大视频分片上传中(${(blob.size/1048576).toFixed(0)}MB)...`);
          }
          const up=await httpUploadFileSmart({token,fileName:_sanitizeFeishuFileName(fileName),folderToken:uploadFolderToken,blob,
            /* V10.31.0: 分片进度不再逐片 showToast(每片一次 DOM 插入+定时器,
             * 大视频上百片会把主线程拖死并堆积 toast 队列,表现为"同步时卡死/闪退")。
             * 改为交给统一进度弹窗(TCGProgress)节流更新,无 UI 消费者时静默。 */
            onProgress:(done,total)=>{if(typeof onChunk==='function'){try{onChunk(done,total);}catch(_e){}}}});
          blob=null;
          if(up&&up.code!==0&&up.code!==undefined){
            const detail=(typeof feishuErrText==='function')?feishuErrText(up):(up.msg||'视频上传失败');
            throw new Error(detail||'视频上传失败');
          }
          cloudNames.add(_cloudKey(scopeName,fileName));
          stat.uploaded++; // ★仅真实新上传计入对外统计
        }
      }
      if(cosPathInner){
        blob=null; b64=null;   /* V10.35.0: COS 分支同样尽早断开大 Blob/base64 引用, 50MB 级视频防 OOM */
        /* V10.31.1: COS 托管视频写回相对 key(media-library/baseline/tcgv_*.mp4)。
         * 该路径经登记表 source='upload-cos' 判定为 COS 资产 → 播放走
         * MEDIA_COS_BASE 公有读直链，组员端拉到同一份登记表即可播放。 */
        v.videoPaths[i]=cosPathInner;
      }else{
        v.videoPaths[i]='vehicle_videos/'+fileName;
        // V10.25: 三段式覆盖写回(vehicle_videos/<车型名>/<fileName>),与云端子目录布局一致;
        //   沙箱内TCG_MEDIA_PATHS不可见时保持上面的两段式,向后兼容旧数据与旧客户端。
        if(MP){
          const relFolder=MP.folderNameForVehicle(v);
          if(relFolder)v.videoPaths[i]=MP.videoRelPath(relFolder,fileName);
        }
      }
      stat.replaced++;
    }catch(e){
      stat.failed++;
      if(stat.errors.length<3)stat.errors.push((v.display||('车型'+v.id))+' 第'+(i+1)+'段视频: '+(e.message||String(e)));
      console.warn('[同步]视频上传失败(保留本地base64,下轮重试):',e.message||e);
    }finally{
      raw=null;                    // V10.31.0: 断开整段 base64 引用,GC 可立即回收
      _done++;
      if(typeof onItem==='function'){try{onItem(_done,_total,stat);}catch(_e){}}
      /* V10.31.0: 项间让位,抑制连续大视频 OOM; helper 缺失时退化为等价匿名让位 */
      if(typeof _mediaYield==='function'){await _mediaYield();}else{await new Promise(function(_r){setTimeout(_r,0);});}
    }
  }
  console.log(`[同步]视频分离上传完成: 新传${stat.uploaded} 跳过${stat.skipped} 失败${stat.failed}(本地路径重写${stat.replaced})`);
  return stat;
}

/**
 * V10.7.0问题2+V10.9.0问题1: 同步上传核心管线(手动上传按钮/保存后自动触发共用)
 * 管线八步: ①取token ②照片分离上传(降采样→vehicle_images→路径原位替换)
 *   ②b.视频分离上传(base64→vehicle_videos→路径原位替换)  [V10.9.0新增]
 *   ③本地持久化对齐 ④车型JSON上传(同步数据/) ⑤历史旧档迁移清理
 *   ⑥数据更新通知落云(组员端轻量感知通道) ⑦本地同步水位更新
 * 抽取动机: 旧版doSyncUpload把全部逻辑内联在确认框回调里,自动同步机制(问题2)
 *   需要复用同一管线,复制粘贴会产生两份漂移风险——重构为单一事实源。
 * @returns {Promise<{ok:boolean,vehicles:number,photos:number,version:string,msg?:string}>}
 *   photos/videos=本轮真正新上传媒体数(V10.25.2 口径: 云端命中跳过项不计入)
 */
async function _syncUploadPipeline(onProgress){
  /* 上云快照: 剔除仍留在本地的 base64 媒体(上传失败/目录不可用), 并同步裁剪
   * photoSections/photoLabels, 保证云端副本的路径、计数与元数据严格对齐。
   * 媒体是车型信息的补充——媒体传不上去时, 车型文字信息必须继续上云;
   * 本地数据不做任何删改, 下一轮同步继续重试这些 base64 媒体。 */
  function _cloudVehicleSnapshot(v){
    const photoPaths=[], photoSections=[], photoLabels=[];
    (v.photoPaths||[]).forEach(function(p,i){
      if(!p||/^data:/i.test(p)) return;
      photoPaths.push(p);
      photoSections.push((v.photoSections||[])[i]||'exterior');
      photoLabels.push((v.photoLabels||[])[i]||'');
    });
    const videoPaths=(v.videoPaths||[]).filter(function(p){ return p&&!/^data:/i.test(p); });
    return {id:v.id,brandId:v.brandId,brand:v.brand,series:v.series,config:v.config,display:v.display,size:v.size||'',powerType:v.powerType,position:v.position,steps:v.steps,keyFrame:v.keyFrame,keyContainer:v.keyContainer,remarks:v.remarks,photos:photoPaths.length,photoPaths:photoPaths,photoSections:photoSections,photoLabels:photoLabels,keyPhotoRemark:v.keyPhotoRemark,videos:videoPaths.length,videoPaths:videoPaths};
  }
  /* V10.14.1 修复【上传管线配置出口统一】: 原直读 localStorage 绕过注入秘钥闭包缓存,
   * 组长端未在设置页手动保存过配置时(依赖构建注入凭据)被 feishuCfgReady 恒拦截,
   * "飞书配置不完整"→数据无法上云。改走 getFeishuCfg() 统一出口(含全部子目录字段
   * syncSub/pendingSub/approvedSub/backupSub,V10.10.0 根因修复②语义保留)。 */
  /* V10.31.0(用户第13.3条): 统一进度上报出口。管线本身不知道 UI 存在,
   * 只按阶段回调 (percent, text); 由调用方决定渲染成 TCGProgress 弹窗。
   * 未传回调时退化为空函数,不影响自动同步等无 UI 场景。 */
  const _prog=typeof onProgress==='function'?onProgress:function(){};
  const cfg=getFeishuCfg();
  /* V10.35.5【三向测试回归修复】飞书与 COS 是两条独立上云通道。
   * 旧实现把飞书配置当作唯一入口门禁: 本机没有 App Secret(很常见——组长登录后
   * 拿到的是 linkKey, 从未在设置页手工录过 Secret)时, 整个管线直接返回失败,
   * 连已经就绪的 COS 媒体通道也不跑。
   * 现场后果(测试一): 车型详情新增照片/视频 → 保存 → 资源库和 COS 里都没有对象,
   * 用户只能看到本地预览, 三向同步在第一步就断了。
   * 现在: 只有两条通道都不可用才失败; 仅 COS 可用时走"媒体上云"分支,
   * 跳过飞书的车型 JSON/通知写入(无凭据也不可能写成), 明确返回 mediaOnly。 */
  const _feishuOk=feishuCfgReady(cfg,true); // V5.3.4: appId+appSecret双查
  const _cosOk=(typeof _syncCosReady==='function')?_syncCosReady():false;
  if(!_feishuOk&&!_cosOk)return {ok:false,msg:'飞书配置不完整: 请在设置中填写 App Secret'};
  _prog(2,'准备同步环境...');
  let token='';
  if(_feishuOk){
    token=await getFeishuToken(cfg,2);
    _prog(8,'已获取飞书凭据');
  }else{
    _prog(8,'飞书未配置，改走 COS 媒体通道');
    addSyncLog('[同步]飞书凭据不完整(缺 App Secret)：本轮仅执行媒体上云(COS)，车型文字数据不上云','gray');
  }
  /* V10.6.0 问题4: 照片分离上传——先把现场拍照(base64)单独传至
   * vehicle_images目录并替换为云端路径,再写JSON。
   * 旧版把数MB级base64直接塞进JSON导致上传必败,此为"新增数据
   * 无法同步到飞书"的直接根因。 */
  /* 媒体是车型信息的补充: 照片/视频分离上传失败(目录不可用/网络/权限)时,
   * 只记录失败并继续上传车型文字数据, 绝不因此阻断信息同步。 */
  let photoStat={replaced:0,uploaded:0,skipped:0,failed:0};
  let videoStat={replaced:0,uploaded:0,skipped:0,failed:0};
  try{
    /* V10.35.0: 每轮同步重置 COS 熔断计数(上一轮 STS 抖动不应连坐本轮) */
    _syncCosMemoReset();
    photoStat=await syncUploadVehiclePhotos(token,VEHICLES,function(done,total,st){
      /* 照片段占 8%→50%: 按已处理项推进, 云端命中跳过也算已处理 */
      const pct=total?8+Math.round((done/total)*42):50;
      _prog(pct,`上传照片 ${done}/${total}${st&&st.failed?'（失败'+st.failed+'）':''}`);
    });
  }catch(e){
    photoStat.failed=VEHICLES.reduce((n,v)=>n+((v.photoPaths||[]).filter(p=>/^data:/i.test(p)).length),0);
    addSyncLog('[同步]照片分离失败(车型数据继续同步): '+(e.message||e),'red');
  }
  /* V10.9.0 问题1: 视频分离上传——与照片同构,把base64视频单独传至
   * vehicle_videos目录并替换为云端路径,再写JSON。
   * 根因: 视频base64(10-50MB)留在JSON中导致组员端下载超时/OOM失败。 */
  _prog(52,'照片处理完成，开始处理视频...');
  try{
    videoStat=await syncUploadVehicleVideos(token,VEHICLES,function(done,total,st){
      /* 视频段占 52%→80% */
      const pct=total?52+Math.round((done/total)*28):80;
      _prog(pct,`上传视频 ${done}/${total}${st&&st.failed?'（失败'+st.failed+'）':''}`);
    },function(done,total){
      /* 分片进度: 只更新副标题, 不推进主进度条, 避免大视频时进度来回跳 */
      if(total>1)_prog(null,`大视频分片上传 ${done}/${total}`);
    });
  }catch(e){
    videoStat.failed=VEHICLES.reduce((n,v)=>n+((v.videoPaths||[]).filter(p=>/^data:/i.test(p)).length),0);
    addSyncLog('[同步]视频分离失败(车型数据继续同步): '+(e.message||e),'red');
  }
  if(photoStat.replaced>0||videoStat.replaced>0){
    persistVehicles(); // 本地路径与云端对齐后立即持久化,重启不回退
    renderVehicleList();
  }
  /* V10.35.5: 仅 COS 可用的媒体上云分支。
   * 媒体阶段已完成(照片/视频该传的都进了 COS, 本地 base64 已被对象 key 替换),
   * 剩下的车型 JSON/同步通知/水位都必须写飞书, 没凭据就做不到——
   * 直接返回部分成功, 不能谎报"已同步至飞书", 也不能让调用方误判为彻底失败。 */
  if(!_feishuOk){
    const _pe=[].concat(photoStat.errors||[],videoStat.errors||[]).slice(0,3);
    _prog(100,'媒体已上云(COS)');
    return {ok:true,mediaOnly:true,vehicles:0,
      photos:photoStat.uploaded,videos:videoStat.uploaded,
      photoFailed:photoStat.failed,videoFailed:videoStat.failed,pendingMedia:0,
      mediaErrors:_pe,version:'v'+APP_VERSION,
      msg:'飞书凭据不完整，本轮仅完成媒体上云(COS)：照片'+photoStat.uploaded+'张、视频'+videoStat.uploaded+'段'};
  }
  _prog(82,'整理车型数据...');
  const syncData={
    version:'v'+APP_VERSION,
    timestamp:new Date().toISOString(),
    uploadedBy:state.currentUser?state.currentUser.name:'unknown',
    vehicleCount:VEHICLES.length,
    // V10.6.0: 补齐size/brandId字段——旧版漏传导致同步后车辆尺寸/品牌索引丢失
    // V10.27.1: 上云副本剔除未上云的base64媒体, 媒体失败不阻断车型信息同步
    vehicles:VEHICLES.map(_cloudVehicleSnapshot)
  };
  /* V10.10.0 守卫: JSON体积预检——媒体分离后JSON应<1MB;若仍>16MB说明
   * 有base64媒体分离失败滞留,直接诊断性失败,避免把巨大JSON推上云端
   * 导致组员端下载超时(旧版静默上传→组员必败的隐性故障链)。 */
  const _jsonStr=JSON.stringify(syncData);
  const _pendingMedia=VEHICLES.reduce((n,v)=>n+((v.photoPaths||[]).filter(p=>/^data:/i.test(p)).length)+((v.videoPaths||[]).filter(p=>/^data:/i.test(p)).length),0);
  if(_jsonStr.length>FEISHU_MULTIPART_THRESHOLD){
    const msg=`同步数据异常过大(${(_jsonStr.length/1048576).toFixed(1)}MB,未上云媒体${_pendingMedia}项已从副本剔除),请检查文字字段后重试`;
    addSyncLog('[同步]'+msg,'red');
    // V10.10.0: 诊断性失败也携带媒体失败计数,调用方可定位具体失败项
    return {ok:false,msg,photoFailed:photoStat.failed,videoFailed:videoStat.failed,pendingMedia:_pendingMedia};
  }
  // V5.7: 同步数据统一存入"APP数据备份/同步数据"子文件夹(数据分仓),
  // 项目根目录与数据区根目录均不再存放,历史旧档同步清理
  // (token已在函数顶部获取,照片分离上传与数据上传共用同一会话)
  _prog(86,`上传车型数据（${VEHICLES.length}条）...`);
  await uploadJsonToDataFeishu(token,'vehicle_sync_data.json',_jsonStr,cfg.syncSub);
  _prog(92,'清理历史旧档...');
  // 迁移清理: 删除数据区根/项目根目录历史同名旧档,防止多份数据漂移导致读到旧数据
  try{
    const dataRoot=await getDataFolderToken(token);
    const dataOlds=(await feishuListFiles(token,dataRoot)||[]).filter(f=>f.type==='file'&&f.name==='vehicle_sync_data.json');
    for(const f of dataOlds){
      await httpFetch(`https://open.feishu.cn/open-apis/drive/v1/files/${f.token}?type=file`,{method:'DELETE',headers:{Authorization:'Bearer '+token}});
    }
  }catch(e){console.warn('数据区旧档清理跳过:',e.message);}
  try{
    const rootOlds=(await feishuListFiles(token,cfg.folder)||[]).filter(f=>f.type==='file'&&f.name==='vehicle_sync_data.json');
    for(const f of rootOlds){
      await httpFetch(`https://open.feishu.cn/open-apis/drive/v1/files/${f.token}?type=file`,{method:'DELETE',headers:{Authorization:'Bearer '+token}});
    }
  }catch(e){console.warn('历史根目录旧档清理跳过:',e.message);}
  /* V10.7.0 问题2: 数据更新通知落云——上传成功后写轻量notice文件(数百字节),
   * 组员端60秒轻轮询只下载该文件即可感知"组长已更新数据",不必拉取数MB级
   * 全量车型JSON。这是"上传成功后飞书同步通知组员账号更新数据"的云端通道;
   * 写入失败仅降级组员感知速度(红点5分钟节流全量比对仍在),不影响数据本体。 */
  try{
    /* V10.25.2: 通知中的照片/视频数取 uploaded(真实新上传量),避免云端命中跳过项被虚报 */
    /* V10.31.2 需求1: mediaAt = 媒体台账最近一次上云时间。
     * 组员端据此感知"组长只改了资源库、车型 payload 没变"的媒体更新。 */
    const _mediaAt=(typeof MediaLibrary!=='undefined'&&MediaLibrary&&typeof MediaLibrary.mediaCloudAt==='function')?MediaLibrary.mediaCloudAt():0;
    const notice={type:'data_update_notice',version:syncData.version,timestamp:syncData.timestamp,vehicleCount:syncData.vehicleCount,uploadedBy:syncData.uploadedBy,photoCount:photoStat.uploaded,videoCount:videoStat.uploaded,mediaAt:_mediaAt};
    await uploadJsonToDataFeishu(token,'data_update_notice.json',JSON.stringify(notice),cfg.syncSub);
  }catch(e){console.warn('[同步]数据更新通知写入失败(组员感知退化为全量比对):',e.message);}
  _prog(97,'写入同步水位...');
  localStorage.setItem('feishu_sync_data',JSON.stringify({vehicleCount:syncData.vehicleCount,version:syncData.version,timestamp:syncData.timestamp}));
  _prog(100,'同步完成');
  /* V10.10.0: 返回媒体失败计数——调用方(手动按钮/自动同步)可据此提示
   * "部分媒体未上云,下轮自动重试",不再静默吞掉部分失败。
   * V10.25.2: photos/videos 语义明确为"本轮真正新上传数"(uploaded),
   *   云端命中跳过项不计入,避免二次同步虚报"照片N张"。 */
  /* V10.31.0: mediaErrors 携带前 3 条真实失败原因(飞书错误码已翻译),
   * 让用户在结果弹窗里直接看到"目录满/容量满/权限缺"这类可操作信息。 */
  const _mediaErrors=[].concat(photoStat.errors||[],videoStat.errors||[]).slice(0,3);
  return {ok:true,vehicles:VEHICLES.length,photos:photoStat.uploaded,videos:videoStat.uploaded,
    photoFailed:photoStat.failed,videoFailed:videoStat.failed,pendingMedia:_pendingMedia,
    mediaErrors:_mediaErrors,version:syncData.version};
}

/* V10.31.0: 手动同步防重入(连点会并发跑两条管线, 媒体内存翻倍); 标志挂 window, 见 _busyGet 注释 */

function doSyncUpload(){
  if(!canEdit()){showToast('组员无上传权限，请使用"从飞书获取数据"');return;}
  if((typeof window!=='undefined'&&window.__tcgSyncUploadBusy)){showToast(_autoSyncBusy?'自动同步进行中，请等它跑完再手动上传':'同步正在进行，请稍候');return;}
  showConfirm('确认上传','上传将覆盖飞书云端现有数据，请先确认已备份。',async()=>{
    if((typeof window!=='undefined'&&window.__tcgSyncUploadBusy))return;
    try{if(typeof window!=='undefined')window.__tcgSyncUploadBusy=true;}catch(e){};
    /* V10.31.0(用户第13.3条): 全流程进度条 + 阶段标记 + 成功/失败弹窗。
     * 旧版只有零散 showToast, 媒体多时用户既看不到进度, 也分不清"卡住"还是"在传",
     * 更看不到失败原因; 现在统一由 TCGProgress 呈现, 失败带可复制错误详情。 */
    const P=(typeof window!=='undefined'&&window.TCGProgress)?window.TCGProgress:null;
    const STAGES=['获取凭据','上传照片','上传视频','上传车型数据','清理旧档','写入通知'];
    /* V10.32.2: 手动同步同样放宽看门狗(默认 240s)。分片上传大视频时, 单个分片
     * 可能只有文本回调、没有数字进度, 旧逻辑只在数字进度时续期, 会把"正在传第 N 片"
     * 判成"超过 240 秒没有进展, 已自动停止等待"——用户截图里的超时就是这么来的。 */
    if(P)P.open({title:'同步数据到云端',subtitle:'准备中...',stages:STAGES,timeoutMs:600000});
    let _stageDone=0;
    function _mark(pct){
      if(!P)return;
      /* 阈值映射: 管线内部百分比 → 左侧阶段勾选, 只在跨过阈值时打点, 避免每项都查 DOM */
      const marks=[[8,'获取凭据'],[52,'上传照片'],[82,'上传视频'],[92,'上传车型数据'],[97,'清理旧档'],[100,'写入通知']];
      while(_stageDone<marks.length&&pct>=marks[_stageDone][0]){
        P.stage(marks[_stageDone][1],'done');
        _stageDone++;
      }
      if(_stageDone<marks.length)P.stage(marks[_stageDone][1],'active');
    }
    try{
      const r=await _syncUploadPipeline(function(pct,text){
        if(!P)return;
        if(typeof pct==='number')_mark(pct);
        P.set(typeof pct==='number'?pct:null,text);
      });
      if(!r||!r.ok)throw new Error((r&&r.msg)||'同步失败');
      /* 媒体是车型信息的补充: 部分媒体失败不算整体失败, 但必须让用户看见 */
      const pendingCount=(r.photoFailed||0)+(r.videoFailed||0);
      const mediaParts=[];
      if(r.photos>0)mediaParts.push(`照片${r.photos}张`);
      if(r.videos>0)mediaParts.push(`视频${r.videos}段`);
      const mediaStr=mediaParts.length?'，'+mediaParts.join(''):'';
      /* V10.35.5: 仅 COS 通道时没有写飞书, 文案必须如实区分——
       * 否则用户会以为车型文字数据也进了飞书, 组员端拉不到时无从定位。 */
      const okText=r.mediaOnly
        ? (`媒体已上云(COS)${mediaStr.replace(/^，/,' · ')}（飞书未配置，车型文字数据暂未同步）`)
        : (`数据已同步至飞书 · ${r.vehicles}条车型数据${mediaStr}`);
      if(P){
        P.success(
          pendingCount>0?(okText+`（媒体待重试${pendingCount}项）`):okText,
          pendingCount>0
            ? (`以下媒体本次未成功上云，已保留在本地，下轮保存或上传会自动重试：\n照片失败 ${r.photoFailed||0} 项，视频失败 ${r.videoFailed||0} 项。\n车型文字信息已完整同步，不影响组员查看数据。`
               +((r.mediaErrors&&r.mediaErrors.length)?('\n\n失败原因：\n'+r.mediaErrors.map((t,i)=>'· '+t).join('\n')):''))
            : null
        );
      }else{
        showToast(okText);
      }
      addSyncLog(r.mediaOnly
        ? `上传同步完成 · 媒体已上云(COS)${mediaStr} · 飞书未配置`
        : `上传同步完成 · ${r.vehicles}条车型数据${mediaStr} · 飞书`,'green');
      if(pendingCount>0){
        const _reason=(r.mediaErrors&&r.mediaErrors.length)?('；原因：'+r.mediaErrors[0]):'';
        addSyncLog(`媒体未上云${pendingCount}项：仅影响照片/视频展示，车型信息已同步；下轮保存或上传将自动重试${_reason}`,'red');
      }
      // V10.3 问题5.2: 上传成功即消化红点提示(本地即云端最新版)
      _setSyncNewDot(false);
      /* V10.31.2: 车型 payload 已带最新媒体路径 → 刷新指纹基线;
       * 并把资源库里媒体增删改的登记表一并补交云端(删除墓碑/新增登记)。 */
      _markMediaFingerprint();
      /* V10.31.2: 全量上传成功 = 云端已等于本地 → 清空"本机未上云改动"台账,
       * 否则这些车会被永久当成"本地优先", 后续云端其他设备的改动静默失效。 */
      if(typeof clearLocalDirty==='function')clearLocalDirty();
      try{
        const _ML2=(typeof MediaLibrary!=='undefined')?MediaLibrary:null;
        if(_ML2&&typeof _ML2.flushRegistrySync==='function'){
          const okR=await _ML2.flushRegistrySync();
          if(!okR&&_ML2&&typeof _ML2.mediaRegistryDirty==='function'&&_ML2.mediaRegistryDirty()){
            addSyncLog('媒体台账未能上云(已保留, 下次自动重试)','red');
          }
        }
      }catch(e){ console.warn('[同步] 媒体台账补交失败(已保留待重试)',e); }
      const cv=document.getElementById('sync-cloud-ver');
      if(cv)cv.textContent='已连接 · v'+APP_VERSION+' (最新)';
      const ss=document.getElementById('sync-status-text');
      if(ss){ss.className='text-base font-bold text-green-600 flex items-center gap-2 mt-1';ss.innerHTML='<span class="w-2 h-2 rounded-full bg-green-500 pulse"></span>已同步';}
    }catch(err){
      const msg=(err&&err.message)||String(err);
      if(P)P.fail('同步失败: '+msg,err);
      else showToast('同步失败: '+msg);
      addSyncLog('同步失败: '+msg,'red');
    }finally{
      try{if(typeof window!=='undefined')window.__tcgSyncUploadBusy=false;}catch(e){};
    }
  });
}

/**
 * V10.7.0 问题2: 新数据自动同步机制(核心新增)
 * 需求原文: "检测到应用端新数据上传，新数据的照片视频按照现有的方案进行处理和
 * 匹配后上传到飞书。上传成功后飞书同步通知组员账号更新数据。"
 * 触发: 组长在车型编辑页保存(新增/编辑,含现场拍照/视频)后调度;
 *   8秒防抖窗口内多次保存合并为一次全量管线执行,管线运行中不重入。
 * 检测: 扫描全部车辆中尚未上云的base64媒体(data:image://data:video:前缀),
 *   检出才真正执行——纯文字编辑不惊动云端。
 * 管线: 复用_syncUploadPipeline(照片降采样归一→vehicle_images分离上传→路径
 *   匹配替换→车型JSON上传→通知文件落云),与手动上传完全同构零分叉。
 * 权限: 仅组长;飞书未配置时静默跳过(不打扰组员端保存)。
 * 失败: 明确toast告知且数据保留本地,下次保存或手动上传自动重试。
 */
/* ============================================================
 * V10.31.2 媒体路径指纹（修复"删图/删车不同步到云端"）
 * ------------------------------------------------------------
 * 旧自动同步只检测 base64 新增媒体。于是下列操作完全不会触发上云:
 *   ① 删除车型里某张已上云的照片/视频(只改 photoPaths 下标, 无 base64);
 *   ② 删除整台车型;
 *   ③ 资源库里改登记(改名/移归属/彻底删除)。
 * 云端 payload 仍引用旧媒体, 其他设备一拉就"复活", 这就是
 * "媒体增删改没同步到云端""拉取回来又出现"的根因。
 * 这里对"已上云媒体路径集合"做指纹, 路径集合变化即视为媒体改动。
 * ============================================================ */
const MEDIA_FP_KEY='tcg_media_path_fp';
function _mediaFingerprint(){
  const parts=[];
  try{
    (VEHICLES||[]).forEach(function(v){
      const ph=(v.photoPaths||[]).filter(function(p){ return p&&!/^data:/i.test(p); });
      const vd=(v.videoPaths||[]).filter(function(p){ return p&&!/^data:/i.test(p); });
      parts.push(String(v.id)+'#'+ph.join(',')+'|'+vd.join(','));
    });
  }catch(e){ return ''; }
  parts.sort();
  const str=parts.join(';');
  let h=5381;
  for(let i=0;i<str.length;i++){ h=((h<<5)+h+str.charCodeAt(i))|0; }
  return 'f'+(h>>>0).toString(36)+'_'+str.length;
}
/** 媒体路径集合相对上次成功上云是否变化(首次运行自动基线化, 不误报) */
function _mediaFpChanged(){
  try{
    const cur=_mediaFingerprint();
    if(!cur) return false;
    const prev=localStorage.getItem(MEDIA_FP_KEY);
    if(prev===null){ localStorage.setItem(MEDIA_FP_KEY,cur); return false; }
    return prev!==cur;
  }catch(e){ return false; }
}
/** 上云成功后写入基线(手动/自动同步共用) */
function _markMediaFingerprint(){
  try{ localStorage.setItem(MEDIA_FP_KEY,_mediaFingerprint()); }catch(e){}
}

let _autoSyncBusy=false;
let _autoSyncTimer=null;
const AUTO_SYNC_DEBOUNCE_MS=8000;

/** 检测本地尚未上云的base64媒体(照片走分离上传,视频按现有方案随JSON) */
function detectPendingLocalMedia(){
  const stat={photos:0,videos:0};
  VEHICLES.forEach(v=>{
    (v.photoPaths||[]).forEach(p=>{if(/^data:image\//i.test(p))stat.photos++;});
    (v.videoPaths||[]).forEach(p=>{if(/^data:video\//i.test(p))stat.videos++;});
  });
  return stat;
}

/** 保存车型后调度自动同步(防抖合并) */
function scheduleAutoSyncAfterSave(){
  if(!canEdit())return;                        // 组员端无上传权限,不触发
  /* V10.35.5【三向测试回归修复】旧门槛只认飞书配置:
   * COS 已经就绪(组长 linkKey 有效)但本机没有填入飞书 Secret 时, 自动同步被静默跳过,
   * 车型详情新增的照片/视频永远停在本地 base64 —— 资源库与 COS 两侧都看不到,
   * 表现就是"详情页加了媒体, 另外两端没反应"。现在任一云端通道就绪即触发。 */
  const _feishuOk=feishuCfgReady(getFeishuCfg());
  const _cosOk=(typeof _syncCosReady==='function')?_syncCosReady():false;
  if(!_feishuOk&&!_cosOk)return;               // 两条通道都不可用: 静默跳过
  if(_autoSyncBusy)return;                     // 管线执行中: 本轮不叠加
  if(_autoSyncTimer)clearTimeout(_autoSyncTimer);
  _autoSyncTimer=setTimeout(_runAutoSyncAfterSave,AUTO_SYNC_DEBOUNCE_MS);
}

/** 自动同步执行体(由防抖定时器触发) */
async function _runAutoSyncAfterSave(){
  _autoSyncTimer=null;
  if(_autoSyncBusy||!canEdit())return;
  /* V10.32.0【同步互斥】: 旧版只防"自动同步自己重入"，手动「上传同步」与自动同步可以同时跑，
   * 两条管线会各自遍历同一批 base64 媒体并同时上传，媒体在内存里翻倍、飞书同名文件互相覆盖，
   * 用户看到的就是"同步半天没结果/进度乱跳/超时"。现在两条链路共用一把锁：
   * 手动同步占用时自动同步让路并延后重试，自动同步占用时手动同步会被明确拦下。 */
  if((typeof window!=='undefined'&&window.__tcgSyncUploadBusy)){
    addSyncLog('手动同步进行中，自动同步稍后重试','gray');
    _autoSyncTimer=setTimeout(_runAutoSyncAfterSave,15000);
    return;
  }
  const pending=detectPendingLocalMedia();
  const _fpChanged=_mediaFpChanged();
  const _ML=(typeof MediaLibrary!=='undefined')?MediaLibrary:null;
  const _regDirty=!!(_ML&&typeof _ML.mediaRegistryDirty==='function'&&_ML.mediaRegistryDirty());
  /* V10.31.2 需求1【纯文字改动 / 无媒体车型也必须上云】
   * 旧判定只看 ①未上云 base64 媒体 ②媒体路径指纹变化。
   * 现场后果(用户反馈"本地改了云端没变"):
   *   · 新建一台只填文字、还没加照片的车  → 无 base64、路径集合为空且没变 → 直接 return,
   *     车永远不上云, 组员端永远看不到;
   *   · 把一台本来没媒体的车删掉          → 同上, 云端记录一直在, 下次拉取还有复活风险;
   *   · 只改配置/备注/断电位置等文字字段  → 两个条件都不满足, 改动静默丢弃。
   * 现在把 State 层的未上云意图(add/edit/del)作为第三个触发条件, 有意图就必须跑管线。 */
  const _dirtyMap=(typeof localDirtyMap==='function')?localDirtyMap():{};
  const _dirtyCount=_dirtyMap?Object.keys(_dirtyMap).length:0;
  /* 只有登记表脏(资源库增删改)且车型侧无任何改动时, 单补台账更轻 */
  if(!pending.photos&&!pending.videos&&!_fpChanged&&!_dirtyCount&&_regDirty){
    try{
      const okR=await _ML.flushRegistrySync();
      if(okR)addSyncLog('资源库变更已同步至云端','green');
      else addSyncLog('资源库变更未上云(已保留, 下次自动重试)','red');
    }catch(e){console.warn('[自动同步] 登记表补交失败',e);}
    return;
  }
  /* V10.31.2: 无 base64 新增但媒体路径集合变了(删图/删车/换图), 或存在未上云车型意图, 都要上云 */
  if(!pending.photos&&!pending.videos&&!_fpChanged&&!_dirtyCount)return;
  _autoSyncBusy=true;
  try{ if(typeof window!=='undefined')window.__tcgSyncUploadBusy=true; }catch(e){}
  /* V10.31.0(用户第13.3条): 自动同步也要有进度与结果反馈, 但它是"用户没主动点"
   * 的后台动作, 直接弹模态会打断正在录入的人。故改用 dock 浮层(右下角):
   *   ① 1.5 秒内完成的快速同步完全不打扰(不弹);
   *   ② 超过 1.5 秒才浮出, 让用户知道"还在传, 别关页面";
   *   ③ 成功 2.2 秒自动收起, 失败才用模态弹窗(必须让用户看见)。
   */
  const P=(typeof window!=='undefined'&&window.TCGProgress)?window.TCGProgress:null;
  let _dockShown=false;
  const _dockTimer=P?setTimeout(function(){
    if(!_autoSyncBusy)return;
    _dockShown=true;
    P.open({title:'自动同步新数据',subtitle:'检测到本地新增媒体，正在后台上传...',dock:true,timeoutMs:600000});
  },1500):null;
  try{
    addSyncLog(`检测到本地新数据(${pending.photos}照片/${pending.videos}视频)，自动同步开始`,'blue');
    const r=await _syncUploadPipeline(function(pct,text){
      /* V10.32.2【同步超时误报根治2】: 大视频分片上传阶段只回调 text(pct=null)。
       * 旧实现 typeof pct==='number' 才 P.set, 分片阶段一次都不刷新进度,
       * 看门狗在 240 秒内收不到续期 → 弹「操作超时未完成」把仍在正常上传的任务判死。
       * 现在文本进度也透传(触及续期), 只有两者都为空才跳过。 */
      if(!P||!_dockShown)return;
      if(pct==null&&text==null)return;
      P.set(typeof pct==='number'?pct:null,text);
    });
    if(!r.ok)throw new Error(r.msg||'自动同步失败');
    /* V10.35.5: 自动同步同样区分"仅媒体上云(COS)"与"全量同步飞书"。
     * 仅媒体上云时**不能**清未上云台账, 否则车型文字改动被当成已上云,
     * 后续不会重试, 组员端永远看不到这台车。 */
    const doneText=r.mediaOnly
      ? `媒体已上云(COS)${r.photos>0?' · 照片'+r.photos+'张':''}${r.videos>0?' · 视频'+r.videos+'段':''}（飞书未配置）`
      : `新数据已自动同步飞书(${r.vehicles}条${r.photos>0?'，照片'+r.photos+'张':''})`;
    if(P&&_dockShown){
      P.success(doneText);
      setTimeout(function(){ if(P.isOpen())P.close(); },2200);
    }else{
      showToast(doneText);
    }
    addSyncLog(r.mediaOnly
      ? `新数据自动同步完成 · 仅媒体上云(COS) · 照片${r.photos}张 · 视频${r.videos}段 · 飞书未配置`
      : `新数据自动同步完成 · ${r.vehicles}条 · 照片${r.photos}张 · 已通知组员更新`,'green');
    if(r.mediaOnly){
      /* 只补交媒体登记表(资源库/COS 侧一致), 不回写水位、不清未上云台账 */
      try{ if(_ML&&typeof _ML.flushRegistrySync==='function')await _ML.flushRegistrySync(); }catch(e){}
      return;
    }
    /* V10.31.2: payload 已含最新媒体路径, 记录指纹基线; 顺手补交媒体登记表 */
    _markMediaFingerprint();
    if(typeof clearLocalDirty==='function')clearLocalDirty();   // 已全量上云, 清未上云台账
    try{ if(_ML&&typeof _ML.flushRegistrySync==='function')await _ML.flushRegistrySync(); }catch(e){}
    _setSyncNewDot(false);
    const cv=document.getElementById('sync-cloud-ver');
    if(cv)cv.textContent='已连接 · v'+APP_VERSION+' (最新)';
  }catch(err){
    const msg=(err&&err.message)||String(err);
    console.warn('[自动同步]失败(数据保留本地,下次保存/手动上传重试):',msg);
    if(P){ if(_dockShown)P.close(); P.open({title:'自动同步失败'}); P.fail('自动同步失败：'+msg,err); }
    else showToast('自动同步失败: '+msg+'（数据已保留本地）');
    addSyncLog('新数据自动同步失败 · '+msg+' · 数据保留本地','red');
  }finally{
    if(_dockTimer)clearTimeout(_dockTimer);
    _autoSyncBusy=false;
    try{ if(typeof window!=='undefined')window.__tcgSyncUploadBusy=false; }catch(e){}
  }
}

/**
 * 【为什么采用 timestamp + ID集合差集 双通道镜像决策】
 *  单看 timestamp>lastSyncTs 在 3 类真机场景会漏掉镜像:
 *   ①同秒操作: 组长 14:00:03 上传,同时(秒级内)删除一台车+修改一台车,
 *     组员 14:00:05 首次拉取, lastSyncTs=0,正常同步; 但组员 14:00:04 已拉过(ts=0→3),
 *     下一轮 lastSyncTs=3,云端 ts=3,不触发同步,删除永远传播不到。
 *   ②时钟回拨: 组长 Android 设备时区漂移/连接NTP后时钟跳回 5s,
 *     新上传 timestamp 小于 lastSyncTs, 单 timestamp 判新会漏掉。
 *   ③新安装组员: 新安装的手机 VEHICLES 是空/默认内置,lastSyncTs=Date.now()(初始化时刻),
 *     但云端的「真实唯一ID全集」才是Ground Truth。
 *  V10.14.0 修复B: 在 timestamp> 之外 **OR** 增加 cloudIds 与 localIds
 *  全量 ID 字符串集合比较,只要 ID 集合不一样就强制镜像(added/updated/removed三计数)。
 *  ⚠️ 仍保留「云端为空 & 本地非空」熔断: 若组长上传中断导致云端 vehicle_sync_data.json=[]
 *  时跳过镜像,防止误清空组员本地已有数据。
 * @returns {Promise<{ok:boolean,msg?:string,added:number,updated:number,removed:number,skipped?:boolean}>}
 */
/* V10.31.0: 拉取防重入(并发拉取会重复镜像+双份大 JSON); 标志挂 window, 见 _busyGet 注释 */

async function doSyncDownload(){
  if((typeof window!=='undefined'&&window.__tcgSyncDownloadBusy)){ showToast('正在从云端获取数据，请稍候'); return; }
  try{if(typeof window!=='undefined')window.__tcgSyncDownloadBusy=true;}catch(e){};
  /* V10.31.0(用户第13.3条): 拉取同样给进度条与结果弹窗 —— 旧版只有一个
   * "正在从飞书获取数据..."的 toast, 大库(几百条车型+媒体台账)时用户无从判断
   * 是卡死还是仍在下载, 失败也只有一闪而过的 toast。 */
  const P=(typeof window!=='undefined'&&window.TCGProgress)?window.TCGProgress:null;
  /* V10.32.2 彻查: 下载要拉全量媒体, 大文件会长时间无数字进度, 同样放宽看门狗 */
  if(P)P.open({title:'从云端同步到本地',subtitle:'准备中...',timeoutMs:600000,stages:['获取凭据','下载数据','比对差异','写入本地','拉取媒体台账']});
  let _summaryOut='';
  let _fatal=false;   // V10.31.0: 云端异常分支已给出失败弹窗, 末尾不得再覆盖成"已是最新"
  /* 拉取合并时保留本机尚未上云的 base64 媒体(云端副本里没有),
   * 追加在云端媒体之后并保持板块/标签同下标对齐, 避免一次拉取吞掉待上传媒体。 */
  function _keepPendingLocalMedia(local, nv){
    if(!local) return nv;
    function keep(kind, secKey, labKey){
      const pending=[];
      (local[kind]||[]).forEach(function(p,i){ if(/^data:/i.test(p||'')) pending.push(i); });
      if(!pending.length) return;
      const have=new Set(nv[kind]||[]);
      pending.forEach(function(i){
        const p=local[kind][i];
        if(have.has(p)) return;
        nv[kind]=nv[kind]||[];
        nv[kind].push(p);
        if(secKey){ nv[secKey]=nv[secKey]||[]; nv[secKey].push((local[secKey]||[])[i]||'exterior'); }
        if(labKey){ nv[labKey]=nv[labKey]||[]; nv[labKey].push((local[labKey]||[])[i]||''); }
      });
    }
    keep('photoPaths','photoSections','photoLabels');
    keep('videoPaths');
    nv.photos=(nv.photoPaths||[]).length;
    nv.videos=(nv.videoPaths||[]).length;
    return nv;
  }
  /* V10.14.1 修复【组员拉取被配置门禁误拦】: 原直读 localStorage——组员端本地无
   * 保存配置时 appSecret 恒空,feishuCfgReady 拦截"飞书配置不完整",云端数据永远
   * 拉不下来(本次"组长组员数据无法同步"主根因)。改走 getFeishuCfg()(syncSub 等
   * 全部子目录字段随统一出口返回,V10.10.0 根因修复②语义保留)。 */
  const cfg=getFeishuCfg();
  if(!feishuCfgReady(cfg,true)){ if(P)P.close(); try{if(typeof window!=='undefined')window.__tcgSyncDownloadBusy=false;}catch(e){}; return; } // V5.3.4: appId+appSecret双查,缺失即引导填写(诊断根因1)
  if(P){P.set(5,'正在从飞书获取数据...');P.stage('获取凭据','done');P.stage('下载数据','active');}
  else showToast('正在从飞书获取数据...');
  try{
    const syncData=await downloadSyncDataMigrated(cfg); // V5.3.4: 新旧位置自动迁移读取(诊断根因6)
    if(P){P.set(38,'数据已下载，正在比对差异...');P.stage('下载数据','done');P.stage('比对差异','active');}
    if(syncData&&syncData.vehicles){
      /* V10.11.0 镜像同步(根因修复): 云端为唯一真源,拉取后本地与云端
       * 完全对齐——新增/更新/删除全量传播,保证组长组员车型数量一致。
       * 旧版只做正向合并(云端新增追加/同ID覆盖),反向差集(云端已删除的
       * 车型)永久滞留组员本地——下方localIds旧版声明后从未使用,即
       * "删除同步从未实现"的历史遗留证据。 */
      const cloudVehicles=syncData.vehicles;
      if(!cloudVehicles.length&&VEHICLES.length>0){
        /* 防御: 云端0条车但本地有数据,视为异常(正常组长库至少含内置
         * 车型,不可能为空),拒绝镜像防误清空本地 */
        _fatal=true;
        if(P)P.fail('云端同步数据为0条，已跳过合并以保护本地数据');
        else showToast('云端同步数据为0条,已跳过合并以保护本地数据');
        addSyncLog('从飞书拉取异常 · 云端车辆数为0,拒绝镜像同步','red');
      }else{
        const cloudTs=new Date(syncData.timestamp||0).getTime();
        const localSyncTs=JSON.parse(localStorage.getItem('feishu_sync_data')||'{}');
        const lastSyncTs=localSyncTs.timestamp?new Date(localSyncTs.timestamp).getTime():0;
        /* V10.14.0 修复B【镜像同步双通道比对兜底】
         * 旧版仅 cloudTs>lastSyncTs 触发镜像,存在两处漏同步:
         *   ①组长手机/云端时钟回拨,云端timestamp小于本地已记录时间→永远跳过
         *   ②组长秒级连续两次上传(同一秒timestamp),删除传播无法被timestamp捕捉
         *   ③极端: 两台组长手机交替上传,ID集合不同但时间戳接近
         * 修复: 保留timestamp快路径(绝大多数流量优化场景),但增加
         *   ID集合不一致性检测——本地车辆ID集合与云端ID集合不相等时,
         *   忽略timestamp强制执行镜像对齐(删除传播必须保证)。
         *   判定复杂度O(n):只比ID集合不等(不计完全相同顺序),不产生额外流量开销。 */
        const cloudIdsArr = (cloudVehicles||[]).map(v => String(v.id));
        const localIdsArr = VEHICLES.map(v => String(v.id));
        const sameIds = cloudIdsArr.length === localIdsArr.length &&
          cloudIdsArr.every(id => localIdsArr.includes(id));
        const needMirror = (cloudTs > lastSyncTs) || !sameIds;
        if(needMirror){
          /* 云端有更新: 执行完整镜像对齐(仅在有更新时执行,避免云端无
           * 变化时误删组员本地导入的备份数据) */
          /* V10.31.2 需求1【镜像同步必须尊重"本机未上云改动"】
           * 纯镜像 = 云端说啥就是啥, 于是本机三类改动都会被一次拉取吃掉:
           *   · 现场断网新增的车(云端没有) → 反向差集直接删, 数据永久丢失
           *   · 本机刚删掉的车(云端还在)   → 又被拉回来"复活"
           *   · 本机刚改过的车             → 被云端旧值覆盖, 改动静默失效
           * 这里引入 State 层的 dirty 台账(add/edit/del)参与合并决策:
           *   del  → 云端记录跳过, 不复活; 上云后在云端消失
           *   add/edit → 本地优先(云端字段做底, 本地覆盖), 并保留在本地独有集合中
           *   无意图 → 维持原镜像语义(云端删了就删), 删除传播不受影响
           */
          const _dirty=(typeof localDirtyMap==='function')?localDirtyMap():{};
          const _intent=function(id){const d=_dirty[String(id)];return (d&&d.t)?d.t:null;};
          const localById=new Map(VEHICLES.map(function(v){return [String(v.id),v];}));
          const cloudIds=new Set(cloudVehicles.map(function(v){return String(v.id);}));
          let addedCount=0,updatedCount=0,removedCount=0,keptLocal=0,revivedBlocked=0;
          const removedLocals=[];   // 云端已删 → 本地要跟着删的车(用于级联回收媒体)
          const nextVehicles=[];
          // 正向: 云端顺位遍历, 尊重本机意图
          cloudVehicles.forEach(function(sv){
            const cid=String(sv.id);
            const local=localById.get(cid);
            const it=_intent(cid);
            if(it==='del'){ revivedBlocked++; return; }          // 本机待删: 不复活
            let nv;
            if(!local){
              addedCount++;
              nv=Object.assign({},sv);
            }else if(it==='add'||it==='edit'){
              keptLocal++;                                        // 本机改动优先, 云端不覆盖
              nv=Object.assign({},sv,local);
            }else{
              updatedCount++;
              nv=Object.assign({},local,sv);
            }
            ['photoPaths','videoPaths','photoSections','photoLabels'].forEach(function(k){if(Array.isArray(nv[k]))nv[k]=nv[k].slice();});
            /* 本机尚未上云的 base64 媒体不能因为一次拉取而丢失(下轮同步重试) */
            _keepPendingLocalMedia(local,nv);
            nv.pinyin=getPinyin(nv.display);
            nextVehicles.push(nv);
          });
          // 反向: 本地有、云端无
          VEHICLES.forEach(function(lv){
            const lid=String(lv.id);
            if(cloudIds.has(lid)) return;
            const it=_intent(lid);
            if(it==='add'||it==='edit'){
              // 本机新增/改动尚未上云: 保留, 否则用户刚录的车会被云端"删掉"
              keptLocal++;
              nextVehicles.push(lv);
            }else if(it==='del'){
              /* 本机已删且云端也已不存在: 意图已达成(另一台设备已传播), 不计入删除 */
            }else{
              removedCount++;                                     // 云端已删 → 传播删除
              removedLocals.push({id:lv.id,display:lv.display});
            }
          });
          /* 云端删除传播时, 被删车的独享媒体不能变成"孤儿文件": 先级联进回收站
           * (只解除引用+打墓碑, 不删文件), 否则组员端图还在、车没了, 资源库越积越乱。 */
          if(removedLocals.length && typeof MediaLibrary!=='undefined' && MediaLibrary && typeof MediaLibrary.trashVehicleMedia==='function'){
            try{
              let _n=0;
              removedLocals.forEach(function(x){ _n += (MediaLibrary.trashVehicleMedia(x.id,x.display)||0); });
              if(_n) addSyncLog('云端删除传播 · 级联回收媒体 '+_n+' 项','gray');
            }catch(e){ console.warn('[同步] 删除级联媒体失败',e); }
          }
          // 原地替换: VEHICLES为const引用,persistVehicles/渲染闭包均持此引用
          // A3状态守卫: 走State.replaceVehicles(语义同旧length=0+push)
          State.replaceVehicles(nextVehicles);
          if(P){P.set(62,'正在写入本地数据...');P.stage('比对差异','done');P.stage('写入本地','active');}
          const totalChanges=addedCount+updatedCount+removedCount;
          // V10.6.0 问题4: 拉取合并后立即持久化——组员端重启后仍保有最新数据
          if(totalChanges>0)persistVehicles();
          if(totalChanges>0||keptLocal||revivedBlocked){
            const _guard=(keptLocal||revivedBlocked)?`，本机未上云改动已保留${keptLocal}条${revivedBlocked?('/拦截误复活'+revivedBlocked+'条'):''}`:'';
            _summaryOut=`数据同步完成：新增${addedCount}条，更新${updatedCount}条，删除${removedCount}条${_guard} ${syncData.version||''}`;
            addSyncLog(`从飞书拉取完成 · 新增${addedCount}条 更新${updatedCount}条 删除${removedCount}条${_guard} · ${syncData.version||''}`,'green');
          }else{
            _summaryOut=`数据已是最新 ${syncData.version||''}（共${syncData.vehicleCount||0}条）`;
            addSyncLog(`从飞书拉取完成 · 数据已是最新 · ${syncData.vehicleCount}条`,'green');
          }
        }else{
          showToast(`数据已是最新 (${syncData.version||''})`);
          addSyncLog(`从飞书拉取完成 · 数据已是最新 · ${syncData.vehicleCount}条`,'green');
        }
        localStorage.setItem('feishu_sync_data',JSON.stringify({vehicleCount:syncData.vehicleCount,version:syncData.version,timestamp:syncData.timestamp}));
        const ss=document.getElementById('sync-status-text');
        if(ss){ss.className='text-base font-bold text-green-600 flex items-center gap-2 mt-1';ss.innerHTML='<span class="w-2 h-2 rounded-full bg-green-500 pulse"></span>已同步';}
        const cv=document.getElementById('sync-cloud-ver');
        if(cv)cv.textContent='已连接 · '+(syncData.version||'v'+APP_VERSION)+' (最新)';
        // V10.3 问题5.2: 拉取成功即消化红点提示(本地已与云端对齐)
        _setSyncNewDot(false);
        renderBrandTags();
        renderVehicleList();
        /* V10.28.2: 媒体登记表独立增量拉取(不与车型 payload 混写)。
         * 资源库上传/删除只改登记表, 组员端须在这里并集合并, 才能看到组长新传的图。 */
        if(P){P.set(85,'拉取媒体台账...');P.stage('写入本地','done');P.stage('拉取媒体台账','active');}
        if(typeof MediaLibrary !== 'undefined' && MediaLibrary && typeof MediaLibrary.mediaRegistryPull === 'function'){
          try{
            if(await MediaLibrary.mediaRegistryPull()) renderVehicleList();
            /* V10.31.2: 拉取只做合并(云端∪本地), 本机若有"还没传上去"的删除墓碑,
             * 云端下一次又会把它拉回来 → 出现"删了又复活"。合并后立刻补交一次,
             * 让本地删除/新增的登记真正落到云端, 双向收敛而不是单向覆盖。 */
            if(typeof MediaLibrary.flushRegistrySync === 'function'){
              const okR=await MediaLibrary.flushRegistrySync();
              if(okR)addSyncLog('媒体台账已双向合并上云','green');
            }
            /* V10.31.2 需求1: 记录"已看到"的媒体上云时间, 避免同一条媒体更新反复亮红点 */
            try{
              const _ca=(typeof MediaLibrary.mediaCloudAt==='function')?MediaLibrary.mediaCloudAt():Date.now();
              localStorage.setItem('tcg_media_seen_at', String(_ca||Date.now()));
            }catch(e){}
          }catch(e){ console.warn('[同步] 媒体登记表拉取失败', e); }
        }
      }
    }else{
      _fatal=true;
      if(P)P.fail('飞书云端暂无同步数据，请等待组长上传');
      else showToast('飞书云端暂无同步数据，请等待组长上传');
      addSyncLog('从飞书拉取失败 · 云端无数据','red');
    }
    // V10.15.6 账号级字段选项云同步: 车辆镜像完成后顺带拉取云端选项, 保证
    // 组长增删改的断电位置/钥匙/步骤选项跨设备一致; 无数据/网络失败静默保持本地。
    if(typeof syncFieldOptionsFromCloud==='function'){syncFieldOptionsFromCloud();}
    /* V10.31.2 需求1/3【拉取后的反向传播】
     * 拉取会保留"本机未上云改动"(新增/编辑/删除), 但这些改动如果不回传,
     * 就永远只在组长这台机器上可见 —— 用户看到的现象是"我这边改了, 组员那边没有"。
     * 因此: 有未上云改动 → 立即调度一次上传把它们传上去;
     *       没有未上云改动 → 把当前媒体路径设为指纹基线, 避免每次拉取都误触发上传。 */
    try{
      const _dmd=(typeof localDirtyMap==='function')?localDirtyMap():{};
      const _dn=_dmd?Object.keys(_dmd).length:0;
      if(_dn>0&&typeof scheduleAutoSyncAfterSave==='function'){
        addSyncLog('检测到本机未上云改动 '+_dn+' 条，已调度回传云端','blue');
        scheduleAutoSyncAfterSave();
      }else if(typeof _markMediaFingerprint==='function'){
        _markMediaFingerprint();
      }
    }catch(e){ console.warn('[同步] 拉取后反向传播调度失败',e); }
    /* V10.33.0 需求5: 品牌/车系/配置字典跟随同一次云端拉取合并。
     * 旧状: 这些选项只有内置硬编码 + 本机 prompt 结果, 组长在 A 设备加的
     * 品牌/车系在 B 设备、组员端永远看不到 —— 用户称为"只保留在本地"。
     * 现在字典作为独立云端文件 catalog_dict.json 一起双向同步:
     *   - 拉取: 云端较新项覆盖本地(墓碑也覆盖, 删掉的不会复活);
     *   - 本机有未同步改动(pendingDirty)时, 拉完后自动回推, 保证改动真正出本机。 */
    try{
      if(window.Catalog&&typeof Catalog.syncDown==='function'){
        Promise.resolve(Catalog.syncDown()).then(function(r){
          if(r&&r.ok&&r.added) addSyncLog('车型选项配置已合并云端 '+(r.added||0)+' 项','blue');
          var st=null;try{st=Catalog.status();}catch(e){}
          if(st&&st.pendingDirty&&typeof Catalog.syncUp==='function'){
            return Catalog.syncUp().then(function(u){
              if(u&&u.ok) addSyncLog('本机车型选项配置已回传云端','blue');
            });
          }
        }).catch(function(e){ console.warn('[同步] 车型选项字典同步失败',e&&e.message); });
      }
    }catch(e){ console.warn('[同步] 车型选项字典调度失败',e&&e.message); }
    if(P){ if(!_fatal){P.stage('拉取媒体台账','done');P.success(_summaryOut||'数据已是最新');} }
    else if(_summaryOut&&!_fatal)showToast(_summaryOut);
  }catch(err){
    if(P)P.fail('从云端同步失败: '+((err&&err.message)||err),err);
    else showToast('从飞书获取数据失败: '+err.message);
    addSyncLog('从飞书拉取失败 · '+err.message,'red');
  }finally{
    try{if(typeof window!=='undefined')window.__tcgSyncDownloadBusy=false;}catch(e){};   // V10.31.0: 任何分支都必须释放, 否则一次失败会永久锁死拉取
  }
}

function addSyncLog(msg,color){
  let logs=JSON.parse(localStorage.getItem('sync_logs')||'[]');
  logs.unshift({msg,color:color||'gray',time:new Date().toLocaleString('zh-CN')});
  logs=logs.slice(0,20);
  localStorage.setItem('sync_logs',JSON.stringify(logs));
  renderSyncLog();
}

/**
 * ===================== V10.3 问题5.2: 云端新数据红点通知 =====================
 * 需求: 组员端(及组长端)在云端有新数据时,通过红点/提示条感知并引导拉取。
 * 方案: 静默下载云端vehicle_sync_data.json的元数据,对比本地feishu_sync_data
 *       的timestamp——云端更新→数据中心/侧边菜单"数据同步"入口亮红点+
 *       同步中心顶部琥珀色提示条;拉取成功后红点自动消化。
 * 节流: 5分钟内不重复联网核查(登录/进数据页/进同步中心/resume多入口共用)。
 * 容错: 任一步失败静默跳过,红点状态保持原样——提示功能绝不阻塞主流程。
 */
let _cloudCheckBusy=false;
let _cloudCheckLastTs=0;
const CLOUD_CHECK_THROTTLE_MS=5*60*1000;

/**
 * 设置/清除"云端新数据"红点(全部入口+提示条联动)
 * @param {boolean} on - true=亮红点; false=清除
 */
function _setSyncNewDot(on){
  ['sync-new-dot','sync-new-dot-side'].forEach(id=>{
    const el=document.getElementById(id);
    if(el)el.classList.toggle('hidden',!on);
  });
  const hint=document.getElementById('sync-new-hint');
  if(hint)hint.classList.toggle('hidden',!on);
}

/**
 * 静默检查云端是否有新数据
 * @param {boolean} [force] - true=忽略节流立即检查(登录场景)
 * @returns {Promise<void>}
 */
async function checkCloudDataUpdate(force){
  if(!state.currentUser)return; // 未登录不检查
  const now=Date.now();
  if(!force&&now-_cloudCheckLastTs<CLOUD_CHECK_THROTTLE_MS)return; // 节流
  if(_cloudCheckBusy)return;
  _cloudCheckBusy=true;
  _cloudCheckLastTs=now;
  try{
    /* V10.14.1 修复【云端更新感知静默失效】: 原直读 localStorage——组员端本地无
     * 保存配置时恒被 feishuCfgReady 静默拦截,60秒轻量通知轮询形同虚设(红点永不
     * 亮)。改走 getFeishuCfg() 统一出口(syncSub 随之正确解析,V10.10.0 语义保留)。 */
    const cfg=getFeishuCfg();
    if(!feishuCfgReady(cfg))return; // 未配置同步:跳过
    /* V10.7.0 问题2: 组员端轻量感知通道——优先读云端"数据更新通知"文件
     * (data_update_notice.json,数百字节)。组长端上传成功后写入该文件,
     * 组员60秒轮询命中即感知"组长已更新数据",无需下载数MB级全量车型JSON。
     * 通知时间戳>本地水位→亮红点并直接返回;通知<=水位→同样直接返回(流量双省);
     * 通知文件不存在(老版本组长端上传/通知写入失败)→回退原全量比对逻辑,兼容完整。 */
    const local=JSON.parse(localStorage.getItem('feishu_sync_data')||'{}');
    const localTs=local.timestamp?new Date(local.timestamp).getTime():0;
    try{
      const noticeToken=await getFeishuToken(cfg,2);
      const notice=await downloadJsonFromDataFeishu(noticeToken,'data_update_notice.json',cfg.syncSub);
      if(notice&&notice.type==='data_update_notice'&&notice.timestamp){
        const noticeTs=new Date(notice.timestamp).getTime();
        /* V10.31.2 需求1【媒体台账独立感知】
         * 组长在资源库新增/删除媒体时车型 payload 通常不变, 只比 timestamp 会漏,
         * 组员端就永远不知道要去拉台账(现象: "我这边图删了/加了, 组员那边没动静")。 */
        const _seenMedia=(function(){ try{ return parseInt(localStorage.getItem('tcg_media_seen_at')||'0',10)||0; }catch(e){ return 0; } })();
        const cloudMediaAt=parseInt(notice.mediaAt||0,10)||0;
        const mediaNew=cloudMediaAt>_seenMedia;
        if(noticeTs>localTs){
          _setSyncNewDot(true);
          const hint=document.getElementById('sync-new-hint-text');
          if(hint)hint.textContent='云端有新数据('+(notice.version||'新版本')+' · '+(notice.vehicleCount||'?')+'条，'+(notice.uploadedBy||'组长')+'已上传)，请拉取获取最新版本';
          const cv1=document.getElementById('sync-cloud-ver');
          if(cv1&&notice.version)cv1.textContent='有新数据 · '+notice.version;
          console.log('[同步] 通过更新通知感知到新数据:',notice.version,notice.timestamp);
        }else if(mediaNew){
          /* 车型数据没更新但媒体台账有更新 → 只提示拉取媒体, 不当成"车型新版本"。 */
          _setSyncNewDot(true);
          const hintM=document.getElementById('sync-new-hint-text');
          if(hintM)hintM.textContent='云端资源库有更新(新增/删除媒体)，请拉取同步';
          console.log('[同步] 感知到媒体台账更新 mediaAt=',cloudMediaAt);
        }else{
          _setSyncNewDot(false);
          const cv2=document.getElementById('sync-cloud-ver');
          if(cv2&&notice.version)cv2.textContent='已连接 · '+notice.version+' (最新)';
        }
        return; // 轻量通道已裁决: 不再下载全量JSON
      }
    }catch(e){console.warn('[同步] 更新通知读取失败,回退全量比对:',e&&e.message);}
    // 回退路径: 通知文件不可用(老版本组长上传的数据),维持原全量比对逻辑
    const syncData=await downloadSyncDataMigrated(cfg);
    if(!syncData||!syncData.timestamp)return; // 云端无数据:跳过
    const cloudTs=new Date(syncData.timestamp).getTime();
    const local2=JSON.parse(localStorage.getItem('feishu_sync_data')||'{}');
    const localTs2=local2.timestamp?new Date(local2.timestamp).getTime():0;
    const hasNew=cloudTs>localTs2;
    _setSyncNewDot(hasNew);
    // 顺带刷新同步中心的云端版本显示(拉取失败不改动)
    const cv=document.getElementById('sync-cloud-ver');
    if(cv&&syncData.version)cv.textContent=hasNew?'有新数据 · '+(syncData.version||''):'已连接 · '+(syncData.version||'')+(cloudTs<=localTs2?' (最新)':'');
    if(hasNew){
      const hint=document.getElementById('sync-new-hint-text');
      if(hint)hint.textContent='云端有新数据('+(syncData.version||'新版本')+' · '+(syncData.vehicleCount||'?')+'条),请拉取获取最新版本';
      console.log('[同步] 检测到云端新数据:',syncData.version,syncData.timestamp);
    }
  }catch(err){
    console.warn('[同步] 云端新数据检查失败(跳过):',err&&err.message);
  }finally{
    _cloudCheckBusy=false;
  }
}

function addBackupHistory(type,filename,count,size){
  let history=JSON.parse(localStorage.getItem('backup_history')||'[]');
  history.unshift({type,filename,count,size,time:new Date().toLocaleString('zh-CN')});
  history=history.slice(0,10);
  localStorage.setItem('backup_history',JSON.stringify(history));
  renderBackupHistory();
}

function renderBackupHistory(){
  const c=document.getElementById('backup-history');
  if(!c)return;
  let history=JSON.parse(localStorage.getItem('backup_history')||'[]');
  if(history.length===0){c.innerHTML='';return;}
  const sizeText=(s)=>s>=1048576?(s/1048576).toFixed(1)+'MB':s>=1024?(s/1024).toFixed(0)+'KB':s+'B';
  const typeText=(t)=>t==='local'?'本地':'飞书云';
  c.innerHTML='<div class="text-xs font-medium text-gray-500 mb-1.5">备份记录</div>'+
    history.map(h=>'<div class="flex items-center justify-between py-1.5 px-2 rounded-lg bg-gray-50 mb-1">'+
    '<div class="flex items-center gap-2">'+
    '<span class="text-xs '+(h.type==='local'?'text-blue-600':'text-green-600')+' font-medium">'+typeText(h.type)+'</span>'+
    '<span class="text-xs text-gray-400">'+h.count+'条</span>'+
    '<span class="text-xs text-gray-400">'+sizeText(h.size)+'</span></div>'+
    '<span class="text-xs text-gray-300">'+h.time+'</span></div>').join('');
}

/**
 * 导出同步配置 - V5.8对齐安装包命名方案
 * 对齐点: ①文件名 cloud_sync_config.json(APK同名,便于两端互认)
 *         ②payload顶层增加exportedAt字段 ③toast文案"导出配置已下载"
 * 保留: 车辆数据随行导出(本项目自V5.3以来的配置+数据一体备份习惯,向后兼容)
 */
async function exportSyncConfig(){
  /* V10.14.1 修复【导出配置值残缺】: 原直读 localStorage——组员端导出的 appId/folder
   * 可能为空或历史脏值。改走 getFeishuCfg()(导出 payload 本就不含 Secret,无泄密面);
   * interval 为用户偏好数字,保留 localStorage 回显语义。 */
  const cfg=getFeishuCfg();
  const saved=JSON.parse(localStorage.getItem('feishu_config')||'{}');
  const exportData={
    type:'sync_config_backup',
    exportedAt:new Date().toISOString(),
    version:'v'+APP_VERSION,
    timestamp:new Date().toISOString(),
    feishuConfig:{appId:cfg.appId,folder:cfg.folder,interval:saved.interval||cfg.interval},
    vehicleCount:VEHICLES.length,
    vehicles:VEHICLES.map(v=>({id:v.id,brand:v.brand,series:v.series,config:v.config,display:v.display,powerType:v.powerType,position:v.position,steps:v.steps,keyFrame:v.keyFrame,keyContainer:v.keyContainer,remarks:v.remarks,photos:v.photos,photoPaths:v.photoPaths,photoSections:v.photoSections,photoLabels:v.photoLabels,keyPhotoRemark:v.keyPhotoRemark,videos:v.videos,videoPaths:v.videoPaths}))
  };
  const blob=new Blob([JSON.stringify(exportData,null,2)],{type:'application/json'});
  // 对齐APK: 固定文件名 cloud_sync_config.json(两端互认),不传分享标题(回退文件名)
  const filename='cloud_sync_config.json';
  await shareFile(blob,filename,'application/json');
  showToast('导出配置已下载');
  addSyncLog(`配置导出完成 · ${VEHICLES.length}条 · ${filename}`,'blue');
}

/**
 * V10.9.1 问题3: 组员端导入备份——触发文件选择器
 * 权限: 组长/组员均可使用(本地数据恢复,不涉及上云,无需编辑权限)
 */
function triggerImportBackup(){
  const input=document.getElementById('import-backup-input');
  if(input){input.value='';input.click();}
}

/**
 * V10.9.1 问题3: 处理备份文件导入
 * 兼容格式:
 *   ① sync_config_backup(标准导出格式,含type/vehicles/version)
 *   ② vehicle_poweroff_backup(旧版备份格式)
 *   ③ 裸车辆数组(兜底兼容)
 * 策略: 智能合并——同ID覆盖,新增追加,导入前二次确认(防止误操作覆盖本地数据)
 * @param {HTMLInputElement} inputEl - 文件选择input元素
 */

/**
 * V10.31.2 需求1【恢复备份时的媒体合并】
 * 备份里的路径是"备份那一刻"的事实, 但本机可能有备份时刻之后才拍、还没上云的照片
 * (data: base64)。旧代码直接 `v.photoPaths=sv.photoPaths||[]` 把本地数组整体换掉,
 * 这些待上传媒体当场丢失, 用户看到的是"恢复备份后刚拍的照片没了"。
 * 规则: 备份路径在前(保持备份内的板块/标签顺序), 本地仍存在的非 base64 路径去重追加,
 *       本地待上云 base64 一律追加到最后, 板块/标签同步补齐保证下标对齐。
 */
function _mergeRestoreMedia(target, src){
  if(!target) return src;
  const sv = src || {};
  function merge(kind, secKey, labKey){
    const fromBak = Array.isArray(sv[kind]) ? sv[kind] : [];
    const localArr = Array.isArray(target[kind]) ? target[kind] : [];
    const out = [];
    const outSec = [];
    const outLab = [];
    fromBak.forEach(function(p, i){
      if(!p || out.indexOf(p) >= 0) return;
      out.push(p);
      if(secKey) outSec.push((sv[secKey] || [])[i] || 'exterior');
      if(labKey) outLab.push((sv[labKey] || [])[i] || '');
    });
    localArr.forEach(function(p, i){
      if(!p || out.indexOf(p) >= 0) return;
      out.push(p);
      if(secKey) outSec.push((target[secKey] || [])[i] || 'exterior');
      if(labKey) outLab.push((target[labKey] || [])[i] || '');
    });
    target[kind] = out;
    if(secKey) target[secKey] = outSec;
    if(labKey) target[labKey] = outLab;
  }
  merge('photoPaths', 'photoSections', 'photoLabels');
  merge('videoPaths');
  target.photos = (target.photoPaths || []).length;
  target.videos = (target.videoPaths || []).length;
  return target;
}

async function handleImportBackup(inputEl, presetData){
  /* V10.31.2 需求1 修复【云端备份恢复必崩】: 云端备份列表点"恢复"时传的是
   * handleImportBackup(null, data) —— inputEl 为 null, 旧版第一行直接读
   * inputEl.files 抛 "Cannot read properties of null (reading 'files')",
   * 恢复按钮点了没任何反应, 只有控制台报错。改为空值安全读取。 */
  const file=(inputEl&&inputEl.files)?inputEl.files[0]:null;
  if(!file&&!presetData){return;}
  if(file&&file.size>50*1024*1024){showToast('备份文件过大(>50MB),请检查文件');return;}
  showToast('正在读取备份文件...');
  try{
    let data;
    if(presetData){
      /* V10.28.3: 云端备份恢复直接传已解析的数据, 复用同一套格式解析/合并/二次确认 */
      data=presetData;
    }else{
      const text=await new Promise((resolve,reject)=>{
        const reader=new FileReader();
        reader.onload=e=>resolve(e.target.result);
        reader.onerror=()=>reject(new Error('文件读取失败'));
        reader.readAsText(file);
      });
      try{data=JSON.parse(text);}catch(e){throw new Error('文件格式错误,不是有效的JSON');}
    }
    
    // 兼容多种格式,提取车辆数组
    let vehicles=null;
    let sourceType='未知格式';
    if(data&&data.type==='sync_config_backup'&&Array.isArray(data.vehicles)){
      vehicles=data.vehicles;
      sourceType='标准备份('+(data.version||'v?')+')';
    }else if(data&&data.type==='vehicle_poweroff_backup'&&Array.isArray(data.vehicles)){
      vehicles=data.vehicles;
      sourceType='旧版备份';
    }else if(Array.isArray(data)&&data.length>0&&data[0].id!==undefined){
      vehicles=data;
      sourceType='裸数组格式';
    }else if(data&&Array.isArray(data.vehicles)&&data.vehicles.length&&data.vehicles[0]&&data.vehicles[0].id!==undefined){
      /* V10.31.2 兜底: 早期 doBackup 写出的备份没有 type 字段, 只靠上面两个
       * 精确匹配会全部落空 → "备份文件中没有车辆数据", 历史备份永远恢复不了。
       * 只要 vehicles 是车型数组就按应用备份处理(只放宽识别, 不改合并语义)。 */
      vehicles=data.vehicles;
      sourceType='应用备份('+(data.version||data.appVersion||'v?')+')';
    }
    
    if(!vehicles||!vehicles.length){throw new Error('备份文件中没有车辆数据');}
    
    // 统计导入信息
    const localIds=new Set(VEHICLES.map(v=>v.id));
    let newCount=0,updateCount=0;
    vehicles.forEach(v=>{
      if(localIds.has(v.id))updateCount++;
      else newCount++;
    });
    
    // 二次确认: 使用showConfirm+confirmCancelCallback的标准Promise封装
    const msg=`将导入 ${vehicles.length} 条车辆数据\n来源: ${sourceType}\n新增: ${newCount} 条\n覆盖: ${updateCount} 条\n\n导入后本地数据将被合并,是否继续?`;
    const ok=await new Promise(resolve=>{
      showConfirm('导入备份确认',msg,()=>resolve(true));
      confirmCancelCallback=()=>resolve(false);
    });
    if(!ok){showToast('已取消导入');if(inputEl)inputEl.value='';return;}
    
    // 执行合并
    let added=0,updated=0;
    /* V10.31.2 需求1: 记录本次恢复命中的车型 id 与意图(覆盖=edit / 新增=add),
     * 恢复完统一标记"本机未上云改动", 否则下一次拉取会把刚恢复的数据冲掉 */
    const _importMarks=[];
    vehicles.forEach(sv=>{
      const v=VEHICLES.find(x=>x.id===sv.id);
      if(v){
        // 已存在: 覆盖更新
        v.display=sv.display;v.brand=sv.brand;v.series=sv.series;v.config=sv.config;
        v.powerType=sv.powerType;v.position=sv.position;v.steps=sv.steps;
        v.keyFrame=sv.keyFrame;v.keyContainer=sv.keyContainer;v.remarks=sv.remarks;
        /* V10.31.2 需求1: 媒体改为"备份路径 + 本机待上传媒体"合并。
         * 旧代码 `v.photoPaths=sv.photoPaths||[]` 会把本机在备份之后新拍、尚未上云的
         * base64 照片整体抹掉, 并把 photoSections 写成 undefined, 恢复后照片板块全部
         * 退回 exterior、标签丢失(用户看到的是"恢复备份后照片乱套了")。 */
        _mergeRestoreMedia(v, sv);
        v.keyPhotoRemark=sv.keyPhotoRemark;
        if(sv.size!==undefined)v.size=sv.size;
        if(sv.brandId!==undefined)v.brandId=sv.brandId;
        v.pinyin=getPinyin(sv.display);
        updated++;
        _importMarks.push({id:sv.id,t:'edit'});
      }else{
        // 新增: 构造完整车辆对象
        const nv={
          id:sv.id,display:sv.display,brand:sv.brand,series:sv.series,
          config:sv.config,powerType:sv.powerType,position:sv.position,
          steps:sv.steps,keyFrame:sv.keyFrame,keyContainer:sv.keyContainer,
          remarks:sv.remarks,photoPaths:(sv.photoPaths||[]).slice(),photos:(sv.photoPaths||[]).length,
          photoSections:[],photoLabels:[],keyPhotoRemark:sv.keyPhotoRemark,
          videoPaths:(sv.videoPaths||[]).slice(),videos:(sv.videoPaths||[]).length
        };
        /* V10.31.2 需求1: 新增分支同样过一遍媒体合并 —— 保证 photoSections/photoLabels
         * 与 photoPaths 等长对齐(备份里字段缺失时旧代码会留下 undefined, 渲染时越界) */
        _mergeRestoreMedia(nv, sv);
        if(sv.size!==undefined)nv.size=sv.size;
        if(sv.brandId!==undefined)nv.brandId=sv.brandId;
        nv.pinyin=getPinyin(sv.display);
        State.pushVehicle(nv); // A3状态守卫: 追加预构建对象(持久化由下方统一persistVehicles一次)
        added++;
        _importMarks.push({id:sv.id,t:'add'});
      }
    });
    
    // 保存到本地
    persistVehicles();
    /* V10.31.2: 新版备份带媒体快照(登记表/回收站/删除队列), 恢复时一并合并,
     * 否则恢复完登记表仍是当前状态, 备份时刻已删的图会被当成"存活"重新展示。 */
    let _mediaImportText='';
    try{
      const _ML=(typeof MediaLibrary!=='undefined')?MediaLibrary:null;
      if(data&&data.media&&_ML&&typeof _ML.applyBackupSnapshot==='function'){
        const ap=_ML.applyBackupSnapshot(data.media);
        _mediaImportText=` · 媒体台账${ap.registry}条/回收站${ap.trash}条/待清理${ap.queue}条`;
      }
    }catch(e){console.warn('[导入] 媒体快照应用跳过',e);}
    /* V10.31.2 需求1【恢复备份必须登记为"本机未上云改动"】—— "恢复完又被拉取冲掉"的根因。
     * doSyncDownload 镜像策略是"云端为唯一真源", 只有 State 里带 add/edit/del 意图的车型
     * 才享有本地优先。旧代码恢复备份只写 VEHICLES 不写意图, 于是下一次拉取:
     *   · 备份里有、云端没有的车 → 被当"云端已删除"直接删掉(用户: 恢复完同步一次全没了)
     *   · 备份覆盖过的车          → 被云端旧值原样盖回(用户: 恢复了一个寂寞)
     * 这里逐条标脏, 并在下面立即调度一次回传, 让恢复结果真正落到云端。 */
    let _dirtyMarked=0;
    try{
      if(typeof markLocalDirty==='function'){
        _importMarks.forEach(function(m){
          try{ markLocalDirty(m.id,m.t); _dirtyMarked++; }catch(e){}
        });
      }
    }catch(e){console.warn('[导入] 标记待上云失败',e);}
    /* 恢复后媒体路径集合可能整体变化: 用恢复结果重建指纹基线, 否则紧接着的拉取会拿旧指纹
     * 判定"媒体没变", 恢复出来的图一直不上云。 */
    try{ if(typeof _markMediaFingerprint==='function')_markMediaFingerprint(); }catch(e){}
    /* 组长端立刻把恢复结果回传云端(8 秒防抖); 组员端无权限时函数内部静默跳过,
     * 但上面已写入 dirty, 组员本机数据不会再被云端覆盖。 */
    try{ if(typeof scheduleAutoSyncAfterSave==='function')scheduleAutoSyncAfterSave(); }catch(e){}
    // 刷新界面
    if(typeof renderVehicleList==='function')renderVehicleList();
    if(typeof refreshVehicleCount==='function')refreshVehicleCount();
    
    const result=`导入完成 · 新增${added}条 · 覆盖${updated}条${_mediaImportText}`+( _dirtyMarked?` · 待上云${_dirtyMarked}条`:'');
    showToast(result);
    addSyncLog(`备份导入完成 · 来源:${sourceType} · 新增${added}条 · 覆盖${updated}条${_mediaImportText}`,'green');
  }catch(e){
    showToast('导入失败: '+e.message);
    addSyncLog('备份导入失败: '+e.message,'red');
  }finally{
    if(inputEl)inputEl.value='';
  }
}

/* ===================== V10.28.3 云端备份恢复（数据回滚） =====================
 * 备份由 doBackup() 写入「APP数据备份/备份文件/vehicle_backup_*.json」。
 * 恢复 = 列出云端备份 → 下载 → 复用 handleImportBackup 的格式解析/合并/二次确认。
 * 合并策略与本地导入完全一致(同 ID 覆盖、新 ID 追加), 不静默清空本地数据。
 */
async function openCloudBackupList(){
  openModal('modal-cloud-backups');
  const meta=document.getElementById('cloud-backups-meta');
  const list=document.getElementById('cloud-backups-list');
  if(list)list.innerHTML='<div class="text-xs text-gray-400 py-6 text-center">读取云端备份列表…</div>';
  if(meta)meta.textContent='';
  const cfg=getFeishuCfg();
  if(!feishuCfgReady(cfg,true)){closeModal('modal-cloud-backups');return;}
  try{
    const token=await getFeishuToken(cfg);
    const folder=await getDataSubFolderToken(token,cfg.backupSub);
    if(!folder)throw new Error('云端备份目录不可用');
    const files=((await feishuListFiles(token,folder))||[]).filter(f=>/\.json$/i.test(f.name||''));
    files.sort((a,b)=>(parseInt(b.modified_time||0,10)||0)-(parseInt(a.modified_time||0,10)||0));
    if(!files.length){
      if(list)list.innerHTML='<div class="text-xs text-gray-400 py-6 text-center">云端暂无备份文件</div>';
      return;
    }
    if(meta)meta.textContent='共 '+files.length+' 份备份（按时间倒序）';
    if(list)list.innerHTML=files.map(f=>{
      const ms=Number(f.modified_time||0)*1000;
      /* V10.31.2 需求1: 备份时间必须按本机时区显示。
       * 旧实现 toISOString() 是 UTC, 北京用户看到的备份时间比实际早 8 小时 ——
       * "我 10 点的备份怎么显示 2 点" 会直接导致用户怀疑选错了备份。 */
      /* helper 兜底: E2E 沙箱按命名块抽函数源码, 模块级 _fmtLocalDT 不在抽取范围内,
         这里退化为等效内联格式化, 保证脚本单跑不 ReferenceError。 */
      const t=ms>0?(typeof _fmtLocalDT==='function'?_fmtLocalDT(ms):(function(){
        const d=new Date(ms), p=function(n){return (n<10?'0':'')+n;};
        return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+
          p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds());
      })()):'时间未知';
      const kb=Number(f.size)>0?Math.round(Number(f.size)/1024)+'KB':'';
      const meta2=kb?(t+' · '+kb):t;
      /* 按 token 恢复: 同名多档(vehicle_backup_2026-10-03.json 两份)必须能选到较早的那份 */
      return '<div class="flex items-center justify-between gap-2 py-2 border-b border-gray-100">'+
        '<div class="min-w-0"><div class="text-sm text-gray-800 truncate">'+esc(f.name)+'</div>'+
        '<div class="text-xs text-gray-400 mt-0.5">'+meta2+'</div></div>'+
        '<button onclick="restoreCloudBackup(\''+esc(f.token)+'\',\''+esc(f.name)+'\')" class="text-xs px-2 py-1 rounded bg-blue-50 text-blue-600 flex-shrink-0">恢复</button></div>';
    }).join('');
  }catch(e){
    if(list)list.innerHTML='<div class="text-xs text-gray-400 py-6 text-center">读取失败：'+esc(e.message)+'</div>';
  }
}

async function restoreCloudBackup(fileToken,name){
  const cfg=getFeishuCfg();
  if(!feishuCfgReady(cfg,true))return;
  const P=(typeof window!=='undefined'&&window.TCGProgress)?window.TCGProgress:null;
  if(P)P.open({title:'从云端恢复备份',subtitle:'正在获取飞书凭据…',timeoutMs:600000,stages:['获取凭据','下载备份','校验内容']});
  try{
    const token=await getFeishuToken(cfg);
    if(P){P.stage('获取凭据','done');P.stage('下载备份','active');P.set(35,'正在下载 '+(name||'云端备份')+'…');}
    const data=await downloadJsonByFileToken(token,fileToken);
    if(!data)throw new Error('备份文件为空或已不存在');
    if(P){P.stage('下载备份','done');P.stage('校验内容','active');P.set(75,'已下载，正在校验备份格式…');}
    if(!data.vehicles||!Array.isArray(data.vehicles))throw new Error('备份内容缺少车型数组，可能不是本应用的备份文件');
    if(P){P.stage('校验内容','done');P.set(90,'校验通过：'+data.vehicles.length+' 条车型，请确认导入方式');}
    /* 进度弹窗 z-index 高于二次确认弹层, 必须先收起再交给 handleImportBackup,
       否则用户看不到"覆盖/合并"确认框, 会误以为恢复卡死。 */
    if(P)P.close();
    closeModal('modal-cloud-backups');
    await handleImportBackup(document.getElementById('import-backup-input'),data);
    addSyncLog('云端备份恢复 · '+(name||fileToken),'blue');
  }catch(e){
    if(P){P.fail('云端备份恢复失败', e&&e.message?e.message:String(e));}
    else showToast('恢复失败: '+(e&&e.message?e.message:e));
    addSyncLog('云端备份恢复失败: '+(e&&e.message?e.message:e),'red');
  }
}

function renderSyncLog(){
  const c=document.getElementById('sync-log-list');
  if(!c)return;
  let logs=JSON.parse(localStorage.getItem('sync_logs')||'[]');
  if(logs.length===0){
    c.innerHTML='<div class="text-center py-8"><div class="text-gray-300 text-sm">暂无同步记录</div><div class="text-xs text-gray-400 mt-1">首次使用，无同步日志</div></div>';
    return;
  }
  const colorMap={green:'bg-green-500',blue:'bg-blue-500',red:'bg-red-500',gray:'bg-gray-300'};
  c.innerHTML=logs.map(l=>`
    <div class="flex items-start gap-3"><div class="w-2 h-2 rounded-full ${colorMap[l.color]||'bg-gray-300'} mt-1.5 flex-shrink-0"></div><div class="flex-1"><div class="text-xs text-gray-800">${l.msg}</div><div class="text-xs text-gray-400 mt-0.5">${l.time}</div></div></div>
  `).join('');
}

// ===================== PHOTO VIEWER =====================
/**
 * 图片加载失败兜底 - V5.3防御性编程
 * 数据引用经启动清洗已无死链,此函数防御运行时文件损坏/被系统清理等极端场景
 * @param {HTMLImageElement} img - 加载失败的img元素
 */

/* ============================================================
 * V10.31.0 云端同步自检（用户第13.1/13.2条落地）
 * ------------------------------------------------------------
 * 背景: 用户反馈"媒体数据上传到飞书存在异常无法成功上云""备份/拉取不知哪里异常",
 *   而旧实现失败只有一句 toast + 一行红日志, 无法区分究竟卡在
 *   凭据 / 目录缺失 / 单层目录 1500 文件上限(1062507) / 容量满(1061101) /
 *   权限不足(1061004) / 文件名合规(1061109)。组长现场只能反复点同步。
 * 本模块做一次只读诊断(不改任何数据、不上传任何文件、不签发 STS),
 *   把每个环节的真实返回摆出来, 并给出对应处置建议。
 * 调用入口: 同步中心 →「云端同步自检」；window.SyncDiag.run()
 * ============================================================ */
let _diagBusy = false;
const DIAG_MAX_FILES_PER_FOLDER = 1500; // 飞书单层目录文件上限(错误码 1062507)

function _diagCountSubFolders(token, topToken){
  /* 返回 {topFiles, subCount, maxSubFiles, maxSubName} —— 用于判定
   * 单层 1500 上限风险(媒体按车型分目录后, 顶层只剩子目录, 风险落在子目录)。 */
  return feishuListFiles(token, topToken).then(async function(entries){
    const files = (entries || []).filter(function(f){ return f.type === 'file'; });
    const subs = (entries || []).filter(function(f){ return f.type === 'folder'; });
    let maxSubFiles = 0, maxSubName = '';
    for (const sub of subs) {
      if (!sub || !sub.token) continue;
      try {
        const list = await feishuListFiles(token, sub.token);
        const cnt = (list || []).filter(function(f){ return f.type === 'file'; }).length;
        if (cnt > maxSubFiles) { maxSubFiles = cnt; maxSubName = sub.name || ''; }
      } catch (e) { /* 单个子目录不可读不影响整体诊断 */ }
    }
    return { topFiles: files.length, subCount: subs.length, maxSubFiles: maxSubFiles, maxSubName: maxSubName };
  });
}

/* V10.35.20 需求1: 待清理删除队列的"三态"判定(纯函数, 便于单测)。
 * 入参 items 为 MediaLibrary.deleteQueueItems() 的返回; now 可注入便于测试。 */
const DIAG_DELETE_QUEUE_GRACE_MS = 30 * 60 * 1000; // 2 个后台消费周期
function _diagDeleteQueueVerdict(items, now){
  const t0 = Number(now) || Date.now();
  const list = (Array.isArray(items) ? items : []).filter(function(it){ return it && it.path; });
  const pending = list.filter(function(it){ return it.status !== 'done'; });
  if (!pending.length) return { ok: true, pending: 0, errored: 0, stale: 0, oldestWaitMin: 0, detail: '无待清理项' };
  const detailOf = function(it){
    const raw = String(it.path || '');
    const short = raw.length > 56 ? ('…' + raw.slice(-55)) : raw;
    const res = String(it.result || '').replace(/\s+/g, ' ').trim().slice(0, 110);
    const tries = Number(it.tries) || 0;
    return short + (tries ? ('（已重试 ' + tries + ' 次' + (res ? ('：' + res) : '') + '）') : '');
  };
  const errored = pending.filter(function(it){ return it.status === 'error'; });
  if (errored.length) {
    return { ok: false, pending: pending.length, errored: errored.length, stale: 0, oldestWaitMin: 0,
      detail: '有 ' + errored.length + ' 项后台清理失败：' + detailOf(errored[0])
        + '。处理建议：资源库 → 回收站 → 清理队列点「重试提交」，或到 GitHub Actions 的 Media Hard Delete 查看日志' };
  }
  /* V10.35.20 需求1: 队列时间可能是本地写入的毫秒数, 也可能是云端回写的 ISO 串,
   * 旧版直接 Number(v) 对 ISO 串得 NaN → 滞留永远判不出来, 这里统一归一。 */
  const _tsOf = function(v){
    if (v === null || v === undefined || v === '') return 0;
    if (typeof v === 'number') return isFinite(v) ? v : 0;
    const n = Number(v);
    if (isFinite(n) && n > 0) return n;
    const d = Date.parse(String(v));
    return isFinite(d) ? d : 0;
  };
  const ageOf = function(it){
    const ts = _tsOf(it.processedAt) || _tsOf(it.at) || 0;
    return ts > 0 ? (t0 - ts) : 0;
  };
  const stale = pending.filter(function(it){ return ageOf(it) >= DIAG_DELETE_QUEUE_GRACE_MS; });
  if (stale.length) {
    return { ok: false, pending: pending.length, errored: 0, stale: stale.length,
      oldestWaitMin: Math.round(ageOf(stale[0]) / 60000),
      detail: '有 ' + stale.length + ' 项滞留超过 30 分钟未完成：' + detailOf(stale[0])
        + '。GitHub Action 每 15 分钟消费一次，可能是定时任务被跳过或失败，请到 Actions 查看 Media Hard Delete 最近一次运行' };
  }
  let waitMs = 0;
  pending.forEach(function(it){ waitMs = Math.max(waitMs, ageOf(it)); });
  const waitMin = Math.max(0, Math.round(waitMs / 60000));
  return { ok: true, pending: pending.length, errored: 0, stale: 0, oldestWaitMin: waitMin,
    detail: '有 ' + pending.length + ' 项排队中（最早 ' + waitMin + ' 分钟前入队）：COS 已直接删除，飞书/GitHub 副本等待后台每 15 分钟清理一次，属正常流程，无需处理' };
}
function _diagDeleteQueue(_ML){
  if (!_ML || typeof _ML.deleteQueueItems !== 'function') {
    return { ok: true, pending: 0, errored: 0, stale: 0, oldestWaitMin: 0, detail: '队列暂不可读（媒体库未就绪），跳过' };
  }
  let items = [];
  try { items = _ML.deleteQueueItems() || []; } catch (e) { return { ok: false, pending: 0, errored: 0, stale: 0, oldestWaitMin: 0, detail: '队列读取失败：' + (e && e.message ? e.message : String(e)) }; }
  return _diagDeleteQueueVerdict(items, Date.now());
}

async function syncSelfCheck(){
  if (_diagBusy) { showToast('自检正在进行，请稍候'); return; }
  const P = (typeof window !== 'undefined' && window.TCGProgress) ? window.TCGProgress : null;
  _diagBusy = true;
  const rows = [];
  /* V10.35.24 需求1: 自检结果分三态(正常/需处理/未检查)。
   * 旧口径把"因为前置凭据缺失而没做检查"也算成"需处理", 现场看到
   * 「共 9 项，5 项正常，4 项需处理」会误判成同步坏了, 实际只有 1 项真缺 Secret,
   * 另外 3 项是它的下游连锁。skip=true 的条目只计入"未检查", 不算异常。 */
  const add = function(name, ok, detail, opts){ rows.push({ name: name, ok: !!ok, detail: detail || '', skip: !!(opts && opts.skip) }); };
  try {
    if (P) P.open({ title: '云端同步自检', subtitle: '正在检查凭据与云端目录…', timeoutMs:300000, stages: ['飞书凭据', '数据目录', '媒体目录', '本地待上云', '对象存储'] });

    /* ---- 1. 飞书凭据 ---- */
    const cfg = getFeishuCfg();
    const cfgOk = feishuCfgReady(cfg, false);
    add('飞书 AppID / AppSecret', cfgOk, cfgOk ? ('AppID ' + String(cfg.appId).slice(0, 8) + '… 已配置') : '缺失：请到同步中心填写，或使用官方安装包（内置配置）');
    add('同步根目录 Token', !!(cfg && cfg.folder), cfg && cfg.folder ? String(cfg.folder) : '缺失：同步根目录未配置');
    if (P) { P.set(10, cfgOk ? '飞书凭据已就绪' : '飞书凭据缺失'); P.stage('飞书凭据', cfgOk ? 'done' : 'fail'); }

    let token = '';
    if (cfgOk) {
      try { token = await getFeishuToken(cfg, false); } catch (e) { token = ''; }
      add('tenant_access_token 获取', !!token, token ? '已获取（有效期约 2 小时，自动续期）' : '获取失败：AppSecret 错误 / 应用未开通云文档权限 / 网络异常');
    } else {
      add('tenant_access_token 获取', false, '未检查：飞书 AppSecret 未配置，取不到访问令牌', { skip: true });
    }
    if (token) {
      /* ---- 2. 数据目录（备份 + 同步数据）---- */
      if (P) { P.set(30, '正在检查数据目录…'); P.stage('数据目录', 'active'); }
      let dataRoot = '';
      try { dataRoot = await getDataFolderToken(token); } catch (e) { dataRoot = ''; }
      add('APP数据备份 目录', !!dataRoot, dataRoot ? ('Token ' + dataRoot) : '不可访问：目录被删 / 应用无云空间权限');

      let syncSub = '';
      try { syncSub = await getDataSubFolderToken(token, cfg.syncSub); } catch (e) { syncSub = ''; }
      if (syncSub) {
        let list = [];
        try { list = await feishuListFiles(token, syncSub) || []; } catch (e) { list = []; }
        const main = list.filter(function(f){ return f.name === 'vehicle_sync_data.json'; })[0];
        const notice = list.filter(function(f){ return f.name === 'data_update_notice.json'; })[0];
        add('同步数据 vehicle_sync_data.json', !!main, main ? ('云端已有同步数据（' + (main.size ? (Math.round(main.size / 1024) + 'KB') : '大小未知') + '）') : '云端暂无同步数据：首次需由组长执行「上传数据至飞书」');
        add('数据更新通知 notice', !!notice, notice ? '已存在（组员端可秒级感知更新）' : '不存在：组员端只能靠全量比对感知更新（不影响数据正确性）');
      } else {
        add('同步数据子目录 ' + cfg.syncSub, false, '创建失败：应用缺少「查看、评论、编辑和管理云空间中所有文件」权限');
      }

      let backupSub = '';
      try { backupSub = await getDataSubFolderToken(token, cfg.backupSub); } catch (e) { backupSub = ''; }
      if (backupSub) {
        let blist = [];
        try { blist = await feishuListFiles(token, backupSub) || []; } catch (e) { blist = []; }
        const bfiles = blist.filter(function(f){ return f.type === 'file' && /\.json$/i.test(f.name || ''); });
        add('云端备份目录 ' + cfg.backupSub, true, '可访问，现有备份 ' + bfiles.length + ' 份');
        add('云端备份目录容量风险', bfiles.length < DIAG_MAX_FILES_PER_FOLDER, bfiles.length + ' / ' + DIAG_MAX_FILES_PER_FOLDER + ' 个文件' + (bfiles.length >= DIAG_MAX_FILES_PER_FOLDER ? '（已达单层上限，新备份会失败 1062507，请清理旧备份）' : ''));
      } else {
        add('云端备份目录 ' + cfg.backupSub, false, '不可用：备份无法上云，请检查应用云空间权限');
      }
      if (P) P.stage('数据目录', 'done');

      /* ---- 3. 媒体目录（vehicle_images / vehicle_videos）---- */
      if (P) { P.set(55, '正在检查媒体目录…'); P.stage('媒体目录', 'active'); }
      for (const sub of ['vehicle_images', 'vehicle_videos']) {
        let tk = '';
        try { tk = await getDataSubFolderToken(token, sub); } catch (e) { tk = ''; }
        if (!tk) { add(sub + ' 目录', false, '不可用：媒体无法上云（目录缺失或权限不足）'); continue; }
        try {
          const stat = await _diagCountSubFolders(token, tk);
          const risk = stat.maxSubFiles >= DIAG_MAX_FILES_PER_FOLDER - 100;
          add(sub + ' 目录', !risk,
            '顶层文件 ' + stat.topFiles + ' · 车型子目录 ' + stat.subCount + ' · 单目录最大 ' + stat.maxSubFiles
            + (stat.maxSubName ? ('（' + stat.maxSubName + '）') : '')
            + (risk ? ' · 已达飞书单层 1500 文件上限附近，该车型新照片/视频会上传失败(1062507)，建议按车型拆分目录或清理' : ''));
        } catch (e) {
          add(sub + ' 目录列表', false, '列表失败：' + (e && e.message ? e.message : String(e)));
        }
      }
      if (P) P.stage('媒体目录', 'done');

      /* ---- 4. 媒体登记表 ---- */
      try {
        let reg = null;
        if (typeof downloadJsonFromDataFeishu === 'function') {
          reg = await downloadJsonFromDataFeishu(token, (typeof REGISTRY_CLOUD_FILE !== 'undefined' ? REGISTRY_CLOUD_FILE : 'media_registry.json'));
        }
        const cnt = (reg && reg.rows) ? Object.keys(reg.rows).length : 0;
        add('媒体登记表 media_registry.json', true, reg ? ('云端已有 ' + cnt + ' 条登记') : '云端暂无登记表（首次会上传，属正常）');
      } catch (e) {
        add('媒体登记表 media_registry.json', false, '下载失败：' + (e && e.message ? e.message : String(e)));
      }
    } else {
      add('云端目录检查', false, '未检查：未取得访问凭据，目录与备份状态本次无法核对', { skip: true });
    }

    /* ---- 5. 本地待上云媒体 ---- */
    let localPending = 0, localLeak = 0;
    try {
      VEHICLES.forEach(function(v){
        localPending += (v.photoPaths || []).filter(function(p){ return /^data:image\//i.test(p); }).length;
        localPending += (v.videoPaths || []).filter(function(p){ return /^data:video\//i.test(p); }).length;
        if (v.photosData || v.videosData) localLeak++;
      });
    } catch (e) { /* ignore */ }
    add('本地待上云媒体', localPending === 0, localPending === 0 ? '无积压（全部媒体已上云或本就无媒体）' : ('积压 ' + localPending + ' 项 base64 媒体：每轮保存/上传都会自动重试，持续失败请看下方媒体目录结论'));

    /* ---- 5.1 媒体台账待上云 + 本机未上云车型改动 + 待清理删除队列（V10.31.2 需求1/3）----
     * 这三项以前完全没有可观测入口: 台账/改动/删除一旦某轮上传失败就静默留在本机,
     * 用户看到的是"有同步按钮、也没报错, 但云端就是没变"。自检里补上并顺手补交。 */
    try {
      const _ML = (typeof MediaLibrary !== 'undefined') ? MediaLibrary : null;
      const dirtyReg = !!(_ML && typeof _ML.mediaRegistryDirty === 'function' && _ML.mediaRegistryDirty());
      if (dirtyReg && _ML && typeof _ML.flushRegistrySync === 'function') {
        try { await _ML.flushRegistrySync(); } catch (e) { /* 保留标记, 下面按实际状态报告 */ }
      }
      const stillDirty = !!(_ML && typeof _ML.mediaRegistryDirty === 'function' && _ML.mediaRegistryDirty());
      const regLive = (_ML && typeof _ML.registryRows === 'function') ? Object.keys(_ML.registryRows() || {}).length : 0;
      add('媒体台账待上云', !stillDirty, stillDirty ? ('仍有变更未能写入云端（本地 ' + regLive + ' 条登记）：多为飞书限流/目录满，稍后会自动重试') : ('已与云端一致 · 本地 ' + regLive + ' 条登记'));

      let dirtyVeh = 0;
      try { const m = (typeof localDirtyMap === 'function') ? localDirtyMap() : {}; dirtyVeh = m ? Object.keys(m).length : 0; } catch (e) { dirtyVeh = 0; }
      add('本机未上云车型改动', dirtyVeh === 0, dirtyVeh === 0 ? '无（本机数据已全部上云）' : ('有 ' + dirtyVeh + ' 条新增/修改/删除尚未上云：拉取时会保留本机版本并自动回传，也可点「上传数据至飞书」立即同步'));

      /* V10.35.20 需求1: 待清理队列不能再"有排队就报异常"。
       * 旧实现 qPending>0 一律判红, 于是"手机端刚删了媒体, 后台还没到 15 分钟消费窗口"
       * 也显示「云端同步自检异常失败」, 现场误判成同步坏了。
       * 新口径(三态):
       *   0 项                      → 正常
       *   排队但未超 2 个消费周期    → 正常(绿色, 文案说明正在等后台消费)
       *   有 error 项 / 滞留超 30min → 异常(列出具体 path 与后台返回原因) */
      try {
        const q = _diagDeleteQueue(_ML);
        add('云端待清理删除队列', q.ok, q.detail);
      } catch (e) {
        add('云端待清理删除队列', false, '检查异常：' + (e && e.message ? e.message : String(e)));
      }
    } catch (e) {
      add('媒体台账待上云', false, '检查异常：' + (e && e.message ? e.message : String(e)));
    }
    if (P) { P.set(80, '本地待上云媒体 ' + localPending + ' 项'); P.stage('本地待上云', 'done'); }

    /* ---- 6. 对象存储 COS（只读判断，不签发凭据）---- */
    if (P) { P.stage('对象存储', 'active'); }
    let cosReady = false, cosWhy = '';
    try {
      if (typeof CosSync !== 'undefined' && CosSync && typeof CosSync.statusText === 'function') {
        cosWhy = CosSync.statusText() || '';
      }
      cosReady = (typeof window.TCG_COS !== 'undefined' && window.TCG_COS && typeof window.TCG_COS.upload === 'function');
      if (!cosReady && cosWhy) cosWhy = cosWhy;
    } catch (e) { cosReady = false; }
    add('COS 主源（STS）', cosReady, cosReady ? '传输层已加载：资源库上传优先走 COS（大视频走分片，不受飞书 20MB 限制）' : ('未就绪：媒体将走飞书通道' + (cosWhy ? ('（' + cosWhy + '）') : '') + '；如需大视频稳定上云，请在同步中心配置 STS 地址与令牌'));
    if (P) { P.set(95, '对象存储检查完成'); P.stage('对象存储', 'done'); }

    /* ---- 输出 ---- */
    /* V10.35.24 需求1: 三态计数。需处理(bad)只算真正失败项; 未检查(skip)
     * 单独播报, 不触发失败弹窗 —— 否则"缺一个 Secret"会被放大成"4 项异常"。 */
    const _c = _diagCount(rows);
    const bad = _c.bad;
    const summary = _c.summary;
    _renderDiag(rows, summary);
    if (P) P.set(100, summary);
    if (P) {
      const _tag = function(r){ return r.skip ? '[未检查] ' : (r.ok ? '[正常] ' : '[异常] '); };
      const detail = rows.map(function(r){ return _tag(r) + r.name + '：' + r.detail; }).join('\n');
      if (bad.length) P.fail('同步自检：' + summary, detail); else P.success('同步自检：' + summary, detail);
    }
    addSyncLog('同步自检 ' + summary, bad.length ? 'red' : 'green');
    return rows;
  } catch (e) {
    if (P) P.fail('自检异常中断', e);
    addSyncLog('同步自检异常: ' + (e && e.message ? e.message : String(e)), 'red');
    return rows;
  } finally {
    _diagBusy = false;
    /* 全绿: 1.6s 后自动收起(不打断用户); 有异常: 保持弹窗打开,
     * 让用户读完"哪一项异常 + 怎么处理", 由用户手动关闭。
     * V10.35.24: "未检查"不算异常, 不该阻塞弹窗。 */
    const _bad = (rows || []).filter(function(r){ return !r.ok && !r.skip; }).length;
    if (!_bad) setTimeout(function(){ if (P && P.isOpen && P.isOpen()) P.close(); }, 1600);
  }
}

/**
 * 自检结果三态统计(V10.35.24 需求1)
 * 单列成函数是为了可被回归测试直接调用 —— 旧实现把计数/文案写在
 * syncSelfCheck 内部, 任何一处口径漂移(漏掉 skip 过滤)都只能靠人工看界面发现。
 * @param {Array} rows [{ name, ok, skip, detail }]
 * @returns {{ ok: Array, bad: Array, skipped: Array, summary: string }}
 */
function _diagCount(rows){
  const list = Array.isArray(rows) ? rows : [];
  const ok = list.filter(function(r){ return r && r.ok; });
  const bad = list.filter(function(r){ return r && !r.ok && !r.skip; });
  const skipped = list.filter(function(r){ return r && r.skip; });
  const summary = '共 ' + list.length + ' 项，' + ok.length + ' 项正常'
    + (bad.length ? ('，' + bad.length + ' 项需处理') : '')
    + (skipped.length ? ('，' + skipped.length + ' 项未检查（缺前置凭据）') : '');
  return { ok: ok, bad: bad, skipped: skipped, summary: summary };
}

function _renderDiag(rows, summary){
  _lastDiagRows = rows || [];
  const box = document.getElementById('sync-diag-box');
  if (!box) return;
  const bad = rows.filter(function(r){ return !r.ok && !r.skip; });
  const esc = function(s){ return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
  let html = '';
  html += '<div class="bg-white rounded-2xl p-4 shadow-sm">';
  html += '<div class="flex items-center justify-between mb-2"><div class="text-sm font-bold text-gray-700">同步自检结果</div>'
        + '<button onclick="SyncDiag.copy()" class="text-xs text-blue-600 px-2 py-1 bg-blue-50 rounded-lg">复制</button></div>';
  html += '<div class="text-xs ' + (bad.length ? 'text-amber-600' : 'text-green-600') + ' mb-2">' + esc(summary) + '</div>';
  html += '<div class="space-y-1.5">';
  rows.forEach(function(r){
    /* V10.35.24: 未检查用灰点, 与"需处理"的红点区分开 */
    const dot = r.skip ? 'bg-gray-300' : (r.ok ? 'bg-green-500' : 'bg-red-500');
    html += '<div class="flex items-start gap-2 text-xs leading-relaxed">'
          + '<span class="mt-1 w-1.5 h-1.5 rounded-full flex-shrink-0 ' + dot + '"></span>'
          + '<div class="min-w-0"><span class="font-medium text-gray-800">' + esc(r.name) + '</span>'
          + '<span class="text-gray-500"> · ' + esc(r.detail) + '</span></div></div>';
  });
  html += '</div></div>';
  box.innerHTML = html;
  box.classList.remove('hidden');
}

/* 自检结果复制（贴给同事/客服排障用；不含任何密钥明文） */
let _lastDiagRows = null;
function _diagCopy(){
  const rows = _lastDiagRows || [];
  const text = rows.map(function(r){ return (r.skip ? '[未检查] ' : (r.ok ? '[正常] ' : '[异常] ')) + r.name + '：' + r.detail; }).join('\n');
  if (!text) { showToast('暂无自检结果'); return; }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text); }
    else {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
    }
    showToast('自检结果已复制');
  } catch (e) { showToast('复制失败，请长按文本手动复制'); }
}
window.SyncDiag = { run: syncSelfCheck, copy: _diagCopy };

/* V10.35.31: 备份方式单选卡片的选中态同步。
 * 原来高亮 class 写死在第一张卡片上, 点"飞书云备份"后视觉仍停在"本地备份",
 * 组长会以为没点上。这里只做表现同步, 不改变 radio 的既有取值语义。 */
(function bindBackupDestVisual(){
  function sync(){
    var list = document.querySelectorAll('.ds-opt');
    for (var i = 0; i < list.length; i++) {
      var inp = list[i].querySelector('input');
      if (inp) list[i].classList.toggle('is-on', !!inp.checked);
    }
  }
  document.addEventListener('change', function(e){
    if (e && e.target && e.target.name === 'backup-dest') sync();
  });
  document.addEventListener('click', function(e){
    var lab = e.target && e.target.closest ? e.target.closest('.ds-opt') : null;
    if (lab) setTimeout(sync, 0);
  });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', sync);
  } else { sync(); }
})();
