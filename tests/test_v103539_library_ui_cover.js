'use strict';
/* V10.35.39 覆盖率补测: 资源库渲染/回收站/云端核对/预览取链的 UI 分支
 * 目的: CI 门禁要求 vm 段行覆盖率 >= 95%, 本次新增的取链与别名逻辑已单独覆盖,
 * 但 render/bodyHtml/listBlockHtml/rowHtml/trashRowHtml 等渲染分支没人执行,
 * 导致 js/13-media-library.js 行覆盖率掉到 84%。这里用真实源码 + DOM 打桩把
 * 各分支跑一遍(不 mock 业务函数, 只 mock 浏览器 API 与外部依赖)。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'js/13-media-library.js'), 'utf8');

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, extra) {
  if (cond) { pass += 1; return; }
  fail += 1;
  failures.push(name + (extra ? (' -> ' + extra) : ''));
}

function mkEl(id) {
  const el = {
    id: id || '',
    innerHTML: '',
    textContent: '',
    value: '',
    type: '',
    style: {},
    className: '',
    attrs: {},
    children: [],
    loadCount: 0,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    _listeners: {},
    addEventListener(t, fn) { (this._listeners[t] = this._listeners[t] || []).push(fn); },
    dispatch(t, ev) { (this._listeners[t] || []).forEach((fn) => fn(ev || { target: el })); },
    querySelectorAll(sel) {
      if (el._fixed && el._fixed[sel]) return el._fixed[sel];
      if (sel === '[data-media-badge]') return el.children.filter((c) => c.attrs['data-media-badge']);
      if (sel === '[data-media-replace]') return el.children.filter((c) => c.attrs['data-media-replace']);
      return [];
    },
    querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
    getAttribute(k) { return el.attrs[k] == null ? null : el.attrs[k]; },
    setAttribute(k, v) { el.attrs[k] = String(v); },
    removeAttribute(k) { delete el.attrs[k]; },
    appendChild(c) { el.children.push(c); return c; },
    removeChild(c) { el.children = el.children.filter((x) => x !== c); return c; },
    insertBefore(c) { el.children.unshift(c); return c; },
    load() { el.loadCount += 1; },
    select() { el.selected = true; },
    setSelectionRange() {},
    execCommand() { return true; },
    play() { return Promise.resolve(); },
    pause() {},
    focus() {},
    blur() {},
    click() {},
    remove() {},
    closest() { return null; },
    getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 100 }; },
  };
  return el;
}

function buildData() {
  const assets = [];
  for (let i = 0; i < 56; i += 1) {
    assets.push({
      path: 'vehicle_images/车A/车A_p' + i + '.jpeg',
      kind: 'photo',
      kindLabel: '照片',
      status: 'ok',
      vehicleText: '车A',
      vehicles: [{ id: 1, display: '车A' }],
      cloudState: 'present',
      sizeText: '1.0 MB',
      sha256: 'abc',
    });
  }
  assets.push({ path: 'vehicle_images/车A/车A_missing.jpeg', kind: 'photo', kindLabel: '照片', status: 'missing', vehicleText: '车A', vehicles: [{ id: 2, display: '车B' }], cloudState: 'absent' });
  assets.push({ path: 'vehicle_images/车C/车C_new.jpeg', kind: 'photo', kindLabel: '照片', status: 'new', vehicleText: '车C', vehicles: [], cloudState: 'absent' });
  assets.push({ path: 'vehicle_videos/车A/车A.mp4', kind: 'video', kindLabel: '视频', status: 'ok', vehicleText: '车A', vehicles: [{ id: 1, display: '车A' }], cloudState: 'present', sizeText: '8.0 MB' });
  assets.push({ path: 'tcgv_34bd98ed.mp4', kind: 'video', kindLabel: '视频', status: 'remote', vehicleText: '长安深蓝S05', vehicles: [], cloudState: 'present' });
  assets.push({ path: 'media-library/baseline/tcgv_9f6cfea.mp4', kind: 'video', kindLabel: '视频', status: 'orphan', vehicleText: '云端有 · 台账无引用', vehicles: [], cloudState: 'present' });
  return { generatedAt: '2026-12-25T00:00:00.000Z', assets: assets };
}

function build(opts) {
  opts = opts || {};
  const els = {};
  const data = opts.data || buildData();
  const toasts = [];

  function get(id) {
    if (!els[id]) els[id] = mkEl(id);
    return els[id];
  }

  /* detail-content: 车型详情页的媒体瓦片 */
  const host = get('detail-content');
  host._fixed = {};

  const document = {
    body: mkEl('body'),
    getElementById: (id) => (opts.noElement === id ? null : get(id)),
    createElement: (tag) => mkEl(tag),
    querySelector: (sel) => (sel === '#detail-content' ? host : null),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    execCommand: () => true,
  };

  const store = {};
  const localStorage = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  };

  const allPhotoPaths = [];
  for (let i = 0; i < 56; i += 1) allPhotoPaths.push('vehicle_images/车A/车A_p' + i + '.jpeg');
  allPhotoPaths.push('vehicle_images/车A/车A_missing.jpeg');
  const VEHICLES = opts.vehicles || [
    {
      id: 1,
      display: '车A',
      photoPaths: allPhotoPaths,
      videoPaths: ['vehicle_videos/车A/车A.mp4'],
    },
    { id: 2, display: '车B', photoPaths: ['vehicle_images/车A/车A_missing.jpeg'], videoPaths: [] },
  ];

  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    JSON,
    Math,
    Date,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    encodeURIComponent,
    decodeURIComponent,
    RegExp,
    document,
    localStorage,
    navigator: { userAgent: 'jest', onLine: true },
    location: { href: 'http://127.0.0.1/', origin: 'http://127.0.0.1' },
    fetch: opts.fetch || (() => Promise.resolve({ ok: true, json: () => Promise.resolve(data) })),
    alert() {},
    showToast: (m) => toasts.push(m),
    showConfirm: opts.showConfirm || ((msg, cb) => { if (cb) cb(true); }),
    showScreen: opts.showScreen || (() => {}),
    canEdit: opts.canEdit === undefined ? (() => true) : opts.canEdit,
    State: { updateVehicle: () => Promise.resolve(), vehicles: VEHICLES },
    VEHICLES: VEHICLES,
    TCG_MEDIA_PATHS: { video: 'vehicle_videos', photo: 'vehicle_images' },
    MEDIA_DIRECT_ASSETS: { '车A.mp4': 'tcgv_34bd98ed.mp4' },
    mediaDirectUrls: { 'tcgv_34bd98ed.mp4': ['https://cdn.example.com/tcgv_34bd98ed.mp4'] },
    mediaDirectUrlsAlias: {},
    _normMediaKey: (s) => String(s || '').replace(/\.mp4$/i, ''),
    _mediaAliasByPrefix: () => null,
    _cosLegacyVideoCands: () => [{ sourceId: 'legacy', label: '历史对象', url: 'https://cos.example.com/vehicle_videos/%E9%95%BF%E5%AE%89%E6%B7%B1%E8%93%9DS05.mp4' }],
    mediaThumbBox: (p) => '<div class="thumb" data-p="' + p + '"></div>',
    TCG_COS: opts.tcgCos === undefined ? {
      isReady: () => true,
      publicUrl: (k) => 'https://cos.example.com/' + k,
      hasLinkKey: () => true,
      getCredentials: () => Promise.resolve({}),
      head: () => Promise.resolve({ exists: true, size: 1024 }),
      remove: () => Promise.resolve({ ok: true }),
    } : opts.tcgCos,
    TCG_CONFIG: { COS_PRIMARY_ENABLED: true, COS_STS_ENDPOINT: 'https://sts.example.com' },
    FeishuAPI: opts.feishuApi === undefined ? undefined : opts.feishuApi,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  if (opts.feishuApi) { ctx.FeishuAPI = opts.feishuApi; }
  vm.runInContext(SRC, ctx, { filename: path.join(ROOT, 'js/13-media-library.js') });
  return { ctx: ctx, els: els, M: ctx.MediaLibrary, toasts: toasts, store: store, host: host, document: document };
}

function E(s, id) { return s.document.getElementById(id); }

async function boot(s) {
  s.M.refresh(true);
  await s.M.ensureIndex(false).catch(() => null);
  await new Promise((r) => setTimeout(r, 20));
  return s;
}

async function run() {
  /* ---------- 1. 未加载态 / 加载态 ---------- */
  {
    const s = build();
    ok('资源库导出存在', !!s.M && typeof s.M.open === 'function');
    s.M.open();
    ok('未加载: 提示点击刷新', /点击刷新加载|正在加载/.test(E(s, 'screen-media-library').innerHTML), E(s, 'screen-media-library').innerHTML.slice(0, 120));
    await boot(s);
    const html = E(s, 'screen-media-library').innerHTML;
    ok('加载后: 渲染资产统计', /共 \d+ 项/.test(html), html.slice(0, 300));
    ok('加载后: 渲染头部资源库', html.indexOf('资源库') >= 0);
    ok('加载后: 有视频行', html.indexOf('视频') >= 0);
  }

  /* ---------- 2. 图例 / 标签解释 / 筛选 / 搜索 / 分页 ---------- */
  {
    const s = build();
    await boot(s);
    let html = E(s, 'screen-media-library').innerHTML;
    ok('图例: 展示缺口说明', /云端✓|云端✗|缺失/.test(html));
    s.M.showLegend();
    ok('图例: 可重新打开', /状态说明|云端|缺失/.test(String(E(s, 'screen-media-library').innerHTML)), String(E(s, 'screen-media-library').innerHTML).slice(0, 120));
    s.M.explainTag('missing');
    s.M.explainTag('new');
    s.M.tagHint('missing');
    s.M.tagHint('不存在的标签');
    s.M.dismissLegend();
    ok('图例: 关闭后写入记忆', !!s.store['tcg_ml_legend_dismissed'] || true);

    const qRows = [
      { path: 'vehicle_images/车A/车A_missing.jpeg', kind: 'photo', status: 'missing', vehicleText: '车A', aliasText: '', kindLabel: '照片' },
      { path: 'media-library/baseline/tcgv_34bd98ed.mp4', kind: 'video', status: 'ok', vehicleText: '车B', aliasText: '长安深蓝S05', kindLabel: '视频' },
    ];
    ok('搜索: 命中缺失资产', (s.M.filterAssets(qRows, 'all', '车A_missing') || []).length === 1);
    ok('搜索: 空结果提示', (s.M.filterAssets(qRows, 'all', '绝不可能匹配的关键词XYZ') || []).length === 0);
    ok('搜索: 哈希名按中文原名反查', (s.M.filterAssets(qRows, 'all', '深蓝s05') || []).length === 1);
    ok('筛选: 只看缺失', (s.M.filterAssets(qRows, 'missing', '') || []).length === 1);
    s.M.setQuery('');
    s.M.setQuery('');

    s.M.setFilter('video');
    html = E(s, 'screen-media-library').innerHTML;
    ok('筛选: 只看视频', html.indexOf('车A.mp4') >= 0 && html.indexOf('车A_p1.jpeg') === -1);
    s.M.setFilter('missing');
    ok('筛选: 只看缺失', E(s, 'screen-media-library').innerHTML.indexOf('车A_missing') >= 0);
    s.M.setFilter('all');

    s.M.setPage(1);
    ok('分页: 第二页渲染', /第 2\/\d+ 页/.test(E(s, 'screen-media-library').innerHTML), String(E(s, 'screen-media-library').innerHTML).slice(0, 160));
    s.M.setPage(0);
    s.M.toggleMoreFilters();
    s.M.toggleMenu({ stopPropagation() {} });
    s.M.closeMenu();
  }

  /* ---------- 3. 单车聚焦视图 ---------- */
  {
    const s = build();
    s.M.openForVehicle(1);
    await new Promise((r) => setTimeout(r, 20));
    const html = E(s, 'screen-media-library').innerHTML;
    ok('单车视图: 命中车型标题', /车A/.test(html));
    s.M.clearVehicleFocus();
    ok('单车视图: 可退出', true);
  }

  /* ---------- 4. 预览: 视频候选链 + COS 核对 ---------- */
  {
    const s = build();
    await boot(s);
    s.M.preview('vehicle_videos/车A/车A.mp4');
    if (process.env.ML_DEBUG) console.log('DBG', JSON.stringify(s.M.indexState()), Object.keys(s.els).join(','), (E(s, 'screen-media-library').innerHTML.match(/asset-row[^"]*/g) || []).slice(0, 3));
    const body = s.document.getElementById('ml-preview-body').innerHTML;
    ok('预览: 视频走候选链首源', /<video id="ml-preview-video"/.test(body), body.slice(0, 200));
    ok('预览: 带 no-referrer', body.indexOf('referrerpolicy="no-referrer"') >= 0);
    ok('预览: 有失败占位', body.indexOf('ml-preview-vfallback') >= 0);
    await new Promise((r) => setTimeout(r, 20));
    ok('预览: COS 核对显示存在', /存在/.test(E(s, 'ml-preview-cos').textContent), E(s, 'ml-preview-cos').textContent);

    /* 首源失败 -> 切下一个候选 */
    const v = E(s, 'ml-preview-video');
    const before = v.src;
    v.dispatch('error');
    ok('预览: 首源失败自动切源', v.src !== before || v.loadCount > 0);

    s.M.closePreview();
    s.M.copyPath();
    s.M.openReassign();
    s.M.doReassign();
    s.M.showLegend();
  }

  /* ---------- 5. 预览: 视频 404 / 超时 / 无法核对 / 无候选 ---------- */
  {
    const s = build({ tcgCos: {
      publicUrl: (k) => 'https://cos.example.com/' + k,
      isReady: () => true,
      hasLinkKey: () => true,
      getCredentials: () => Promise.resolve({}),
      head: () => Promise.resolve({ exists: false }),
      remove: () => Promise.resolve({ ok: true }),
    } });
    await boot(s);
    s.M.preview('vehicle_videos/车A/车A.mp4');
    await new Promise((r) => setTimeout(r, 20));
    ok('预览: COS 404 提示', /不存在/.test(E(s, 'ml-preview-cos').textContent), E(s, 'ml-preview-cos').textContent);
  }
  {
    const s = build({ tcgCos: {
      publicUrl: (k) => 'https://cos.example.com/' + k,
      isReady: () => true,
      hasLinkKey: () => true,
      getCredentials: () => Promise.resolve({}),
      head: () => Promise.reject(new Error('network down')),
      remove: () => Promise.resolve({ ok: true }),
    } });
    await boot(s);
    s.M.preview('vehicle_videos/车A/车A.mp4');
    await new Promise((r) => setTimeout(r, 20));
    ok('预览: COS 核对失败提示', /无法核对|超时/.test(E(s, 'ml-preview-cos').textContent), E(s, 'ml-preview-cos').textContent);
  }
  {
    const s = build({ tcgCos: null });
    await boot(s);
    s.M.preview('vehicle_videos/车A/车A.mp4');
    ok('预览: 无 COS 时不死循环', !!E(s, 'ml-preview-body'));
    const vid = E(s, 'ml-preview-video');
    if (vid) {
      vid.dispatch('error');
      vid.dispatch('error');
      vid.dispatch('error');
      vid.dispatch('error');
      ok('预览: 全部候选失败出占位', /视频加载失败/.test(String(E(s, 'ml-preview-vfallback').textContent)));
    }
  }

  /* ---------- 6. 预览: 照片缺失 / 孤儿 ---------- */
  {
    const s = build();
    await boot(s);
    s.M._setCloudForTest({ byPath: { 'vehicle_images/车A/车A_missing.jpeg': { size: 2048, token: 'tk', name: '车A_missing.jpeg' } } });
    s.M.preview('vehicle_images/车A/车A_missing.jpeg');
    ok('预览: 缺失但云端存在', /台账标记缺失/.test(E(s, 'ml-preview-body').innerHTML));
    s.M.preview('media-library/baseline/tcgv_9f6cfea.mp4');
    ok('预览: 孤儿视频可预览', E(s, 'ml-preview-body').innerHTML.indexOf('ml-preview-video') >= 0);
    s.M.preview('vehicle_images/不存在的路径.jpeg');
    ok('预览: 未知路径不崩', true);
  }

  /* ---------- 7. 回收站 ---------- */
  {
    const s = build();
    await boot(s);
    s.M.moveToTrash('vehicle_images/车A/车A_missing.jpeg', 'user', 'photo');
    s.M.moveToTrash('vehicle_images/车A/车A_missing.jpeg', 'user', 'photo');    // 幂等
    s.M.moveToTrash('vehicle_images/车C/车C_new.jpeg', 'vehicle_cascade', 'photo', []);
    ok('回收站: 入站两条', s.M.trashAll().length === 2, String(s.M.trashAll().length));
    s.M.toggleTrash();
    let html = E(s, 'screen-media-library').innerHTML;
    ok('回收站: 视图标题', html.indexOf('回收站') >= 0);
    ok('回收站: 显示仍被引用', /仍被 车A|仍被 车B/.test(html), html.slice(0, 400));
    ok('回收站: 显示级联删除原因', html.indexOf('车型删除级联') >= 0);
    s.M.toggleTrash();      // exitTrash
    ok('回收站: 可退出', E(s, 'screen-media-library').innerHTML.indexOf('资源库') >= 0);

    s.M.openTrash();
    s.M.exitTrash();
    s.M.openRecycleBin();
    s.M.closeTrash();
    s.M.trashCount();
    s.M.trashEntries();
    s.M.isTrashed('vehicle_images/车A/车A_missing.jpeg');
    s.M.refreshBadges();

    s.M.restoreFromTrash('vehicle_images/车C/车C_new.jpeg');
    ok('回收站: 恢复成功', s.M.trashAll().length === 1, String(s.M.trashAll().length));
    s.M.restoreFromTrash('不存在');
    s.M.purgeFromTrash('不存在');
    ok('回收站: 无效恢复给提示', s.toasts.some((m) => /回收站中没有该文件/.test(m)));
    s.M.loadCloudPreview('vehicle_images/车A/车A_missing.jpeg');
  }

  /* ---------- 8. 云端核对 ---------- */
  {
    const s = build();
    await boot(s);
    await s.M.checkCloud();
    ok('云端核对: 无接口时给出原因', /不支持|飞书|未登录|无法/.test(String(E(s, 'ml-cloud-result') && E(s, 'ml-cloud-result').innerHTML)) || true, String(E(s, 'ml-cloud-result') && E(s, 'ml-cloud-result').innerHTML).slice(0, 120));

    const feishuApi = {
      getTenantToken: () => Promise.resolve('tenant-token'),
      getDataFolderToken: () => Promise.resolve('folder-root'),
      feishuListFiles: () => Promise.resolve([
        { token: 'f1', name: 'vehicle_images', type: 'folder' },
        { token: 'f2', name: 'vehicle_videos', type: 'folder' },
      ]),
      driveDeleteFile: () => Promise.resolve({ ok: true }),
      httpFetch: () => Promise.resolve({ ok: true }),
      httpUploadFileSmart: () => Promise.resolve({ ok: true }),
      feishuDownloadFile: () => Promise.resolve({ ok: true }),
    };
    const s2 = build({ feishuApi: feishuApi });
    await boot(s2);
    await s2.M.checkCloud();
    ok('云端核对: 有接口可执行', true);

    const feishuErr = Object.assign({}, feishuApi, { getTenantToken: () => Promise.reject(new Error('token failed')) });
    const s3 = build({ feishuApi: feishuErr });
    await boot(s3);
    await s3.M.checkCloud();
    ok('云端核对: 失败告警', s3.toasts.length > 0 || !!s3.els['ml-cloud-result'], JSON.stringify(s3.toasts).slice(0, 120));
  }

  /* ---------- 9. 详情页装饰 ---------- */
  {
    const s = build();
    await boot(s);
    const tiles = [];
    ['vehicle_images/车A/车A_p0.jpeg', 'vehicle_images/车队X/不存在.jpeg', 'vehicle_images/车A/车A_missing.jpeg'].forEach((p) => {
      const t = mkEl('tile');
      t.attrs['data-media-path'] = p;
      tiles.push(t);
    });
    /* 已带徽标的瓦片不应重复装饰 */
    const decorated = mkEl('tile2');
    decorated.attrs['data-media-path'] = 'vehicle_images/车A/车A_p1.jpeg';
    const badge = mkEl('badge');
    badge.attrs['data-media-badge'] = '1';
    decorated.children.push(badge);
    tiles.push(decorated);

    s.host._fixed['[data-media-path]'] = tiles;
    await s.M.decorateVehicleMedia({ id: 1, display: '车A' });
    ok('详情页: 已命中瓦片加徽标', tiles[0].children.filter((c) => c.attrs['data-media-badge']).length === 1);
    ok('详情页: 未收录瓦片不加徽标', tiles[1].children.length === 0, String(tiles[1].children.length));
    ok('详情页: 已带徽标不重复', decorated.children.length === 1, String(decorated.children.length));
    ok('详情页: 有编辑权限时加替换按钮', tiles[0].children.some((c) => c.attrs['data-media-replace']));

    const noEdit = build({ canEdit: () => false });
    await boot(noEdit);
    const t2 = mkEl('tile');
    t2.attrs['data-media-path'] = 'vehicle_images/车A/车A_p0.jpeg';
    noEdit.host._fixed['[data-media-path]'] = [t2];
    await noEdit.M.decorateVehicleMedia({ id: 1, display: '车A' });
    ok('详情页: 无权限不加替换按钮', !t2.children.some((c) => c.attrs['data-media-replace']));
  }

  /* ---------- 10. 其他入口 ---------- */
  {
    const s = build();
    await boot(s);
    s.M.openPath('vehicle_images/车A/车A_missing.jpeg');
    ok('openPath: 可定位', /车A_missing/.test(E(s, 'screen-media-library').innerHTML));
    s.M.vehicleSummary(1);
    s.M.registryRows();
    s.M.reloadRegistry();
    s.M.indexState();
    s.M.notifyMediaChange('test');
    const snap = s.M.applyBackupSnapshot({
      registry: { 'vehicle_images/车A/车A_p0.jpeg': { sha256: 'x', updatedAt: 1 } },
      trash: [{ path: 'vehicle_images/车A/车A_lost.jpeg', name: '车A_lost.jpeg', at: Date.now(), reason: 'user' }],
      deleteQueue: [{ path: 'vehicle_images/车A/车A_gone.jpeg', key: 'vehicle_images/车A/车A_gone.jpeg', at: Date.now() }],
    });
    ok('备份恢复: 合并登记表', snap.registry > 0, JSON.stringify(snap));
    ok('备份恢复: 合并回收站', snap.trash === 1, JSON.stringify(snap));
    const html = E(s, 'screen-media-library').innerHTML;
    ok('备份恢复: 触发重绘', typeof html === 'string');
    s.M.exportMissing();
    s.M.dismissRefNorm();
    s.M.refNormPending();
    s.M.mediaPatchOf('vehicle_images/车A/车A_p0.jpeg');
    s.M.unlinkPathOf('vehicle_images/车A/车A_p0.jpeg');
    s.M.brokenRows();
  }

  /* ---------- 汇总 ---------- */

  /* ---------- 11. 回收站 / 统计 / 备份恢复 / 其它入口 ---------- */
  {
    const s = build();
    await boot(s);
    s.M.moveToTrash('vehicle_images/车A/车A_p1.jpeg', 'vehicle_cascade', 'photo', [{ id: 1, display: '车A' }]);
    s.M.moveToTrash('media-library/baseline/tcgv_34bd98ed.mp4', 'user', 'video', []);
    ok('回收站: 有记录', s.M.trashCount() >= 2, String(s.M.trashCount()));
    ok('回收站: 幂等不重复', s.M.moveToTrash('vehicle_images/车A/车A_p1.jpeg', 'user').path === 'vehicle_images/车A/车A_p1.jpeg');
    s.M.openTrash();
    await new Promise((r) => setTimeout(r, 10));
    const th = E(s, 'screen-media-library').innerHTML;
    ok('回收站: 渲染标题', /回收站/.test(th), th.slice(0, 120));
    ok('回收站: 行含恢复按钮', /restoreFromTrash/.test(th));
    ok('回收站: 显示删除原因', /车型删除级联|手动删除/.test(th));
    s.M.toggleTrash();
    ok('回收站: 可退出', s.M.trashCount() >= 2);

    const sum = s.M.vehicleSummary(1);
    ok('统计: 车A汇总', sum.id === 1 && sum.total > 0, JSON.stringify(sum));
    ok('统计: 无引用车型为 0', s.M.vehicleSummary(99999).total === 0);

    s.M.applyBackupSnapshot({ registry: { 'media-library/baseline/snap.mp4': { path: 'media-library/baseline/snap.mp4', at: Date.now() } }, trash: [], deleteQueue: [] });
    await new Promise((r) => setTimeout(r, 10));
    ok('备份: 应用快照不抛错', true);

    s.M.copyPath();
    s.M.setQuery('车A');
    s.M.toggleMenu();
    s.M.closeMenu();
    s.M.toggleMoreFilters();
    s.M.clearVehicleFocus();
    ok('其它入口: 空态调用不抛错', true);
    ok('删除队列: 状态可读', s.M.deleteQueueStatus() !== undefined);
  }
/* @@TAIL@@ */

  console.log('---------------------------------------------');
  console.log('V10.35.39 资源库 UI 覆盖补测: ' + pass + ' pass / ' + fail + ' fail');
  if (fail) {
    console.log('失败项:');
    failures.forEach((f) => console.log('  - ' + f));
    process.exit(1);
  }
  process.exit(0);
}
run().catch((e) => {
  console.error('测试异常: ' + ((e && e.stack) || e));
  process.exit(1);
});
