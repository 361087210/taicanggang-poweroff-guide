/**
 * V10.35.30 「全界面现代化」设计系统回归测试
 *
 * 背景: 界面现代化最容易出的两类事故——
 *   ① 新样式没被真正加载(引用顺序错/没进 PWA 预缓存 → 离线打开还是旧界面);
 *   ② 覆盖层把历史上靠 app.css 修好的兼容规则顶掉(滚动裁切、横向滑不动再次复发)。
 * 本测试只锁这两条底线 + 设计系统本身该有的令牌/组件齐全, 不锁具体像素值,
 * 避免以后调个圆角就红一片。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const read = function(rel){ return fs.readFileSync(path.join(ROOT, rel), 'utf8'); };

let passed = 0, failed = 0;
function ok(name, fn){
  try{ fn(); passed++; console.log('  ✓ ' + name); }
  catch(e){ failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.message)); }
}

const CSS = read('css/design-system.css');
const APP = read('css/app.css');
const HTML = read('demo.html');
const SW = read('sw.js');

console.log('\nV10.35.30 · 全界面现代化设计系统');

/* ---------- T1 加载链路 ---------- */
ok('T1 设计系统样式表存在且非空', function(){
  assert(CSS.length > 3000, '样式表过短, 不像完整的令牌层');
});
ok('T2 demo.html 引入设计系统, 且排在 app.css 之后', function(){
  const iApp = HTML.indexOf('href="css/app.css"');
  const iDs = HTML.indexOf('href="css/design-system.css"');
  assert(iApp > 0, '未引入 app.css(说明结构变了)');
  assert(iDs > iApp, '设计系统必须后加载, 否则被 app.css 覆盖');
});
ok('T3 PWA 预缓存包含设计系统(离线打开也是新界面)', function(){
  assert(/\.\/css\/design-system\.css/.test(SW), '离线壳缺新样式 → 弱网现场会看到旧界面');
});
ok('T4 缓存版本已抬升(避免老壳继续用旧 CSS)', function(){
  const m = SW.match(/CACHE_NAME='tcg-poweroff-v([\d.]+)'/);
  assert(m, '找不到缓存版本');
  assert(m[1] !== '10.35.29', '缓存版本未随样式变更抬升');
});

/* ---------- T2 令牌完整性 ---------- */
ok('T5 颜色/中性/语义令牌齐全', function(){
  ['--ds-brand-600','--ds-brand-50','--ds-text-1','--ds-text-2','--ds-text-3',
   '--ds-line','--ds-bg','--ds-surface',
   '--ds-ok-fg','--ds-warn-fg','--ds-danger-fg','--ds-info-bg'].forEach(function(k){
    assert(CSS.indexOf(k + ':') > 0, '缺少令牌 ' + k);
  });
});
ok('T6 间距/圆角/阴影/字号阶梯成体系', function(){
  ['--ds-s1','--ds-s2','--ds-s4','--ds-s6',
   '--ds-r-ctl','--ds-r-card','--ds-r-sheet','--ds-r-pill',
   '--ds-shadow-1','--ds-shadow-2','--ds-shadow-3',
   '--ds-fs-caption','--ds-fs-sm','--ds-fs-body','--ds-fs-title'].forEach(function(k){
    assert(CSS.indexOf(k + ':') > 0, '缺少令牌 ' + k);
  });
});
ok('T7 触控下限 44px 且被关键控件使用', function(){
  assert(/--ds-tap:\s*44px/.test(CSS), '触控基线不是 44px');
  assert(/\.nav-tab[\s\S]{0,200}min-height:var\(--ds-tap\)/.test(CSS), '底栏 Tab 未达触控下限');
});

/* ---------- T3 组件与视觉语言 ---------- */
ok('T8 按钮三级语义(主/危险/幽灵)', function(){
  ['.ds-btn','.ds-btn-primary','.ds-btn-danger','.ds-btn-ghost'].forEach(function(c){
    assert(CSS.indexOf(c) > 0, '缺少按钮样式 ' + c);
  });
});
ok('T9 胶囊筛选/分段控件有明确选中态', function(){
  assert(/\.ds-chip\.is-active/.test(CSS));
  assert(/\.ds-seg\s*>?\s*\.is-active|\.ds-seg > \.is-active/.test(CSS), '分段控件缺选中态');
});
ok('T10 状态标签"色点 + 文字"双通道(不只靠颜色)', function(){
  assert(/\.ds-badge::before/.test(CSS), '状态标签缺色点, 色弱用户无法分辨');
  assert(/\.ds-badge-ok/.test(CSS) && /\.ds-badge-warn/.test(CSS) && /\.ds-badge-danger/.test(CSS));
});
ok('T11 数值卡: 大数值 + 小单位 + 辅助说明三层', function(){
  assert(/\.ds-metric\s*\{/.test(CSS));
  assert(/\.ds-metric-unit/.test(CSS));
  assert(/\.ds-metric-label/.test(CSS));
  assert(/tabular-nums/.test(CSS), '数值未表格化对齐, 刷新时会左右跳');
});
ok('T12 空白态与骨架屏(不再用一行灰字糊过去)', function(){
  assert(/\.ds-empty/.test(CSS));
  assert(/\.ds-skeleton/.test(CSS) && /@keyframes dsShimmer/.test(CSS));
});
ok('T13 列表行"能点"的视觉暗示统一', function(){
  assert(/\.ds-row\.is-link::after/.test(CSS), '缺右侧箭头暗示');
});

/* ---------- T4 交互与无障碍 ---------- */
ok('T14 键盘焦点可见(:focus-visible)', function(){
  assert(/:focus-visible/.test(CSS));
});
ok('T15 尊重系统"减少动态效果"', function(){
  assert(/prefers-reduced-motion:\s*reduce/.test(CSS));
});
ok('T16 按压反馈存在, 但排除小徽标(避免抖动)', function(){
  assert(/button:active/.test(CSS));
  assert(/data-media-badge/.test(CSS), '未排除徽标, 点徽标会整体缩放');
});
ok('T17 宽屏居中呈现(PWA/桌面不像"拉宽的手机页")', function(){
  assert(/@media \(min-width: 820px\)/.test(CSS));
});

/* ---------- T5 不破坏历史兼容 ---------- */
ok('T18 不重定义滚动容器(横向滑动补丁不能被顶掉)', function(){
  assert(CSS.indexOf('overflow-x:hidden') < 0, '设计系统不得改写 overflow-x, 否则 V10.31.0 横滑修复会复发');
  assert(/\.scroll-y\{overflow-y:auto;overflow-x:hidden/.test(APP), 'app.css 里的滚动基线被改动了');
  assert(CSS.indexOf('.scroll-x{') < 0, '设计系统不得重新定义 .scroll-x');
});
ok('T19 不重定义分屏显隐机制', function(){
  assert(CSS.indexOf('.screen.active') < 0, '设计系统不得改写屏显隐, 会与路由冲突');
});
ok('T20 CSS 花括号平衡且无残留占位符', function(){
  const stripped = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  let depth = 0;
  for(let i = 0; i < stripped.length; i++){
    const c = stripped[i];
    if(c === '{') depth++;
    else if(c === '}') { depth--; if(depth < 0) throw new Error('第 ' + i + ' 字符处出现多余的 }'); }
  }
  assert.strictEqual(depth, 0, '花括号不平衡');
  assert(!/TODO|FIXME|XXX/.test(stripped), '残留待办标记');
});

/* ---------- T6 需求5 的界面出口 ---------- */
ok('T21 详情页媒体块给了替换入口且热区够大', function(){
  assert(/#detail-content \[data-media-replace\]/.test(CSS), '替换按钮缺少热区定义');
  assert(/#detail-content \[data-media-path\]/.test(CSS), '详情媒体块缺少容器定义');
});

console.log('\nV10.35.30 设计系统汇总: ' + passed + ' passed, ' + failed + ' failed');
if(failed){ process.exit(1); }
console.log('OK');
