/* ===========================================================
 * 模块: 00-bootstrap.js
 * 功能: 拼音/品牌/车辆静态数据/用户持久化+密码工具/飞书Cfg+HTTP+上传三兄弟/缓存索引/APP_VERSION/esc
 * 前置依赖 (defer顺序): (无，启动块)
 * 源范围: demo.html L603-L1802
 * 不变量: 函数名/签名100%保留,顶层function声明挂window供onclick裸调用
 * =========================================================== */
// V10.16.5 安全加固: 生产环境(Cordova)静默 console.log, 保留 console.warn/error
if(typeof window!=='undefined'&&window.cordova&&typeof console!=='undefined'){
  const _origLog=console.log;
  console.log=function(){};
}
// ===================== PINYIN MAP =====================
const PINYIN_MAP={'比':'B','亚':'Y','迪':'D','长':'C','安':'A','上':'S','海':'H','城':'C','东':'D','风':'F','江':'J','淮':'H','吉':'J','利':'L','奇':'Q','瑞':'R','零':'L','跑':'P','广':'G','汽':'Q','名':'M','爵':'J','大':'D','通':'T','好':'H','猫':'M','哈':'H','弗':'F','深':'S','蓝':'L','悦':'Y','翔':'X','启':'Q','源':'Y','糯':'N','米':'M','极':'J','氪':'K','沃':'W','尔':'E','雷':'L','达':'D','银':'Y','河':'H','领':'L','克':'K','欧':'O','萌':'M','虎':'H','艾':'A','泽':'Z','捷':'J','途':'T','南':'N','星':'X','辰':'C','小':'X','康':'K','行':'X','度':'D','帕':'P','拉':'L','丁':'D','驱':'Q','逐':'Z','舰':'J','腾':'T','势':'S','方':'F','程':'C','豹':'B','鲨':'S','皮':'P','鱼':'Y','秦':'Q','宋':'S','唐':'T','元':'Y','汉':'H','狮':'S','豚':'T','鸥':'O','赛':'S','博':'B','斯':'S','特':'T','福':'F','神':'S','锐':'R','棋':'Q','纳':'N','箱':'X','货':'H','车':'C','海':'H','鲸':'J','兰':'L','迪':'D','氪':'K','岚':'L','图':'T','界':'J','夙':'S','知':'Z','己':'J','菱':'L','程':'C','开':'K','迈':'M','腾':'T','势':'S','E':'E','V':'V','P':'P','H':'H','I':'I','G':'G','O':'O','C':'C','S':'S','A':'A','R':'R','X':'X','U':'U','N':'N','T':'T','D':'D','M':'M','K':'K','L':'L','B':'B','Z':'Z','F':'F','J':'J','W':'W','Q':'Q','Y':'Y','0':'0','1':'1','2':'2','3':'3','4':'4','5':'5','6':'6','7':'7','8':'8','9':'9'};

function getPinyin(str){
  let r='';
  for(let c of str){if(PINYIN_MAP[c])r+=PINYIN_MAP[c];else if(/[a-zA-Z0-9]/.test(c))r+=c.toUpperCase();}
  return r;
}

// ===================== DATA =====================
const BRANDS=[
  {id:'byd',name:'比亚迪',en:'BYD',pinyin:'BYD',color:'#DC2626',note:''},
  {id:'changan',name:'长安',en:'Changan',pinyin:'CA',color:'#003049',note:'新能源及混动车型无需断电池负极，车内下电后锁门即可'},
  {id:'saic',name:'上汽',en:'SAIC',pinyin:'SQ',color:'#006d77',note:''},
  {id:'gwm',name:'长城',en:'GWM',pinyin:'CC',color:'#e29578',note:''},
  {id:'dongfeng',name:'东风',en:'Dongfeng',pinyin:'DF',color:'#264653',note:''},
  {id:'jac',name:'江淮',en:'JAC',pinyin:'JH',color:'#2a9d8f',note:''},
  {id:'geely',name:'吉利',en:'Geely',pinyin:'JL',color:'#283618',note:''},
  {id:'chery',name:'奇瑞',en:'Chery',pinyin:'QR',color:'#bc4749',note:''},
  {id:'soueast',name:'东南',en:'Soueast',pinyin:'DN',color:'#6a4c93',note:''},
  {id:'leapmotor',name:'零跑',en:'Leapmotor',pinyin:'LP',color:'#52796f',note:''},
  {id:'gac',name:'广汽',en:'GAC',pinyin:'GQ',color:'#606c38',note:''},
];

// V10.15.15: 统一车型数据池——vehicles_data.js为唯一内置数据源(demo.html已先加载)
// 内置73条+用户新增车型均在此数组,IndexedDB持久化+飞书云端同步
const VEHICLES=window.VEHICLES||[];

// ===================== USER SYSTEM =====================
// V10.16.1 安全加固: 移除硬编码组长手机号与默认弱密码。
// 首个注册用户自动成为 admin(门店组长先注册场景), 后续注册均为待审组员。
function loadUsers(){
  let users=JSON.parse(localStorage.getItem('tcg_users')||'null');
  if(!users){
    users=[];
    localStorage.setItem('tcg_users',JSON.stringify(users));
  }
  return users;
}
function saveUsers(users){localStorage.setItem('tcg_users',JSON.stringify(users));}
let USERS=loadUsers();

// ===================== 账号注销墓碑 (V10.24 问题2) =====================
// 背景: 账号被注销/删除后, 飞书云端(审批结果/approved_users.json)可能仍是旧快照,
// 下一次同步(pullApprovedStatusFromFeishu)见到"云端有本地无"就会把已删账号重新入库,
// 即"删除后复活"缺陷。墓碑记录已删手机号, 在所有"云端→本地"复活点前置拦截。
// 独立存储键 tcg_deleted_users, 与 tcg_users 同层持久化。
function loadTombstones(){
  try{ const t=JSON.parse(localStorage.getItem('tcg_deleted_users')||'null'); return Array.isArray(t)?t:[]; }
  catch(e){ return []; }
}
function saveTombstones(list){ try{ localStorage.setItem('tcg_deleted_users',JSON.stringify(list||[])); }catch(e){} }
let TOMBSTONES=loadTombstones();
/** 手机号是否已被注销/删除(命中墓碑) */
function isPhoneTombstoned(phone){ return !!phone&&TOMBSTONES.some(t=>t&&t.phone===String(phone)); }
/** 记录墓碑(幂等), 返回是否为新记录 */
function recordTombstone(phone,meta){
  if(!phone)return false;
  const p=String(phone);
  if(isPhoneTombstoned(p))return false;
  TOMBSTONES.push({phone:p,at:Date.now(),src:(meta&&meta.src)||'local'});
  saveTombstones(TOMBSTONES);
  return true;
}
/** 合并云端下发的删除名单(跨设备传播), 返回是否有新增 */
function mergeCloudTombstones(list){
  if(!Array.isArray(list))return false;
  let added=false;
  for(const p of list){ if(p&&recordTombstone(p,{src:'cloud'}))added=true; }
  return added;
}
/** 清除墓碑(同一手机号重新注册场景: 用户显式重建账号, 旧删除标记作废) */
function clearTombstone(phone){
  if(!phone)return false;
  const p=String(phone);
  const before=TOMBSTONES.length;
  TOMBSTONES=TOMBSTONES.filter(t=>!t||t.phone!==p);
  if(TOMBSTONES.length!==before){ saveTombstones(TOMBSTONES); return true; }
  return false;
}

// ===================== PASSWORD HASHING (V5.4 安全加固) =====================
// V10.16.2 安全加固: 优先使用 PBKDF2(100k 迭代) 替代单轮 SHA-256, 大幅提升暴力破解成本。
// 哈希格式: "pbkdf2$salt$iterations$hashHex" (新) 或 "salt$hashHex" (旧 SHA-256, 向后兼容)
// crypto.subtle 不可用时降级到 SHA-256 兜底。
async function _pbkdf2Hex(password, salt, iterations){
  const c=typeof crypto!=='undefined'?crypto:null;
  if(!c||!c.subtle||typeof c.subtle.importKey!=='function') return null;
  try{
    const keyMaterial = await c.subtle.importKey('raw', new TextEncoder().encode(password), {name:'PBKDF2'}, false, ['deriveBits']);
    const saltBuf = new TextEncoder().encode(salt);
    const bits = await c.subtle.deriveBits({name:'PBKDF2', salt:saltBuf, iterations:iterations, hash:'SHA-256'}, keyMaterial, 256);
    return Array.from(new Uint8Array(bits)).map(b=>b.toString(16).padStart(2,'0')).join('');
  }catch(e){ return null; }
}
async function hashPassword(password, salt) {
  const ITERATIONS = 100000;
  const pbkdf2Hash = await _pbkdf2Hex(password, salt, ITERATIONS);
  if(pbkdf2Hash) return 'pbkdf2$' + salt + '$' + ITERATIONS + '$' + pbkdf2Hash;
  // 兜底: crypto.subtle 不可用时降级 SHA-256
  const data = new TextEncoder().encode(salt + password);
  const hashHex = await _digestSha256Hex(data);
  return salt + '$' + hashHex;
}

function genSalt() {
  const arr = new Uint8Array(8);
  try{crypto.getRandomValues(arr);}catch(e){for(let i=0;i<8;i++)arr[i]=Math.floor(Math.random()*256);}
  return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 随机一次性口令生成 —— V10.20.0 安全加固
 * 场景: 组长重置组员密码, 不再写死 '123456', 改为每次生成高熵随机口令。
 * 实现要点:
 *  - crypto.getRandomValues(CSPRNG) 取随机字节; 不可用时降级 Math.random(仍远优于固定口令)
 *  - 拒绝采样消除取模偏差(limit = floor(256/N)*N, 超出阈值丢弃重取)
 *  - 去歧义字符集: 去除 0/O/o/1/l/I 等易混淆字符, 便于人工口述/转录
 * @param {number} [length=12] 口令长度
 * @returns {string} 随机口令
 */
function generateRandomPassword(length){
  const LEN = length || 12;
  const CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const N = CHARSET.length;
  const LIMIT = Math.floor(256 / N) * N; // 拒绝采样阈值(消除取模偏差)
  const out = [];
  while(out.length < LEN){
    const buf = new Uint8Array(LEN - out.length);
    try{ crypto.getRandomValues(buf); }
    catch(e){ for(let i=0;i<buf.length;i++) buf[i] = Math.floor(Math.random()*256); }
    for(let i=0;i<buf.length && out.length<LEN;i++){
      if(buf[i] < LIMIT) out.push(CHARSET[buf[i] % N]);
    }
  }
  return out.join('');
}

async function verifyPassword(password, stored) {
  if (!stored) return false;
  const parts = stored.split('$');
  if(parts[0] === 'pbkdf2' && parts.length === 4){
    // 新格式: pbkdf2$salt$iterations$hashHex
    const salt = parts[1], iterations = parseInt(parts[2], 10);
    const expected = parts[3];
    const actual = await _pbkdf2Hex(password, salt, iterations);
    return actual !== null && actual === expected;
  }
  if(parts.length === 2){
    // 旧格式: salt$hashHex (SHA-256, 向后兼容)
    const salt = parts[0];
    const data = new TextEncoder().encode(salt + password);
    const hashHex = await _digestSha256Hex(data);
    return hashHex === parts[1];
  }
  return false;
}

/**
 * 网页账号连接键(linkKey)派生 —— P0 架构级脱敏
 * linkKey = PBKDF2-HMAC-SHA256(password, LINK_SALT + '|' + phone,
 *           100000, 256bit)  → 64 位 hex
 * 熵完全来自密码: 旧方案 phoneH=sha256(SALT+phone) 可被分钟级枚举还原手机号,
 * 而 linkKey 需要明文密码参与 PBKDF2 派生, 仅凭 phone 无法枚举。
 * 与安卓端/网页端共用本原语; 镜像端(sync_web_data.js)只透传不重算。
 * 调用时机: 仅"拿到明文密码的瞬间"(注册/登录/改密/重置/组长加人)。
 * @param {string} phone - 11 位手机号
 * @param {string} password - 明文密码
 * @returns {Promise<string|null>} 64 位 hex; crypto.subtle 不可用时返回 null
 */
async function deriveLinkKey(phone, password){
  const LINK_SALT=(window.TCG_CONFIG&&window.TCG_CONFIG.LINK_SALT)||'tcg-link-2026';
  const ITERATIONS = 100000;
  const salt = LINK_SALT + '|' + String(phone);
  return await _pbkdf2Hex(String(password), salt, ITERATIONS);
}

/**
 * 设备加密能力自检(提交组A): crypto.subtle 与 PBKDF2 通路是否可用。
 * 为什么单独抽出来: hashPassword 在 crypto.subtle 不可用时会**静默降级 SHA-256**
 * (App 仍能登录), 因此"能登录"**不能**证明加密能力可用; 而 deriveLinkKey 没有兜底,
 * 不可用时返回 null → linkKey 迁移静默失败。故必须能**独立探测**并让用户看到。
 * 探针用 iterations=1(足够验证 importKey/deriveBits 通路, 且几乎零耗时)。
 * @returns {Promise<boolean>} true=可用(可派生 linkKey)
 */
async function probeCryptoCapability(){
  try{
    if(typeof crypto==='undefined'||!crypto||!crypto.subtle) return false;
    const v=await _pbkdf2Hex('tcg-cap-probe','tcg-cap-probe-salt',1);
    return !!(v&&typeof v==='string'&&v.length>0);
  }catch(e){ return false; }
}

// ===================== SESSION SIGNING (V10.16.2 安全加固) =====================
// 会话签名防伪造: 用用户密码哈希的前32字符作为密钥, 对 uid+phone+ts 做 HMAC-SHA256。
// 攻击者即使修改 localStorage 的 uid 也无法伪造签名(不知道密码哈希)。
async function _hmacSha256Hex(key, data){
  const c=typeof crypto!=='undefined'?crypto:null;
  if(c&&c.subtle&&typeof c.subtle.importKey==='function'){
    try{
      const cryptoKey=await c.subtle.importKey('raw',new TextEncoder().encode(key),{name:'HMAC',hash:'SHA-256'},false,['sign']);
      const sig=await c.subtle.sign('HMAC',cryptoKey,new TextEncoder().encode(data));
      return Array.from(new Uint8Array(sig)).map(b=>b.toString(16).padStart(2,'0')).join('');
    }catch(e){/* 兜底 */}
  }
  // 降级: 简单 SHA-256(key+data) 拼接(非标准HMAC, 但足够客户端防伪)
  return await _digestSha256Hex(new TextEncoder().encode(key + ':' + data));
}
function _sessionSigKey(passwordHash){
  // 取密码哈希前32字符作为签名密钥(不暴露完整哈希)
  return (passwordHash||'').slice(0,32);
}
async function signSession(uid, phone, ts, passwordHash){
  const key=_sessionSigKey(passwordHash);
  return await _hmacSha256Hex(key, uid+':'+phone+':'+ts);
}
async function verifySessionSig(uid, phone, ts, sig, passwordHash){
  if(!sig) return false;
  const expected=await signSession(uid, phone, ts, passwordHash);
  return expected===sig;
}
function _sha256PureJs(data){
  // 纯JS SHA-256实现(geraintluff/sha256,已验证与Node.js crypto一致),
  // 仅在crypto.subtle不可用时兜底。输入data为Uint8Array/字节数组。
  function rightRotate(value, amount){return (value>>>amount)|(value<<(32-amount));}
  var maxWord=Math.pow(2,32),i,j;
  var words=[];
  // 字节数组→二进制字符串(输入短,无栈溢出风险)
  var ascii='';
  for(i=0;i<data.length;i++)ascii+=String.fromCharCode(data[i]);
  var asciiBitLength=ascii.length*8;
  var hash=_sha256PureJs._h||(_sha256PureJs._h=[]);
  var k=_sha256PureJs._k||(_sha256PureJs._k=[]);
  var primeCounter=k.length;
  var isComposite={};
  for(var candidate=2;primeCounter<64;candidate++){
    if(!isComposite[candidate]){
      for(i=0;i<313;i+=candidate)isComposite[i]=candidate;
      hash[primeCounter]=(Math.pow(candidate,.5)*maxWord)|0;
      k[primeCounter++]=(Math.pow(candidate,1/3)*maxWord)|0;
    }
  }
  ascii+='\x80';
  while(ascii.length%64-56)ascii+='\x00';
  for(i=0;i<ascii.length;i++){
    j=ascii.charCodeAt(i);
    words[i>>2]|=j<<((3-i)%4)*8;
  }
  words[words.length]=((asciiBitLength/maxWord)|0);
  words[words.length]=(asciiBitLength);
  for(j=0;j<words.length;){
    var w=words.slice(j,j+=16);
    var oldHash=hash;
    hash=hash.slice(0,8);
    for(i=0;i<64;i++){
      var w15=w[i-15],w2=w[i-2];
      var a=hash[0],e=hash[4];
      var temp1=hash[7]
        +(rightRotate(e,6)^rightRotate(e,11)^rightRotate(e,25))
        +((e&hash[5])^((~e)&hash[6]))
        +k[i]
        +(w[i]=(i<16)?w[i]:(w[i-16]+(rightRotate(w15,7)^rightRotate(w15,18)^(w15>>>3))+w[i-7]+(rightRotate(w2,17)^rightRotate(w2,19)^(w2>>>10)))|0);
      var temp2=(rightRotate(a,2)^rightRotate(a,13)^rightRotate(a,22))
        +((a&hash[1])^(a&hash[2])^(hash[1]&hash[2]));
      hash=[(temp1+temp2)|0].concat(hash);
      hash[4]=(hash[4]+temp1)|0;
    }
    for(i=0;i<8;i++)hash[i]=(hash[i]+oldHash[i])|0;
  }
  var result='';
  for(i=0;i<8;i++){
    for(j=3;j+1;j--){
      var b=(hash[i]>>(j*8))&255;
      result+=((b<16)?0:'')+b.toString(16);
    }
  }
  return result;
}
async function _digestSha256Hex(data){
  var c=typeof crypto!=='undefined'?crypto:null;
  if(c&&c.subtle&&typeof c.subtle.digest==='function'){
    try{
      var buf=await c.subtle.digest('SHA-256',data);
      return Array.from(new Uint8Array(buf)).map(b=>b.toString(16).padStart(2,'0')).join('');
    }catch(e){/* 兜底走纯JS */}
  }
  return _sha256PureJs(data);
}

async function hashUserPasswords() {
  // 一次性迁移：将所有明文密码哈希化（V5.4 初始化时执行一次）
  let changed = false;
  for (const u of USERS) {
    if (u.password && !u.password.includes('$')) {
      const salt = genSalt();
      u.password = await hashPassword(u.password, salt);
      changed = true;
    }
  }
  if (changed) saveUsers(USERS);
}

// ===================== FEISHU DEFAULT CONFIG =====================
// V5.3: 双文件夹分离 - folder=项目产物目录(版本更新检查), dataFolder=APP用户数据目录(备份/注册申请/审批结果)
// V10.12 Secret 构建时注入:
//   · appId / appSecret / folderToken → 构建期由 scripts/inject_build_secrets.js 注入
//     到 <head></head> 间的 <script>window.__BUILD_SECRETS__={...}</script>,首次getFeishuCfg()读取后立即delete
//   · 公开目录结构(本文件可安全保留) → 根folder、数据仓名称、四子目录、同步间隔
//   · 本仓库源码不再含任何可还原密文(XOR key/hex cipher/明文Secret均移除),
//     validate_web_assets校验通过: "无硬编码Secret + 注入路径存在"
//   · 本地预览/未注入环境: appSecret为空,feishuCfgReady()会提示用户在设置页手动填写(安全兜底不泄密)
/* V10.14.0 修复A【零配置镜像同步·闭包永久缓存】
 * 根因: 旧版把window.__BUILD_SECRETS__读完就delete,但localStorage/tcg_session等
 *       会在用户点"清除缓存"、系统杀WebView回收内存等场景下被清空,此时
 *       再次进入页面调用getFeishuCfg()时注入脚本已经被delete且不会重新
 *       执行(HTML头部<script>只执行一次)→秘钥永久丢失→组员被迫手动填配置。
 * 修复: 首次读取后立即把注入值复制到本文件作用域的私有变量_INJECTED_SECRETS_CACHE,
 *       后续getFeishuCfg调用一律从私有变量取,不再依赖window或localStorage。
 *       私有变量挂在本脚本<script>作用域的JS引擎闭包里,WebView不被系统完全
 *       kill(普通onpause/resume/轻量GC/清localStorage)就始终存在,
 *       覆盖99%的日常使用场景;极端情况下(系统彻底杀进程重启WebView),
 *       HTML会被重新解析,注入<script>会再次执行(由浏览器保证),链路自愈。
 * 安全: 不挂window/不写持久化,内存dump仍需反向本闭包(比window全局
 *       裸暴露攻击面小得多),且与原来用完即焚的"明文在内存瞬态"同级安全。 */
let _INJECTED_SECRETS_CACHE = null;

/* V11.3 运行期解密构建期注入的密文 Secret【过渡加固】
 * 与 scripts/inject_build_secrets.js 的 xnorEnc/SECRET_XOR_KEY 完全一致。
 * 反方审查: key 必然在客户端, 不构成绝对防护; 价值是把"解包 grep 明文"抬升到
 *           "定位算法+key"级别, 属纵深防御, 根治见 V11.4 M2 加固 + Phase1 服务端秘钥。
 * 算法: base64 → 字符码 XOR 循环 key。仅处理注入路径; localStorage 用户手填仍明文,
 *       因为那是用户自己输入、本机可见, 不属攻击面。 */
const _SECRET_XOR_KEY = 'TCG_V11_XOR_2026';
function _decryptBuildSecret(enc){
  if (!enc || typeof atob !== 'function') return '';
  let bin;
  try { bin = atob(enc); } catch(_) { return ''; }
  let out = '';
  for (let i = 0; i < bin.length; i++) {
    out += String.fromCharCode(bin.charCodeAt(i) ^ _SECRET_XOR_KEY.charCodeAt(i % _SECRET_XOR_KEY.length));
  }
  return out;
}
// V10.16.3 安全加固: localStorage 存储的 appSecret 同样 XOR+base64 加密, 不直接 grep 到明文
function _encryptSecret(plain){
  if (!plain || typeof btoa !== 'function') return plain;
  let xor = '';
  for (let i = 0; i < plain.length; i++) {
    xor += String.fromCharCode(plain.charCodeAt(i) ^ _SECRET_XOR_KEY.charCodeAt(i % _SECRET_XOR_KEY.length));
  }
  try { return btoa(xor); } catch(_) { return plain; }
}
const DEFAULT_FEISHU_CONFIG={
  // 公开字段(非机密, version.json/交付文档内已公开): 构建注入/用户保存优先,本处做兜底
  appId:'cli_aa315800e5f8dd14',
  folder:'CeT0fYNgalU4fQdW9etcJLJGn1b',
  // ⚠️ appSecret(V10.12起源码内移除硬编码) → 来源顺序: localStorage设置 → 构建期window.__BUILD_SECRETS__注入
  //   本地未配置+未注入时: getFeishuCfg().appSecret 为空字符串, feishuCfgReady()拦截并给出提示
  dataFolder:'APP数据备份',   // 首次同步时自动在该名称子文件夹下定位/创建,token缓存于localStorage
  syncSub:'同步数据',          // 车型数据双向同步 vehicle_sync_data.json
  pendingSub:'注册申请',       // 组员注册申请 pending_reg_*.json
  approvedSub:'审批结果',      // 组长审批结果 approved_users.json
  backupSub:'备份文件',        // 手动全量备份 vehicle_backup_*.json
  prefSub:'偏好设置',          // V10.15.6 账号级字段选项云同步 field_options.json
  interval:30
};

/**
 * 获取生效的飞书配置 - 用户自定义优先→构建注入→内置默认值(公开部分)
 * V10.12: 优先读取并一次性消耗 window.__BUILD_SECRETS__(注入的appId/appSecret/folderToken),
 *         读取后立即delete,防止后续内存dump读出Secret。
 * V10.14.0 修复A【闭包永久缓存】:
 *         首次从window.__BUILD_SECRETS__读到后立即clone写入_INJECTED_SECRETS_CACHE(私有闭包),
 *         后续调用即使localStorage被清空/注入已delete,仍能从闭包取回秘钥,
 *         保证组员零配置同步永不失效。
 * @returns {Object} {appId,appSecret,folder,dataFolder,interval,...}
 */
function getFeishuCfg(){
  // 1) 一次性消费window注入的值,并永远缓存到本文件闭包_INJECTED_SECRETS_CACHE
  if(_INJECTED_SECRETS_CACHE===null && typeof window!=='undefined' && window.__BUILD_SECRETS__){
    // 浅克隆一份,避免后续delete window引用也连带清掉闭包缓存
    _INJECTED_SECRETS_CACHE = Object.assign({}, window.__BUILD_SECRETS__);
    // V11.3: 若注入的是密文appSecretEnc, 运行期解出明文appSecret供下游pick()使用
    if(_INJECTED_SECRETS_CACHE && typeof _INJECTED_SECRETS_CACHE.appSecretEnc==='string' && _INJECTED_SECRETS_CACHE.appSecretEnc.length>0){
      _INJECTED_SECRETS_CACHE.appSecret = _decryptBuildSecret(_INJECTED_SECRETS_CACHE.appSecretEnc);
    }
    try{delete window.__BUILD_SECRETS__;}catch(_){window.__BUILD_SECRETS__=void 0;}
  }
  const injected = _INJECTED_SECRETS_CACHE; // 直接用闭包缓存(优先于窗口和存储)
  // 2) 用户设置页手动覆盖(localStorage)优先
  const saved=JSON.parse(localStorage.getItem('feishu_config')||'{}');
  /* V10.14.0 修复C【成员端忽略本地脏配置】
   * 如果当前角色是组员(非admin),且localStorage保存的配置与注入缓存/内置默认冲突,
   * 一律丢弃本地保存值,只信任注入缓存+内置默认。
   * 原因: 历史版本或调试路径可能写入了空字符串/占位值,一旦进入localStorage
   * 旧版pick()逻辑会"非空即取"(saved.appSecret=' ' 或 '开发调试')导致注入秘钥
   * 被覆盖,同步链永久失效。组员端理论上就不应该手动保存配置。
   * 注意: state可能尚未初始化(页面刚加载),null视为未登录按admin可覆盖模式,
   *       保证登录前的首次加载流程不被误拦截。 */
  const memberRole = !!(typeof state !== 'undefined' && state && state.currentUser && state.currentUser.role && state.currentUser.role !== 'admin');
  const writtenBy = saved && typeof saved._writer === 'string' ? saved._writer : null;
  // V10.16.3: appSecret 优先从 appSecretEnc 解密, 旧明文 appSecret 向后兼容
  const skipSavedForSecret = memberRole && writtenBy !== 'admin';
  let savedSecret = '';
  if (!skipSavedForSecret && saved.appSecretEnc && typeof _decryptBuildSecret === 'function') {
    savedSecret = _decryptBuildSecret(saved.appSecretEnc) || '';
  }
  const pick=(k,d)=>{
    const s=saved[k];
    // 成员端: 只信任admin显式写入(writtenBy='admin')或注入缓存,忽略所有其他历史值
    const skipSaved = memberRole && writtenBy !== 'admin';
    if(!skipSaved && typeof s==='string' && s.length>0) return s;
    if(injected){
      if(k==='folder'){if(typeof injected.folderToken==='string'&&injected.folderToken.length>0)return injected.folderToken;}
      else{if(typeof injected[k]==='string'&&injected[k].length>0)return injected[k];}
    }
    return d;
  };
  return {
    appId:pick('appId',DEFAULT_FEISHU_CONFIG.appId),
    appSecret: savedSecret || pick('appSecret',DEFAULT_FEISHU_CONFIG.appSecret),
    folder:pick('folder',DEFAULT_FEISHU_CONFIG.folder),
    dataFolder:pick('dataFolder',DEFAULT_FEISHU_CONFIG.dataFolder),
    syncSub:pick('syncSub',DEFAULT_FEISHU_CONFIG.syncSub),
    pendingSub:pick('pendingSub',DEFAULT_FEISHU_CONFIG.pendingSub),
    approvedSub:pick('approvedSub',DEFAULT_FEISHU_CONFIG.approvedSub),
    backupSub:pick('backupSub',DEFAULT_FEISHU_CONFIG.backupSub),
    prefSub:pick('prefSub',DEFAULT_FEISHU_CONFIG.prefSub),
    interval:pick('interval',DEFAULT_FEISHU_CONFIG.interval)
  };
}

/**
 * 飞书配置完整性校验 - V5.3.4修复(诊断报告根因1)
 * 根因: 历史上所有飞书操作入口仅校验appId,而appId有内置默认值恒为真;
 *       appSecret自V5.3.1安全加固后默认留空,带空Secret请求token必然返回
 *       "app_id or app_secret is invalid",导致全部飞书功能静默失败,
 *       用户只看到"视频待补充/云端无数据",无法定位真实原因。
 * 修复: appId与appSecret缺一不可,未配置时给出明确指引而非静默跳过。
 * @param {Object} cfg - 飞书配置(getFeishuCfg返回值)
 * @param {boolean} [withToast] - 未配置时是否弹Toast提示用户
 * @returns {boolean} 配置是否完整可用
 */
function feishuCfgReady(cfg,withToast){
  const ok=!!(cfg&&cfg.appId&&cfg.appSecret);
  if(!ok&&withToast)showToast('飞书配置不完整: 请在「设置→飞书配置」填写 App Secret 后保存');
  return ok;
}

/**
 * 二进制响应统一转Blob - V5.3.4修复(诊断报告根因4)
 * 根因: cordova-plugin-advanced-http在部分Android/插件版本组合下,
 *       responseType:'blob'实际返回ArrayBuffer而非Blob对象;
 *       ArrayBuffer直接进URL.createObjectURL会抛TypeError,
 *       被外层catch静默吞掉,用户只看到"视频待补充",无法定位。
 * 修复: 统一在下载出口做类型归一,ArrayBuffer/TypedArray转真Blob。
 * @param {*} data - 插件或fetch返回的二进制数据
 * @param {string} [mimeType] - 目标MIME类型
 * @returns {Blob|null} 归一化后的Blob,无法识别返回null
 */
function asBlob(data,mimeType){
  if(!data)return null;
  if(typeof Blob!=='undefined'&&data instanceof Blob)return data;
  if(data instanceof ArrayBuffer)return new Blob([data],{type:mimeType||'application/octet-stream'});
  if(typeof Uint8Array!=='undefined'&&(data instanceof Uint8Array))return new Blob([data],{type:mimeType||'application/octet-stream'});
  return null;
}

/**
 * 飞书云端源失败提示(节流) - V5.3.4修复(诊断报告根因5)
 * 根因: 图片/视频飞书源失败只console.warn,用户完全无感知,
 *       无法区分"飞书没配置/网络不通/文件不存在"。
 * 修复: 失败时短暂Toast一次;30秒内多条失败合并为一条,避免刷屏。
 */
let _feishuFailToastAt=0;
function feishuFailToast(reason){
  const now=Date.now();
  if(now-_feishuFailToastAt<30000)return; // 30秒节流
  _feishuFailToastAt=now;
  showToast('飞书云端源不可用('+reason+'),已尝试其他来源');
}

/* ===========================================================
 * 飞书API频控与弹性层(V10.19.5, 限流99991400根治)
 * 根因: 图片/视频加载突发并发, 请求无最小间隔、无退避、无缓存,
 *       直接撞飞书QPS限流(99991400 request trigger frequency limit)。
 * 方案: ①全局最小间隔150ms+并发上限3(门控, 同步/异步调用方通用)
 *       ②限流码99991400~99991404指数退避+抖动重试(仅幂等GET/HEAD)
 *       ③目录列表30s缓存(见feishuListFiles的opts.cache) ④token缓存(见05-sync)
 * =========================================================== */
const _FEISHU_RATE_LIMIT_CODES={99991400:1,99991401:1,99991402:1,99991403:1,99991404:1};
const _feishuGate={lastAt:0,inflight:0,maxInflight:3,waiters:[]};
const _feishuListCache={};
/** 飞书请求门控-进入: 最小间隔150ms + 并发上限3; 与feishuGateExit成对 */
async function feishuGateEnter(){
  const wait=Math.max(0,_feishuGate.lastAt+150-Date.now());
  if(wait>0)await new Promise(r=>setTimeout(r,wait));
  _feishuGate.lastAt=Date.now();
  if(_feishuGate.inflight>=_feishuGate.maxInflight){
    await new Promise(r=>_feishuGate.waiters.push(r));
  }
  _feishuGate.inflight++;
}
/** 飞书请求门控-释放 */
function feishuGateExit(){
  _feishuGate.inflight--;
  const w=_feishuGate.waiters.shift();
  if(w)w();
}
/** 指数退避+随机抖动(防雷同重试雪崩): 400ms→800ms→1600ms(+0~50%抖动) */
function _feishuBackoff(attempt){
  const base=400*Math.pow(2,attempt);
  return base+Math.floor(Math.random()*(base/2));
}

/**
 * V10.19.5: 飞书文件下载统一入口(图片/视频) — 门控+限流退避
 * 根因: 06-media.js 图片/视频下载此前走裸 sendRequest/fetch, 完全绕过
 *       httpFetch 的门控与退避, 突发并发直接撞飞书QPS限流(99991400)。
 * 语义: 与 httpFetch 同门控(150ms最小间隔+并发上限3); 下载为幂等GET,
 *       失败(含限流码99991400~99991404)统一指数退避重试预算3次;
 *       重试耗尽后抛出, 由调用方 try/catch 优雅降级(与feishuFailToast链路一致)。
 * @param {string} url - 飞书下载端点URL(https://open.feishu.cn/.../download)
 * @param {string} token - tenant_access_token
 * @param {string} [mimeType] - 原生HTTP插件路径的Blob MIME(默认application/octet-stream)
 * @param {number} [timeoutSec] - 请求超时秒数(默认60; 原生插件单位秒, fetch路径换算毫秒)
 * @returns {Promise<Blob>} 下载内容Blob; 重试耗尽后抛错
 */
async function feishuDownloadFile(url,token,mimeType,timeoutSec){
  const maxAttempts=3;
  for(let attempt=0;attempt<maxAttempts;attempt++){
    await feishuGateEnter();
    try{
      let blob;
      if(window.cordova&&window.cordova.plugin&&window.cordova.plugin.http){
        blob=await new Promise((resolve,reject)=>{
          window.cordova.plugin.http.sendRequest(
            url,
            {method:'GET',headers:{Authorization:'Bearer '+token},responseType:'blob',timeout:timeoutSec||60},
            res=>resolve(asBlob(res.data,mimeType||'application/octet-stream')),
            err=>{
              const e=new Error(String(err&&err.error||'飞书下载失败'));
              // 原生插件错误对象无统一code字段: 尽力从error文本/status提取限流码
              const m=String(err&&err.error||'').match(/999914\d\d/);
              e.code=m?Number(m[0]):(err&&err.status);
              reject(e);
            });
        });
      }else{
        const controller=new AbortController();
        const timer=setTimeout(()=>controller.abort(),(timeoutSec||60)*1000);
        try{
          const r=await fetch(url,{headers:{Authorization:'Bearer '+token},signal:controller.signal});
          const ct=(r.headers.get('content-type')||'').toLowerCase();
          if(!r.ok||ct.indexOf('json')>=0){
            // 飞书错误响应(含限流)为JSON体: 解析出code供退避重试识别
            const text=await r.text();
            let j=null;try{j=JSON.parse(text);}catch(e){}
            const e=new Error('飞书下载失败: '+(j&&j.msg||('HTTP '+r.status)));
            e.code=(j&&typeof j.code==='number')?j.code:r.status;
            throw e;
          }
          blob=await r.blob();
        }finally{clearTimeout(timer);}
      }
      return blob;
    }catch(e){
      if(attempt<maxAttempts-1){
        console.warn('[飞书]下载退避重试'+(attempt+1)+'/'+maxAttempts+':',e.code||'',e.message||e);
        await new Promise(r=>setTimeout(r,_feishuBackoff(attempt)));
      }else{
        throw e;
      }
    }finally{
      feishuGateExit();
    }
  }
}

/**
 * 统一HTTP请求适配层 - V5.3核心修复
 *
 * 为什么需要: 飞书开放API响应头不携带Access-Control-Allow-Origin,
 * Cordova android@13+ 的WebView以https://localhost为源发起fetch时会被CORS策略拦截,
 * 导致V5.2及之前版本在真机上所有飞书请求静默失败(浏览器预览正常,真机必现)。
 * cordova-plugin-advanced-http在原生层发起请求,天然绕过WebView CORS限制。
 *
 * 策略: APP环境优先走原生HTTP插件;浏览器/插件未就绪时回退fetch(保留网页预览能力)
 * V10.19.5: 飞书URL统一过门控(150ms最小间隔+并发上限); GET/HEAD遇限流码
 *           99991400~99991404做指数退避重试(预算3次, 耗尽后返回响应由调用方
 *           按code!=0优雅降级); 网络错误同样退避重试。非幂等POST不重试(避免放大负载)。
 *
 * @param {string} url - 请求地址
 * @param {Object} opts - {method,headers,body,timeout} body支持字符串/普通对象;文件上传请用httpUploadFile
 * @returns {Promise<Object|string>} 解析后的JSON对象或原始文本
 */
async function httpFetch(url,opts){
  opts=opts||{};
  const method=(opts.method||'GET').toUpperCase();
  const headers=opts.headers||{};
  const isFeishu=/open\.feishu\.cn/.test(url);
  /* V10.34.0: 飞书写请求统一改发服务端代理(flag: tcg_feishu_proxy_enabled, 默认关)。
   * 代理失败直接抛错, 不回退直连 —— 否则组员写权限仍然可绕。 */
  if(isFeishu&&window.FeishuProxy&&FeishuProxy.shouldProxy(url,method)){
    return await FeishuProxy.request(url,opts);
  }
  const retryable=isFeishu&&(method==='GET'||method==='HEAD');
  const maxAttempts=retryable?3:1;
  for(let attempt=0;attempt<maxAttempts;attempt++){
    if(isFeishu)await feishuGateEnter();
    try{
      const res=await _httpSendOnce(url,opts,method,headers);
      if(retryable&&res&&typeof res==='object'&&_FEISHU_RATE_LIMIT_CODES[res.code]){
        if(attempt<maxAttempts-1){
          console.warn('[飞书]限流退避重试'+(attempt+1)+'/'+maxAttempts+':',res.code,res.msg||'');
          await new Promise(r=>setTimeout(r,_feishuBackoff(attempt)));
          continue;
        }
        return res; // 重试预算耗尽: 返回限流响应, 调用方按code!=0优雅降级
      }
      return res;
    }catch(e){
      if(retryable&&attempt<maxAttempts-1){
        console.warn('[飞书]请求失败退避重试'+(attempt+1)+'/'+maxAttempts+':',e.message||e);
        await new Promise(r=>setTimeout(r,_feishuBackoff(attempt)));
      }else{
        throw e;
      }
    }finally{
      if(isFeishu)feishuGateExit();
    }
  }
}

/** 单次HTTP传输(门控与重试之外的原始请求) */
async function _httpSendOnce(url,opts,method,headers){
  // APP环境且插件就绪: 走原生HTTP
  if(window.cordova&&window.cordova.plugin&&window.cordova.plugin.http){
    const http=window.cordova.plugin.http;
    http.setDataSerializer('json');
    return new Promise((resolve,reject)=>{
      const done=res=>{
        // 兼容插件自动解析对象 / 字符串含BOM两种形态,防止中文响应错乱
        let d=res.data;
        if(typeof d==='string'){
          if(d.charCodeAt(0)===0xFEFF)d=d.slice(1);
          try{resolve(JSON.parse(d));}catch(e){resolve(d);}
        }else{resolve(d);}
      };
      const fail=err=>reject(new Error(typeof err==='object'?(err.error||err.message||'网络请求失败'):String(err)));
      if(method==='GET'||method==='HEAD'){
        http.sendRequest(url,{method,headers},done,fail);
      }else{
        let body=opts.body;
        // 普通对象直接传,字符串JSON需先解析(插件json序列化器要求对象)
        if(typeof body==='string'){
          try{body=JSON.parse(body);}catch(e){/* 保留原样,由text序列化器处理 */}
        }
        if(typeof body==='object'&&body!==null){
          http.setDataSerializer('json');
        }else{
          http.setDataSerializer('utf8');
        }
        http.sendRequest(url,{method,headers,data:body},done,fail);
      }
    });
  }
  // 浏览器/降级: 标准fetch
  // V5.7.1修复: 普通对象body必须JSON序列化——旧版直接把对象交给fetch,
  // 实际发出"[object Object]"被飞书400拒绝(原生插件路径正常,浏览器/WebView
  // 降级路径全挂)。这是"真机上偶发飞书认证失败"的根因之一。
  // V10.19.5: 增加默认30s超时(AbortController), 防止挂起请求长期占住门控槽位
  let body=opts.body;
  const isFormData=typeof FormData!=='undefined'&&body instanceof FormData;
  const isBlob=typeof Blob!=='undefined'&&body instanceof Blob;
  const finalHeaders=Object.assign({},headers);
  if(body&&typeof body==='object'&&!isFormData&&!isBlob){
    if(!finalHeaders['Content-Type']&&!finalHeaders['content-type']){
      finalHeaders['Content-Type']='application/json';
    }
    body=JSON.stringify(body);
  }
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),opts.timeout||30000);
  try{
    const res=await fetch(url,{method,headers:finalHeaders,body,signal:controller.signal});
    const text=await res.text();
    try{return JSON.parse(text);}catch(e){return text;}
  }finally{
    clearTimeout(timer);
  }
}

/**
 * 原生文件上传适配层 - 飞书upload_all接口
 * V10.8.0 根因修复: 飞书upload_all API要求file_name/parent_type/parent_node/size
 *   作为multipart/form-data体中的表单字段,而cordova-plugin-advanced-http的uploadFile()
 *   将第二参数(params)序列化为URL查询串——API在multipart体中找不到必填字段,返回
 *   {"code":1061002,"msg":"params error."}。这是"云同步失败"的直接根因。
 * 修复方案: 改用sendRequest()+serializer:'multipart'+FormData,所有参数(含文件Blob)
 *   由插件multipart序列化器通过FormData.entries()遍历,对字符串值作为普通form字段,
 *   对Blob值通过FileReader读取二进制,完整构造符合飞书API要求的multipart体。
 * 插件要求: WebView需支持Blob/FileReader/TextEncoder/FormData(Android 7+均已支持);
 *   若FormData.entries()不可用,使用插件自带的ponyfill FormData构造器。
 * @param {Object} params - {token,fileName,folderToken,blob}
 * @returns {Promise<Object>} 上传接口响应
 */
/**
 * V10.12: 首选FeishuAPI单例(单向收敛真源),缺省时回退内联实现(测试沙箱/老环境兼容);签名不变
 */
async function httpUploadFile(params){
  if(typeof FeishuAPI!=='undefined'&&FeishuAPI.httpUploadFile){return await FeishuAPI.httpUploadFile(params);}
  // ===== 兼容回退(与feishu-api.js _uploadAllRaw同构;测试沙箱兜底) =====
  const blob=params.blob;
  if(window.cordova&&window.cordova.plugin&&window.cordova.plugin.http){
    try{
      const http=window.cordova.plugin.http;
      const FormDataCtor=(http.ponyfills&&http.ponyfills.FormData)||window.FormData;
      if(!FormDataCtor){throw new Error('FormData不可用,WebView版本过低');}
      const formData=new FormDataCtor();
      formData.append('file_name',params.fileName);
      formData.append('parent_type','explorer');
      formData.append('parent_node',params.folderToken);
      formData.append('size',String(blob.size));
      formData.append('file',blob,params.fileName);
      return new Promise((resolve,reject)=>{
        const done=res=>{try{resolve(JSON.parse(res.data));}catch(e){resolve(res.data);}};
        const fail=err=>reject(new Error(typeof err==='object'?(err.error||err.message||'上传失败'):String(err)));
        try{
          http.sendRequest('https://open.feishu.cn/open-apis/drive/v1/files/upload_all',{method:'post',data:formData,serializer:'multipart',headers:{Authorization:'Bearer '+params.token},responseType:'text'},done,fail);
        }catch(syncErr){reject(syncErr instanceof Error?syncErr:new Error(String(syncErr)));}
      });
    }catch(e){console.warn('原生multipart上传失败,回退fetch:',e);}
  }
  const formData=new FormData();
  formData.append('file_name',params.fileName);
  formData.append('parent_type','explorer');
  formData.append('parent_node',params.folderToken);
  formData.append('size',String(blob.size));
  formData.append('file',blob,params.fileName);
  const res=await fetch('https://open.feishu.cn/open-apis/drive/v1/files/upload_all',{method:'POST',headers:{Authorization:'Bearer '+params.token},body:formData});
  return res.json();
}

/**
 * ============================================================
 * V10.10.0 大文件分片上传模块(保留常量与工具函数,实现下沉到FeishuAPI)
 * ============================================================
 */
/** 飞书upload_all单文件硬上限(官方20MB) */
const FEISHU_UPLOAD_ALL_LIMIT=20*1024*1024;
/** 分片上传触发阈值: 16MB(预留4MB安全余量,规避multipart表单头边界) */
const FEISHU_MULTIPART_THRESHOLD=16*1024*1024;
/** 分片上传体积上限: 500MB(飞书云盘单文件上限随版本不同,保守取值) */
const FEISHU_MULTIPART_MAX=500*1024*1024;
/* V10.31.1 【实测结论】当前租户/应用的飞书单文件硬上限就是 20MB，分片上传
 * 并不放行更大文件 —— 2026-12 用同一 appId 直接调 /drive/v1/files/upload_prepare
 * 做 size 扫描：5/6/10/15/18/19/20MB 全部 code=0；21/22/25/30MB 一律
 * 1061043 "file size beyond limit."。也就是说旧代码"超 16MB 走分片"在 16~20MB
 * 尚可成功，但任何 >20MB 的视频注定白传一遍（先 prepare 失败或传完分片才失败），
 * 这就是用户反馈"媒体上传到飞书存在异常、无法成功上云"的直接根因之一。
 * 处理策略：上传前按真实上限拦截并给出可执行提示，不浪费流量；上限可通过
 * localStorage tcg_feishu_max_file_mb 上调（企业版套餐提升后无需改代码）。 */
const FEISHU_MAX_FILE_BYTES=(function(){
  try{
    const mb=parseInt(localStorage.getItem('tcg_feishu_max_file_mb')||'0',10);
    if(mb>0&&mb<=20*1024)return mb*1024*1024;
  }catch(_e){}
  return 20*1024*1024;
})();
/** 该文件是否超出飞书真实可上传上限（超限不要再尝试任何飞书路径） */
function feishuTooLarge(size){
  return !!(size&&size>FEISHU_MAX_FILE_BYTES);
}
/** 统一超限提示文案（数量级+下一步动作，避免用户反复重试） */
function feishuTooLargeText(size){
  const mb=(size/1048576).toFixed(1);
  const max=(FEISHU_MAX_FILE_BYTES/1048576).toFixed(0);
  return '文件 '+mb+'MB 超过飞书单文件 '+max+'MB 上限，飞书通道无法上传；请启用 COS 主源（设置→同步中心）上传大视频';
}

/** 上传类API QPS门控: 串行+最小间隔220ms(实现已下沉到FeishuAPI._qpsGate;保留供测试/老代码引用) */
let _feishuUploadLastTs=0;
/**
 * V10.12: QPS门控薄壳(主流程不再依赖此函数;保留以防历史代码直接调用,与提取器正则兼容)
 */
async function _feishuQpsGate(){
  const wait=Math.max(0,_feishuUploadLastTs+220-Date.now());
  if(wait>0)await new Promise(r=>setTimeout(r,wait));
  _feishuUploadLastTs=Date.now();
}

/**
 * V10.31.0: Blob -> Uint8Array 兼容读取(与 feishu-api.js 内 _blobToU8 同源)
 * 老 WebView 无 Blob.prototype.arrayBuffer 时用 FileReader 兜底, 避免分片上传直接抛错
 */
function _blobToU8(blob){
  if(blob&&typeof blob.arrayBuffer==='function'){
    return blob.arrayBuffer().then(function(ab){return new Uint8Array(ab);});
  }
  return new Promise(function(resolve,reject){
    if(typeof FileReader==='undefined'){reject(new Error('当前环境不支持读取二进制分片'));return;}
    var fr=new FileReader();
    fr.onload=function(){resolve(new Uint8Array(fr.result));};
    fr.onerror=function(){reject(new Error('读取分片数据失败'));};
    fr.readAsArrayBuffer(blob);
  });
}

/**
 * Adler-32校验和(保留, 不再参与主流程分片上传; 仍可供外部工具代码使用)
 */
function _adler32(u8){
  const MOD=65521;
  let a=1,b=0;
  for(let i=0;i<u8.length;i++){
    a=(a+u8[i])%MOD;
    b=(b+a)%MOD;
  }
  return String((((b<<16)|a)>>>0));
}

/**
 * ============================================================
 * V10.31.0 飞书上传错误码翻译(用户第13.1条: "媒体上传飞书存在异常无法上云")
 * 为什么必须做: 飞书失败只回一句英文 msg(如 "parent node out of sibling num"),
 *   旧代码把它 console.warn 掉, 用户侧只看到"部分媒体上传失败:N项", 既不知道
 *   是容量满、目录满、还是权限没开, 也就无法自助修复 —— 这正是"上云异常"长期
 *   查不出根因的原因。此表按官方文档逐条给出可操作中文提示。
 * ============================================================ */
/* V10.31.0-r2 按官方文档逐条校对（open.feishu.cn drive-v1 上传文件错误码表）。
 * 上一版有 3 条语义写错(1061041 说成"token 无效"、1061045 说成"频控"、
 * 漏了 1061042/1061044/1062505-1062507)，会把"上传点已删除"说成"没权限"，
 * 用户照着提示去修永远修不好 —— 错误提示指错方向比没有提示更糟。 */
const FEISHU_UPLOAD_ERR_HINTS={
  1061001:'飞书服务内部错误，稍后重试（可自动重试）',
  1061002:'上传参数不合法：size 需与文件实际字节数一致且不能为 0，Content-Type 必须是 multipart/form-data',
  1061003:'目标资源不存在（文件或节点已被删除）',
  1061004:'无权限：当前调用身份缺少该文件夹的编辑权限，请在飞书里把应用/账号加为该文件夹协作者',
  1061005:'身份校验失败：tenant_access_token 无效或已过期，需重新获取',
  1061006:'飞书服务超时，稍后重试（可自动重试）',
  1061007:'目标文件已被删除',
  1061008:'文件名不合法（为空或过长），请缩短或改名',
  1061021:'分片上传事务已过期，需从头重新发起分片上传',
  1061022:'文件版本号冲突，请改用新的文件名重传',
  1061041:'上传点（父节点）已被删除，请重新选择目标文件夹',
  1061042:'当前上传点素材过多（upload_all 上传点容量限制），请更换上传点或改用分片上传',
  1061043:'超过飞书单文件上限（当前 20MB），分片也不放行；大视频请走 COS 主源',
  1061044:'parent_node 不存在：文件夹 token 填写有误或已失效，请核对',
  1061045:'飞书内部可重试错误，稍后重试即可（可自动重试）',
  1061061:'个人云空间容量已满，请清理后再上传，或改存 COS',
  1061073:'应用未申请该接口权限（no scope auth），需在开发者后台开通云文档上传权限并重新发布应用',
  1061101:'租户容量已满，请联系飞书管理员扩容',
  1061109:'文件名或文件未通过飞书合规校验（cqc），请改名后重试',
  1061113:'文件内容未通过飞书合规校验（cqc），请更换文件',
  1061500:'挂载点不存在（mount node point kill），目标目录可能已被移除',
  1062007:'上传者与上传事务发起者不一致，请勿跨账号续传',
  1062008:'分片 checksum 参数非法，需按 adler32 计算并去掉符号',
  1062010:'部分分片缺失，需确保所有分片都上传成功后再 finish',
  1062011:'分片序号越界，请检查 seq 是否从 0 连续递增',
  1062505:'云空间单树大小超限（约 40 万节点），请归档历史数据',
  1062506:'云空间目录层级超限（最多 15 层），请减少嵌套',
  1062507:'目录下单层挂载数量超限（1500 个），请在飞书里归档或清理旧文件',
  1064230:'数据迁移中，暂时无法上传，请稍后重试'
};
/** 官方定义为"可重试"的错误：自动退避重试一次，能救掉大部分瞬时失败 */
const FEISHU_RETRYABLE_CODES={1061001:1,1061006:1,1061045:1,1061021:1,1064230:1};
/** 是否属于可重试错误（含网络层异常） */
function feishuErrRetryable(res){
  const code=res&&res.code;
  if(FEISHU_RETRYABLE_CODES[code])return true;
  return !!(res&&res.__networkError);
}
/** 把飞书上传响应翻译成"用户看得懂 + 能动手修"的一句话；code=0 返回空串 */
function feishuErrText(res){
  const code=res&&res.code;
  if(!code)return '';
  const raw=(res&&res.msg)||'';
  const hint=FEISHU_UPLOAD_ERR_HINTS[code]||'';
  return '飞书['+code+']'+(raw?(' '+raw):'')+(hint?(' · '+hint):'');
}

/**
 * 飞书文件名清洗 - 保留(外部代码多处使用: sync/json备份/视频上传)
 */
function _sanitizeFeishuFileName(name,maxLen){
  const limit=maxLen||150;
  let s=String(name||'')
    .replace(/[\u0000-\u001f\u007f]/g,'')
    .replace(/[\\/:*?"<>|]/g,'_')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/gu,'')
    .replace(/\s+/g,'_')
    .replace(/_{2,}/g,'_')
    .replace(/^[.\s_]+|[.\s_]+$/g,'');
  if(!s)s='file_'+Date.now().toString(36);
  if(s.length>limit){
    const dot=s.lastIndexOf('.');
    const ext=(dot>0&&s.length-dot<=6)?s.slice(dot):'';
    s=s.slice(0,limit-ext.length)+ext;
  }
  return s;
}

/**
 * V10.12: 分片上传单次上传薄壳(保留签名, 用于老代码直接引用)
 */
async function _uploadPartOnce(token,uploadId,seq,u8,checksum){
  // 逻辑已统一到 FeishuAPI._uploadPartOnce(闭包内未导出),此处独立实现保留兼容
  const chunkBlob=new Blob([u8]);
  if(window.cordova&&window.cordova.plugin&&window.cordova.plugin.http){
    try{
      const http=window.cordova.plugin.http;
      const FormDataCtor=(http.ponyfills&&http.ponyfills.FormData)||window.FormData;
      const fd=new FormDataCtor();
      fd.append('upload_id',uploadId);
      fd.append('seq',String(seq));
      fd.append('size',String(u8.length));
      fd.append('checksum',checksum);
      fd.append('file',chunkBlob,'chunk_'+seq);
      return await new Promise((resolve,reject)=>{
        http.sendRequest(
          'https://open.feishu.cn/open-apis/drive/v1/files/upload_part',
          {method:'post',data:fd,serializer:'multipart',headers:{Authorization:'Bearer '+token},responseType:'text'},
          res=>{try{resolve(JSON.parse(res.data));}catch(e){resolve(res.data);}},
          err=>reject(new Error(typeof err==='object'?(err.error||err.message||'分片上传失败'):String(err)))
        );
      });
    }catch(e){console.warn('[分片]原生multipart上传失败,回退fetch:',e);}
  }
  const fd=new FormData();
  fd.append('upload_id',uploadId);
  fd.append('seq',String(seq));
  fd.append('size',String(u8.length));
  fd.append('checksum',checksum);
  fd.append('file',chunkBlob,'chunk_'+seq);
  const res=await fetch('https://open.feishu.cn/open-apis/drive/v1/files/upload_part',{method:'POST',headers:{Authorization:'Bearer '+token},body:fd});
  return res.json();
}

/**
 * V10.12: 首选FeishuAPI单例(单向收敛真源);缺省时回退内联实现(测试沙箱/老环境兼容);签名不变
 */
async function httpUploadFileMultipart(params){
  const fileName=_sanitizeFeishuFileName(params.fileName||'unnamed');
  const cleanParams=Object.assign({},params,{fileName});
  if(typeof FeishuAPI!=='undefined'&&FeishuAPI.httpUploadFileMultipart){
    return await FeishuAPI.httpUploadFileMultipart(cleanParams);
  }
  // ===== 兼容回退(旧版完整三件套实现;测试沙箱兜底) =====
  const blob=params.blob;
  const onProgress=params.onProgress||(()=>{});
  /* V10.31.0: 局部兜底读取器 —— 部分加载场景(旧沙箱/单块抽取)中模块级 _blobToU8 不可见,
   * 直接调用会抛 ReferenceError 导致分片上传在 prepare 后中断(part/finish 均为 0)。 */
  const _readU8=(typeof _blobToU8==='function')?_blobToU8:function(_b){
    if(_b&&typeof _b.arrayBuffer==='function'){
      return _b.arrayBuffer().then(function(ab){return new Uint8Array(ab);});
    }
    return new Promise(function(resolve,reject){
      if(typeof FileReader==='undefined'){reject(new Error('当前环境不支持读取二进制分片'));return;}
      var fr=new FileReader();
      fr.onload=function(){resolve(new Uint8Array(fr.result));};
      fr.onerror=function(){reject(new Error('读取分片数据失败'));};
      fr.readAsArrayBuffer(_b);
    });
  };
  if(!blob||blob.size<=0)throw new Error('空文件不可上传');
  if(blob.size>FEISHU_MULTIPART_MAX)throw new Error('文件超过500MB上限,请压缩后重试');
  const doPrepare=async()=>{
    await _feishuQpsGate();
    const prep=await httpFetch('https://open.feishu.cn/open-apis/drive/v1/files/upload_prepare',{
      method:'POST',
      headers:{'Content-Type':'application/json; charset=utf-8',Authorization:'Bearer '+params.token},
      body:JSON.stringify({file_name:fileName,parent_type:'explorer',parent_node:params.folderToken,size:blob.size})
    });
    if(!prep||prep.code!==0)throw new Error('预上传失败: '+((prep&&prep.msg)||'无响应'));
    return {uploadId:String(prep.data.upload_id),blockSize:prep.data.block_size||4194304,blockNum:prep.data.block_num||Math.ceil(blob.size/(prep.data.block_size||4194304))};
  };
  for(let session=0;session<2;session++){
    const {uploadId,blockSize,blockNum}=await doPrepare();
    let expired=false;
    for(let seq=0;seq<blockNum;seq++){
      const chunk=blob.slice(seq*blockSize,Math.min((seq+1)*blockSize,blob.size));
      const u8=await _readU8(chunk);   // V10.31.0: 走局部兜底(见函数头)
      const checksum=_adler32(u8);
      let ok=false,lastErr=null;
      for(let attempt=0;attempt<3&&!ok;attempt++){
        try{
          await _feishuQpsGate();
          const res=await _uploadPartOnce(params.token,uploadId,seq,u8,checksum);
          if(res&&res.code===0){ok=true;}
          else if(res&&res.code===1061021){expired=true;break;}
          else if(res&&res.code===1061045){lastErr=new Error('频控可重试');}
          else{lastErr=new Error('分片'+seq+'失败: '+((res&&res.msg)||'未知'));}
        }catch(e){lastErr=e;}
        if(!ok&&!expired)await new Promise(r=>setTimeout(r,500*(attempt+1)));
      }
      if(expired)break;
      if(!ok)throw lastErr||new Error('分片上传失败 seq='+seq);
      onProgress(seq+1,blockNum);
    }
    if(expired){if(session===0){console.warn('[分片]事务过期,重新预上传并重传:',fileName);continue;}throw new Error('分片事务两次过期,上传失败');}
    await _feishuQpsGate();
    const fin=await httpFetch('https://open.feishu.cn/open-apis/drive/v1/files/upload_finish',{
      method:'POST',
      headers:{'Content-Type':'application/json; charset=utf-8',Authorization:'Bearer '+params.token},
      body:JSON.stringify({upload_id:uploadId,block_num:blockNum})
    });
    if(!fin||fin.code!==0)throw new Error('完成上传失败: '+((fin&&fin.msg)||'无响应'));
    return {code:0,msg:'success',data:fin.data||{}};
  }
  throw new Error('分片上传失败: 事务过期重传仍失败');
}

/**
 * 智能上传路由 - 全部上传场景统一入口(V10.10.0)
 * 策略: ≤16MB走upload_all(单次调用省配额);>16MB走官方分片三件套;
 *   upload_all返回1061043(超限)时自动升级分片重试,双保险。
 * @param {Object} params - {token,fileName,folderToken,blob,onProgress?}
 * @returns {Promise<Object>} 飞书响应
 */
async function httpUploadFileSmart(params,_retried){
  // V10.10.0 随机名称防护: 统一入口清洗文件名(幂等,合法名原样通过),
  // 覆盖小文件路径——分片路径内部另有清洗,双保险杜绝1061109合规拒绝
  if(params.fileName)params=Object.assign({},params,{fileName:_sanitizeFeishuFileName(params.fileName)});
  /* V10.31.1 前置超限拦截：飞书当前上限 20MB（实测，分片不放行更大），
   * 直接返回结构化错误，调用方据此改走 COS，不再空传一遍大文件。
   * 防御式取用：E2E 沙箱按块名注入函数(见 tests/e2e_harness.js DEMO_BLOCKS)，
   * 未登记上限块时这里绝不能抛 ReferenceError，否则整批媒体都会被判失败。 */
  var _feishuMaxBytes=(typeof FEISHU_MAX_FILE_BYTES==='number')?FEISHU_MAX_FILE_BYTES:(20*1024*1024);
  var _feishuTooLarge=(typeof feishuTooLarge==='function')?feishuTooLarge:function(size){return !!(size&&size>_feishuMaxBytes);};
  var _feishuTooLargeText=(typeof feishuTooLargeText==='function')?feishuTooLargeText:function(size){
    return '文件 '+(size/1048576).toFixed(1)+'MB 超过飞书单文件 '+(_feishuMaxBytes/1048576).toFixed(0)+'MB 上限，请启用 COS 主源上传大视频';
  };
  if(params.blob&&_feishuTooLarge(params.blob.size)){
    return {code:1061043,msg:'file size beyond limit.',__tooLarge:true,__maxBytes:_feishuMaxBytes,
            __hint:_feishuTooLargeText(params.blob.size)};
  }
  let res;
  try{
    if(params.blob&&params.blob.size>FEISHU_MULTIPART_THRESHOLD){
      res=await httpUploadFileMultipart(params);
    }else{
      res=await httpUploadFile(params);
      if(res&&res.code===1061043&&params.blob){
        console.warn('[上传]upload_all超限(1061043),自动升级分片上传:',params.fileName);
        res=await httpUploadFileMultipart(params);
      }
    }
  }catch(e){
    // 网络中断 / fetch 抛错：归入可重试，不让单文件异常打断整批上传
    res={code:-1,msg:(e&&e.message)||'网络异常',__networkError:true};
  }
  /* V10.31.0-r2 官方可重试错误自动退避一次：
   * 1061001/1061006/1061045(内部可重试)/1061021(事务过期)/网络异常。
   * 依据：官方文档明确这些是瞬时错误，重试即可；此前端上直接判失败，
   * 用户看到"部分媒体上传失败"却重传又能成 —— 就是缺这一层。 */
  if(!_retried&&res&&feishuErrRetryable(res)){
    console.warn('[上传]可重试错误，800ms 后重试一次:',res.code,res.msg||'',params.fileName);
    await new Promise(r=>setTimeout(r,800));
    return await httpUploadFileSmart(params,true);
  }
  return res;
}

/**
 * 将Blob写入APP缓存目录并返回file://路径 - 原生上传/分享共用
 * @param {string} fileName - 目标文件名
 * @param {Blob} blob - 二进制内容
 * @returns {Promise<string>} file://开头的本地路径
 */
function writeBlobToCache(fileName,blob){
  return new Promise((resolve,reject)=>{
    if(!window.resolveLocalFileSystemURL){reject(new Error('文件插件不可用'));return;}
    // relative URL格式: <cacheDir>/<fileName>
    window.resolveLocalFileSystemURL(cordova.file.cacheDirectory,dirEntry=>{
      dirEntry.getFile(fileName,{create:true,exclusive:false},fileEntry=>{
        fileEntry.createWriter(writer=>{
          writer.onwriteend=()=>resolve(fileEntry.toURL());
          writer.onerror=e=>reject(new Error('写入文件失败'));
          writer.write(blob);
        },err=>reject(new Error('创建写入器失败')));
      },err=>reject(new Error('创建文件失败')));
    },err=>reject(new Error('访问缓存目录失败')));
  });
}

/* ===================== 本地持久缓存层 (V10.2 问题1+问题2) =====================
 * 问题1根因: 视频播放走五源链(本地APK→GitHub直链→飞书云端→CDN→报错),
 *   旧版仅内存objectURL单文件缓存(_feishuVideoCache),App重启即失效,
 *   每次点开播放都要重新走网络加载。本层提供磁盘持久缓存:
 *   - video_cache/  : 播放过的视频落盘,二次打开file://秒开
 *   - exported_docs/: 导出生成的文档落盘,缓存管理页可见可删
 * 目录选型: dataDirectory(App私有持久目录,系统不自动清理),
 *   区别于cacheDirectory(系统低存储时可能回收,不适合视频缓存)。
 * 索引策略: 文件系统目录扫描为事实源,localStorage仅存展示元数据,
 *   外部删文件不会导致索引漂移(扫描时以实际存在为准)。
 * 容量防御: 单文件>100MB不缓存(视频为短操作教学片,正常≤19MB分片上限)。
 */
const CACHE_ROOT_DIR='tcg_cache';
const CACHE_DIR_VIDEOS='video_cache';
const CACHE_DIR_DOCS='exported_docs';
const CACHE_MAX_FILE_BYTES=100*1024*1024; // 100MB单文件上限
/* V10.35.38: 视频缓存最小有效体积。现场"详情页视频打不开"的真实成因之一是:
 * 历史版本在 HTTP 404/错误页回包上仍把响应体当视频写入 video_cache(COS 返回的
 * XML 只有几百字节),此后每次点开命中的都是这个坏缓存,播放器报
 * MEDIA_ELEMENT_ERROR: Format error。教学视频实际最小 2MB 以上,
 * 64KB 以下一律视为无效缓存,删除并回退网络源链。 */
const CACHE_MIN_VIDEO_BYTES=64*1024; // 64KB

/** 读取缓存索引(localStorage,文件系统扫描结果的展示元数据补充) */
function _cacheIndexLoad(){
  try{return JSON.parse(localStorage.getItem('tcg_cache_index')||'{"videos":{},"docs":{}}');}
  catch(e){return{videos:{},docs:{}};}
}
function _cacheIndexSave(idx){try{localStorage.setItem('tcg_cache_index',JSON.stringify(idx));}catch(e){console.debug('[Cache]索引保存失败(localStorage配额满,不影响主流程):',e.message)}}

/**
 * 获取缓存子目录的DirectoryEntry(懒创建)
 * @param {string} subDir - 子目录名(video_cache/exported_docs)
 * @returns {Promise<DirectoryEntry|null>} 浏览器环境或插件不可用时返回null
 */
function _cacheDirEntry(subDir){
  return new Promise(resolve=>{
    if(!window.resolveLocalFileSystemURL||!window.cordova||!cordova.file){resolve(null);return;}
    window.resolveLocalFileSystemURL(cordova.file.dataDirectory,rootEntry=>{
      rootEntry.getDirectory(CACHE_ROOT_DIR,{create:true},cacheRoot=>{
        cacheRoot.getDirectory(subDir,{create:true},subEntry=>resolve(subEntry),()=>resolve(null));
      },()=>resolve(null));
    },()=>resolve(null));
  });
}

/**
 * 将Blob写入持久缓存并登记索引(V10.2核心写入API)
 * @param {string} subDir - 子目录名
 * @param {string} fileName - 文件名
 * @param {Blob} blob - 内容
 * @param {Object} [meta] - 展示元数据(vehicle/kind等,可选)
 * @returns {Promise<string|null>} file://URL;环境不支持或超限时返回null(不抛错,调用方可fire-and-forget)
 */
async function cacheSaveBlob(subDir,fileName,blob,meta){
  if(!blob||!(blob instanceof Blob)||blob.size===0)return null;
  /* V10.35.38: 视频必须是真实视频体量,拒绝把 404/403 错误页回包写成"视频缓存" */
  if(subDir===CACHE_DIR_VIDEOS&&blob.size<CACHE_MIN_VIDEO_BYTES){
    console.warn('[缓存]视频响应体过小,判定非视频,跳过缓存:',fileName,blob.size);
    return null;
  }
  if(blob.size>CACHE_MAX_FILE_BYTES){console.log('[缓存]文件超100MB上限,跳过:',fileName);return null;}
  const dir=await _cacheDirEntry(subDir);
  if(!dir)return null;
  const safeName=String(fileName).replace(/[\/\\:*?"<>|]/g,'_');
  return new Promise(resolve=>{
    dir.getFile(safeName,{create:true,exclusive:false},fileEntry=>{
      fileEntry.createWriter(writer=>{
        writer.onwriteend=()=>{
          const idx=_cacheIndexLoad();
          const bucket=subDir===CACHE_DIR_VIDEOS?'videos':'docs';
          // V10.4.0 问题2: 合并旧meta而非整条覆盖——流式播放期间已标记的
          // played状态在落盘回调到达时不能被新meta冲掉(时序: 播放标记可能
          // 先于磁盘写入完成),保留played/lastPlayed等展示元数据
          const prev=idx[bucket][safeName]||{};
          idx[bucket][safeName]={size:blob.size,ts:Date.now(),meta:Object.assign({},prev.meta,meta||{})};
          _cacheIndexSave(idx);
          console.log(`[缓存]已落盘 ${subDir}/${safeName} (${(blob.size/1048576).toFixed(1)}MB)`);
          resolve(fileEntry.toURL());
        };
        writer.onerror=()=>{console.warn('[缓存]写入失败:',safeName);resolve(null);};
        writer.write(blob);
      },()=>resolve(null));
    },()=>resolve(null));
  });
}

/**
 * 查询缓存文件是否已存在(视频播放源⓪)
 * @param {string} subDir - 子目录名
 * @param {string} fileName - 文件名
 * @returns {Promise<string|null>} file://URL;不存在或环境不支持返回null
 */
async function cacheFileUrl(subDir,fileName){
  const dir=await _cacheDirEntry(subDir);
  if(!dir)return null;
  const safeName=String(fileName).replace(/[\/\\:*?"<>|]/g,'_');
  return new Promise(resolve=>{
    dir.getFile(safeName,{create:false},fileEntry=>{
      /* V10.35.38: 视频缓存命中前先验体积。历史版本可能把 404/错误页回包
       * 缓存成 .mp4(几百字节),命中即播会报 Format error,且要等一次失败
       * 才回退。这里直接判定损坏 -> 删除 -> 返回 null,由调用方走网络源链。 */
      if(subDir!==CACHE_DIR_VIDEOS){resolve(fileEntry.toURL());return;}
      fileEntry.file(f=>{
        if(f.size<CACHE_MIN_VIDEO_BYTES){
          console.warn('[缓存]视频缓存体积异常,判定损坏并删除:',safeName,f.size);
          try{const idx=_cacheIndexLoad();delete idx.videos[safeName];_cacheIndexSave(idx);}catch(e){/*索引异常忽略*/}
          fileEntry.remove(()=>resolve(null),()=>resolve(null));
          return;
        }
        resolve(fileEntry.toURL());
      },()=>resolve(null));
    },()=>resolve(null));
  });
}

/**
 * 扫描缓存子目录,返回文件清单(文件系统为事实源,索引仅补元数据)
 * @param {string} subDir - 子目录名
 * @returns {Promise<Array<{name,size,ts,meta}>>} 按时间倒序
 */
async function cacheList(subDir){
  const dir=await _cacheDirEntry(subDir);
  if(!dir)return [];
  const idx=_cacheIndexLoad();
  const bucket=subDir===CACHE_DIR_VIDEOS?'videos':'docs';
  return new Promise(resolve=>{
    const reader=dir.createReader();
    const all=[];
    const readBatch=()=>reader.readEntries(entries=>{
      if(!entries.length){
        resolve(all.sort((a,b)=>b.ts-a.ts));
        return;
      }
      let pending=entries.length;
      entries.forEach(e=>{
        if(!e.isFile){if(--pending===0)readBatch();return;}
        e.file(f=>{
          all.push({name:e.name,size:f.size,ts:(idx[bucket][e.name]&&idx[bucket][e.name].ts)||f.lastModified||Date.now(),meta:(idx[bucket][e.name]&&idx[bucket][e.name].meta)||{}});
          if(--pending===0)readBatch();
        },()=>{if(--pending===0)readBatch();});
      });
    },()=>resolve(all.sort((a,b)=>b.ts-a.ts)));
    readBatch();
  });
}

/**
 * 删除缓存子目录中的指定文件并同步索引
 * @param {string} subDir - 子目录名
 * @param {string[]} names - 要删除的文件名数组
 * @returns {Promise<number>} 实际删除数
 */
async function cacheDeleteFiles(subDir,names){
  if(!names||!names.length)return 0;
  const dir=await _cacheDirEntry(subDir);
  if(!dir)return 0;
  const idx=_cacheIndexLoad();
  const bucket=subDir===CACHE_DIR_VIDEOS?'videos':'docs';
  let deleted=0;
  for(const name of names){
    await new Promise(res=>{
      dir.getFile(name,{create:false},fileEntry=>{
        fileEntry.remove(()=>{
          deleted++;
          delete idx[bucket][name];
          console.log('[缓存]已删除:',subDir+'/'+name);
          res();
        },()=>res());
      },()=>res());
    });
  }
  _cacheIndexSave(idx);
  return deleted;
}

/* ===================== V10.5.0 问题1: 缓存保存到本地 =====================
 * 需求: 清理缓存界面中检测到的视频和文档,提供"保存到本地"功能。
 * 背景: 缓存位于App私有目录(dataDirectory/tcg_cache/),文件管理器不可见;
 *   保存到本地=复制到公共下载目录(Download/太仓港断电指导/),用户可直接访问。
 * 系统兼容矩阵:
 *  - Android 11+: Scoped Storage下App可直接在公共Download创建文件(FUSE直写),无需权限
 *  - Android 10: requestLegacyExternalStorage标志生效(config.xml已注入)+运行时写权限
 *  - Android 6-9: WRITE_EXTERNAL_STORAGE运行时权限(已声明,保存前主动申请)
 *  - 全版本降级: 公共Download不可写时回退App外部目录(文件管理器可见)
 * 权限插件: cordova-plugin-android-permissions(已随CI安装)。
 */
const SAVE_DIR_NAME='太仓港断电指导';

/**
 * 解析"保存到本地"目标目录(公共Download优先,失败降级App外部目录)
 * @returns {Promise<{dir:DirectoryEntry,label:string}|null>} 目标目录与展示名;环境不支持返回null
 */
function _resolveSaveDestDir(){
  return new Promise(resolve=>{
    if(!window.resolveLocalFileSystemURL||!window.cordova||!cordova.file){resolve(null);return;}
    // 降级: App外部专用目录(/storage/emulated/0/Android/data/<pkg>/files/太仓港断电指导/)
    const tryFallback=()=>{
      const ext=cordova.file.externalDataDirectory;
      if(!ext){resolve(null);return;}
      window.resolveLocalFileSystemURL(ext,extEntry=>{
        extEntry.getDirectory(SAVE_DIR_NAME,{create:true},
          dest=>resolve({dir:dest,label:'手机存储/Android/data/'+SAVE_DIR_NAME}),
          ()=>resolve(null));
      },()=>resolve(null));
    };
    // 优先: 公共Download/太仓港断电指导/(/storage/emulated/0/Download/太仓港断电指导/)
    const root=cordova.file.externalRootDirectory;
    if(!root){tryFallback();return;}
    window.resolveLocalFileSystemURL(root,rootEntry=>{
      rootEntry.getDirectory('Download',{create:true},dlDir=>{
        dlDir.getDirectory(SAVE_DIR_NAME,{create:true},
          dest=>resolve({dir:dest,label:'下载/'+SAVE_DIR_NAME}),
          ()=>tryFallback());
      },()=>tryFallback());
    },()=>tryFallback());
  });
}

/**
 * Android 10及以下主动申请写存储权限(11+系统免权限,跳过避免无谓弹窗)
 * @returns {Promise<void>} 权限流程结束(拒绝不阻塞——后续写入失败走降级链)
 */
function _ensureSavePermission(){
  return new Promise(resolve=>{
    try{
      const perms=window.cordova&&window.plugins&&window.plugins.permissions;
      const ver=window.device&&parseInt(window.device.version,10);
      if(!perms||!window.device||isNaN(ver)||ver>=11){resolve();return;} // 11+无需权限
      perms.hasPermission(perms.WRITE_EXTERNAL_STORAGE,
        st=>{
          if(st&&st.hasPermission){resolve();return;}
          perms.requestPermission(perms.WRITE_EXTERNAL_STORAGE,()=>resolve(),()=>resolve());
        },
        ()=>resolve());
    }catch(e){resolve();}
  });
}

/**
 * 复制单个缓存文件到"保存到本地"目标目录
 * @param {string} subDir - 缓存子目录(video_cache/exported_docs)
 * @param {string} fileName - 文件名
 * @param {Object} dest - _resolveSaveDestDir()结果
 * @returns {Promise<void>} 失败抛错(调用方统计)
 */
async function saveCacheFileToLocal(subDir,fileName,dest){
  const srcDir=await _cacheDirEntry(subDir);
  if(!srcDir)throw new Error('缓存目录不可用');
  if(!dest||!dest.dir)throw new Error('本地保存目录不可用');
  // 读取源文件File对象(可直接作为Blob写入目标)
  const srcFile=await new Promise((resolve,reject)=>{
    srcDir.getFile(fileName,{create:false},
      fe=>fe.file(f=>resolve(f),()=>reject(new Error('读取缓存文件失败'))),
      ()=>reject(new Error('缓存文件不存在')));
  });
  await new Promise((resolve,reject)=>{
    dest.dir.getFile(fileName,{create:true},fe=>{
      fe.createWriter(w=>{
        w.onwriteend=()=>resolve();
        w.onerror=()=>reject(new Error('写入本地失败'));
        w.write(srcFile);
      },()=>reject(new Error('创建写入器失败')));
    },()=>reject(new Error('创建目标文件失败')));
  });
  console.log('[保存] 已保存到本地:',dest.label+'/'+fileName);
}

/**
 * 将Blob直接写入本地「下载/太仓港断电指导」目录(不调起任何分享控件)
 * V10.6.0 问题3核心函数: 本地备份等"仅保存"场景的统一落盘通道。
 * 环境分流:
 *  - Cordova(APP): 权限申请→公共Download目录解析→文件写入,失败返回null
 *  - 浏览器预览: a[download]触发浏览器下载(等价"保存到本地",无分享面板)
 * @param {Blob} blob - 要保存的文件内容
 * @param {string} filename - 目标文件名(含扩展名)
 * @returns {Promise<{label:string}|null>} 成功返回目录展示名,失败返回null
 */
async function saveBlobToLocalFolder(blob,filename){
  if(!blob||!filename)return null;
  if(window.cordova&&window.resolveLocalFileSystemURL){
    await _ensureSavePermission();
    const dest=await _resolveSaveDestDir();
    if(!dest||!dest.dir)return null;
    const safeName=filename.replace(/[\/\\:*?"<>|]/g,'_');
    await new Promise((resolve,reject)=>{
      dest.dir.getFile(safeName,{create:true},fe=>{
        fe.createWriter(w=>{
          w.onwriteend=()=>resolve();
          w.onerror=()=>reject(new Error('写入本地失败'));
          w.write(blob);
        },()=>reject(new Error('创建写入器失败')));
      },()=>reject(new Error('创建目标文件失败')));
    });
    console.log('[保存] 已直接写入本地目录:',dest.label+'/'+safeName);
    return {label:dest.label};
  }
  // 浏览器环境: 下载即"保存到本地"(无系统分享控件可调,语义等价)
  try{
    const url=URL.createObjectURL(blob);
    const a=document.createElement('a');
    a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),5000);
    return {label:'浏览器下载目录'};
  }catch(e){
    console.warn('[保存] 浏览器下载失败:',e.message);
    return null;
  }
}

/**
 * 批量保存选中的缓存项到本地(缓存管理界面「保存到本地」入口)
 * V10.5.0 问题1: 复制(App私有缓存→公共Download),源缓存不删除(保存≠清理)
 */
function saveSelectedCacheToLocal(){
  if(!cacheSel.size)return;
  const n=cacheSel.size;
  showConfirm('保存到本地',`将选中的 ${n} 项保存到手机「下载/太仓港断电指导」目录？保存后可在文件管理器查看，不影响缓存。`,async()=>{
    hapticFeedback();
    await _ensureSavePermission();
    const dest=await _resolveSaveDestDir();
    if(!dest){showToast('保存失败：无法访问本地存储目录');return;}
    const videoNames=[...cacheSel].filter(k=>k.startsWith('video|')).map(k=>k.slice(6));
    const docNames=[...cacheSel].filter(k=>k.startsWith('doc|')).map(k=>k.slice(4));
    let ok=0,fail=0;
    for(const name of videoNames){
      try{await saveCacheFileToLocal(CACHE_DIR_VIDEOS,name,dest);ok++;}
      catch(e){console.warn('[保存]视频失败:',name,e.message);fail++;}
    }
    for(const name of docNames){
      try{await saveCacheFileToLocal(CACHE_DIR_DOCS,name,dest);ok++;}
      catch(e){console.warn('[保存]文档失败:',name,e.message);fail++;}
    }
    if(ok>0)showToast(`✅ 已保存 ${ok} 项到「${dest.label}」`+(fail>0?`，${fail} 项失败`:''));
    else showToast('保存失败：无法写入本地目录');
  });
}

/* ===================== V10.6.0 问题4: 车辆数据本地持久化层(IndexedDB) =====================
 * 根因: VEHICLES是内嵌于demo.html的const内存数组,新增/编辑/删除/同步合并的
 *   车辆数据(含文字图片照片)从不落盘——APP重启即回退到内置数据,组长新增的
 *   数据下次打开就丢了,自然"无法同步到飞书";组员拉取后同样只存内存,重启即丢,
 *   表现为"组员也无法获取最新数据"。
 * 选型: IndexedDB(而非localStorage)——照片为base64数据流,单车可达数MB,
 *   localStorage的5MB配额必然爆仓;IndexedDB配额数百MB级,适合结构化大数据。
 * 语义: 全量快照覆盖写(用户数据优先)——首次启动无快照用内置数据,
 *   任何一次数据变更(增/删/改/同步合并)后持久化当前全量,下次启动以快照为准。
 * 可靠性: 读写均静默降级(失败仅console告警),绝不阻塞主流程。 */

/** 打开持久化数据库(单例缓存连接) */
let _tcgDbConn=null;
function _tcgDb(){
  if(_tcgDbConn)return Promise.resolve(_tcgDbConn);
  return new Promise((resolve,reject)=>{
    if(!window.indexedDB){reject(new Error('indexedDB不可用'));return;}
    const req=indexedDB.open('tcg_poweroff',2);
    req.onupgradeneeded=()=>{
      const db=req.result;
      if(!db.objectStoreNames.contains('vehicles'))db.createObjectStore('vehicles');
      // V10.32.0: 内联照片/视频外置存储（主快照只留占位引用）
      if(!db.objectStoreNames.contains('media_blobs'))db.createObjectStore('media_blobs');
    };
    req.onsuccess=()=>{_tcgDbConn=req.result;resolve(_tcgDbConn);};
    req.onerror=()=>reject(req.error||new Error('IndexedDB打开失败'));
  });
}

/* ===========================================================
 * V10.32.0 本地持久化瘦身（用户反馈: 保存车型要等 4 分钟, 进度条假死）
 * -----------------------------------------------------------
 * 旧状: 每次增删改都把 VEHICLES 含 base64 照片/视频的整体快照塞进一条记录,
 *   IndexedDB 结构化克隆要复制上百 MB 字符串, 主线程被长时间占死,
 *   进度弹窗的 240s 看门狗先触发"操作超时未完成", 随后 success 又盖回来,
 *   用户看到的就是"保存完成 + 耗时 4 分钟 + 同步异常"。
 * 现方案: 大体积 data: 串按 (车型id, 字段, 序号) 单独存 objectStore('media_blobs'),
 *   主快照只留 '@idb/…' 占位引用, 克隆量从上百 MB 降到几十 KB;
 *   读取时再回填成原始 data: 串, 上层所有代码零改动。
 * 不变量: 内存里的 VEHICLES 始终是完整数据, 只有落盘记录是瘦身形态。
 * =========================================================== */
const IDB_MEDIA_STORE='media_blobs';
const IDB_MEDIA_PREFIX='@idb/';
let _idbMediaPruned=false;

/** 是否为内联 data: 大对象（需要外置存储的那种） */
function _isInlineMedia(s){ return typeof s==='string' && s.slice(0,5)==='data:'; }

/** 从 data: URL 取扩展名, 仅用于可读的存储键 */
function _mediaExt(s){
  const m=/^data:[^/]+\/([a-z0-9.+-]+)[;,]/i.exec(s);
  return (m?m[1]:'bin').replace(/[^a-z0-9]/gi,'')||'bin';
}

/** 生成瘦身副本 + 待写入的媒体键值对（不修改原对象/原数组） */
function _slimVehiclesForPersist(){
  const puts=[];
  const slim=VEHICLES.map(function(v){
    const fields=[['photoPaths','p'],['videoPaths','v']];
    let cloned=null;
    fields.forEach(function(pair){
      const field=pair[0], tag=pair[1];
      const arr=v[field];
      if(!Array.isArray(arr)) return;
      let touched=false;
      const next=arr.map(function(item,idx){
        if(!_isInlineMedia(item)) return item;
        touched=true;
        const key=tag+'/'+(v.id||'x')+'/'+idx+'.'+_mediaExt(item);
        puts.push([key,item]);
        return IDB_MEDIA_PREFIX+key;
      });
      if(touched){
        if(!cloned) cloned=Object.assign({},v);
        cloned[field]=next;
      }
    });
    return cloned||v;
  });
  return {slim:slim, puts:puts};
}

/** 把瘦身记录里的占位引用原地回填成 data: 串, 返回回填条数 */
async function _embossVehicles(list){
  const slots=[];
  list.forEach(function(v){
    ['photoPaths','videoPaths'].forEach(function(field){
      const arr=v&&v[field];
      if(!Array.isArray(arr)) return;
      arr.forEach(function(item,idx){
        if(typeof item==='string' && item.indexOf(IDB_MEDIA_PREFIX)===0){
          slots.push({arr:arr, idx:idx, key:item.slice(IDB_MEDIA_PREFIX.length)});
        }
      });
    });
  });
  if(!slots.length) return 0;
  try{
    const db=await _tcgDb();
    const tx=db.transaction(IDB_MEDIA_STORE,'readonly');
    const store=tx.objectStore(IDB_MEDIA_STORE);
    const got=await Promise.all(slots.map(function(s){
      return new Promise(function(resolve){
        const rq=store.get(s.key);
        rq.onsuccess=function(){ resolve(rq.result==null?null:rq.result); };
        rq.onerror=function(){ resolve(null); };
      });
    }));
    let n=0;
    slots.forEach(function(s,i){
      if(typeof got[i]==='string'){ s.arr[s.idx]=got[i]; n++; }
      else { s.arr[s.idx]=''; } // 缺失块置空: 保持数组下标(photoSections/photoLabels 按位对齐), 显示为无图
    });
    const miss=slots.length-n;
    if(miss) console.warn('[持久化] 有 '+miss+' 项内联媒体未能回填(可能已被系统清理)');
    return n;
  }catch(e){
    console.warn('[持久化] 内联媒体回填失败:',e.message||e);
    return 0;
  }
}

/** 清理不再被快照引用的媒体块（每次启动最多一次, 空转成本极低） */
function _pruneMediaBlobs(db,slimVehicles){
  if(_idbMediaPruned) return;
  _idbMediaPruned=true;
  const alive=new Set();
  slimVehicles.forEach(function(v){
    ['photoPaths','videoPaths'].forEach(function(field){
      const arr=v&&v[field];
      if(!Array.isArray(arr)) return;
      arr.forEach(function(item){
        if(typeof item==='string' && item.indexOf(IDB_MEDIA_PREFIX)===0) alive.add(item.slice(IDB_MEDIA_PREFIX.length));
      });
    });
  });
  try{
    const tx=db.transaction(IDB_MEDIA_STORE,'readwrite');
    const store=tx.objectStore(IDB_MEDIA_STORE);
    let removed=0;
    const rq=store.openCursor();
    rq.onsuccess=function(){
      const cur=rq.result;
      if(!cur) return;
      if(!alive.has(cur.key)){ cur.delete(); removed++; }
      cur.continue();
    };
    tx.oncomplete=function(){ if(removed) console.log('[持久化] 清理孤立媒体块 '+removed+' 个'); };
  }catch(e){ /* 清理失败不影响主流程 */ }
}

/**
 * 持久化当前VEHICLES快照（大对象外置 + 主记录瘦身）
 * fire-and-forget语义: 调用方可不await,失败仅告警不阻塞
 * @returns {Promise<boolean>} 是否写入成功
 */
async function persistVehicles(){
  try{
    const db=await _tcgDb();
    const packed=_slimVehiclesForPersist();
    if(packed.puts.length){
      await new Promise((resolve,reject)=>{
        const tx=db.transaction(IDB_MEDIA_STORE,'readwrite');
        const store=tx.objectStore(IDB_MEDIA_STORE);
        packed.puts.forEach(function(pair){ store.put(pair[1],pair[0]); });
        tx.oncomplete=resolve;
        tx.onerror=()=>reject(tx.error||new Error('媒体块写入失败'));
        tx.onabort=()=>reject(tx.error||new Error('媒体块写入中止'));
      });
    }
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('vehicles','readwrite');
      tx.objectStore('vehicles').put({timestamp:new Date().toISOString(),appVersion:'v'+APP_VERSION,vehicles:packed.slim},'user_data');
      tx.oncomplete=resolve;
      tx.onerror=()=>reject(tx.error||new Error('事务写入失败'));
      tx.onabort=()=>reject(tx.error||new Error('事务中止'));
    });
    _pruneMediaBlobs(db,packed.slim);
    return true;
  }catch(e){
    console.warn('[持久化] 车辆数据写入失败:',e.message||e);
    return false;
  }
}

/**
 * 启动时恢复持久化车辆数据(有快照则整体替换内存数组内容)
 * 保持const VEHICLES引用不变(splice+push),全部既有代码零感知
 * @returns {Promise<boolean>} 是否恢复了快照
 */
async function loadPersistedVehicles(){
  try{
    const db=await _tcgDb();
    const data=await new Promise((resolve,reject)=>{
      const tx=db.transaction('vehicles','readonly');
      const rq=tx.objectStore('vehicles').get('user_data');
      rq.onsuccess=()=>resolve(rq.result);
      rq.onerror=()=>reject(rq.error||new Error('读取失败'));
    });
    if(data&&Array.isArray(data.vehicles)&&data.vehicles.length){
      await _embossVehicles(data.vehicles);
      // A3状态守卫: 快照恢复走State.replaceVehicles(原地整体替换,保持const引用不变)
      State.replaceVehicles(data.vehicles);
      // 注意: 此时 data.vehicles 已被回填成完整 data: 串, 直接拿去 prune 会把
      // 所有媒体块判成孤立而全删。必须用瘦身形态(占位引用)算存活集合。
      _pruneMediaBlobs(db,_slimVehiclesForPersist().slim);
      console.log('[持久化] 已恢复本地车辆数据:',VEHICLES.length,'条 (快照时间:'+(data.timestamp||'?')+')');
      return true;
    }
  }catch(e){
    console.warn('[持久化] 车辆数据读取失败(使用内置数据):',e.message||e);
  }
  return false;
}

/**
 * V10.4.0 问题2: 标记视频为已播放
 * 需求: "标记播放过的视频并缓存,清理缓存时索引标记过的缓存视频"——
 * 缓存管理列表中,播放过的视频带「已播放」徽标,与未播放缓存区分。
 * 设计:
 *  - 播放≥3秒或播放结束(ended)时标记(误触秒关不计入);
 *  - 状态写入索引meta(localStorage),文件系统扫描时作为展示元数据带出;
 *  - 视频尚未落盘完成时(流式播放中)也允许登记——cacheSaveBlob落盘时
 *    会合并已有meta,played标记不丢失;
 *  - 重复标记幂等(已标记直接跳过,避免高频timeupdate写穿localStorage)。
 * @param {string} fileName - 视频文件名(原始名,内部做安全名归一)
 */
function markVideoAsPlayed(fileName){
  if(!fileName)return false;
  try{
    const idx=_cacheIndexLoad();
    const safeName=String(fileName).replace(/[\/\\:*?"<>|]/g,'_');
    const entry=idx.videos[safeName];
    if(entry){
      if(entry.meta&&entry.meta.played)return false; // 已标记,幂等
      entry.meta=Object.assign({},entry.meta,{played:true,lastPlayed:Date.now()});
    }else{
      // 文件尚未落盘(流式播放中): 先登记占位,落盘时meta会带上played
      idx.videos[safeName]={size:0,ts:Date.now(),meta:{played:true,lastPlayed:Date.now()}};
    }
    _cacheIndexSave(idx);
    console.log('[视频]已标记为已播放:',safeName);
    return true;
  }catch(e){return false;} // 索引异常不影响播放主流程
}

/**
 * 从URL抓取内容落盘到缓存(流式播放成功后的异步预缓存)
 * 真机优先cordova http(无CORS限制),浏览器回退fetch(GitHub Release/jsDelivr均带CORS头)
 * @param {string} url - 源地址
 * @param {string} fileName - 目标文件名
 * @returns {Promise<string|null>} 落盘URL或null
 */
async function cacheUrlToDisk(url,fileName){
  try{
    if(!window.cordova)return null; // 浏览器调试环境无持久目录,跳过
    let blob=null;
    if(window.cordova.plugin&&window.cordova.plugin.http){
      blob=await new Promise((resolve,reject)=>{
        window.cordova.plugin.http.sendRequest(url,{method:'GET',responseType:'blob',timeout:120},
          res=>{
            /* V10.35.38: 必须校验状态码与类型,否则会把 COS/GitHub 的 404、403
             * 错误页(几百字节 XML/HTML)当成视频写进 video_cache */
            const st=res&&(res.status!==undefined?res.status:res.statusCode);
            if(st&&Number(st)!==200){reject(new Error('HTTP '+st));return;}
            const hdr=(res&&res.headers)||{};
            const ct=String(hdr['Content-Type']||hdr['content-type']||'');
            if(ct&&!/^video\//i.test(ct)){reject(new Error('Content-Type '+ct));return;}
            resolve(asBlob(res.data,'video/mp4'));
          },err=>reject(new Error(String(err.error||'抓取失败'))));
      });
    }else{
      const r=await fetch(url);
      if(!r.ok)throw new Error('HTTP '+r.status);
      blob=await r.blob();
    }
    return await cacheSaveBlob(CACHE_DIR_VIDEOS,fileName,blob);
  }catch(e){
    console.warn('[缓存]URL预缓存失败(不影响播放):',fileName,e.message||e);
    return null;
  }
}

/**
 * 统计全部缓存总大小(缓存管理入口提示用)
 * @returns {Promise<number>} 字节数
 */
async function cacheTotalSize(){
  const [videos,docs]=await Promise.all([cacheList(CACHE_DIR_VIDEOS),cacheList(CACHE_DIR_DOCS)]);
  return videos.concat(docs).reduce((s,f)=>s+f.size,0);
}

/** 字节数格式化(B/KB/MB/GB) */
function cacheSizeText(bytes){
  if(!bytes||bytes<1024)return bytes+' B';
  if(bytes<1048576)return (bytes/1024).toFixed(1)+' KB';
  if(bytes<1073741824)return (bytes/1048576).toFixed(1)+' MB';
  return (bytes/1073741824).toFixed(2)+' GB';
}

/**
 * 列出飞书文件夹全部文件(自动翻页聚合) - 分页缺陷修复
 * 根因: files接口分页字段为next_page_token(而非page_token), 目录超过200项时
 *       单页请求会静默截断——视频分片/云端图片/备份/审批文件漏读, 同名幂等删除也会漏删旧档。
 *       (数据区vehicle_videos已156项, 逼近上限, 此修复为必要兜底)
 * @param {string} token - tenant_access_token
 * @param {string} folderToken - 文件夹token
 * @returns {Promise<Array|null>} 全量文件数组; 任一页请求失败返回null(由调用方兜底)
 */
async function feishuListFiles(token,folderToken){
  // V10.19.5: 目录列表30s缓存——图片/视频加载反复列目录是高QPS元凶之一,
  //           缓存折叠重复请求后剩余QPS压力大幅下降(限流99991400治理一环)
  const cacheKey='fl:'+folderToken;
  const cached=_feishuListCache[cacheKey];
  if(cached&&Date.now()-cached.at<30000)return cached.files;
  const all=[];
  let pageToken='';
  for(let page=0;page<50;page++){ // 上限50页(约1万项)防御异常翻页死循环
    let url=`https://open.feishu.cn/open-apis/drive/v1/files?folder_token=${folderToken}&page_size=200`;
    if(pageToken)url+='&page_token='+encodeURIComponent(pageToken);
    const res=await httpFetch(url,{method:'GET',headers:{Authorization:'Bearer '+token}});
    let data;
    try{data=typeof res==='string'?JSON.parse(res):res;}catch(e){return null;}
    if(!data||data.code!==0)return null;
    const d=data.data||{};
    all.push(...(d.files||[]));
    pageToken=d.next_page_token||'';
    if(!d.has_more||!pageToken)break;
  }
  _feishuListCache[cacheKey]={at:Date.now(),files:all};
  return all;
}

/**
 * 获取APP数据文件夹token - 懒加载并缓存
 * 优先读localStorage缓存;无缓存时在项目根目录下按名称查找子文件夹,不存在则创建
 * V5.7: 支持forceRefresh强制刷新——换飞书应用/云端文件夹重建后,旧缓存token会
 *       因新应用无权限而403,导致"数据文件夹不可用"且永远无法自愈;
 *       所有数据操作失败时自动失效缓存重试一次,形成自愈闭环。
 * @param {string} token - 飞书tenant_access_token
 * @param {boolean} [forceRefresh] - 忽略缓存强制重新定位
 * @returns {Promise<string>} 数据文件夹的folder_token
 */
async function getDataFolderToken(token,forceRefresh){
  if(forceRefresh)localStorage.removeItem('tcg_data_folder');
  const cached=localStorage.getItem('tcg_data_folder');
  if(cached)return cached;
  const cfg=getFeishuCfg();
  const folders=(await feishuListFiles(token,cfg.folder)||[]).filter(f=>f.type==='folder'&&f.name===cfg.dataFolder);
  let folderToken=null;
  if(folders.length>0){
    folderToken=folders[0].token;
  }else{
    const createRes=await httpFetch('https://open.feishu.cn/open-apis/drive/v1/files/create_folder',{
      method:'POST',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
      body:JSON.stringify({name:cfg.dataFolder,folder_token:cfg.folder})
    });
    const createData=typeof createRes==='string'?JSON.parse(createRes):createRes;
    if(createData.code!==0)throw new Error('创建数据文件夹失败:'+(createData.msg||''));
    folderToken=(createData.data||{}).token;
  }
  if(folderToken)localStorage.setItem('tcg_data_folder',folderToken);
  return folderToken;
}

/**
 * 获取/创建"APP数据备份"下的分类子文件夹 - V5.7数据分仓
 * 注册申请/审批结果/同步数据/备份文件各自独立子文件夹,云端结构清晰可维护
 * @param {string} token - tenant_access_token
 * @param {string} subName - 子文件夹名称
 * @returns {Promise<string>} 子文件夹token
 */
async function getDataSubFolderToken(token,subName){
  const cacheKey='tcg_sub_'+subName;
  const cached=localStorage.getItem(cacheKey);
  if(cached)return cached;
  const parent=await getDataFolderToken(token);
  const folders=(await feishuListFiles(token,parent)||[]).filter(f=>f.type==='folder'&&f.name===subName);
  let subToken=null;
  if(folders.length>0){
    subToken=folders[0].token;
  }else{
    const createRes=await httpFetch('https://open.feishu.cn/open-apis/drive/v1/files/create_folder',{
      method:'POST',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
      body:JSON.stringify({name:subName,folder_token:parent})
    });
    const createData=typeof createRes==='string'?JSON.parse(createRes):createRes;
    if(createData.code!==0)throw new Error('创建子文件夹失败:'+subName+' '+(createData.msg||''));
    subToken=(createData.data||{}).token;
  }
  if(subToken)localStorage.setItem(cacheKey,subToken);
  return subToken;
}

/**
 * 失效全部数据区文件夹缓存(自愈重试前调用)
 */
function invalidateDataFolderCache(){
  localStorage.removeItem('tcg_data_folder');
  // V10.6.0: vehicle_images(照片分离上传目录)纳入缓存失效清单
  // V10.9.0: vehicle_videos(视频分离上传目录)纳入缓存失效清单
  ['同步数据','注册申请','审批结果','备份文件','vehicle_images','vehicle_videos'].forEach(n=>localStorage.removeItem('tcg_sub_'+n));
}

// ===================== APP VERSION & UPDATE =====================
const APP_VERSION='10.35.38';
/* V10.35.13 版本回滚一致性守卫
 * 问题: 历史版本管理器只能下载旧 APK / 按 tag 部署旧网页, 但旧版网页/Service Worker
 *   缓存仍可能命中新版本资源, 造成"版本号回去了、界面/功能还是新的"或新旧模块混用;
 *   回滚也缺少一个可追溯的本机数据备份点。
 * 做法(不改任何业务数据语义):
 *   1) 启动时比较上次运行版本, 识别升级/回滚;
 *   2) 版本变化(尤其回滚)后注销旧 Service Worker + 清 tcg-poweroff-* 缓存,
 *      避免旧 SW 把新资源塞回旧版本缓存;
 *   3) 版本变化前把车型关键字段做轻量快照(不含 base64 媒体), 存 3 个滚动备份点;
 *   4) 回滚时明确提示并引导用「云端备份」恢复与目标版本匹配的数据。
 */
const VERSION_MARK_KEY='tcg_app_version_mark';
const VERSION_SNAPSHOT_PREFIX='tcg_version_snapshot_';
const VERSION_SNAPSHOT_KEEP=3;
function compareAppVersion(a,b){
  const pa=String(a||'0').split('.').map(n=>parseInt(n,10)||0);
  const pb=String(b||'0').split('.').map(n=>parseInt(n,10)||0);
  const len=Math.max(pa.length,pb.length);
  for(let i=0;i<len;i++){
    const x=pa[i]||0,y=pb[i]||0;
    if(x>y)return 1;
    if(x<y)return -1;
  }
  return 0;
}
function _versionSnapshot(version){
  try{
    if(typeof VEHICLES==='undefined'||!Array.isArray(VEHICLES))return null;
    const rows=VEHICLES.map(v=>{
      const o={};
      Object.keys(v||{}).forEach(k=>{
        const val=v[k];
        // 只留可比较的关键字段, 避免把 base64 大字段塞进 localStorage
        if(typeof val==='string'&&val.length>512)return;
        if(Array.isArray(val)&&val.length>200)return;
        o[k]=val;
      });
      return o;
    });
    const rec={version:String(version),at:Date.now(),count:rows.length,vehicles:rows};
    localStorage.setItem(VERSION_SNAPSHOT_PREFIX+version,JSON.stringify(rec));
    // 只保留最近 3 个版本快照
    const keys=[];
    for(let i=0;i<localStorage.length;i++){
      const k=localStorage.key(i);
      if(k&&k.indexOf(VERSION_SNAPSHOT_PREFIX)===0)keys.push(k);
    }
    keys.map(k=>({k,at:(()=>{try{return JSON.parse(localStorage.getItem(k)).at||0}catch(e){return 0}})()}))
      .sort((x,y)=>y.at-x.at)
      .slice(VERSION_SNAPSHOT_KEEP)
      .forEach(x=>localStorage.removeItem(x.k));
    return rec;
  }catch(e){
    console.warn('[版本] 本机快照失败(不影响运行):',e&&e.message);
    return null;
  }
}
function _clearVersionCaches(){
  try{
    if(typeof caches!=='undefined'&&caches.keys){
      caches.keys().then(keys=>{
        (keys||[]).forEach(k=>{ if(k.indexOf('tcg-poweroff-')===0)caches.delete(k); });
      }).catch(()=>{});
    }
  }catch(e){}
  try{
    if(navigator.serviceWorker&&navigator.serviceWorker.getRegistrations){
      navigator.serviceWorker.getRegistrations().then(rs=>{
        (rs||[]).forEach(r=>{ try{r.unregister()}catch(e){} });
      }).catch(()=>{});
    }
  }catch(e){}
}
function checkVersionTransition(){
  let prev=null;
  try{
    const raw=localStorage.getItem(VERSION_MARK_KEY);
    if(raw)prev=JSON.parse(raw);
  }catch(e){}
  const now={version:APP_VERSION,at:Date.now()};
  try{localStorage.setItem(VERSION_MARK_KEY,JSON.stringify(now));}catch(e){}
  if(!prev||!prev.version||prev.version===APP_VERSION)return null;
  const rollback=compareAppVersion(APP_VERSION,prev.version)<0;
  // 版本切换点先给"离开的版本"留一份数据快照, 便于回滚后核对/恢复
  _versionSnapshot(prev.version);
  try{
    const hist=JSON.parse(localStorage.getItem('tcg_version_transitions')||'[]');
    hist.push({from:prev.version,to:APP_VERSION,rollback,at:now.at});
    localStorage.setItem('tcg_version_transitions',JSON.stringify(hist.slice(-10)));
  }catch(e){}
  return {from:prev.version,to:APP_VERSION,rollback};
}
function _notifyVersionTransition(t){
  if(!t)return;
  setTimeout(()=>{
    if(t.rollback){
      _clearVersionCaches();
      const msg='已回滚到 v'+t.to+'（原 v'+t.from+'）。已清理旧版网页缓存；如界面或功能与 v'+t.to+' 不一致，请到「我的-云端备份」恢复该版本备份后重启。';
      if(typeof showToast==='function')showToast(msg,{type:'error',duration:8000});
      console.warn('[版本] 检测到回滚:',t.from,'→',t.to);
    }else if(compareAppVersion(t.to,t.from)>0){
      _clearVersionCaches();
      if(typeof showToast==='function')showToast('已升级到 v'+t.to);
    }
  },1200);
}
const PENDING_ROLLBACK_KEY='tcg_pending_rollback';
/* V10.35.13: 版本管理器发起回滚时会写 tcg_pending_rollback(见 07-cache.downloadVersionAsset)。
 * 回滚装包后首次启动必须"认领"这条标记: 版本对上 = 回滚完成, 清旧缓存并提示;
 * 版本对不上(用户取消安装/装错包) = 回滚未完成, 清掉标记但不打断使用。 */
function _handlePendingRollback(){
  let raw=null;
  try{raw=localStorage.getItem(PENDING_ROLLBACK_KEY);}catch(e){return null;}
  if(!raw)return null;
  let rec=null;
  try{rec=JSON.parse(raw);}catch(e){rec=null;}
  try{localStorage.removeItem(PENDING_ROLLBACK_KEY);}catch(e){}
  if(!rec||!rec.to)return null;
  if(compareAppVersion(APP_VERSION,rec.to)!==0){
    console.warn('[版本] 回滚未完成: 期望 v'+rec.to+', 实际 v'+APP_VERSION);
    return {ok:false,expected:String(rec.to),actual:APP_VERSION};
  }
  return {ok:true,from:String(rec.from||''),to:String(rec.to),kind:rec.kind||'apk'};
}
function _notifyRollbackDone(p){
  setTimeout(()=>{
    _clearVersionCaches();
    let msg='已按计划回滚到 v'+p.to+'，旧版网页缓存已清理。';
    msg+='如界面或功能与 v'+p.to+' 不一致，请到「我的-云端备份」恢复'+(p.from?(' v'+p.from+' '):'该版本')+'的备份后重启。';
    if(typeof showToast==='function')showToast(msg,{type:'error',duration:9000});
    console.warn('[版本] 回滚完成:',p.from,'→',p.to);
  },1200);
}
let _versionTransition=null;
let _versionGuardReady=false;
function initVersionGuard(){
  if(_versionGuardReady)return _versionTransition;
  _versionGuardReady=true;
  /* 必须等所有 defer 模块(尤其 01-state 的 VEHICLES)执行完再比对,
   * 否则快照拿到的是空数组, 回滚后就少了一个数据备份点。 */
  let pending=null;
  try{pending=_handlePendingRollback();}catch(e){console.warn('[版本] 回滚标记处理失败:',e&&e.message);}
  try{_versionTransition=checkVersionTransition();}catch(e){console.warn('[版本] 版本守卫初始化失败:',e&&e.message);}
  if(window.TCGVersionGuard)window.TCGVersionGuard.transition=_versionTransition;
  /* 计划内回滚优先用"回滚完成"文案, 避免同一件事弹两条提示 */
  if(pending&&pending.ok)_notifyRollbackDone(pending);
  else _notifyVersionTransition(_versionTransition);
  return _versionTransition;
}
window.TCGVersionGuard={
  version:APP_VERSION,
  transition:null,
  compare:compareAppVersion,
  snapshot:_versionSnapshot,
  clearCaches:_clearVersionCaches,
  pendingRollback:_handlePendingRollback,
  init:initVersionGuard
};
if(typeof window!=='undefined'&&window.addEventListener){
  if(document.readyState==='complete')setTimeout(initVersionGuard,0);
  else window.addEventListener('load',initVersionGuard,{once:true});
}
// V10.16.4 安全加固: 空闲超时(30分钟无操作自动登出)
const IDLE_TIMEOUT=30*60*1000;
let _lastActivity=Date.now();
let _idleCheckTimer=null;
function _onUserActivity(){_lastActivity=Date.now();}
function _startIdleWatch(){
  if(_idleCheckTimer)clearInterval(_idleCheckTimer);
  _lastActivity=Date.now();
  _idleCheckTimer=setInterval(()=>{
    if(typeof state!=='undefined'&&state&&state.currentUser){
      if(Date.now()-_lastActivity>IDLE_TIMEOUT){
        clearInterval(_idleCheckTimer);
        _idleCheckTimer=null;
        if(typeof doLogout==='function'){
          showToast('长时间未操作,已自动登出');
          doLogout();
        }
      }
    }
  },60*1000); // 每分钟检查
}
if(typeof window!=='undefined'){
  ['touchstart','click','keydown','scroll'].forEach(ev=>{
    window.addEventListener(ev,_onUserActivity,{passive:true});
  });
}
const GITHUB_REPO=(window.TCG_CONFIG&&window.TCG_CONFIG.GITHUB_REPO)||'361087210/taicanggang-poweroff-guide';
const GITHUB_BRANCH=(window.TCG_CONFIG&&window.TCG_CONFIG.GITHUB_BRANCH)||'main';
const UPDATE_SOURCES=[
  `https://cdn.jsdelivr.net/gh/${GITHUB_REPO}@${GITHUB_BRANCH}/version.json`,
  `https://raw.githubusercontent.com/${GITHUB_REPO}/${GITHUB_BRANCH}/version.json`
];
const UPDATE_API_SOURCE=`https://api.github.com/repos/${GITHUB_REPO}/contents/version.json?ref=${GITHUB_BRANCH}`;

/* ===================== 教学视频直链映射 (V5.3.5新增) =====================
 * 为什么存在: 23个真实断电教学视频已重组上传至GitHub Release(media-videos标签),
 * Release资产URL免鉴权可公网访问且支持HTTP Range —— video.src可直接流式播放,
 * 支持进度条拖动秒开, 体验远优于飞书云端"全量下载后才可播"的方案。
 * asset名为内容MD5前缀(规避GitHub资产名中文归一化冲突), 由同步工具生成。
 * 未在此映射中的视频(如组长后上传的新视频)自动走飞书云端回退链。
 */
const MEDIA_RELEASE_BASE=`https://github.com/${GITHUB_REPO}/releases/download/media-videos`;
const MEDIA_DIRECT_ASSETS={
  '上汽名爵_ZS_HS_EHS_PHEV_.mp4':'tcgv_104bb1ef84.mp4',
  '上汽名爵_赛博斯特.mp4':'tcgv_0267256ec1.mp4',
  '上汽大通_大通货车.mp4':'tcgv_3d0e993e4d.mp4',
  '东风VIGO_VIGO_纳米06海外版__纳米06国内版.mp4':'tcgv_f543b57fde.mp4',
  '东风小康_MPVC37.mp4':'tcgv_4b14a1d1ef.mp4',
  '东风锐棋_RICH__RICH6.mp4':'tcgv_2390f2570f.mp4',
  '东风风度_帕拉丁_PALADIN_.mp4':'tcgv_dc3fd70d32.mp4',
  '东风风神_风神HUGEMHD500T_MAGEMHD500T.mp4':'tcgv_54a5a92db2.mp4',
  '东风风行_T5EVO.mp4':'tcgv_ba44523dad.mp4',
  '吉利极氪_极氪001_X_7X.mp4':'tcgv_4cda31cd18.mp4',
  '吉利沃尔沃_S60.mp4':'tcgv_454b6bb506.mp4',
  '吉利银河_EX5_银河E5_.mp4':'tcgv_6e6b51930c.mp4',
  '吉利领克_领克02.mp4':'tcgv_88925e8630.mp4',
  '奇瑞东南SOUEAST_S07.mp4':'tcgv_78fe67067e.mp4',
  '奇瑞东南SOUEAST_S08DM.mp4':'tcgv_b3d7b8ed9a.mp4',
  '奇瑞捷途JETOUR(G700-GAIA)_v1_fce9c2a6.mp4':'tcgv_e3af4b5357.mp4',
  '奇瑞捷途JETOUR_DASHENG.mp4':'tcgv_44e962a169.mp4',
  '奇瑞捷途JETOUR_T1_I_DM.mp4':'tcgv_1d7b63d0d5.mp4',
  '奇瑞捷途JETOUR_T2_I_DM.mp4':'tcgv_8a31a3eac5.mp4',
  '奇瑞捷途JETOUR_T2_XWD.mp4':'tcgv_abb8e25867.mp4',
  '奇瑞捷途JETOUR_X50.mp4':'tcgv_77f5a28d53.mp4',
  '奇瑞捷途JETOUR_X70.mp4':'tcgv_e84bf378ac.mp4',
  '奇瑞欧萌达_欧萌达5.mp4':'tcgv_6f0841a530.mp4',
  '奇瑞瑞虎_瑞虎7PRO.mp4':'tcgv_212333ea73.mp4',
  '奇瑞瑞虎_瑞虎8_CSH.mp4':'tcgv_ec0bb6fa76.mp4',
  '奇瑞艾瑞泽_艾瑞泽5PRO.mp4':'tcgv_8a190f229f.mp4',
  '柳工2.5T叉车.mp4':'tcgv_1fac2c61fb.mp4',
  '比亚迪元_元UP.mp4':'tcgv_22119c21b2.mp4',
  '比亚迪唐_ATTO8.mp4':'tcgv_1a4e8e380c.mp4',
  '比亚迪宋_宋PLUS_DM_I.mp4':'tcgv_c8f5274b15.mp4',
  '比亚迪海豚_低配.mp4':'tcgv_31d9a7e1f6.mp4',
  '比亚迪海豹_海豹DM_I.mp4':'tcgv_3cbf27c326.mp4',
  '比亚迪海鸥_高配_天窗_.mp4':'tcgv_899fce1c47.mp4',
  '比亚迪腾势_方程豹B5.mp4':'tcgv_e01aad92b9.mp4',
  '江淮E_JS1_4_E_JS1_4.mp4':'tcgv_3af4ec1480.mp4',
  '通用断电视频.mp4':'tcgv_b5fc668c92.mp4',
  '长城哈佛_H6.mp4':'tcgv_eb64e09d2f.mp4',
  '长城好猫_好猫.mp4':'tcgv_83b045688d.mp4',
  '长安UNI__UNI_T.mp4':'tcgv_cea9e0e51f.mp4',
  '长安启源(EADO_PLUS)_v2_4ffd5489.mp4':'tcgv_ad959cdfbe.mp4',
  '长安启源_CS55PLUS_2026款_.mp4':'tcgv_592deb3e23.mp4',
  '长安启源_EADO_PLUS.mp4':'tcgv_24411bae03.mp4',
  '长安悦翔_CS15_CS35MAX_CS75_CS55PLUS_2025款_.mp4':'tcgv_572084283f.mp4',
  '长安深蓝(G318)_v2.mp4':'tcgv_ac4b41ffc4.mp4',
  '长安深蓝_G318.mp4':'tcgv_a93a5f2ac6.mp4',
  '长安深蓝_S7_S5.mp4':'tcgv_4b3e39ed2b.mp4',
  '长安皮卡_HUNTER_猎手_燃油版_混动版.mp4':'tcgv_ec0bb6fa76_2.mp4',
  '长安糯米_糯米.mp4':'tcgv_5f94195e59.mp4',
  '长安长安之星_小货车.mp4':'tcgv_3a9d541a72.mp4',
  '测试同步T1B-1220_v1_75dc043f.mp4':'tcgv_b64fa3bde4.mp4',
  '测试同步A-1218_v2_e80d0c33.mp4':'tcgv_1e29f0b4a9.mp4',
  '测试同步A-1218_v1_b20cf165.mp4':'tcgv_1e29f0b4a9_2.mp4',
  '零跑零跑_零跑B10.mp4':'tcgv_e3e2840a51.mp4',
};

/* ================= V10.27.3: 播放源注册表 =================
 * 为什么存在: 视频播放源从"只有 GitHub Release 一个"变成"对象存储 CDN 主 +
 *   Release 备"之后, 若仍把 URL 拼装写死在 mediaDirectUrl 里, 换源就必须改
 *   播放链路代码。而实测(见 docs/VIDEO_SOURCE_EVAL.md)不同源的尾部体验差
 *   两个数量级(4MB 片段 1.9s / 29.6s / 108.0s), 换源应该是配置, 不是改代码。
 * 配置方式: TCG_CONFIG.MEDIA_CDN_BASE = "https://cdn.example.com/media"
 *   仅接受 https 绝对地址(前端不接受 http: 混合内容, 也不接受相对路径)。
 * 未配置时: 注册表里只有 github 一个源, 行为与旧版逐字节等价。
 * V10.28.1: 新增 COS 国内源(MEDIA_COS_BASE), 位于 CDN 之后、GitHub 之前。
 */

/** 是否 http(s) 绝对 URL(绝对 URL 只直通, 绝不再拼基址) */
function mediaIsAbsoluteUrl(v){ return /^https?:\/\//i.test(String(v||'')); }

/**
 * 相对路径按 / 分段编码, 且**幂等**: 已含 %XX 的段先解码再编码。
 * 为什么不能直接 encodeURIComponent: 历史 photoPaths 可能已编码过,
 *   再编一次会变成 %2520 这类双重编码 → COS/GitHub 404。
 */
function mediaEncodeRelPath(relPath){
  return String(relPath||'').split('/').map(function(seg){
    if(!seg)return seg;
    if(/%[0-9A-Fa-f]{2}/.test(seg)){
      try{ return encodeURIComponent(decodeURIComponent(seg)); }catch(e){ return seg; }
    }
    return encodeURIComponent(seg);
  }).join('/');
}

/**
 * 媒体 URL 拼接(视频/照片共用): 绝对 URL 直通; 相对路径只编码一次。
 * @param {string} base - https 基址(末尾斜杠可有可无)
 * @param {string} rel  - 相对路径或绝对 URL
 * @returns {string} 结果; 基址非法或 rel 为空返回 ''
 */
function mediaJoinUrl(base,rel){
  const b=String(base||'').trim().replace(/\/+$/,'');
  const p=String(rel||'').trim();
  if(!p)return '';
  if(mediaIsAbsoluteUrl(p))return p;
  if(!/^https:\/\//i.test(b))return '';
  return b+'/'+mediaEncodeRelPath(p).replace(/^\/+/,'');
}

/** COS 照片直链(relPath 形如 vehicle_images/<车型目录>/<文件名>) */
function mediaCosPhotoUrl(relPath){
  let cos='';
  try{ cos=(window.TCG_CONFIG&&window.TCG_CONFIG.MEDIA_COS_BASE)||''; }catch(e){ cos=''; }
  return mediaJoinUrl(cos,relPath);
}

/**
 * V10.28.2 车型媒体视图(单一真源读取口)。
 * 资源库上传/删除只写媒体登记表, 车型 photoPaths/videoPaths 是发版基线;
 * 渲染一律走这里合并「基线 + 登记表」, 避免两套路径各说各话。
 * MediaLibrary 加载失败(单测/极简页)时退化为只读基线, 不影响基本浏览。
 * @param {object} v 车型
 * @param {'photo'|'video'} kind
 * @returns {string[]}
 */
function mediaViewPaths(v,kind){
  try{
    const M=window.MediaLibrary;
    if(M&&typeof M.mediaPathsFor==='function')return M.mediaPathsFor(v,kind);
  }catch(e){/* 退化为基线 */}
  const k=kind==='video'?'videoPaths':'photoPaths';
  return (v&&Array.isArray(v[k]))?v[k].slice():[];
}

/** 照片视图 + 对齐的板块/标签(视频只有 paths) */
function mediaViewMeta(v,kind){
  try{
    const M=window.MediaLibrary;
    if(M&&typeof M.mediaMetaFor==='function')return M.mediaMetaFor(v,kind);
  }catch(e){/* 退化为基线 */}
  const paths=mediaViewPaths(v,kind);
  const secs=(kind!=='video'&&v&&Array.isArray(v.photoSections))?v.photoSections:[];
  const labs=(kind!=='video'&&v&&Array.isArray(v.photoLabels))?v.photoLabels:[];
  return {paths:paths,sections:paths.map(function(_,i){return secs[i]||'exterior';}),labels:paths.map(function(_,i){return labs[i]||'';})};
}

const MEDIA_PLAYBACK_SOURCES=(function(){
  const list=[];
  let cdn='';
  try{ cdn=(window.TCG_CONFIG&&window.TCG_CONFIG.MEDIA_CDN_BASE)||''; }catch(e){ cdn=''; }
  cdn=String(cdn||'').trim().replace(/\/+$/,'');
  if(/^https:\/\//i.test(cdn)){
    list.push({id:'cdn',label:'对象存储',build:function(asset){return mediaJoinUrl(cdn,asset);}});
  }
  /* V10.28.1: COS 国内源。路径前缀固定为 media-library/baseline/ —— 与上传脚本
   * 及 docs/dev/20 的目录契约一致; 资产名与 Release 完全相同(同名同字节)。 */
  let cos='';
  try{ cos=(window.TCG_CONFIG&&window.TCG_CONFIG.MEDIA_COS_BASE)||''; }catch(e){ cos=''; }
  cos=String(cos||'').trim().replace(/\/+$/,'');
  if(/^https:\/\//i.test(cos)){
    list.push({id:'cos',label:'COS 国内源',build:function(asset){return mediaJoinUrl(cos+'/media-library/baseline',asset);}});
  }
  list.push({id:'github',label:'GitHub Release',build:function(asset){return mediaJoinUrl(MEDIA_RELEASE_BASE,asset);}});
  return list;
})();

/**
 * V10.27.3: 播放源健康记忆(30 分钟 TTL)
 * 为什么需要: 主源整段失败(证书过期/CDN 节点故障)时, 若每个用户每次播放都
 *   先撞一遍主源再回退, 就等于把"回退 ≤2s"变成"每个用户 2s 的税"。
 * 记住"刚才这个源坏过", 30 分钟内直接把它排到最后; 一旦它成功一次立刻恢复
 *   主源地位(故障恢复不需要等 TTL, 只要有一次播放命中成功)。
 * 存储: localStorage 单键, 容量 1 条 JSON(几十字节), 读写失败都不抛。
 */
const MEDIA_SOURCE_HEALTH=(function(){
  const KEY='tcg_media_src_fail_v1';
  const TTL=30*60*1000;
  let map={};
  try{ map=JSON.parse(localStorage.getItem(KEY)||'{}')||{}; }catch(e){ map={}; }
  function persist(){ try{ localStorage.setItem(KEY,JSON.stringify(map)); }catch(e){/* 隐私模式/配额满: 只降级为不记忆 */} }
  return {
    /** 该源此刻是否可用(没坏过, 或坏的记录已过 TTL) */
    isHealthy:function(id){ return !(map[id]&&(Date.now()-map[id])<TTL); },
    /** 本源"整段失败"后调用 */
    markFailed:function(id){ if(!id)return; map[id]=Date.now(); persist(); },
    /** 本源成功播放后调用(立刻恢复主源优先) */
    markOk:function(id){ if(!id||!map[id])return; delete map[id]; persist(); },
    /** 测试与"我的→清除诊断"用 */
    reset:function(){ map={}; try{ localStorage.removeItem(KEY); }catch(e){} }
  };
})();

/**
 * V10.27.3: 查询视频的候选播放源(按优先级排序, 已剔除冷源)
 * @param {string} fileName - 视频文件名(如"通用断电视频.mp4")
 * @returns {Array<{sourceId:string,label:string,url:string}>} 候选链; 未映射返回[]
 */
function mediaDirectUrls(fileName){
  let asset=MEDIA_DIRECT_ASSETS[fileName];
  /* V10.35.36【真机详情页黑屏根治】裸资源库资产名(tcgv_*.mp4)本身就是线上真实资产名
   * (与 Release 资产/COS 对象同名同字节), 不需要映射表就能构造精确直链。
   * 旧状: 车型 videoPaths 被回写成 media-library/baseline/tcgv_xxx.mp4 后, 文件名取到
   *   tcgv_xxx.mp4, 映射表里没有这个键 → 候选链为空 → 播放器把相对路径直接塞进
   *   <video>, 在 App 内被解析成 file:///android_asset/www/media-library/... (包内不存在)
   *   → MEDIA_ELEMENT_ERROR Format error, 且无候选可回退 → 长安深蓝、比亚迪海狮
   *   两台车真机上永远黑屏。 */
  if(!asset&&/^tcgv_[0-9a-z]+(_\d+)?\.mp4$/i.test(String(fileName||'')))asset=fileName;
  if(!asset)return [];
  const all=MEDIA_PLAYBACK_SOURCES.map(function(s){
    return {sourceId:s.id,label:s.label,url:s.build(asset)};
  });
  /* 健康的保持注册顺序(主源在前), 坏过的整体挪到末尾但不删——
   * 保留它们的意义: 全部源都被标记坏过时, 仍然要按顺序试一遍而不是直接空态。 */
  const healthy=all.filter(function(c){return MEDIA_SOURCE_HEALTH.isHealthy(c.sourceId);});
  const sick=all.filter(function(c){return !MEDIA_SOURCE_HEALTH.isHealthy(c.sourceId);});
  return healthy.concat(sick);
}

/**
 * 查询视频的首选直链(V5.3.5)
 * @param {string} fileName - 视频文件名(如"通用断电视频.mp4")
 * @returns {string|null} 直链URL, 未映射返回null走后续回退链
 */
function mediaDirectUrl(fileName){
  const cands=mediaDirectUrls(fileName);
  return cands.length?cands[0].url:null;
}

/**
 * V10.19.0: 视频文件名归一化键("改名后仍可命中官方Release资产"的基础)
 * ------------------------------------------------------------------
 * 根因(反馈问题3·"部分迭代后无法播放"/"网页端完全不可播"):
 *   组长上传视频后 pickVideoFile / syncUploadVehicleVideos 会把 videoPaths
 *   回写成 "<车型display>_v<序号>.mp4"(如 "比亚迪海豚(低配)_v1.mp4"),
 *   而官方资产表 MEDIA_DIRECT_ASSETS 的键是下划线扁平化形态
 *   ("比亚迪海豚_低配.mp4")——括号/连字符/空格/序号后缀导致 100% 失配,
 *   于是 Release 直链(唯一免鉴权、支持HTTP Range、无CORS的公网源)被整体
 *   跳过:App 端只能退到飞书云端,网页端(无appSecret且被CORS拦截)直接
 *   走到"视频加载失败"空态。
 * 归一化规则: 去扩展名 → 去 _v<N> 序号后缀 → 各类括号/空白/连字符/点号
 *   统一为下划线 → 归并重复下划线 → 去首尾下划线 → 转小写(消除大小写差异)。
 * @param {string} name - 原始文件名或资产键
 * @returns {string} 归一化键(小写)
 */
function _normMediaKey(name){
  return String(name||'')
    .replace(/\.(mp4|mov|webm|m4v|avi|mkv)$/i,'')
    .replace(/[_\-]?v\d+([_\-]\d+)*$/i,'')
    .replace(/[（(【［｛{]/g,'_')
    .replace(/[）)】］｝}]/g,'_')
    .replace(/[\s\-\/\\·.,、]+/g,'_')
    .replace(/_{2,}/g,'_')
    .replace(/^_+|_+$/g,'')
    .toLowerCase();
}

/** V10.19.0: 归一化键歧义集合(≥2 份源资产, 或为其它键前缀), 别名解析整体拒绝: 宁可漏不可错 */
const MEDIA_ALIAS_REJECTED=(function(){
  const rej=Object.create(null);
  const seen=Object.create(null);
  const keys=[];
  Object.keys(MEDIA_DIRECT_ASSETS).forEach(function(k){
    const nk=_normMediaKey(k);
    if(!nk)return;
    keys.push(nk);
    if(seen[nk])rej[nk]=true;               // 同归一化键第二份资产 → 歧义
    seen[nk]=true;
  });
  Object.keys(seen).forEach(function(q){
    if(rej[q])return;
    // 与全量前缀扫描同规则: 精确或前缀命中数 ≠ 1 → 歧义, 拒绝
    if(keys.filter(function(k){return k===q||k.indexOf(q+'_')===0;}).length!==1)rej[q]=true;
  });
  return rej;
})();

/** V10.19.0: 归一化键 → 资产名 索引(歧义键已剔除, 精确命中绝不含糊) */
const MEDIA_ALIAS_INDEX=(function(){
  const idx=Object.create(null);
  Object.keys(MEDIA_DIRECT_ASSETS).forEach(function(k){
    const nk=_normMediaKey(k);
    if(nk&&!MEDIA_ALIAS_REJECTED[nk]&&!idx[nk])idx[nk]=MEDIA_DIRECT_ASSETS[k];
  });
  return idx;
})();

/** V10.19.0: 归一化键有序表, 供"唯一前缀匹配"扫描(见 _mediaAliasByPrefix) */
const MEDIA_ALIAS_KEYS=Object.keys(MEDIA_ALIAS_INDEX).sort();

/**
 * V10.19.0: 唯一前缀匹配——仅当查询键"唯一"命中一个官方资产时才采纳。
 * ------------------------------------------------------------------
 * 适用场景: 部分车型的 display 比资产键少了后缀(如 display「长安糯米」
 *   对应资产键「长安糯米_糯米.mp4」), 改名后归一化精确匹配落空, 但按
 *   "资产键以 查询键 + 下划线 开头"可以唯一确定。
 * 安全性(已全量实测, 见 tests/test_video_playback_v1019.js S5i–S5l):
 *   对全部 64 个改名查询做严格前缀扫描 —— 唯一命中 45 例 / 无命中 19 例 /
 *   **歧义 0 例**; 且 45 例命中与"改名前的精确引用" 100% 一致, 无张冠李戴。
 * 安全边界: 命中数 != 1 立即拒绝(0 个=无从判断, ≥2 个=存在歧义),
 *   宁可漏(退回诚实空态)也绝不猜错——断电教学视频看错车型有现场安全隐患。
 * @param {string} normQuery - 已归一化的查询键
 * @returns {string|null} 资产名;不唯一或不存在时返回null
 */
function _mediaAliasByPrefix(normQuery){
  if(!normQuery)return null;
  const hits=[];
  for(let i=0;i<MEDIA_ALIAS_KEYS.length;i++){
    const k=MEDIA_ALIAS_KEYS[i];
    if(k===normQuery||k.indexOf(normQuery+'_')===0)hits.push(k);
  }
  if(hits.length!==1)return null; // 0=无命中, ≥2=歧义, 一律拒绝
  return MEDIA_ALIAS_INDEX[hits[0]];
}

/**
 * V10.19.0: 别名容错解析——文件名被改写后仍回退到该车型的官方Release资产。
 * 仅在"精确命中失败"且"飞书云端源不可用"时作为兜底源使用(源④.5),
 * 以免组长新上传的视频被旧官方片覆盖(精确命中仍优先于云端新片)。
 * @param {string} fileName - 视频文件名
 * @returns {string|null} 直链URL;已精确命中或无对应官方资产时返回null
 */
function mediaDirectUrlAlias(fileName,canonicalName){
  const cands=mediaDirectUrlsAlias(fileName,canonicalName);
  return cands.length?cands[0].url:null;
}

/**
 * V10.27.3: 别名解析的候选源链(与 mediaDirectUrls 同构)
 * 为什么要候选而不是单串: 别名这条路径同样是"官方片直链", 主源(CDN)坏掉时
 * 它也必须能回退, 否则"改名后的视频"会比"没改名的视频"少一层保障。
 * @param {string} fileName - 视频文件名
 * @param {string} [canonicalName] - 上传时留档的官方原名
 * @returns {Array<{sourceId:string,label:string,url:string}>}
 */
function mediaDirectUrlsAlias(fileName,canonicalName){
  if(!fileName&&!canonicalName)return [];
  if(MEDIA_DIRECT_ASSETS[fileName])return []; // 已能精确命中,无需别名
  let asset=null;
  // 优先用上传时留档的官方原名(精确、零误配);无留档才退回归一化猜测
  if(canonicalName&&MEDIA_DIRECT_ASSETS[canonicalName]){
    asset=MEDIA_DIRECT_ASSETS[canonicalName];
  }else if(canonicalName&&/^tcgv_[0-9a-z]+(_\d+)?\.mp4$/i.test(String(canonicalName))){
    /* V10.35.36: 留档原名也可能已经是云端哈希名(上游同步切名后 videoBaseNames 会记哈希名),
     * 它本身就是资产名 —— 直接走精确直链, 不让它掉进归一化猜测里张冠李戴。 */
    asset=String(canonicalName);
  }else{
    // 归一化精确命中 → 退化为唯一前缀命中(安全边界见 _mediaAliasByPrefix)
    const nk=_normMediaKey(fileName);
    if(!nk)return [];
    if(MEDIA_ALIAS_REJECTED[nk])return []; // 归一化键碰撞: 任一份都不猜, 宁可漏不可错
    asset=MEDIA_ALIAS_INDEX[nk]||_mediaAliasByPrefix(nk);
  }
  if(!asset)return [];
  // 复用 mediaDirectUrls 的排序逻辑(按资产名而不是文件名)
  const byAsset=Object.keys(MEDIA_DIRECT_ASSETS).filter(function(k){return MEDIA_DIRECT_ASSETS[k]===asset;});
  if(byAsset.length)return mediaDirectUrls(byAsset[0]);
  const all=MEDIA_PLAYBACK_SOURCES.map(function(s){return {sourceId:s.id,label:s.label,url:s.build(asset)};});
  return all;
}

/**
 * V10.19.0: 生成视频封面(SVG data URI)——播放器 poster 与详情页卡片的唯一真源。
 * 背景(反馈问题3·"视频无封面"): 未播放前播放器/卡片黑屏,用户误以为视频损坏。
 * 此前播放器(06-media.js)与卡片(03-vehicles.js)各写一份内联SVG,文案与样式
 * 易漂移;现收敛为单一函数,两处共用,并且任何情况下都返回可见封面(车型名+
 * 播放标识),绝不返回空/黑屏。
 * @param {string} display - 车型展示名(如 "比亚迪海豚(低配)")
 * @param {string} [label] - 封面副标题(如 "断电教学视频")
 * @returns {string} 可直接赋给 img.src / video.poster 的 data URI
 */
function videoCoverDataUri(display,label){
  const name=String(display||'').replace(/[<>&'"]/g,'');
  const sub=String(label||'').replace(/[<>&'"]/g,'')+' · 点按播放';
  const svg='<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">'
    +'<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">'
    +'<stop offset="0" stop-color="#1e293b"/><stop offset="1" stop-color="#0f172a"/></linearGradient></defs>'
    +'<rect width="640" height="360" fill="url(#g)"/>'
    +'<circle cx="320" cy="160" r="46" fill="rgba(255,255,255,0.12)"/>'
    +'<polygon points="310,142 310,178 342,160" fill="#ffffff"/>'
    +'<text x="320" y="248" text-anchor="middle" fill="#94a3b8" font-size="18" font-family="sans-serif">'+name+'</text>'
    +'<text x="320" y="276" text-anchor="middle" fill="#64748b" font-size="13" font-family="sans-serif">'+sub+'</text>'
    +'</svg>';
  return 'data:image/svg+xml;utf8,'+encodeURIComponent(svg);
}

// HTML escape helper to prevent XSS
function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}

// ===================== XSS 绊线 (V10.13 A3-4) =====================
/* V10.16.3 安全加固: 绊线在生产环境(Cordova)也启用, 仅console.warn不阻断功能,
 * 作为XSS纵深防御的运行时检测层。拦截明确风险的写入片段:
 *   - <script 标签注入
 *   - javascript: 伪协议
 * 注: onclick=/onerror= 为本应用内联事件的合法形态, 不纳入绊线。
 * 严格模式(window.__XSS_GUARD_STRICT__=true, 供测试与安全审计用)直接抛错阻断写入。 */
if(typeof window!=='undefined'&&!window.__innerHTMLGuardInstalled__){
  window.__innerHTMLGuardInstalled__=true;
  try{
    const _desc=Object.getOwnPropertyDescriptor(Element.prototype,'innerHTML');
    if(_desc&&_desc.set){
      const _risky=/<script[\s>]|javascript:/i;
      Object.defineProperty(Element.prototype,'innerHTML',{
        get:_desc.get,
        set:function(v){
          if(typeof v==='string'&&_risky.test(v)){
            const msg='[XSS绊线] innerHTML 写入含风险片段(确认是否漏esc()): '+String(v).slice(0,120);
            if(window.__XSS_GUARD_STRICT__){console.error(msg);throw new Error('innerHTML risky write blocked (strict mode)');}
            console.warn(msg);
          }
          _desc.set.call(this,v);
        },
        configurable:true,enumerable:_desc.enumerable
      });
    }
  }catch(e){/* 环境不支持描述符(极老WebView)则静默跳过,不影响功能 */}
}

// Add pinyin to each vehicle
VEHICLES.forEach(v=>{v.pinyin=getPinyin(v.display);});

// ===================== STATE =====================
