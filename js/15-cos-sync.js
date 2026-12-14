/* ===========================================================
 * 模块: 15-cos-sync.js — 数据同步中心「COS 上传」入口 (V10.29.1 合入, 默认关闭)
 * -----------------------------------------------------------
 * 依赖顺序: 在 14-cos-transport.js 之后引入 (需要 window.TCG_COS)。
 * 非 ESM: 挂 window.CosSync 全局, 与项目现有约定一致。
 *
 * 设计红线:
 *   - 只做"选文件 → 算哈希 → TCG_COS.upload → 登记 registry", 不改飞书上传链
 *   - key 一律走 TCG_COS.buildKey (单一真源, 防张冠李戴)
 *   - 元数据只写 registry (LWW+墓碑), 绝不回写车型 payload
 *   - linkKey 由 02-auth 登录后注入 TCG_COS.setLinkKey(lk), 本模块不碰密钥
 * =========================================================== */
(function(){
  'use strict';

  function _toast(msg){ if(typeof showToast==='function') showToast(msg); else console.log('[CosSync]',msg); }
  function _canEdit(){ return (typeof isLeader==='function') ? isLeader() : false; }
  function _cfg(){ return window.TCG_CONFIG || {}; }

  function _enabled(){
    // kill-switch: 默认关; 云端 media_registry 或本地配置打开才启用写入
    return _cfg().COS_PRIMARY_ENABLED === true;
  }

  function _hashIndex(){
    try{ return JSON.parse(localStorage.getItem('tcg_media_hash_index')||'{}'); }catch(e){ return {}; }
  }
  function _hashSave(h){ try{ localStorage.setItem('tcg_media_hash_index', JSON.stringify(h)); }catch(e){} }

  function _fileContentHash(file){
    if(window.TCG_COS && typeof window.TCG_COS.sha256Hex==='function') return window.TCG_COS.sha256Hex(file);
    return file.arrayBuffer().then(function(buf){
      return crypto.subtle.digest('SHA-256', buf).then(function(d){
        return Array.prototype.map.call(new Uint8Array(d), function(b){ return ('0'+b.toString(16)).slice(-2); }).join('');
      });
    });
  }

  /** 打开 COS 上传弹窗（从数据同步中心入口调用） */
  function open(){
    if(!window.TCG_COS){ _toast('COS 门面未加载（需引入 14-cos-transport.js）'); return; }
    if(!_canEdit()){ _toast('仅组长可上传资源'); return; }
    if(!_enabled()){ _toast('COS 写入未启用（COS_PRIMARY_ENABLED=false，验证通过后再开）'); return; }
    /* V10.29.5: 端点真源统一走 getStsConfig()(含本机 override 回落内置配置)。
     * 旧版只看内置 COS_STS_ENDPOINT, 组长在本机配好 STS 后仍被误拦。 */
    var stsCfg=(typeof window.TCG_COS.getStsConfig==='function')?window.TCG_COS.getStsConfig():{url:_cfg().COS_STS_ENDPOINT};
    if(!stsCfg.url || /your-apigw/.test(stsCfg.url)){
      _toast('尚未配置 COS_STS_ENDPOINT，请先部署 STS 服务'); return;
    }
    var el = document.getElementById('cos-sync-modal');
    if(!el){
      el = document.createElement('div');
      el.id='cos-sync-modal';
      el.className='modal-overlay';
      el.addEventListener('click', function(e){ if(e.target===el) el.classList.remove('show'); });
      document.body.appendChild(el);
    }
    el.innerHTML =
      '<div class="modal-sheet" style="max-height:82vh">'+
        '<div class="flex items-center justify-between px-4 py-3 border-b border-gray-100">'+
          '<div><div class="text-sm font-medium">上传到 COS 主源</div>'+
          '<div class="text-[11px] text-gray-400 mt-0.5">公有读直链可访问 · 仅组长 · 写走临时密钥</div></div>'+
          '<button onclick="document.getElementById(\'cos-sync-modal\').classList.remove(\'show\')" class="text-gray-400 text-xl leading-none">×</button>'+
        '</div>'+
        '<div class="p-4 space-y-3">'+
          '<div><label class="text-xs text-gray-500 ml-1 mb-1 block">目标车型（留空则按文件名推断到 _未归类）</label>'+
          '<select id="cos-sync-vehicle" class="w-full px-3 py-2.5 bg-gray-50 rounded-xl text-sm">'+
            (_vehicles().map(function(v){ return '<option value="'+v.id+'">'+esc(v.display||('车型'+v.id))+'</option>'; }).join(''))+
          '</select></div>'+
          '<div><label class="text-xs text-gray-500 ml-1 mb-1 block">选择图片/视频（可多选）</label>'+
          '<input type="file" id="cos-sync-files" accept="image/*,video/*" multiple class="w-full text-xs">'+
          '</div>'+
          '<div id="cos-sync-progress" class="text-[11px] text-gray-500 space-y-1"></div>'+
          '<button onclick="CosSync.uploadFromUI()" class="w-full py-2.5 bg-blue-600 text-white rounded-xl text-sm font-medium">开始上传</button>'+
          '<div class="text-[10px] text-gray-400 leading-relaxed">说明：上传成功仅登记媒体表（registry），不改动车型照片/视频路径；删除仍走原有墓碑+队列，客户端不直接删 COS。</div>'+
        '</div>'+
      '</div>';
    el.classList.add('show');
  }

  function _vehicles(){
    try{ return (typeof State!=='undefined'&&State.getVehicles)?State.getVehicles():(window.VEHICLES||[]); }catch(e){ return window.VEHICLES||[]; }
  }
  function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];}); }
  function _folderNameFor(v){
    if(window.TCG_MEDIA_PATHS && typeof window.TCG_MEDIA_PATHS.folderNameForVehicle==='function'){
      return window.TCG_MEDIA_PATHS.folderNameForVehicle(v);
    }
    return String((v&&v.display)||'_未归类').replace(/[\\/:*?"<>|]/g,'_');
  }

  function uploadFromUI(){
    var sel=document.getElementById('cos-sync-vehicle');
    var input=document.getElementById('cos-sync-files');
    var v=_vehicles().find(function(x){return String(x.id)===(sel&&sel.value);}) || null;
    var files=input&&input.files?Array.prototype.slice.call(input.files):[];
    if(!files.length){ _toast('请先选择文件'); return; }
    var hi=_hashIndex();
    var box=document.getElementById('cos-sync-progress');
    var pending=files.length;
    files.forEach(function(file, i){
      var row=document.createElement('div');
      row.textContent='· '+file.name+' 准备中…';
      box.appendChild(row);
      var isVideo=/^video\//.test(file.type||'')||/\.(mp4|mov|m4v|webm)$/i.test(file.name||'');
      _fileContentHash(file).then(function(hash){
        if(hi[hash]){ row.textContent='✓ '+file.name+' 已存在，跳过'; if(--pending===0)_toast('全部处理完成'); return; }
        var keyOpts = isVideo
          ? { category:'video', assetName:(/^tcgv_/.test(file.name)?file.name:('tcgv_'+hash.slice(0,10)+'.mp4')) }
          : { category:'photo', modelSlug:(v?_folderNameFor(v):'_未归类'), name:file.name };
        var key=window.TCG_COS.buildKey(keyOpts);
        row.textContent='↑ '+file.name+' 上传中…';
        return window.TCG_COS.upload({ key:key, blob:file, sha256:hash, mime:file.type||'application/octet-stream',
          onProgress:function(p){ row.textContent='↑ '+file.name+' '+Math.round((p&&p.percent||0)*100)+'%'; }
        }).then(function(){
          // 单一真源：登记 registry（若项目暴露 registryAdd 则调用；否则写本地索引兜底）
          if(typeof registryAdd==='function'){
            registryAdd({ path:key, kind:isVideo?'video':'photo', vehicleId:(v&&v.id), display:(v&&v.display), source:'cos-upload', hash:hash, at:Date.now() });
          }
          hi[hash]=key; _hashSave(hi);
          row.textContent='✓ '+file.name+' → '+key;
        });
      }).catch(function(err){
        row.textContent='✗ '+file.name+' '+((err&&err.message)||err);
      }).then(function(){ if(--pending===0) _toast('全部处理完成'); });
    });
  }

  /** ---------- V10.29.2 STS 配置卡片（仅组长） ----------
   *  URL/令牌录入 → 本机持久层(tcg_cos_sts_url/tcg_cos_sts_token), 再经
   *  TCG_COS.setStsOverride 注入门面(内存驻留)。持久化只发生在本模块 ——
   *  14-cos-transport 有"不触碰持久化存储"的安全红线(凭证/身份凭据内存驻留)。 */
  var STS_URL_KEY='tcg_cos_sts_url';
  var STS_TOKEN_KEY='tcg_cos_sts_token';
  function _readStsPersisted(){
    try{
      return { url: localStorage.getItem(STS_URL_KEY)||'', token: localStorage.getItem(STS_TOKEN_KEY)||'' };
    }catch(e){ return { url:'', token:'' }; }
  }
  function _applyStsOverride(){
    if(!window.TCG_COS || typeof window.TCG_COS.setStsOverride!=='function') return;
    var o=_readStsPersisted();
    window.TCG_COS.setStsOverride({ url:o.url, token:o.token });
  }
  function _stsEls(){
    return {
      card: document.getElementById('cos-sts-card'),
      url: document.getElementById('cos-sts-url'),
      token: document.getElementById('cos-sts-token'),
      status: document.getElementById('cos-sts-status')
    };
  }
  function _stsStatus(){
    var el=_stsEls().status; if(!el) return;
    var cfg=window.TCG_COS && window.TCG_COS.getStsConfig ? window.TCG_COS.getStsConfig() : {url:'',hasToken:false,mode:'linkkey'};
    if(!cfg.url){ el.textContent='未配置'; el.style.color=''; return; }
    el.textContent='已配置 ('+(cfg.hasToken?'tcg 令牌模式':'linkKey 模式')+') · '+cfg.url.replace(/^https?:\/\//,'').slice(0,42);
    el.style.color='#16a34a';
  }
  function saveSts(){
    if(!_canEdit()){ _toast('仅组长可配置'); return false; }
    var els=_stsEls();
    var url=(els.url&&els.url.value||'').trim();
    var token=(els.token&&els.token.value||'').trim();
    if(!/^https:\/\//.test(url)){ _toast('URL 需为 https:// 开头'); return false; }
    if(token && token.length<32){ _toast('令牌长度不足（应≥32位）'); return false; }
    try{
      localStorage.setItem(STS_URL_KEY,url);
      if(token) localStorage.setItem(STS_TOKEN_KEY,token);
    }catch(e){
      /* V10.29.5: 写失败(隐私模式/配额)必须如实反馈。旧版静默吞掉后仍提示"已保存",
       * 随后测试连接因读不到 URL 报"未配置 COS_STS_ENDPOINT", 误导排查方向。 */
      _toast('保存失败：本机存储不可用，请检查浏览器隐私模式/存储权限');
      return false;
    }
    _applyStsOverride();
    _stsStatus();
    _toast('已保存（仅本机）');
    return true;
  }
  function testSts(){
    /* V10.29.5: 输入框有内容时先校验并落本机再测。旧版只读 localStorage,
     * "填了没点保存/保存被拦截"都会被误报为"未配置 COS_STS_ENDPOINT"。 */
    var els=_stsEls();
    var url=(els.url&&els.url.value||'').trim();
    var token=(els.token&&els.token.value||'').trim();
    if(url||token){ if(!saveSts()) return; }
    _applyStsOverride();
    if(!window.TCG_COS || typeof window.TCG_COS.testConnection!=='function'){ _toast('COS 门面未加载'); return; }
    _toast('正在测试连接…');
    window.TCG_COS.testConnection().then(function(r){
      _toast('连接成功 ✓ '+r.bucket+' @ '+r.region);
      _stsStatus();
    }).catch(function(err){
      _toast('连接失败: '+((err&&err.message)||err));
    });
  }
  function refreshStsInputs(){
    _applyStsOverride();
    var els=_stsEls();
    if(!els.url) return;
    try{
      var persisted=_readStsPersisted();
      els.url.value=persisted.url;
      // 令牌不回显明文, 只提示已存
      els.token.value='';
      els.token.placeholder=persisted.token?'访问令牌已保存（输入可覆盖）':'访问令牌（TCG_COS_TOKEN）';
    }catch(e){}
    _stsStatus();
  }
  /** 入口可见性与 kill-switch 严格同步: 关着就不显示, 不给用户一个点了只会报错的按钮。
   *  STS 配置卡片仅组长可见（与上传入口独立: 配置先行, 上传仍受总开关控制）。 */
  function applyVisibility(){
    _applyStsOverride();
    var el=document.getElementById('menu-cos-upload');
    if(el) el.style.display = _enabled() ? '' : 'none';
    var card=document.getElementById('cos-sts-card');
    if(card) card.style.display = _canEdit() ? '' : 'none';
    refreshStsInputs();
  }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', applyVisibility);
  else applyVisibility();

  window.CosSync = { open: open, uploadFromUI: uploadFromUI, applyVisibility: applyVisibility, saveSts: saveSts, testSts: testSts };
})();
