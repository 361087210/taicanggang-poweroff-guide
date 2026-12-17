/* ============================================================================
 * V10.31.0 统一任务进度与结果反馈(ProgressHub)
 * ----------------------------------------------------------------------------
 * 需求来源: 用户第13条第3点「所有数据更新和变动, 增加更新进度条弹窗和成功失败弹窗通知」。
 *
 * 设计约束(为什么这么写):
 *   1. 单一弹窗实例: 同步/备份/上传往往首尾相接, 若各自 new 一个弹窗会叠成一摞,
 *      故全局只保留一个节点, 新任务 open() 时复用并重置状态。
 *   2. 只做"呈现", 不做"业务": 进度值由调用方 set(), 组件不猜测阶段耗时,
 *      避免出现假进度条(例如上传卡住时进度条自己跑到 99% 骗用户)。
 *   3. 必须可关闭且不吞错: 成功/失败态都留手动关闭; 失败态展示可复制的错误详情,
 *      便于把「媒体同步崩溃」的真实堆栈反馈出来(V10.30.x 崩溃排查依赖此信息)。
 *   4. 降级安全: 任何 DOM 缺失(Cordova WebView 早期、jsdom 测试)都不得抛错,
 *      全部走 optional chaining + try/catch, 绝不让"提示组件"变成新的崩溃源。
 *   5. 节流: 高频 set() 用 rAF 合并, 避免一次批量上传几十个文件时反复重排。
 *
 * 对外 API:
 *   TCGProgress.open({title, subtitle, stages:[...]})  -> 打开并返回 handle
 *   TCGProgress.stage(name, state)                     -> 标记阶段 pending/active/done/fail
 *   TCGProgress.set(percent, text)                     -> 0~100 进度 + 副标题
 *   TCGProgress.inc(percent, text)                     -> 相对增量, 防超过 99 直到 success()
 *   TCGProgress.success(text, detail)                   -> 成功弹窗(自动 100%)
 *   TCGProgress.fail(text, detail)                      -> 失败弹窗(红色 + 详情)
 *   TCGProgress.close()                                 -> 立即关闭
 *   TCGProgress.run(title, fn, opts)                    -> 包裹 async 任务, 自动 open/success/fail
 *   TCGProgress.isOpen()
 * ==========================================================================*/
(function(global){
  'use strict';

  var ID = 'tcg-progress';
  var _el = null;          // 根节点
  var _state = {open:false, percent:0, rafPending:false, pendingPct:0, pendingText:'', startAt:0, lastFail:''};

  function _now(){ return (global.performance && performance.now) ? performance.now() : Date.now(); }

  function _ensure(){
    if(_el && _el.parentNode) return _el;
    var doc = global.document;
    if(!doc || !doc.body) return null;
    _el = doc.getElementById(ID);
    if(_el) return _el;
    _el = doc.createElement('div');
    _el.id = ID;
    _el.className = 'tcg-progress';
    _el.setAttribute('role', 'dialog');
    _el.setAttribute('aria-modal', 'true');
    _el.setAttribute('aria-live', 'polite');
    _el.innerHTML = ''
      + '<div class="tcg-progress-card">'
      +   '<div class="tcg-progress-head">'
      +     '<div class="tcg-progress-icon" id="tcg-progress-icon">'
      +       '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v9l6 3"/><circle cx="12" cy="12" r="9"/></svg>'
      +     '</div>'
      +     '<div class="tcg-progress-titles">'
      +       '<div class="tcg-progress-title" id="tcg-progress-title">处理中</div>'
      +       '<div class="tcg-progress-sub" id="tcg-progress-sub"></div>'
      +     '</div>'
      +     '<button type="button" class="tcg-progress-toggle" id="tcg-progress-toggle" aria-expanded="true" title="收起/展开详情">收起</button>'
      +   '</div>'
      +   '<div class="tcg-progress-bar"><div class="tcg-progress-fill" id="tcg-progress-fill"></div></div>'
      +   '<div class="tcg-progress-meta"><span id="tcg-progress-pct">0%</span><span id="tcg-progress-timer"></span></div>'
      +   '<div class="tcg-progress-body" id="tcg-progress-body">'
      +     '<div class="tcg-progress-stages" id="tcg-progress-stages"></div>'
      +     '<details class="tcg-progress-detail" id="tcg-progress-detail">'
      +       '<summary>错误详情</summary><pre id="tcg-progress-detail-text"></pre>'
      +     '</details>'
      +   '</div>'
      +   '<div class="tcg-progress-actions" id="tcg-progress-actions"></div>'
      + '</div>';
    doc.body.appendChild(_el);
    return _el;
  }

  function _q(id){ return _el ? _el.querySelector('#' + id) : null; }

  function _timerStart(){
    _clearTimer();
    _state.timer = global.setInterval(function(){
      if(!_state.open) return;
      var t = Math.round((_now() - _state.startAt) / 1000);
      var n = _q('tcg-progress-timer');
      if(n) n.textContent = t >= 60 ? (Math.floor(t / 60) + '分' + (t % 60) + '秒') : (t + '秒');
    }, 1000);
  }
  function _clearTimer(){ if(_state.timer){ global.clearInterval(_state.timer); _state.timer = null; } }

  function _renderStages(stages){
    var box = _q('tcg-progress-stages');
    if(!box) return;
    if(!stages || !stages.length){ box.innerHTML = ''; box.style.display = 'none'; return; }
    box.style.display = '';
    box.innerHTML = stages.map(function(s){
      /* V10.31.0 修复: 全部调用方(js/05-sync.js、js/13-media-library.js)传的是字符串数组
       * ['判重','上传','登记'], 旧实现读 s.name 得到 undefined, 阶段名渲染成空白、
       * data-stage 也是空串, 导致 stage(name,state) 永远匹配不上, 圆点始终不动。
       * 这里同时兼容字符串与 {name} 两种写法。 */
      var nm = (s && typeof s === 'object') ? (s.name == null ? '' : s.name) : (s == null ? '' : s);
      return '<div class="tcg-stage" data-stage="' + _escAttr(nm) + '">'
        +   '<span class="tcg-stage-dot"></span><span class="tcg-stage-name">' + _esc(nm) + '</span>'
        + '</div>';
    }).join('');
  }

  /* V10.34.0: 详情折叠 —— 阶段多/错误长时把弹窗撑成整屏, 用户看不到背后的页面。
   * 收起后只留标题+进度条+百分比; 失败时自动展开, 不让错误信息被折叠藏掉。 */
  function _toggleCollapse(force){
    _state.collapsed = (typeof force === 'boolean') ? force : !_state.collapsed;
    if(_el && _el.classList) _el.classList.toggle('tcg-progress--collapsed', !!_state.collapsed);
    var tg = _q('tcg-progress-toggle');
    if(tg){
      tg.textContent = _state.collapsed ? '展开' : '收起';
      tg.setAttribute('aria-expanded', String(!_state.collapsed));
    }
    return api;
  }

  function _esc(s){
    return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){
      return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c];
    });
  }
  function _escAttr(s){ return _esc(s).replace(/"/g, '&quot;'); }

  function _paint(){
    if(!_el) return;
    var pct = Math.max(0, Math.min(100, Math.round(_state.pendingPct)));
    var fill = _q('tcg-progress-fill');
    if(fill) fill.style.width = pct + '%';
    var lab = _q('tcg-progress-pct');
    if(lab) lab.textContent = pct + '%';
    if(_state.pendingText){
      var sub = _q('tcg-progress-sub');
      if(sub) sub.textContent = _state.pendingText;
    }
  }

  /* V10.31.2 崩溃/卡死治理: 无 DOM 时不能返回 null
   * ------------------------------------------------------------
   * 旧实现 `if(!_ensure()) return null;` —— 调用方普遍写成
   *   const P = TCGProgress.open({...});  ... P.set(...) / P.success(...)
   * 一旦 document/body 尚未就绪（WebView 冷启动、页面切换重建 body、
   * 测试沙箱），open 返回 null，后面每一次 P.xxx() 都是 TypeError。这类错误
   * 发生在 async 链里就变成 unhandledrejection，用户侧表现就是"点了同步，
   * 弹窗都没出来，软件直接卡死/闪退"。此处改为永远返回一个可调用的 no-op 句柄。 */
  var _NOOP = null;
  function _noopHandle(){
    if(_NOOP) return _NOOP;
    var f = function(){ return _NOOP; };
    _NOOP = {open:f, set:f, inc:f, stage:f, success:f, fail:f, close:f, touch:f, isOpen:function(){return false;}, run:function(t,fn){return Promise.resolve().then(function(){return fn&&fn(_NOOP);});}, _snapshot:function(){return {open:false,percent:0,lastFail:''};}};
    return _NOOP;
  }

  /* V10.31.2: 看门狗 —— 模态遮罩一旦残留，用户点不动任何按钮，只能杀进程，
   * 体感等同"软件崩溃"。任何任务超时（默认 240s，可用 opts.timeoutMs 覆盖）
   * 必须自动落到可关闭的失败态，绝不允许无限期占着屏幕。 */
  /* V10.32.0 修复「同步超时误报」: 看门狗语义从「总耗时」改为「无进展时长」。
   * 旧实现只在 open() 时开始计时, 一键上传几十个视频(真实耗时可达十几分钟)时
   * 明明进度在走, 240s 一到照样弹「操作超时未完成」, 用户看到的就是同步坏了。
   * 现在每次 set()/stage()/touch() 都会续期, 只有真正卡死(无任何进展)才超时。 */
  function _armWatchdog(ms){
    _clearWatchdog();
    var t = Number(ms);
    if(!isFinite(t) || t <= 0) t = 240000;
    _state.watchdogMs = t;
    _state.watchdogAt = _now();
    _state.watchdog = global.setTimeout(function(){
      _state.watchdog = null;
      if(!_state.open) return;
      try{
        fail('操作超时未完成', '超过 ' + Math.round(t/1000) + ' 秒没有进展，已自动停止等待。数据不会丢失，可关闭后重试；若反复出现，请把此提示截图反馈。');
      }catch(e){ try{ close(); }catch(_e){} }
    }, t);
  }
  function _clearWatchdog(){ if(_state.watchdog){ global.clearTimeout(_state.watchdog); _state.watchdog = null; } }

  /* 有进展就续期(节流, 避免高频 set 反复重建定时器)
   * V10.32.0 修正: 节流窗口必须小于超时窗口。旧实现固定 3s 节流, 当调用方把
   * timeoutMs 设成 1200 这类短值时, 3s 内所有 set 都不续期, 看门狗照样误报。 */
  function _touchWatchdog(){
    if(!_state.open || !_state.watchdogMs) return;
    var gap = Math.min(3000, Math.max(200, Math.floor(_state.watchdogMs / 3)));
    if(_now() - (_state.watchdogAt || 0) < gap) return;
    _armWatchdog(_state.watchdogMs);
  }
  function touch(){ _touchWatchdog(); return api; }

  function open(opts){
    opts = opts || {};
    if(!_ensure()) return _noopHandle();
    _state.open = true;
    _state.startAt = _now();
    _state.lastFail = '';
    _state.onRetry = null;   // V10.31.2: 上一轮任务的重试回调不得残留到新任务
    _state.pendingPct = 0;
    _state.pendingText = opts.subtitle || '';
    _el.classList.remove('tcg-progress--ok', 'tcg-progress--fail', 'tcg-progress--hidden');
    /* V10.31.0: dock 模式=右下角浮层(不遮罩/不阻断操作), 供"保存后自动同步"这类
     * 用户没主动发起、却又必须让其看见进度的后台任务使用; 手动同步仍走居中模态。 */
    if(_el.classList) _el.classList.toggle('tcg-progress--dock', !!opts.dock);
    _el.setAttribute('aria-modal', opts.dock ? 'false' : 'true');
    _el.classList.add('tcg-progress--show');
    var t = _q('tcg-progress-title');
    if(t) t.textContent = opts.title || '处理中';
    var sub = _q('tcg-progress-sub');
    if(sub) sub.textContent = opts.subtitle || '';
    var det = _q('tcg-progress-detail');
    if(det) det.classList.add('hidden');
    var dtx = _q('tcg-progress-detail-text');
    if(dtx) dtx.textContent = '';
    /* V10.33.0 需求4: 进度层必须永远可隐藏、可关闭。
     * 旧实现只有 cancelable 时才渲染一个「取消」按钮, 普通同步/上传/反馈弹窗
     * 除双击遮罩外没有任何出口 —— 一旦某个调用方异常分支漏了 close, 整屏被吃掉。
     * 现在: ①「隐藏到后台」= 转右下角浮层, 任务继续, 页面上其它按钮可点;
     *       ②「关闭」= 收起提示层, 后台任务照常跑完, 右下角留可点开的进度胶囊;
     *       ③ 需要中断的任务(取消)仍额外提供「取消」。 */
    _state.taskActive = true;
    _state.canCancel = !!opts.cancelable;
    var acts = _q('tcg-progress-actions');
    if(acts){
      acts.innerHTML = (opts.cancelable ? '<button class="tcg-btn tcg-btn-ghost" id="tcg-progress-cancel">取消</button>' : '')
        + '<button class="tcg-btn tcg-btn-ghost" id="tcg-progress-min">隐藏到后台</button>'
        + '<button class="tcg-btn tcg-btn-ghost" id="tcg-progress-close">关闭</button>';
      var cb = acts.querySelector('#tcg-progress-cancel');
      if(cb) cb.onclick = function(){ try{ if(typeof opts.onCancel === 'function') opts.onCancel(); else close(); }catch(e){} };
      var mb = acts.querySelector('#tcg-progress-min');
      if(mb) mb.onclick = function(){ minimize(); };
      var xb = acts.querySelector('#tcg-progress-close');
      if(xb) xb.onclick = function(){ close(); };
    }
    /* 阶段圆点重置 */
    _renderStages(opts.stages);
    /* V10.34.0: 每次开新任务默认展开, 并复位折叠按钮状态 */
    _state.collapsed = false;
    if(_el && _el.classList) _el.classList.remove('tcg-progress--collapsed');
    var tgBtn = _q('tcg-progress-toggle');
    if(tgBtn){
      tgBtn.textContent = '收起';
      tgBtn.setAttribute('aria-expanded', 'true');
      tgBtn.onclick = function(ev){
        if(ev && ev.preventDefault) ev.preventDefault();
        if(ev && ev.stopPropagation) ev.stopPropagation();
        _toggleCollapse();
      };
    }
    _state.percent = 0;
    _paint();
    _timerStart();
    _armWatchdog(opts.timeoutMs);
    /* V10.31.2: 遮罩双击强制解除 —— 万一某个调用方在异常分支漏了 close，
     * 模态遮罩会把整屏按钮全部吃掉，用户只能杀进程（体感=崩溃）。
     * 双击遮罩空白处即关闭提示层；后台任务照常跑完，不会丢数据。 */
    if(!opts.dock){
      _el.ondblclick = function(ev){
        if(ev && ev.target && ev.target.closest && ev.target.closest('.tcg-progress-card')) return;
        try{ close(); showToastSafe('已收起进度提示，后台任务继续'); }catch(e){}
      };
    }else{
      _el.ondblclick = null;
    }
    return api;
  }

  function set(percent, text){
    if(!_state.open) return api;
    if(typeof percent === 'number' && !isNaN(percent)){
      _state.pendingPct = percent;
      /* V10.31.0 修复: _state.percent 是 inc() 的累加基数, 旧实现只有 inc/success 维护它,
       * set(40) 之后调 inc(10) 会从 0 起算并掉回 10%, 进度条倒退。这里让 set 同步基数,
       * 仍封顶 99 以保留"success() 前不显示 100%"的约束。 */
      _state.percent = Math.max(0, Math.min(99, percent));
    }
    if(text != null) _state.pendingText = text;
    _touchWatchdog();
    if(_state.rafPending) return api;
    _state.rafPending = true;
    var raf = global.requestAnimationFrame || function(fn){ return global.setTimeout(fn, 16); };
    raf(function(){ _state.rafPending = false; _paint(); });
    return api;
  }

  function inc(delta, text){
    if(!_state.open) return api;
    var next = Math.min(99, _state.percent + (Number(delta) || 0));
    _state.percent = next;
    return set(next, text);
  }

  function stage(name, st){
    if(!_state.open || !_el) return api;
    var nodes = _el.querySelectorAll('.tcg-stage');
    for(var i = 0; i < nodes.length; i++){
      if(nodes[i].getAttribute('data-stage') === String(name)){
        nodes[i].className = 'tcg-stage tcg-stage--' + (st || 'done');
        _touchWatchdog();
        break;
      }
    }
    return api;
  }

  function success(text, detail){
    _state.taskActive = false;
    if(!_state.open) return api;
    _state.percent = 100;
    _state.pendingPct = 100;
    _paint();
    _clearTimer();
    _clearWatchdog();
    if(_el){
      /* V10.32.0: 看门狗先报超时、随后任务真跑完时, 必须撤掉失败态,
       * 否则弹窗同时带 --fail 和 --ok, 图标/底色停在「失败」。 */
      _el.classList.remove('tcg-progress--fail');
      _el.classList.add('tcg-progress--ok');
      var t = _q('tcg-progress-title');
      if(t) t.textContent = '已完成';
      var sub = _q('tcg-progress-sub');
      if(sub) sub.textContent = text || '操作成功';
      var icon = _q('tcg-progress-icon');
      if(icon) icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M20 6L9 17l-5-5"/></svg>';
      _showDetail(detail);
      _setActions([{label:'知道了', cls:'tcg-btn-primary', fn: close}], true);
    }
    return api;
  }

  function fail(text, detail){
    _state.taskActive = false;
    /* V10.31.2: 旧实现 `if(!_state.open) return api;` 会把失败彻底吞掉——
     * 例如 open 因 body 未就绪失败、或调用方提前 close，用户既看不到失败原因
     * 也看不到任何出口，只剩"点了没反应"。改为失败态必须可见。 */
    if(!_state.open){
      open({title: '操作失败'});
      if(!_state.open) return _noopHandle();
    }
    _clearTimer();
    _clearWatchdog();
    _state.lastFail = String(detail && detail.stack ? detail.stack : (detail || text || ''));
    if(_el){
      _el.classList.remove('tcg-progress--ok');
      _el.classList.add('tcg-progress--fail');
      var t = _q('tcg-progress-title');
      if(t) t.textContent = '操作失败';
      var sub = _q('tcg-progress-sub');
      if(sub) sub.textContent = text || '请稍后重试';
      var icon = _q('tcg-progress-icon');
      if(icon) icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 8v5M12 17h.01"/><circle cx="12" cy="12" r="9"/></svg>';
      /* V10.34.0: 失败必须让用户直接看到原因, 不允许处于折叠态 */
      _toggleCollapse(false);
      _showDetail(detail);
      var acts = [{label:'关闭', cls:'tcg-btn-ghost', fn: close}];
      if(_state.onRetry) acts.push({label:'重试', cls:'tcg-btn-primary', fn: function(){
        var f = _state.onRetry; close(); try{ f(); }catch(e){ console.warn('[ProgressHub] retry 失败:', e && e.message); }
      }});
      _setActions(acts, false);
    }
    return api;
  }

  function _showDetail(detail){
    var det = _q('tcg-progress-detail');
    var txt = _q('tcg-progress-detail-text');
    if(!det || !txt) return;
    var s = '';
    if(detail){
      if(typeof detail === 'string') s = detail;
      else if(detail.message) s = detail.message + (detail.stack ? ('\n' + detail.stack) : '');
      else { try{ s = JSON.stringify(detail, null, 2); }catch(e){ s = String(detail); } }
    }
    if(!s){ det.classList.add('hidden'); return; }
    det.classList.remove('hidden');
    txt.textContent = s.length > 4000 ? (s.slice(0, 4000) + '\n…(已截断)') : s;
  }

  function _setActions(list, hideAnyway){
    var acts = _q('tcg-progress-actions');
    if(!acts) return;
    acts.innerHTML = '';
    (list || []).forEach(function(a){
      var b = global.document.createElement('button');
      b.className = 'tcg-btn ' + (a.cls || '');
      b.textContent = a.label;
      b.onclick = function(){ try{ a.fn && a.fn(); }catch(e){ console.warn('[ProgressHub] action 失败:', e && e.message); } };
      acts.appendChild(b);
    });
    if(hideAnyway){ /* 成功后不自动关, 交用户确认(避免错过结果) */ }
  }

  /* V10.33.0 需求4: 隐藏到后台 —— 去掉模态遮罩, 变右下角浮层, 不阻断任何操作 */
  function minimize(){
    if(!_el || !_state.open) return api;
    _el.classList.remove('tcg-progress--mini');
    _el.classList.add('tcg-progress--dock');
    _el.setAttribute('aria-modal', 'false');
    _el.ondblclick = null;
    _state.minimized = true;
    showToastSafe('已隐藏到后台，任务继续；点右下角进度可恢复');
    return api;
  }

  function restore(){
    if(!_el || !_state.open) return api;
    _el.classList.remove('tcg-progress--dock', 'tcg-progress--mini');
    _el.setAttribute('aria-modal', 'true');
    _state.minimized = false;
    return api;
  }

  /* 关闭 = 收起提示层, 不终止后台任务; 若任务仍在跑, 右下角保留迷你胶囊, 点一下恢复 */
  function close(){
    var stillRunning = !!_state.open && _state.taskActive !== false;
    _clearTimer();
    _clearWatchdog();
    _state.open = false;
    if(_el){
      _el.classList.remove('tcg-progress--show', 'tcg-progress--ok', 'tcg-progress--fail', 'tcg-progress--dock');
      _el.setAttribute('aria-modal', 'false');
      if(stillRunning) _paintMini(); else _el.classList.remove('tcg-progress--mini');
    }
    return api;
  }

  /* 迷你胶囊: 只有标题+百分比+「展开」, 不拦截其它点击 */
  function _paintMini(){
    if(!_el) return;
    var title = '处理中';
    try{ var t = _q('tcg-progress-title'); if(t && t.textContent) title = t.textContent; }catch(e){}
    _el.classList.add('tcg-progress--mini', 'tcg-progress--dock', 'tcg-progress--show');
    var card = _el.querySelector('.tcg-progress-card');
    if(card){
      card.innerHTML = '<div class="tcg-progress-mini-row">'
        + '<span class="tcg-progress-mini-dot"></span>'
        + '<span class="tcg-progress-mini-title">' + _esc(title) + '</span>'
        + '<span class="tcg-progress-mini-pct" id="tcg-progress-mini-pct">' + Math.round(_state.percent || 0) + '%</span>'
        + '<button class="tcg-progress-mini-open" id="tcg-progress-mini-open">展开</button>'
        + '</div>';
      var btn = card.querySelector('#tcg-progress-mini-open');
      if(btn) btn.onclick = function(ev){ if(ev && ev.stopPropagation) ev.stopPropagation(); _restoreFromMini(); };
      card.onclick = function(ev){ if(ev && ev.target && ev.target.id === 'tcg-progress-mini-open') return; _restoreFromMini(); };
    }
  }

  /* 从胶囊恢复完整卡片(重建 DOM, 保留当前进度/标题) */
  function _restoreFromMini(){
    var title = '处理中', sub = '', pct = _state.percent || 0;
    try{ var t=_q('tcg-progress-title'); if(t&&t.textContent) title=t.textContent; var s=_q('tcg-progress-sub'); if(s&&s.textContent) sub=s.textContent; }catch(e){}
    if(_el && _el.parentNode) _el.parentNode.removeChild(_el);
    _el = null;
    if(!_ensure()) return api;
    var tt = _q('tcg-progress-title'); if(tt) tt.textContent = title;
    var ss = _q('tcg-progress-sub'); if(ss) ss.textContent = sub;
    var acts = _q('tcg-progress-actions');
    if(acts){
      acts.innerHTML = '<button class="tcg-btn tcg-btn-ghost" id="tcg-progress-min">隐藏到后台</button>'
        + '<button class="tcg-btn tcg-btn-mini-x" id="tcg-progress-close">关闭</button>';
      var mb = acts.querySelector('#tcg-progress-min'); if(mb) mb.onclick = function(){ minimize(); };
      var xb = acts.querySelector('#tcg-progress-close'); if(xb) xb.onclick = function(){ close(); };
    }
    _el.classList.add('tcg-progress--show');
    _state.open = true;
    _state.minimized = false;
    set(pct);
    return api;
  }

  function isOpen(){ return !!_state.open; }

  /* V10.31.2: toast 是其它模块的可选能力，沙箱/早期加载阶段可能不存在，
   * 这里做绝对兜底，绝不让"提示组件"因为一句 toast 抛错。 */
  function showToastSafe(msg){
    try{
      if(typeof global.showToast === 'function'){ global.showToast(msg); return; }
      if(global.console) console.info('[ProgressHub]', msg);
    }catch(e){}
  }

  function _normText(v){
    if(v == null) return '';
    if(typeof v === 'string') return v;
    if(v && v.message) return v.message;
    try{ return JSON.stringify(v); }catch(e){ return String(v); }
  }

  /**
   * 包裹一次异步任务, 自动管理弹窗生命周期。
   * @param {string} title 标题
   * @param {Function} fn async (api) => any, 抛错即视为失败
   * @param {Object} opts {subtitle, stages, successText, failText, onRetry, silent}
   *    silent=true 时仅在失败时弹窗(用于后台静默同步, 避免正常流程打扰用户)
   */
  function run(title, fn, opts){
    opts = opts || {};
    /* V10.31.2: 失败默认不再向调用方 rethrow。
     * 旧实现 catch 内 `throw e` 会让未挂 .catch 的调用方产生 unhandledrejection,
     * App WebView 中表现为全局错误层甚至掉出应用(用户反馈的"弹窗/进度条崩溃")。
     * 错误已在进度弹窗内展示, 故默认吞掉并返回 {ok:false,error};
     * 确需向上传播的调用方显式传 {rethrow:true}。 */
    function _failWith(e){
      fail(_normText(e) || (opts.failText || '任务失败'), e);
      if(opts.rethrow) throw e;
      return {ok: false, error: e};
    }
    if(opts.silent){
      return Promise.resolve().then(function(){ return fn && fn(api); }).catch(function(e){
        open({title: title, subtitle: '后台任务失败'});
        return _failWith(e);
      });
    }
    open({title: title, subtitle: opts.subtitle || '', stages: opts.stages, cancelable: !!opts.cancelable, onCancel: opts.onCancel});
    _state.onRetry = opts.onRetry || null;
    return Promise.resolve().then(function(){ return fn && fn(api); }).then(function(r){
      success(opts.successText || '操作完成', null);
      return r;
    }).catch(_failWith);
  }

  var api = {
    open: open, set: set, inc: inc, stage: stage,
    success: success, fail: fail, close: close, isOpen: isOpen, run: run, touch: touch,
    minimize: minimize, hide: minimize, restore: restore,
    collapse: _toggleCollapse, expand: function(){ return _toggleCollapse(false); },
    /* 测试用: 暴露内部状态只读快照 */
    _snapshot: function(){ return {open:_state.open, percent:_state.percent, lastFail:_state.lastFail}; }
  };

  global.TCGProgress = api;
  if(typeof module !== 'undefined' && module.exports){ module.exports = api; }
})(typeof window !== 'undefined' ? window : this);
