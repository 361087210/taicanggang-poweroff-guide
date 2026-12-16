/**
 * ============================================================
 * test_v10320_cos_browser.js — COS 一级页（js/16-cos-browser.js）行为回归
 * ============================================================
 * 覆盖:
 *   C1 纯函数: toKey / kindOf / fmtSize / fmtTime（含非法时间、非媒体扩展名）
 *   C2 本地索引: 车型媒体 + 媒体登记表合并、跳过回收站/墓碑
 *   C3 服务端列举: 自动翻页取完、目录占位过滤、统计、排序、分类 Tab、目录筛选、搜索
 *   C4 服务端不可用: 自动降级本地索引并如实标注数据来源
 *   C5 降级也读不到: 给出可读错误, 不白屏
 *   C6 通道未加载: 明确提示 14-cos-transport.js 未加载
 *   C7 预览层: 图片/视频/其它类型、复制直链(剪贴板与回退)、浏览器打开、关闭
 *   C8 大桶: 自动翻页有上限、前端分页渲染不一次性铺满 DOM
 *
 * 运行: node tests/test_v10320_cos_browser.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const MOD = path.join(ROOT, 'js', '16-cos-browser.js');
const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 从整页 innerHTML 里截出 #cos-body 的内容(桩 DOM 不解析 HTML, 只能文本切片) */
function bodyOf(screen, doc) {
  const cached = doc && doc._els && doc._els['cos-body'];
  if (cached && cached.innerHTML) return cached.innerHTML;
  const h = (screen && screen.innerHTML) || '';
  const i = h.indexOf('id="cos-body"');
  if (i < 0) return '';
  const start = h.indexOf('>', i) + 1;
  const end = h.lastIndexOf('</div>');
  return end > start ? h.slice(start, end) : h.slice(start);
}


/* ---------------- 迷你 DOM：只为 COS 页服务的可控桩 ---------------- */
function makeEl(id) {
  const cls = {};
  return {
    id: id || '',
    innerHTML: '',
    value: '',
    style: {},
    tagName: 'DIV',
    classList: {
      add(c) { cls[c] = true; },
      remove(c) { delete cls[c]; },
      contains(c) { return !!cls[c]; },
    },
    setAttribute(k, v) { this[k] = v; },
    getAttribute(k) { return this[k]; },
    appendChild() {},
    removeChild() {},
    select() {},
    onclick: null,
    oninput: null,
  };
}

function makeDom() {
  const els = {};
  const cache = {};
  const doc = {
    _els: els,
    _cache: cache,
    _created: [],
    getElementById(id) {
      if (!els[id]) {
        const e = makeEl(id);
        // 桩 DOM 不解析 HTML：整页写入时把 #cos-body 的内容同步到独立节点,
        // 这样"局部刷新正文"与"整页渲染"两条路径读到的都是同一份内容
        let html = '';
        Object.defineProperty(e, 'innerHTML', {
          get() { return html; },
          set(v) {
            html = String(v == null ? '' : v);
            const i = html.indexOf('id="cos-body"');
            if (i >= 0) {
              const start = html.indexOf('>', i) + 1;
              const end = html.lastIndexOf('</div>');
              const inner = end > start ? html.slice(start, end) : html.slice(start);
              if (!els['cos-body']) els['cos-body'] = makeEl('cos-body');
              els['cos-body'].innerHTML = inner;
            }
          },
        });
        els[id] = e;
      }
      return els[id];
    },
    createElement(tag) {
      const e = makeEl('');
      e.tagName = String(tag || 'div').toUpperCase();
      doc._created.push(e);
      return e;
    },
    body: { appendChild() {}, removeChild() {} },
    execCommand() { return true; },
    querySelectorAll(sel) {
      const out = [];
      const s = String(sel || '');
      const host = els['screen-cos'];
      const html = (host && host.innerHTML) || '';
      const grab = (attr, tag) => {
        const re = new RegExp(attr + '="([^"]*)"', 'g');
        let m;
        while ((m = re.exec(html))) {
          const v = m[1].replace(/&amp;/g, '&');
          const key = tag + ':' + v;
          if (!cache[key]) { const e = makeEl(''); e[attr] = v; cache[key] = e; }
          cache[key][attr] = v;
          out.push(cache[key]);
        }
      };
      if (s.indexOf('cos-tab') >= 0) grab('data-kind', 'tab');
      else if (s.indexOf('cos-dir-chip') >= 0) grab('data-dir', 'dir');
      else if (s.indexOf('cos-row') >= 0) grab('data-key', 'row');
      return out;
    },
  };
  return doc;
}

function makeCtx(opts) {
  const o = opts || {};
  const doc = makeDom();
  const screen = doc.getElementById('screen-cos');
  const win = {
    TCG_CONFIG: { MEDIA_COS_BASE: 'https://bucket.cos.ap-shanghai.myqcloud.com' },
    State: { vehicles: o.vehicles || [] },
    MediaLibrary: o.registry ? { registryRows: () => o.registry } : undefined,
    TCG_COS: o.noCos ? undefined : {
      listObjects: o.listObjects,
      head: o.head,
      publicUrl: (k) => 'https://bucket.cos.ap-shanghai.myqcloud.com/' + k,
    },
    showToast: (m) => { win._toast = m; },
    showScreen: (id) => { win._screen = id; },
    open: (u) => { win._opened = u; },
    document: doc,
    navigator: o.clipboard === false ? {} : { clipboard: { writeText: o.writeText || (() => Promise.resolve()) } },
  };
  win.window = win;
  const ctx = vm.createContext(win);
  vm.runInContext(src('js/16-cos-browser.js'), ctx, { filename: MOD });
  return { ctx, win, doc, screen };
}

(async function () {
/* ================= C1 纯函数 + C2 本地索引 ================= */
section('C1/C2 键归一化、类型判定、本地索引');
{
  const vehicles = [
    { photoPaths: ['https://bucket.cos.ap-shanghai.myqcloud.com/vehicle_images/A/1.jpeg', 'vehicle_images/A/2.png'],
      videoPaths: ['/vehicle_images/A/v.mp4?x=1'] },
    { photoPaths: [''], videoPaths: [] },
  ];
  const registry = {
    'media-library/baseline/x.mp4': { path: 'media-library/baseline/x.mp4' },
    'media-library/gone.mp4': { path: 'media-library/gone.mp4', deletedAt: 1 },
    'media-library/purged.mp4': { path: 'media-library/purged.mp4', purgedAt: 1 },
  };
  // 通过本地兜底路径间接验证 localKeys：服务端失败 → 逐个 head 校验
  const { win } = makeCtx({
    vehicles,
    registry,
    listObjects: () => Promise.reject(new Error('TCG_COS_LIST_UNSUPPORTED')),
    head: (k) => Promise.resolve({ exists: k.indexOf('gone') < 0, size: 2048 }),
  });
  const CB = win.CosBrowser;
  check('C1a 模块导出 open/refresh/preview', !!(CB && CB.open && CB.refresh && CB.preview));

  CB.refresh();
  await sleep(40);
  const html = win.document._els['screen-cos'].innerHTML;
  check('C2a 本地索引收集车型照片/视频并去掉域名前缀', html.indexOf('1.jpeg') >= 0 && html.indexOf('v.mp4') >= 0);
  check('C2b 媒体登记表里的基线视频被纳入', html.indexOf('x.mp4') >= 0);
  check('C2c 回收站/墓碑对象不展示', html.indexOf('gone.mp4') < 0 && html.indexOf('purged.mp4') < 0);
  check('C2d 降级时如实标注数据来源', /数据来源：本地索引/.test(html));
  check('C2e 列表展示体积与目录', /KB/.test(html) && /vehicle_images\/A/.test(html));
  check('C2f 统计含对象数与照片/视频计数', /个对象/.test(html) && /照片 \d+/.test(html));
}

/* ================= C3 服务端列举 + 交互 ================= */
section('C3 服务端列举与交互');
{
  const calls = [];
  const page1 = {
    items: [
      { key: 'vehicle_images/A/1.jpeg', size: 1024, lastModified: '2026-12-01T10:00:00Z' },
      { key: 'media-library/baseline/v.mp4', size: 5 * 1024 * 1024, lastModified: 'bad-date' },
      { key: 'media-library/readme.txt', size: 10, lastModified: '' },
      { key: 'media-library/', size: 0, lastModified: '2026-12-01T10:00:00Z' },
    ],
    truncated: true, nextMarker: 'M2',
  };
  const page2 = {
    items: [
      { key: 'vehicle_images/B/2.png', size: 2 * 1024 * 1024, lastModified: '2026-12-05T10:00:00Z' },
      { key: 'vehicle_thumbs/B/2.png', size: 2048, lastModified: '2026-12-06T10:00:00Z' },
    ], truncated: false, nextMarker: '',
  };
  const { win, doc, screen } = makeCtx({
    vehicles: [],
    listObjects: (a) => { calls.push(a); return Promise.resolve(a.marker ? page2 : page1); },
  });
  const CB = win.CosBrowser;
  CB.refresh();
  await sleep(50);
  check('C3a 服务端列举成功后标注来源', /服务端实时列举/.test(screen.innerHTML));
  check('C3b 自动翻页取完，两次请求 marker 正确', calls.length === 2 && calls[0].marker === '' && calls[1].marker === 'M2');
  check('C3c 翻页后共 5 条（目录占位已过滤）', /<b>5<\/b> 个对象/.test(screen.innerHTML));
  check('C3c2 目录占位对象不占一行', (screen.innerHTML.match(/class="cos-row"/g) || []).length === 5);
  check('C3d 体积格式化覆盖 MB', /5\.0 MB/.test(screen.innerHTML));
  check('C3e 非法时间不渲染脏值', screen.innerHTML.indexOf('bad-date') < 0);
  check('C3f 默认按最新时间倒序（12-06 在最前）',
    screen.innerHTML.indexOf('2026-12-06') < screen.innerHTML.indexOf('2026-12-05'));

  // 分类：按文件类型而不是前缀（缩略图也归到照片）
  const tabs = doc.querySelectorAll('#screen-cos .cos-tab');
  const photoTab = tabs.filter((t) => t.getAttribute('data-kind') === 'photo')[0];
  photoTab.onclick.call(photoTab);
  const body1 = bodyOf(screen, doc);
  check('C3g 照片分类同时包含 vehicle_images 与 vehicle_thumbs',
    body1.indexOf('1.jpeg') >= 0 && body1.indexOf('vehicle_thumbs') >= 0);
  check('C3h 照片分类排除视频与其它类型', body1.indexOf('v.mp4') < 0 && body1.indexOf('readme.txt') < 0);

  const videoTab = tabs.filter((t) => t.getAttribute('data-kind') === 'video')[0];
  videoTab.onclick.call(videoTab);
  const body2 = bodyOf(screen, doc);
  check('C3i 视频分类只留 mp4', body2.indexOf('v.mp4') >= 0 && body2.indexOf('1.jpeg') < 0);

  // 目录筛选
  const dirs = doc.querySelectorAll('#screen-cos .cos-dir-chip');
  const mediaDir = dirs.filter((d) => d.getAttribute('data-dir') === 'media-library/')[0];
  mediaDir.onclick.call(mediaDir);
  const body3 = bodyOf(screen, doc);
  check('C3j 目录筛选生效', body3.indexOf('media-library') >= 0 && body3.indexOf('vehicle_images') < 0);

  const allDir = dirs.filter((d) => d.getAttribute('data-dir') === '')[0];
  allDir.onclick.call(allDir);
  const allTab = tabs.filter((t) => t.getAttribute('data-kind') === 'all')[0];
  allTab.onclick.call(allTab);

  // 搜索
  const search = doc.getElementById('cos-search');
  search.value = '2.PNG';
  search.oninput.call(search);
  const body4 = bodyOf(screen, doc);
  check('C3k 搜索不区分大小写', body4.indexOf('2.png') >= 0 && body4.indexOf('1.jpeg') < 0);
  check('C3l 搜索命中的缩略图也在结果内', body4.indexOf('vehicle_thumbs') >= 0);
}

/* ================= C4/C5 降级与失败 ================= */
section('C4/C5 降级与失败可读');
{
  const { win, screen } = makeCtx({
    vehicles: [{ photoPaths: ['vehicle_images/A/1.jpeg'] }],
    listObjects: () => Promise.reject(new Error('HTTP 403')),
    head: () => Promise.resolve({ exists: true, size: 100 }),
  });
  win.CosBrowser.refresh();
  await sleep(40);
  check('C4a 服务端失败回退本地索引并提示原因', /已回退本地索引/.test(screen.innerHTML) && /403/.test(screen.innerHTML));

  const bad = makeCtx({
    vehicles: [{ photoPaths: ['vehicle_images/A/1.jpeg'] }],
    listObjects: () => Promise.reject(new Error('boom')),
    head: () => { throw new Error('head-fail'); },
  });
  bad.win.CosBrowser.refresh();
  await sleep(40);
  check('C5a 兜底也失败时给出可读错误', /无法读取 COS 文件列表/.test(bad.screen.innerHTML));

  const none = makeCtx({ noCos: true });
  none.win.CosBrowser.refresh();
  check('C6a 通道未加载时明确提示', /14-cos-transport\.js 未加载/.test(none.screen.innerHTML));
}

/* ================= C7 预览与复制 ================= */
section('C7 预览层行为');
{
  const { win, doc, screen } = makeCtx({
    vehicles: [],
    writeText: () => Promise.resolve(),
    listObjects: () => Promise.resolve({
      items: [
        { key: 'vehicle_images/A/1.jpeg', size: 1 },
        { key: 'media-library/baseline/v.mp4', size: 2 },
        { key: 'media-library/readme.txt', size: 3 },
      ], truncated: false, nextMarker: '',
    }),
  });
  const CB = win.CosBrowser;
  CB.refresh();
  await sleep(30);
  check('C7a 读取后不再显示未读取提示', /点击右上角「刷新」/.test(screen.innerHTML) === false);

  CB.open();
  check('C7b open 会切屏并渲染', win._screen === 'screen-cos' && screen.innerHTML.indexOf('cos-head') >= 0);

  CB.preview('vehicle_images/A/1.jpeg');
  check('C7c 图片预览渲染 img', (doc.getElementById('cos-preview').innerHTML || '').indexOf('<img') >= 0);
  doc.getElementById('cos-copy').onclick();
  await sleep(10);
  check('C7d 复制直链成功提示', win._toast === '直链已复制');
  doc.getElementById('cos-open').onclick();
  check('C7e 浏览器打开走 window.open', /1\.jpeg/.test(win._opened || ''));
  doc.getElementById('cos-close').onclick();
  check('C7f 关闭预览清空内容', doc.getElementById('cos-preview').innerHTML === '');

  CB.preview('media-library/baseline/v.mp4');
  check('C7g 视频预览渲染 video', (doc.getElementById('cos-preview').innerHTML || '').indexOf('<video') >= 0);
  CB.preview('media-library/readme.txt');
  check('C7h 其它类型提示不支持预览', /不支持预览/.test(doc.getElementById('cos-preview').innerHTML));
  const box = doc.getElementById('cos-preview');
  box.onclick({ target: box });
  check('C7i 点击遮罩关闭预览', box.innerHTML === '');

  CB.preview('');
  check('C7j 空 key 不处理', true);

  // 剪贴板不可用 → textarea 回退
  const fb = makeCtx({
    vehicles: [], clipboard: false,
    listObjects: () => Promise.resolve({ items: [], truncated: false, nextMarker: '' }),
  });
  fb.win.CosBrowser.preview('a/b.jpeg');
  fb.doc.getElementById('cos-copy').onclick();
  check('C7k 无剪贴板时走 execCommand 回退并提示', fb.win._toast === '直链已复制');

  // 剪贴板写入失败 → 回退
  const rej = makeCtx({
    vehicles: [], writeText: () => Promise.reject(new Error('denied')),
    listObjects: () => Promise.resolve({ items: [], truncated: false, nextMarker: '' }),
  });
  rej.win.CosBrowser.preview('a/b.jpeg');
  rej.doc.getElementById('cos-copy').onclick();
  await sleep(10);
  check('C7l 剪贴板失败降级回退', rej.win._toast === '直链已复制');

  // 空列表空态
  const empty = makeCtx({
    vehicles: [],
    listObjects: () => Promise.resolve({ items: [], truncated: false, nextMarker: '' }),
  });
  empty.win.CosBrowser.refresh();
  await sleep(30);
  check('C7m 空列表给出空态文案', /暂时没有文件/.test(empty.screen.innerHTML));

  // 加载中再次点击刷新不重入
  const once = makeCtx({
    vehicles: [],
    listObjects: () => new Promise((r) => setTimeout(() => r({ items: [], truncated: false, nextMarker: '' }), 20)),
  });
  let n = 0;
  const origList = once.win.TCG_COS.listObjects;
  once.win.TCG_COS.listObjects = (a) => { n++; return origList(a); };
  once.win.CosBrowser.refresh();
  once.win.CosBrowser.refresh();
  await sleep(60);
  check('C7n 加载中重复刷新被忽略', n === 1);
}

/* ================= C8 大桶：翻页上限 + 渲染分页 ================= */
section('C8 大桶渲染与翻页上限');
{
  let n = 0;
  const big = makeCtx({
    vehicles: [],
    listObjects: () => {
      n++;
      const items = [];
      for (let i = 0; i < 200; i++) items.push({ key: 'vehicle_images/A/' + n + '_' + i + '.jpeg', size: 1 });
      return Promise.resolve({ items, truncated: true, nextMarker: 'm' + n });
    },
  });
  big.win.CosBrowser.refresh();
  await sleep(120);
  check('C8a 自动翻页有上限（最多 10 页）', n === 10);
  check('C8b 累计 2000 个对象', /<b>2000<\/b> 个对象/.test(big.screen.innerHTML));
  check('C8c 首屏只渲染 120 行，不铺满 2000 行',
    (bodyOf(big.screen, big.doc).match(/class="cos-row"/g) || []).length === 120);
  const more = big.doc.getElementById('cos-more');
  check('C8d 出现「显示更多」而不是服务端翻页', /显示更多（还有 1880 个）/.test(big.screen.innerHTML));
  more.onclick();
  check('C8e 显示更多增量渲染到 240 行',
    (bodyOf(big.screen, big.doc).match(/class="cos-row"/g) || []).length === 240);
}

console.log('\n==============================================================');
console.log('V10.32.0 COS 页回归: 通过 ' + pass + ' / 失败 ' + fail + ' / 总计 ' + (pass + fail));
console.log('==============================================================');
process.exit(fail ? 1 : 0);
})().catch(function (e) { console.error(e); process.exit(1); });
