/* ===========================================================
 * 模块: 02-auth.js
 * 功能: doLogin/restoreSession/doRegister/doForgotPassword/doLogout/isLeader/canEdit/updateMyInfo
 * 前置依赖 (defer顺序): 00-bootstrap.js, 01-state.js
 * 源范围: demo.html L1947-L2123
 * 不变量: 函数名/签名100%保留,顶层function声明挂window供onclick裸调用
 * =========================================================== */

/* ===========================================================
 * P0 迁移缺口 UX (V10.19.2)
 * -----------------------------------------------------------
 * 网页端镜像账号表只透传 linkKey(见 scripts/sync_web_data.js 白名单),
 * 而 linkKey 必须由持有**明文密码**的 App 端在登录瞬间派生并回推(见下方
 * doLogin 的 P0 惰性迁移)。**必须用 P0(>=10.19.2) 版 App 登录**: v10.19.1 不含 P0
 * (它仍是旧 phoneH 方案, 派生不出 linkKey), 故 10.19.1 的 App 永远补不了 linkKey。
 * 存量账号若从未在 P0(>=10.19.2) 版 App 登录过, 云端镜像就没有 linkKey →
 * 网页端无从校验 → doLogin 统一报"账号或密码错误"。
 * 用户以为密码错, 实为"迁移未完成"。
 *
 * 安全红线: 镜像不含明文手机号, 网页端**无法**区分"未注册"与"未迁移",
 * 故提示必须通用 —— 绝不能泄露"该手机号是否为已注册账号"(P0 初衷: 不公开账号表)。
 * =========================================================== */

/**
 * 是否纯网页/镜像端环境(App/Cordova 环境返回 false, 保证 App 行为零变化)。
 * @returns {boolean} true=网页/PWA 镜像端
 */
function _isWebMirrorEnv(){
  try{
    if(window.__TCG_WEB_MIRROR__)return true;
    return !window.cordova&&!!document.documentElement&&!!document.documentElement.classList&&
      document.documentElement.classList.contains('web-env');
  }catch(e){return false;}
}

/**
 * 网页端登录失败的可操作提示: 引导用户去手机 App 完成一次登录以补算 linkKey,
 * 并提供明确重试入口。文案通用(不含任何账号存在性信息)。
 * @returns {void}
 */
function showWebLoginMigrationHint(){
  var el=document.getElementById('login-hint');
  if(!el)return;
  var need=(typeof APP_VERSION!=='undefined'&&APP_VERSION)?APP_VERSION:'';
  el.innerHTML='账号或密码错误。若这是您第一次在网页端登录，请先在手机 App（V'+need+' 及以上）用手机号+密码登录一次完成安全升级，再回到本页重试。'
    +'<button type="button" class="mt-2 w-full py-2 rounded-lg bg-amber-500 text-white text-xs font-medium active:scale-95" onclick="doLogin()">我已升级，重新登录</button>';
  el.classList.remove('hidden');
}

/**
 * 清除网页端登录提示(每次尝试登录前重置, 避免残留误导)。
 * @returns {void}
 */
function _clearWebLoginHint(){
  var el=document.getElementById('login-hint');
  if(el){el.classList.add('hidden');el.innerHTML='';}
}

/**
 * App 端引导: 本地账号缺 linkKey(从未完成 P0 惰性迁移)→ 一次性引导用户
 * 重新登录以补算并回推 linkKey, 不静默失败。
 * 安全红线: **绝不**为"自动补算"而把明文密码写盘(那会毁掉 P0 脱敏初衷);
 * 拿不到明文密码时, 只能引导用户重新输入。
 * @param {Object} user - 当前恢复的账号
 * @returns {void}
 */
function _guideLinkKeyUpgrade(user){
  if(!user||user.linkKey)return;
  if(!(window.cordova&&window.cordova.platformId))return; /* 仅 App 端触发 */
  try{ if(localStorage.getItem('tcg_link_upgrade_prompted_v1019')==='1')return; }catch(e){}
  try{ localStorage.setItem('tcg_link_upgrade_prompted_v1019','1'); }catch(e){}
  showToast('为完成网页端安全升级，请退出登录后用手机号+密码重新登录一次（不会丢失本机数据）');
}

/* ===========================================================
 * 提交组A: 迁移失败的「两因区分」(可独立发布的诊断版)
 * -----------------------------------------------------------
 * 此前两种失败都被静默吞掉, 用户屏幕上什么都没有:
 *   ① deriveLinkKey 返回 null(设备 crypto.subtle/PBKDF2 不可用) → if(lk) 直接跳过
 *      (注意: hashPassword 有 SHA-256 兜底, 故"App 能登录"并不能证明加密能力可用)
 *   ② 回推云端失败(push 抛错) → 仅 console.warn
 * 现在分别给出**不同**的用户提示: ①换机/联系组长; ②查网络 + 重试入口。
 * 目的: 组长更新 App 后若仍登不进, 一眼分清是"设备不支持"还是"回传失败"。
 * =========================================================== */
function _securityHintEl(){ return document.getElementById('security-hint'); }
function _renderSecurityHint(text, withRetry){
  const el=_securityHintEl(); if(!el) return;
  el.innerHTML=text+(withRetry?'<button type="button" class="mt-2 w-full py-2 rounded-lg bg-amber-500 text-white text-xs font-medium active:scale-95" onclick="retryLinkKeySync()">重试上传</button>':'');
  el.classList.remove('hidden');
}
function _showCryptoUnavailableHint(){
  /* 原因①: 本设备不支持所需加密能力 */
  showToast('本设备不支持所需加密能力, 无法完成安全升级; 请换用较新的手机或联系组长');
  _renderSecurityHint('本设备不支持所需加密能力，无法完成网页端安全升级。请换用较新的手机，或联系组长。', false);
}
function _showLinkKeySyncFailedHint(){
  /* 原因②: 已生成但回传云端失败 */
  showToast('安全升级已生成, 但回传云端失败; 请检查网络后重试');
  _renderSecurityHint('已生成连接键，但回传云端失败。请检查网络后重试。', true);
}
/* 重试入口(提示里的按钮 onclick 调用) */
window.retryLinkKeySync=async function(){
  try{
    if(typeof pushApprovedUsersToFeishu!=='function'){ showToast('重试失败: 上行通道未就绪'); return; }
    await pushApprovedUsersToFeishu();
    showToast('已重新上传, 安全升级完成');
    const el=_securityHintEl(); if(el){ el.classList.add('hidden'); el.innerHTML=''; }
  }catch(e){
    showToast('重试仍失败, 请检查网络后稍后再试');
  }
};

async function doLogin(){
  const phone=document.getElementById('login-phone').value.trim();
  const pass=document.getElementById('login-pass').value.trim();
  if(!phone||!pass){showToast('请输入手机号和密码');return;}
  if(!/^\d{11}$/.test(phone)){showToast('请输入11位手机号');return;}
  _clearWebLoginHint(); // V10.19.2: 每次尝试登录前重置网页端迁移提示, 避免残留误导
  // V10.16.4 安全加固: 登录失败限流, 5次失败后锁定5分钟
  const lockKey='tcg_login_lock';
  const lock=JSON.parse(localStorage.getItem(lockKey)||'{"fails":0,"until":0}');
  if(lock.until>Date.now()){
    const mins=Math.ceil((lock.until-Date.now())/60000);
    showToast(`登录已锁定,请${mins}分钟后重试`);
    return;
  }
  let user=USERS.find(u=>u.phone===phone);
  // V5.7: 本地无此账号时,自动从飞书云端拉取用户表(组长审批过的组员在新设备/
  // 换手机登录场景,本地还没有该账号),拉取后重新查找——跨设备登录闭环
  if(!user){
    showToast('正在从云端核对账号...');
    // P0 脱敏: 网页端换设备登录需手机号+明文密码派生 linkKey 去匹配镜像,
    // 故把密码一并传入(安卓端按 phone 匹配, 忽略 password, 无副作用)。
    await pullApprovedStatusFromFeishu({phone:phone,password:pass},true);
    user=USERS.find(u=>u.phone===phone);
    // V10.16.5 安全加固: 不暴露账号是否存在, 统一返回"账号或密码错误"
    if(!user){
      lock.fails=(lock.fails||0)+1;
      if(lock.fails>=5){
        lock.until=Date.now()+5*60*1000;lock.fails=0;
        localStorage.setItem(lockKey,JSON.stringify(lock));
        showToast('账号或密码错误次数过多,已锁定5分钟');
      }else{
        localStorage.setItem(lockKey,JSON.stringify(lock));
        showToast(`账号或密码错误,还剩${5-lock.fails}次机会`);
      }
      // V10.19.2: 网页端"迁移未完成"可操作提示(通用, 不泄露账号存在性)
      if(_isWebMirrorEnv())showWebLoginMigrationHint();
      return;
    }
  }
  // V5.4: 密码哈希验证，兼容明文旧密码（首次登录时自动迁移）
  let passOk = false;
  if (user.password && user.password.includes('$')) {
    passOk = await verifyPassword(pass, user.password);
  } else {
    // 兼容明文旧密码：首次登录时自动升级为哈希
    if (user.password === pass) {
      const salt = genSalt();
      user.password = await hashPassword(pass, salt);
      saveUsers(USERS);
      passOk = true;
    }
  }
  if (!passOk) {
    // V10.15.12: 本地旧哈希验证失败→拉云端最新名单重试一次——
    // 设备A改密已推云端(pw_ts新),设备B本地还是旧哈希,输入新密码时
    // 必须先同步云端再验证,否则新密码在旧设备上永远"密码错误"(V10.15.11修复缺口)
    try{
      await pullApprovedStatusFromFeishu({phone:phone,password:pass},true);
      user=USERS.find(u=>u.phone===phone);
      if(user&&user.password&&user.password.includes('$')){
        passOk=await verifyPassword(pass,user.password);
      }
    }catch(e){console.warn('云端密码重试失败:',e.message);}
  }
  if (!passOk) {
    // V10.16.4 安全加固: 记录失败次数, 5次后锁定5分钟
    // V10.16.5: 统一错误提示, 不泄露是"密码错误"还是"账号不存在"
    lock.fails=(lock.fails||0)+1;
    if(lock.fails>=5){
      lock.until=Date.now()+5*60*1000;
      lock.fails=0;
      localStorage.setItem(lockKey,JSON.stringify(lock));
      showToast('账号或密码错误次数过多,已锁定5分钟');
    }else{
      localStorage.setItem(lockKey,JSON.stringify(lock));
      showToast(`账号或密码错误,还剩${5-lock.fails}次机会`);
    }
    // V10.19.2: 网页端"迁移未完成"可操作提示(本地旧哈希已失效且镜像无 linkKey 时同样命中此分支)
    if(_isWebMirrorEnv())showWebLoginMigrationHint();
    return;
  }
  // P0 惰性迁移: 存量账号无 linkKey → 登录成功(已验真密码)后补算并回推云端,
  // 使镜像端(sync_web_data.js)下次生成即可带上 linkKey, 该账号随后可用网页端登录。
  // 仅安卓端回推(网页端 pushApprovedUsersToFeishu 被封堵, 且网页镜像端本就只读)。
  if(!user.linkKey){
    const lk=await deriveLinkKey(phone, pass);
    if(lk){
      user.linkKey=lk;
      saveUsers(USERS);
      if(window.cordova&&window.cordova.platformId){
        try{await pushApprovedUsersToFeishu();}
        catch(e){ /* 原因②: 已生成但回传云端失败 → 明确提示 + 重试入口(不再静默) */
          console.warn('[linkKey]回推失败:',e&&e.message); _showLinkKeySyncFailedHint(); }
      }
    }else{
      /* 原因①: 设备不支持所需加密能力 → 明确提示(不再静默跳过) */
      console.warn('[linkKey]本设备加密能力不可用, deriveLinkKey 返回空'); _showCryptoUnavailableHint();
    }
  }
  /* V10.29.1 COS 主源: 把 linkKey 注入门面供 STS 换临时密钥(仅内存; 登出清除)。
   * 用 user.linkKey(=deriveLinkKey 产物)而非重复派生, 老/新用户两条路径都覆盖。 */
  if(window.TCG_COS&&user.linkKey){ try{ window.TCG_COS.setLinkKey(user.linkKey); }catch(e){ console.warn('[COS] linkKey 注入失败',e); } }
  // V5.3.1跨设备审批闭环修复: 待审核用户登录时先从飞书拉取最新审批结果,
  // 组长在另一台设备/另一网络已通过时,组员本机立即放行,不再被本地旧状态永久拦截
  if(user.status==='pending'){
    const approved=await pullApprovedStatusFromFeishu(user);
    if(!approved){
      // V10.17.0: 拉取后再查一次本地状态——云端rejected已合并时给出
      // 明确的“未通过”文案,不再误导性提示“审核中”(反馈问题1配套)
      const after=USERS.find(u=>u.phone===phone);
      if(after&&after.status==='rejected'){
        showToast('您的注册申请未通过组长审核，如有疑问请联系组长');
      }else{
        showToast('您的账号正在审核中，请等待组长审核');
      }
      return;
    }
  }
  if(user.status==='rejected'){
    // V10.17.0: 拒绝态登录先拉云端复核(组长可能改判通过),仍拒绝则明确文案
    try{await pullApprovedStatusFromFeishu(user);}catch(e){/* 网络失败维持本地态 */}
    const after=USERS.find(u=>u.phone===phone);
    if(after&&after.status==='active'){user.status='active';}
    else{showToast('您的注册申请未通过组长审核，如有疑问请联系组长');return;}
  }
  state.currentUser=user;
  // V10.16.4: 登录成功, 清除失败计数
  localStorage.removeItem(lockKey);
  // V5.7: 登录成功即清空导航历史栈,登录前的注册/忘记密码页不再可返回
  navReset();
  // V10.16.2 安全加固: 持久化会话带 HMAC 签名, 防止篡改 uid 冒充他人
  const sessionTs=Date.now();
  const sessionSig=await signSession(user.id, user.phone, sessionTs, user.password);
  localStorage.setItem('tcg_session',JSON.stringify({uid:user.id,phone:user.phone,ts:sessionTs,sig:sessionSig}));
  if(typeof applyLeaderOnlyNavGuard==='function')applyLeaderOnlyNavGuard();
  showScreen('screen-vehicles');
  renderBrandTags();
  showToast('登录成功');
  updateMyInfo();
  ensureNotifyPermission();
  // V10.16.4: 登录成功后启动空闲超时监控
  if(typeof _startIdleWatch==='function')_startIdleWatch();
  // V10.15.6 账号级字段选项云同步: 登录成功即静默拉取云端选项覆盖本地(跨设备共享),
  // 无数据/网络失败静默保持本地, 组长端改过的选项组员与新设备登录后即可用。
  if(typeof syncFieldOptionsFromCloud==='function'){syncFieldOptionsFromCloud();}
  if(user.role==='admin'){
    pullPendingFromFeishu().then(()=>{renderMemberList();});
    // V5.3.1: 启动60秒静默轮询,跨网络/跨设备实时接收新注册申请
    startPendingPolling();
    // V10.7.0问题1已回退: 不再自动通过历史pending用户,恢复人工审批
  }else{
    // V10.3 问题3/5.1: 组员登录即启动账号存活守卫——被删账号最多60秒内
    // 收到通知并强制退出,登录瞬间也会即时核查一次
    startMemberGuardPolling();
    // V10.3 问题5.2: 组员登录后静默检查云端是否有新数据(红点提示)
    checkCloudDataUpdate(true);
  }
  updateMembersBadge(); // V10.1 问题3修复: 登录后立即刷新组员管理红点(本地缓存的待审核申请)
}

/**
 * 自动恢复登录会话 - App启动时调用
 * 从localStorage读取上次登录的会话,验证用户仍存在且状态正常
 * @returns {boolean} 是否成功恢复会话
 */
async function restoreSession(){
  try{
    const sessionStr=localStorage.getItem('tcg_session');
    if(!sessionStr)return false;
    const session=JSON.parse(sessionStr);
    if(!session||!session.uid)return false;
    // 验证会话未过期(7天有效期)
    const sessionAge=Date.now()-(session.ts||0);
    if(sessionAge>7*24*60*60*1000){
      localStorage.removeItem('tcg_session');
      return false;
    }
    const user=USERS.find(u=>u.id===session.uid);
    if(!user||user.status!=='active'){
      localStorage.removeItem('tcg_session');
      return false;
    }
    // V10.16.2 安全加固: 验证会话签名, 防止篡改 uid 冒充他人
    if(session.sig){
      const sigOk=await verifySessionSig(session.uid, session.phone, session.ts, session.sig, user.password);
      if(!sigOk){
        localStorage.removeItem('tcg_session');
        return false;
      }
    }else{
      // 旧版会话无签名(升级兼容): 重新生成带签名的会话
      const newSig=await signSession(user.id, user.phone, session.ts, user.password);
      localStorage.setItem('tcg_session',JSON.stringify({...session,sig:newSig}));
    }
    state.currentUser=user;
    // V10.19.2: P0 迁移缺口 —— 会话恢复路径也要闭环(仅 doLogin 补算会让"长期只靠
    // 会话恢复、从不重新登录"的账号永远缺 linkKey)。缺 linkKey → 一次性引导重新登录;
    // 已有 linkKey 但云端可能缺(曾回推失败)→ 低频补推一次(6h 节流, 避免每次启动都上传)。
    if(user.linkKey){
      if(window.cordova&&window.cordova.platformId&&typeof pushApprovedUsersToFeishu==='function'){
        try{
          var _lastLkPush=Number(localStorage.getItem('tcg_link_push_ts')||0);
          if(Date.now()-_lastLkPush>6*60*60*1000){
            localStorage.setItem('tcg_link_push_ts',String(Date.now()));
            setTimeout(function(){try{pushApprovedUsersToFeishu();}catch(e){console.warn('[linkKey]启动补推失败:',e&&e.message);}},8000);
          }
        }catch(e){}
      }
    }else{
      _guideLinkKeyUpgrade(user);
    }
    // V10.29.1 COS 主源: 会话恢复路径同样注入 linkKey(App 重启后不重新登录也能拿到写凭证)
    if(window.TCG_COS&&user.linkKey){ try{ window.TCG_COS.setLinkKey(user.linkKey); }catch(e){ console.warn('[COS] linkKey 注入失败',e); } }
    // V10.16.4: 会话恢复后启动空闲超时监控
    if(typeof _startIdleWatch==='function')_startIdleWatch();
    if(typeof applyLeaderOnlyNavGuard==='function')applyLeaderOnlyNavGuard();
    return true;
  }catch(e){
    console.error('恢复会话失败:',e);
    localStorage.removeItem('tcg_session');
    return false;
  }
}

async function doRegister(){
  const name=document.getElementById('reg-name').value.trim();
  const phone=document.getElementById('reg-phone').value.trim();
  const pass=document.getElementById('reg-pass').value.trim();
  const pass2=document.getElementById('reg-pass2').value.trim();
  if(!name||!phone||!pass){showToast('请填写完整信息');return;}
  if(!/^\d{11}$/.test(phone)){showToast('请输入11位手机号');return;}
  // V10.16.5 安全加固: 注册限流, 同一设备1小时内最多注册3次
  const regKey='tcg_reg_lock';
  const regLock=JSON.parse(localStorage.getItem(regKey)||'[]');
  const now=Date.now();
  const recent=regLock.filter(t=>now-t<60*60*1000);
  if(recent.length>=3){showToast('注册过于频繁,请1小时后再试');return;}
  if(pass.length<6){showToast('密码至少6位');return;}
  // V10.16.4 安全加固: 密码须含数字+字母
  if(!/(?=.*\d)(?=.*[a-zA-Z])/.test(pass)){showToast('密码须包含数字和字母');return;}
  if(pass!==pass2){showToast('两次密码不一致');return;}
  if(USERS.find(u=>u.phone===phone)){showToast('该手机号已注册');return;}
  // V10.24 问题2: 若该号为已注销/已删除号码, 本次属"重新注册"——清除墓碑, 使新账号不被复活拦截误伤
  if(typeof clearTombstone==='function')clearTombstone(phone);
  // V5.4: 密码哈希化存储
  const salt = genSalt();
  const hashedPass = await hashPassword(pass, salt);
  // P0 脱敏: 在拿到明文密码的瞬间派生 linkKey(账号连接键), 随注册链一路透传到镜像
  const linkKey = await deriveLinkKey(phone, pass);
  // V10.16.1 安全加固: 首个注册用户自动为 admin(组长先注册), 其余为待审组员
  const isFirstUser = USERS.length === 0;
  const newUser={id:Date.now(),name,phone,password:hashedPass,role:isFirstUser?'admin':'user',status:isFirstUser?'active':'pending',created:new Date().toLocaleDateString()};
  if(linkKey)newUser.linkKey=linkKey;
  State.addUser(newUser); // A3状态守卫: 入列走State API(落盘仍由下一行saveUsers控制)
  saveUsers(USERS);
  // V10.16.5: 记录注册时间戳用于限流
  regLock.push(Date.now());
  localStorage.setItem(regKey,JSON.stringify(regLock));
  if(isFirstUser){showToast('首个账号注册成功，已自动设为组长');}else{
    /* V10.7.0问题1已回退: 恢复人工审批文案
     * V10.7.0曾改为"自动通过后即可登录",现回退至V10.6.0策略:
     * 组员注册后进入待审状态,需组长在组员管理页面手动通过。 */
    showToast('注册成功，请等待组长审核后登录');
    syncPendingToFeishu(newUser);
    watchRegistrationActivation(newUser);
  }
  showScreen('screen-login');
  // V5.7: 注册完成回到登录页后清空历史栈,返回键不再退回注册表单
  navReset();
}

async function doForgotPassword(){
  const name=document.getElementById('forgot-name').value.trim();
  const phone=document.getElementById('forgot-phone').value.trim();
  const pass=document.getElementById('forgot-pass').value.trim();
  const pass2=document.getElementById('forgot-pass2').value.trim();
  // V10.16.1 安全加固: 密码重置需姓名+手机号双重校验, 防止仅凭手机号即可任意改密
  if(!name||!phone||!pass){showToast('请填写完整信息');return;}
  if(!/^\d{11}$/.test(phone)){showToast('请输入11位手机号');return;}
  if(pass.length<6){showToast('密码至少6位');return;}
  // V10.16.4 安全加固: 密码须含数字+字母
  if(!/(?=.*\d)(?=.*[a-zA-Z])/.test(pass)){showToast('密码须包含数字和字母');return;}
  if(pass!==pass2){showToast('两次密码不一致');return;}
  const user=USERS.find(u=>u.phone===phone&&u.name===name);
  if(!user){showToast('姓名与手机号不匹配，请联系组长');return;}
  // V5.4: 新密码哈希化存储
  const salt = genSalt();
  user.password = await hashPassword(pass, salt);
  // P0 脱敏: 重置密码后重算 linkKey(连接键随密码变化)
  const linkKey = await deriveLinkKey(phone, pass);
  if(linkKey)user.linkKey=linkKey;
  // V10.23 修复: 忘记密码重置必须写 pw_ts, 否则跨设备密码仲裁(cuTs>=loTs)失效——
  // 其他设备上的旧密码 pw_ts 更大反而胜出, 导致"重置后旧密码仍可登录"。
  user.pw_ts = Date.now();
  saveUsers(USERS);
  // V10.23 修复: 重置密码必须推送云端。原逻辑只写本地 localStorage, 云端
  // approved_users.json 仍是旧密码哈希, 新设备 fullMerge 拉取旧哈希重建账号,
  // 造成"新密码登录失败、旧密码反而有效"。推送前先 fullMerge 拉最新名单,
  // 防止本地滞后名单整表覆盖云端(与 changePassword 同构, 见 07-cache.js)。
  try{ await pullApprovedStatusFromFeishu(user, true); }catch(e){}
  // fullMerge 可能以云端档重建本账号对象, 重新写入新密码保证推送值正确
  const u2=USERS.find(x=>x.phone===phone);
  if(u2){u2.password=user.password;u2.pw_ts=user.pw_ts;if(linkKey)u2.linkKey=linkKey;saveUsers(USERS);}
  try{
    const pushed=await pushApprovedUsersToFeishu();
    if(pushed===true){ showToast('密码重置成功，已同步云端(全设备生效)'); }
    else if(window.cordova){ showToast('密码重置成功(本机)，云端同步失败，联网后可重新重置或联系组长'); }
    else{ showToast('密码重置成功(仅本浏览器生效)'); }
  }catch(e){
    showToast(window.cordova?'密码重置成功(本机)，云端同步失败':'密码重置成功(仅本浏览器生效)');
  }
  showScreen('screen-login');
  // V5.7: 重置完成回到登录页后清空历史栈
  navReset();
}

/**
 * 退出登录 - 清除持久化会话,确保下次需重新登录
 */
function doLogout(){
  // V5.3.1: 退出时停止轮询器,避免登出后仍以旧身份拉取申请
  stopPendingPolling();
  // V10.3 问题3/5.1: 同步停止组员账号守卫轮询
  stopMemberGuardPolling();
  // V10.16.4: 停止空闲超时监控
  if(typeof _idleCheckTimer!=='undefined'&&_idleCheckTimer){clearInterval(_idleCheckTimer);_idleCheckTimer=null;}
  window.__tcgKicked=false; // 重置踢出标记,允许后续正常登录流程
  localStorage.removeItem('tcg_session');
  // V10.29.1 COS 主源: 清除内存中的 linkKey 与临时密钥(登出即失效)
  if(window.TCG_COS){ try{ window.TCG_COS.setLinkKey(''); }catch(e){} }
  // V10.23 安全加固: 登出应清理全部"会话/账号作用域"缓存, 避免残留。
  // 原实现仅清 tcg_session 一键, 遗留会话期键会在换账号登录后被复用,
  // 造成跨账号信息残留(共享设备场景)。保留设备级配置键(feishu_config/tcg_data_folder等)不动。
  ['tcg_link_push_ts','tcg_recent_vehicles','tcg_link_upgrade_prompted_v1019'].forEach(function(k){
    try{ localStorage.removeItem(k); }catch(e){}
  });
  state.currentUser=null;
  if(typeof applyLeaderOnlyNavGuard==='function')applyLeaderOnlyNavGuard();
  showScreen('screen-login');
  // V5.7: 登出后立即清空历史栈,返回键不再退回已登录的主界面(安全隐患修复)
  navReset();
  showToast('已退出登录');
  document.getElementById('login-phone').value='';
  document.getElementById('login-pass').value='';
}

/**
 * V10.24 问题2: 自助注销账号 —— 永久删除本人账号(本地 USERS + 飞书云端), 并退出登录。
 * 与"退出登录"的区别: 退出登录仅清本地会话、账号仍保留在成员列表; 注销则删除账号记录本身。
 * 权限边界: 组长账号不可自助注销 —— 组长是审批链的唯一源头, 注销后将无人可审批组员,
 *          需先转让组长身份(或由运维在云端处理), 因此仅组员可自助注销。
 * 复用链: showConfirm 二次确认 → State.removeUser(唯一合法 USERS 删除入口) → saveUsers
 *         → pushApprovedUsersToFeishu(带 1 次 1500ms 重试) → doLogout 清会话回登录页。
 */
async function cancelAccount(){
  if(!state.currentUser){ showToast('请先登录'); return; }
  if(isLeader()){ showToast('组长账号不可自助注销, 请先转让组长身份'); return; }
  const me=state.currentUser;
  showConfirm('注销账号',`确定注销账号「${me.name}」？注销后该账号将被永久删除(本地与飞书云端), 且无法再登录。此操作不可恢复。`,async()=>{
    const phone=me.phone;
    if(!State.removeUser(phone)){ showToast('注销失败: 未找到当前账号记录'); return; }
    hapticFeedback();
    saveUsers(USERS);
    showToast('正在同步注销到飞书云端...');
    let pushed=await pushApprovedUsersToFeishu();
    if(!pushed){ await new Promise(r=>setTimeout(r,1500)); pushed=await pushApprovedUsersToFeishu(); }
    const doneMsg=pushed
      ? '账号已注销, 云端已同步'
      : '⚠️ 账号已在本地注销,但云端同步失败,请检查网络后重试同步';
    // 注销成功(即使云端未同步, 本地账号已删) → 清会话并回到登录页; 随后覆盖提示为注销结果
    doLogout();
    showToast(doneMsg);
  });
}

function isLeader(){return state.currentUser&&state.currentUser.role==='admin';}
function canEdit(){return isLeader();}

function updateMyInfo(){
  const _card=document.querySelector('#screen-my .user-card');
  if(!state.currentUser){
    /* R3 V10.19.3: 未登录时必须清空身份卡 —— 旧版此处直接 return, 于是 demo.html 里
     * 硬编码占位("组长")会一直留在页面上, 让用户误以为"已登入组长账号"(返回泄漏 bug 的
     * 观感来源)。这里统一改写为中性占位, 不展示任何具体身份。 */
    if(_card){
      const _a=_card.querySelector('.user-avatar'),_n=_card.querySelector('.user-name'),_r=_card.querySelector('.user-role');
      if(_a)_a.textContent='-';
      if(_n)_n.textContent='未登录';
      if(_r)_r.textContent='';
    }
    /* V10.35.20 需求2: 未登录也要把回收站角标清干净, 不能让上个账号的数量残留 */
    if(typeof MediaLibrary!=='undefined'&&typeof MediaLibrary.refreshBadges==='function'){try{MediaLibrary.refreshBadges();}catch(e){}}
    return;
  }
  const card=_card;
  if(card){
    const avatar=card.querySelector('.user-avatar');
    const name=card.querySelector('.user-name');
    const role=card.querySelector('.user-role');
    if(avatar)avatar.textContent=state.currentUser.name.charAt(0);
    if(name)name.textContent=state.currentUser.name;
    if(role)role.textContent=state.currentUser.role==='admin'?'组长':'组员';
  }
  if(typeof applyLeaderOnlyNavGuard==='function')applyLeaderOnlyNavGuard();
  /* V10.35.20 需求2: 打开"我的"页时同步回收站角标(媒体 + 车型回收站) */
  if(typeof MediaLibrary!=='undefined'&&typeof MediaLibrary.refreshBadges==='function'){try{MediaLibrary.refreshBadges();}catch(e){}}
}

/* ============================================================
 * V10.33.2 需求2: 资源库 / COS 只对组长开放
 * ------------------------------------------------------------
 * 两道防线:
 *  1) 底栏入口: 组员直接不渲染这两个 Tab(少一个"点了被拒"的坏体验);
 *  2) 页面本身: showScreen/LEADER_ONLY_SCREENS 兜底(见 01-state.js)。
 * 每次登录/会话恢复/身份刷新后都要重算 —— 组长被降级、换账号登录都必须立刻生效。
 * ============================================================ */
function isLeaderOnlyNavTab(tab){
  return tab==='media-library'||tab==='cos';
}
function applyLeaderOnlyNavGuard(){
  const leader=(typeof isLeader==='function')&&isLeader();
  const tabs=document.querySelectorAll('.nav-tab');
  Array.prototype.forEach.call(tabs,function(t){
    if(!isLeaderOnlyNavTab(t.getAttribute('data-tab')))return;
    t.style.display=leader?'':'none';
  });
  /* 组员若正停留在受限页(角色刚被撤销/异地降级), 立刻退回车型页 */
  if(!leader&&typeof LEADER_ONLY_SCREENS!=='undefined'&&LEADER_ONLY_SCREENS.includes(state.screen)){
    if(typeof showScreen==='function')showScreen('screen-vehicles');
  }
}

// ===================== VEHICLE LIST =====================
