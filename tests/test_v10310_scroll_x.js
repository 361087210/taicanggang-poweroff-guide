/**
 * ============================================================
 * test_v10310_scroll_x.js — 横向控件可滑动回归（V10.31.0）
 * ============================================================
 * 现场问题（用户第 14 条）: 车型界面"有的控件无法左右滑动查看, 只能点击"。
 *
 * 根因（已定位，非猜测）:
 *   app.css 在 tailwind.build.css 之后加载；app.css 里的
 *     .scroll-y{overflow-x:hidden}
 *   优先级同为单类选择器，但后加载者胜出，直接覆盖了元素上并列的
 *   Tailwind 工具类 .overflow-x-auto{overflow-x:auto}。
 *   于是 #brand-tags / #recent-list / 反馈筛选 / 资源库 chips 这些横向容器
 *   全部退化成 overflow:hidden 的裁剪盒：首屏只露出前几个按钮，横滑手势被吃掉，
 *   用户只能靠点击点到哪算哪。
 *
 * 防线:
 *   S1  .scroll-x 规则存在且语义正确（横滚、纵向不滚、不显示滚动条）
 *   S2  子项不被 flex 压缩（否则能滚但控件被挤成残条）
 *   S3  防御规则: 历史写法 scroll-y + overflow-x-auto 仍按横向意图处理
 *   S4  已知横向容器必须使用 .scroll-x，且不再出现 scroll-y 与 overflow-x-auto 并存
 *   S5  车型视图切换按钮尺寸与初始 DOM 一致（切换后不得被改回大尺寸撑破容器）
 *   S6  Web 环境 touch-action 不阻断横向平移
 *
 * 运行: node tests/test_v10310_scroll_x.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

const css = src('css/app.css');
const demo = src('demo.html');
const vehicles = src('js/03-vehicles.js');
const feedback = src('js/10-feedback.js');
const mediaLib = src('js/13-media-library.js');

/* 抽取某条选择器的规则体 */
function ruleBody(selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp('(?:^|\\n)' + esc + '\\s*\\{([^}]*)\\}').exec(css);
  return m ? m[1] : '';
}

section('S1 .scroll-x 规则语义');
const scrollX = ruleBody('.scroll-x');
check('S1a .scroll-x 已定义', !!scrollX, scrollX || 'missing');
check('S1b 横向 overflow-x:auto', /overflow-x\s*:\s*auto/.test(scrollX));
check('S1c 纵向 overflow-y:hidden（与 scroll-y 互斥）', /overflow-y\s*:\s*hidden/.test(scrollX));
check('S1d 隐藏滚动条', css.indexOf('.scroll-x::-webkit-scrollbar') > 0);
check('S1e 显式允许横向手势', /touch-action\s*:\s*pan-x/.test(scrollX));
check('S1f iOS 惯性滚动', /-webkit-overflow-scrolling\s*:\s*touch/.test(scrollX));

section('S2 子项不被压缩');
const child = ruleBody('.scroll-x>*');
check('S2a .scroll-x>* 规则存在', !!child, child || 'missing');
check('S2b 子项 flex:0 0 auto', /flex\s*:\s*0\s+0\s+auto/.test(child));

section('S3 历史写法防御');
check('S3a 保留 .scroll-y.overflow-x-auto 横向优先规则',
  /\.scroll-y\.overflow-x-auto\s*\{[^}]*overflow-x\s*:\s*auto/.test(css));

section('S4 已知横向容器改用 .scroll-x');
check('S4a #brand-tags 使用 scroll-x', /id="brand-tags"[^>]*class="[^"]*scroll-x/.test(demo)
  || /class="[^"]*scroll-x[^"]*"[^>]*id="brand-tags"/.test(demo));
check('S4b #recent-list 使用 scroll-x', /id="recent-list"[^>]*class="[^"]*scroll-x/.test(demo)
  || /class="[^"]*scroll-x[^"]*"[^>]*id="recent-list"/.test(demo));
check('S4c 车型视图切换容器可横滑', /id="btn-tree"[\s\S]{0,400}?scroll-x/.test(demo)
  || /scroll-x[\s\S]{0,400}?id="btn-tree"/.test(demo));
check('S4d 反馈筛选 chips 使用 scroll-x', feedback.indexOf('flex gap-2 scroll-x') > 0);
check('S4e 资源库筛选 chips 使用 scroll-x', /flex gap-2 scroll-x pb-1/.test(mediaLib));

section('S5 全仓不再出现「纵向类 + 横向工具类」冲突');
const conflictFiles = ['demo.html', 'js/03-vehicles.js', 'js/04-export.js', 'js/05-sync.js',
  'js/06-media.js', 'js/10-feedback.js', 'js/11-about.js', 'js/13-media-library.js', 'js/15-cos-sync.js'];
let conflicts = [];
conflictFiles.forEach(f => {
  const t = src(f);
  const re = /class="([^"]*)"/g;
  let m;
  while ((m = re.exec(t))) {
    const cls = m[1];
    if (/\bscroll-y\b/.test(cls) && /\boverflow-x-auto\b/.test(cls)) conflicts.push(f + ': ' + cls.slice(0, 60));
  }
});
check('S5a 不存在 scroll-y 与 overflow-x-auto 同时挂载', conflicts.length === 0, conflicts.join(' | '));

section('S6 视图切换按钮尺寸一致性');
check('S6a btnBase 使用 text-xs', /btnBase\s*=\s*'text-xs[^']*'/.test(vehicles));
check('S6b btnBase 含 whitespace-nowrap（防按钮内文字折行撑高）', /btnBase\s*=\s*'[^']*whitespace-nowrap/.test(vehicles));
check('S6c 初始 DOM 按钮同为 text-xs', /id="btn-tree"[^>]*text-xs|text-xs[^>]*id="btn-tree"/.test(demo));
check('S6d 按钮保留可访问名称（短文案不丢语义）', /id="btn-tree"[^>]*aria-label="按品牌-车系-车型分级"/.test(demo));

section('S7 Web 环境 touch-action 不阻断横滑');
check('S7a 使用 manipulation（允许 pan-x/pan-y）而非 none',
  /touch-action\s*:\s*manipulation/.test(css) && !/html\.web-env \*\s*\{[^}]*touch-action\s*:\s*none/.test(css));

console.log('\n--------------------------------------------------------------');
console.log('汇总: 通过 ' + pass + ' / 失败 ' + fail + ' / 总计 ' + (pass + fail));
if (fail) { console.log('失败项: ' + failures.join('; ')); process.exit(1); }
