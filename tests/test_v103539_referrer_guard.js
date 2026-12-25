/* V10.35.39 回归: COS 桶防盗链(带 Referer 403) 的端侧规避
 * 事故: 资源库端视频播不了, 而 COS 控制台/直链能播 —— 桶 Referer 白名单拒绝网页来源,
 *       浏览器/WebView 拉 <video src=COS直链> 一律 403, 但 App 的 file:// 场景偶然通过。
 * 约束: <video>/<img> 的 referrerpolicy 属性在 Chromium 对 video 不生效, 必须页面级
 *       <meta name="referrer" content="no-referrer">; 资源库/COS 浏览器的 video 仍补属性做纵深防御。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; }
  else { fail++; console.log('FAIL', name, extra ? ('-' + extra) : ''); }
}
function read(p) { return fs.readFileSync(path.join(ROOT, p), 'utf8'); }

const demo = read('demo.html');
const index = read('index.html');
const lib = read('js/13-media-library.js');
const cosb = read('js/16-cos-browser.js');
const veh = read('js/03-vehicles.js');

ok('demo.html 有 no-referrer meta', /<meta\s+name="referrer"\s+content="no-referrer"/.test(demo));
ok('index.html 有 no-referrer meta', /<meta\s+name="referrer"\s+content="no-referrer"/.test(index));
ok('meta 在 <head> 内且早于首个 <script>', (function () {
  const head = demo.slice(0, demo.indexOf('</head>'));
  return head.indexOf('name="referrer"') > 0 && (head.indexOf('<script') === -1 || head.indexOf('name="referrer"') < head.indexOf('<script'));
})());
ok('详情页播放器 referrerpolicy', /<video id="video-element"[^>]*referrerpolicy="no-referrer"/.test(demo));
ok('资源库大图预览 video referrerpolicy', /id="ml-preview-video"[^>]*referrerpolicy="no-referrer"/.test(lib) || /referrerpolicy="no-referrer"[^>]*id="ml-preview-video"/.test(lib));
ok('资源库小窗预览 video referrerpolicy', (lib.match(/referrerpolicy="no-referrer"/g) || []).length >= 2);
ok('COS 浏览器 video referrerpolicy', /<video src="[^"]*"[^>]*referrerpolicy="no-referrer"/.test(cosb));
ok('首帧抓取 video 设置 referrerPolicy', /v\.referrerPolicy\s*=\s*'no-referrer'/.test(veh));
ok('缩略图 img referrerpolicy', (veh.match(/referrerpolicy="no-referrer"/g) || []).length >= 2);
ok('_cosKeyFor 不猜键(映射不到原样返回)', /if\(asset\) return 'media-library\/baseline\/' \+ asset;/.test(lib) && !/if\(_VIDEO_EXT_RE\.test\(name\)\) return 'media-library\/baseline\/' \+ name;/.test(lib));
ok('_libVideoCands 追加 baseline 候选源', /'cos-baseline'/.test(lib));
ok('_libVideoCands 已导出', /_libVideoCands:\s*_libVideoCands/.test(lib));

console.log('\nresult: ' + pass + ' pass / ' + fail + ' fail');
process.exit(fail ? 1 : 0);
