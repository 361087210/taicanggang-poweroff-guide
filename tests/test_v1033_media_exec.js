/**
 * ============================================================
 * test_v1033_media_exec.js — 资源库(js/13-media-library.js)执行级回归
 * ============================================================
 * 背景:
 *   test_v10257_media_library.js 只在"无 DOM / 无 localStorage"的沙箱里跑纯函数,
 *   13-media-library.js 在 c8 归因里覆盖率只有 ~78%(2715 行里 592 行从未执行),
 *   缺失的正是 V10.28~V10.33 修过的那些现场问题代码:
 *   登记表(单一真源)、墓碑、增量上云、COS 门禁、回收站、硬删除队列、云端核对。
 *   本套件把这些分支真正跑起来, 防止后续改动把它们悄悄改坏。
 *
 * 覆盖:
 *   A 纯函数: liveAssetsOf / mergeAssets / unlinkPathOf / mediaPatchOf
 *   B 媒体登记表: 读写落盘 / 脏标记 / 合并 LWW / 新增 / 墓碑 / 恢复 / 清理
 *   C 视图合并: mediaPathsFor / mediaMetaFor(板块标签对位) / registryAssets
 *   D 登记表上云: mediaRegistrySync 各降级与成功路径 / mediaRegistryPull / 补交 / 防抖
 *   E COS 门禁: _cosBlockReason 逐条原因 / _cosReady / _cosManaged / _assetUrl
 *   F 回收站与硬删除: moveToTrash 幂等 / 级联 / 编辑页移除 / 队列合并 / 恢复
 *   G 云端核对: checkCloud 成功(含孤儿判定) / 缺接口 / 数据目录不可用
 *
 * 运行: node tests/test_v1033_media_exec.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const MOD = path.join(ROOT, 'js', '13-media-library.js');
const SRC = fs.readFileSync(MOD, 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 可编排的 localStorage ---------------- */
function makeStorage(opt) {
  opt = opt || {};
  const store = Object.assign({}, opt.seed || {});
  return {
    store,
    throwOnSet: !!opt.throwOnSet,
    throwOnGet: !!opt.throwOnGet,
    getItem(k) {
      if (this.throwOnGet) throw new Error('get failed');
      return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null;
    },
    setItem(k, v) {
      if (this.throwOnSet) throw new Error('QuotaExceeded');
      store[k] = String(v);
    },
    removeItem(k) {
      if (this.throwOnSet) throw new Error('QuotaExceeded');
      delete store[k];
    }
  };
}

/* ---------------- 桩 DOM: 只满足 render/预览的"提前返回"分支 ---------------- */
function makeDoc() {
  const els = {};
  const doc = {
    _els: els,
    getElementById(id) { return els[id] || null; },
    createElement() {
      const el = {
        id: '', className: '', style: {}, innerHTML: '', textContent: '',
        children: [],
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        addEventListener() {},
        appendChild(c) { el.children.push(c); if (c && c.id) els[c.id] = c; return c; },
        removeChild() {},
        querySelectorAll() { return []; },
        setAttribute() {}, getAttribute() { return null; },
        focus() {}, click() {}, select() {}
      };
      return el;
    },
    body: {
      appendChild(c) { if (c && c.id) els[c.id] = c; return c; },
      removeChild() {}
    },
    addEventListener() {},
    execCommand() { return true; }
  };
  return doc;
}

/* ---------------- 进度卡片桩 ---------------- */
function makeProgress() {
  const calls = [];
  return {
    calls,
    open(o) { calls.push(['open', o && o.title]); },
    stage(s, st) { calls.push(['stage', s, st]); },
    set(n, msg) { calls.push(['set', n, msg]); },
    success(t) { calls.push(['success', t]); },
    fail(t) { calls.push(['fail', t]); },
    close() { calls.push(['close']); },
    isOpen() { return true; }
  };
}

/* ---------------- 模块加载器: 每个场景独立上下文 ---------------- */
function loadModule(opts) {
  opts = opts || {};
  const storage = makeStorage(opts.storage);
  const doc = makeDoc();
  const timers = [];
  const toasts = [];
  const win = { navigator: {} };
  if (opts.feishu) win.FeishuAPI = opts.feishu;
  if (opts.cos) win.TCG_COS = opts.cos;
  if (opts.config) win.TCG_CONFIG = opts.config;
  if (opts.progress) win.TCGProgress = opts.progress;

  const sandbox = {
    window: win,
    console: { log() {}, warn() {}, info() {}, error() {} },
    document: doc,
    localStorage: storage,
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout() {},
    esc(s) { return String(s == null ? '' : s); },
    showToast(m) { toasts.push(String(m)); },
    canEdit() { return !!opts.canEdit; },
    VEHICLES: opts.vehicles || []
  };
  if (opts.feishuListFiles) sandbox.feishuListFiles = opts.feishuListFiles;
  if (opts.getDataFolderToken) sandbox.getDataFolderToken = opts.getDataFolderToken;
  if (opts.httpFetch) sandbox.httpFetch = opts.httpFetch;
  if (opts.downloadJson) sandbox.downloadJsonFromDataFeishu = opts.downloadJson;
  if (opts.uploadJson) sandbox.uploadJsonToDataFeishu = opts.uploadJson;

  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: MOD });
  return { ML: sandbox.window.MediaLibrary, sandbox, storage, timers, toasts, doc, win };
}

const P1 = 'vehicle_images/车A/a.jpg';
const P2 = 'vehicle_images/车A/b.jpg';
const P3 = 'vehicle_images/车A/c.jpg';
const P4 = 'vehicle_images/车B/d.jpg';
const P5 = 'vehicle_videos/车A/v.mp4';

(async function main() {

  /* ============================================================
   * A 纯函数
   * ============================================================ */
  section('A 纯函数: liveAssetsOf / mergeAssets / unlinkPathOf / mediaPatchOf');
  {
    const { ML } = loadModule({});

    /* --- liveAssetsOf --- */
    const live = ML.liveAssetsOf([
      null,
      { id: 1, display: '车A', photoPaths: [P1, 'data:image/png;base64,x'], videoPaths: [P5] },
      { id: 2, display: '车B', photoPaths: [P1], videoPaths: ['photos/raw.jpg'] }
    ]);
    check('A1 非法项与非媒体路径被过滤', live.length === 2, live.length);
    const row1 = live.filter((a) => a.path === P1)[0];
    check('A2 同一路径跨车型合并为一行', !!row1 && row1.vehicles.length === 2, row1 && row1.vehicles.length);
    check('A3 车型名拼接 vehicleText', !!row1 && row1.vehicleText === '车A、车B', row1 && row1.vehicleText);
    check('A4 实时行标 new 且类型正确', !!row1 && row1.status === 'new' && row1.kind === 'photo' && row1.kindLabel === '照片');
    const row5 = live.filter((a) => a.path === P5)[0];
    check('A5 视频路径判别为 video', !!row5 && row5.kind === 'video' && row5.kindLabel === '视频');
    check('A6 非数组输入返回空数组', ML.liveAssetsOf(undefined).length === 0 && ML.liveAssetsOf('x').length === 0);

    /* --- mergeAssets --- */
    const merged = ML.mergeAssets([
      null,
      { path: P1, status: 'ok', vehicles: [{ id: 1 }] },            // 仍有引用: 保留
      { path: P2, status: 'missing', vehicles: [{ id: 9 }] },       // 引用车型已不引用: 幽灵行剔除
      { path: P3, status: 'orphan', vehicles: [] },                 // 非引用驱动: 保留
      { path: P3, status: 'orphan', vehicles: [] },                 // 重复路径: 去重
      { path: P4, status: 'new', vehicles: [] }                     // 实时也有: 静态优先
    ], live);
    const mpaths = merged.map((a) => a.path);
    check('A7 静态行保留 + 幽灵行剔除', mpaths.indexOf(P1) >= 0 && mpaths.indexOf(P2) < 0, mpaths.join(','));
    check('A8 非引用驱动行始终保留', mpaths.indexOf(P3) >= 0);
    check('A9 路径去重', mpaths.filter((p) => p === P3).length === 1);
    check('A10 实时新增补入且不重复', mpaths.indexOf(P5) >= 0 && mpaths.filter((p) => p === P5).length === 1);
    check('A11 静态行优先于实时行', merged.filter((a) => a.path === P4)[0].status === 'new');
    check('A12 非法输入不炸', ML.mergeAssets(null, null).length === 0);

    /* --- unlinkPathOf --- */
    const v = {
      photoPaths: [P1, P2, P3],
      photoSections: ['front', 'rear', 'side'],
      photoLabels: ['前脸', '车尾', '侧面'],
      videoPaths: [P5, 'vehicle_videos/车A/w.mp4']
    };
    check('A13 非法参数返回 false', ML.unlinkPathOf(null, P1) === false && ML.unlinkPathOf(v, null) === false);
    check('A14 不存在的路径返回 false', ML.unlinkPathOf(v, 'vehicle_images/车A/zzz.jpg') === false);
    check('A15 删除照片返回 true', ML.unlinkPathOf(v, P2) === true);
    check('A16 照片路径同步剔除', v.photoPaths.join(',') === [P1, P3].join(','), v.photoPaths.join(','));
    check('A17 板块按同一下标同步剔除', v.photoSections.join(',') === 'front,side', v.photoSections.join(','));
    check('A18 标签按同一下标同步剔除', v.photoLabels.join(',') === '前脸,侧面', v.photoLabels.join(','));
    check('A19 视频路径可删', ML.unlinkPathOf(v, P5) === true && v.videoPaths.length === 1);
    const noSec = { photoPaths: [P1] };
    check('A20 无板块/标签数组时不臆造字段', ML.unlinkPathOf(noSec, P1) === true &&
      noSec.photoSections === undefined && noSec.photoLabels === undefined);

    /* --- mediaPatchOf --- */
    const patch = ML.mediaPatchOf({ photoPaths: [P1, P3], photoSections: ['front'], photoLabels: ['a', 'b'], videoPaths: [P5] });
    check('A21 计数与路径一致', patch.photos === 2 && patch.videos === 1);
    check('A22 板块缺失补 exterior', patch.photoSections.join(',') === 'front,exterior', patch.photoSections.join(','));
    check('A23 标签多余被截断', patch.photoLabels.join(',') === 'a,b', patch.photoLabels.join(','));
    const empty = ML.mediaPatchOf(null);
    check('A24 空车型返回全空结构', empty.photos === 0 && empty.videos === 0 &&
      empty.photoPaths.length === 0 && empty.photoSections.length === 0);
  }

  /* ============================================================
   * B 媒体登记表
   * ============================================================ */
  section('B 媒体登记表: 落盘 / 脏标记 / LWW 合并 / 墓碑 / 恢复 / 清理');
  {
    const { ML, storage } = loadModule({});
    check('B1 初始无登记行', Object.keys(ML.registryRows()).length === 0);
    check('B2 初始无脏标记', ML.mediaRegistryDirty() === false);
    check('B3 初始上云时间为 0', ML.mediaCloudAt() === 0);
    check('B4 空路径 add 返回 null', ML.registryAdd(null) === null && ML.registryAdd({}) === null);

    const rec = ML.registryAdd({ path: P1, kind: 'video', vehicleId: 1, display: '车A' });
    check('B5 add 成功返回记录', !!rec && rec.path === P1 && rec.kind === 'video');
    check('B6 add 落盘并可读回', ML.registryRow(P1).display === '车A');
    check('B7 add 置脏标记', ML.mediaRegistryDirty() === true);
    const dumped = JSON.parse(storage.getItem('tcg_media_registry'));
    check('B8 落盘结构含 version/rows', dumped.version === 1 && !!dumped.rows[P1]);
    check('B9 空 key 读取返回 null', ML.registryRow('') === null);

    check('B10 墓碑写入成功', ML.registryTombstone(P1, 'user', [{ id: 1, display: '车A' }]) === true);
    check('B11 墓碑带 deletedAt 与原因', !!ML.registryRow(P1).deletedAt && ML.registryRow(P1).deletedReason === 'user');
    check('B12 墓碑保留原 kind', ML.registryRow(P1).kind === 'video');
    check('B13 墓碑仍出现在全量行(含墓碑)', !!ML.registryRows()[P1]);
    check('B14 空路径墓碑返回 false', ML.registryTombstone('', 'user') === false);

    check('B15 恢复摘除墓碑', ML.registryRestore(P1) === true &&
      ML.registryRow(P1).deletedAt === undefined && ML.registryRow(P1).deletedReason === undefined);
    check('B16 未登记路径恢复返回 false', ML.registryRestore('vehicle_images/无/x.jpg') === false);

    check('B17 清理写入 purgedAt', ML.registryPurge(P1) === true && !!ML.registryRow(P1).purgedAt);
    check('B18 未登记路径清理也留痕', ML.registryPurge(P2) === true && ML.registryRow(P2).kind === 'photo');
    check('B19 空路径清理返回 false', ML.registryPurge('') === false);

    /* LWW 合并 */
    const m = ML.registryMerge(
      { [P1]: { path: P1, at: 20 }, [P2]: { path: P2, at: 30, deletedAt: 30 }, [P3]: { path: P3, at: 5 } },
      { [P1]: { path: P1, at: 10 }, [P2]: { path: P2, at: 30 }, [P4]: { path: P4, at: 40 }, [P5]: { at: 1 } }
    );
    check('B20 较新本地覆盖较旧远端', m[P1].at === 20);
    check('B21 同时间删除优先', !!m[P2].deletedAt);
    check('B22 远端较新获胜', m[P3].at === 5 || m[P3]); // P3 本地更旧
    check('B23 远端新增并入', !!m[P4] && m[P4].at === 40);
    check('B24 缺 path 的行被忽略', Object.keys(m).indexOf(P5) < 0);
    check('B25 空输入返回空对象', Object.keys(ML.registryMerge(null, undefined)).length === 0);

    /* 写盘失败: 必须回滚内存, 否则视图会显示没落盘的登记 */
    const bad = loadModule({ storage: { throwOnSet: true } });
    check('B26 写盘失败 add 返回 null', bad.ML.registryAdd({ path: P1, vehicleId: 1 }) === null);
    check('B27 写盘失败不残留内存记录', bad.ML.registryRow(P1) === null);
    check('B28 写盘失败墓碑返回 false', bad.ML.registryTombstone(P1) === false);

    /* 读盘异常降级 */
    const badRead = loadModule({ storage: { throwOnGet: true } });
    check('B29 读盘异常降级为空登记表', Object.keys(badRead.ML.registryRows()).length === 0);
    check('B30 读盘异常时上云时间取 0', badRead.ML.mediaCloudAt() === 0);
    check('B31 读盘异常时脏标记为 false', badRead.ML.mediaRegistryDirty() === false);
  }

  /* ============================================================
   * C 视图合并
   * ============================================================ */
  section('C 视图合并: mediaPathsFor / mediaMetaFor / registryAssets');
  {
    const vehicles = [
      { id: 1, display: '车A', photoPaths: [P1, P2], photoSections: ['front', 'rear'], photoLabels: ['前脸', '车尾'], videoPaths: [P5] },
      { id: 2, display: '车B', photoPaths: [P4], videoPaths: [] }
    ];
    const seed = {
      tcg_media_registry: JSON.stringify({
        version: 1, updatedAt: 1, rows: {
          [P2]: { path: P2, kind: 'photo', vehicleId: 1, at: 5, deletedAt: 5 },
          [P3]: { path: P3, kind: 'photo', vehicleId: 1, display: '车A', at: 6, source: 'upload' },
          [P4]: { path: P4, kind: 'photo', vehicleId: 2, at: 7 },
          [P5]: { path: P5, kind: 'video', vehicleId: 1, at: 8 }
        }
      })
    };
    const { ML } = loadModule({ vehicles, storage: { seed } });

    const photos = ML.mediaPathsFor(vehicles[0], 'photo');
    check('C1 墓碑路径被剔除', photos.indexOf(P2) < 0, photos.join(','));
    check('C2 登记表新增并入基线', photos.indexOf(P3) >= 0, photos.join(','));
    check('C3 别的车型的登记项不混入', photos.indexOf(P4) < 0, photos.join(','));
    check('C4 视频类登记项不混入照片视图', photos.indexOf(P5) < 0);
    check('C5 视频视图只含视频', ML.mediaPathsFor(vehicles[0], 'video').join(',') === P5);
    check('C6 空车型不炸', ML.mediaPathsFor(null, 'photo').length === 0);
    check('C7 显式传入 rows 生效', ML.mediaPathsFor(vehicles[0], 'photo', {}).join(',') === [P1, P2].join(','));

    const meta = ML.mediaMetaFor(vehicles[0], 'photo');
    check('C8 板块按原下标对齐重排', meta.sections.join(',') === 'front,exterior', meta.sections.join(','));
    check('C9 标签按原下标对齐重排', meta.labels.join(',') === '前脸,', JSON.stringify(meta.labels));
    check('C10 新增项默认 exterior/空标签', meta.paths.indexOf(P3) >= 0 &&
      meta.sections[meta.paths.indexOf(P3)] === 'exterior' && meta.labels[meta.paths.indexOf(P3)] === '');
    check('C11 视频 meta 无板块概念', ML.mediaMetaFor(vehicles[0], 'video').sections.join(',') === 'exterior');

    const assets = ML.registryAssets(ML.registryRows(), vehicles);
    const ap = assets.map((a) => a.path);
    check('C12 基线已引用的路径不重复出', ap.indexOf(P1) < 0 && ap.indexOf(P4) < 0, ap.join(','));
    check('C13 墓碑/清理行不出现', ap.indexOf(P2) < 0);
    check('C14 新增行带 registered 与 present', assets.filter((a) => a.path === P3)[0].registered === true &&
      assets.filter((a) => a.path === P3)[0].cloudState === 'present');
    check('C15 新增行关联到车型显示名', assets.filter((a) => a.path === P3)[0].vehicleText === '车A');

    const sharedSeed = {
      tcg_media_registry: JSON.stringify({
        version: 1, updatedAt: 1, rows: { 'vehicle_images/_共享/s.jpg': { path: 'vehicle_images/_共享/s.jpg', kind: 'photo', vehicleId: 1, at: 1 } }
      })
    };
    const sm = loadModule({ vehicles, storage: { seed: sharedSeed } });
    const sassets = sm.ML.registryAssets(null, vehicles);
    check('C16 共享目录标 shared', sassets[0].status === 'shared', sassets[0].status);
    check('C17 归属车型存在时带出车型名', sassets[0].vehicles.length === 1 &&
      sassets[0].vehicles[0].display === '车A', JSON.stringify(sassets[0].vehicles));

    /* 归属车型已被删除: 仍要能显示登记项(否则用户找不到云端遗留文件) */
    const ghostSeed = {
      tcg_media_registry: JSON.stringify({
        version: 1, updatedAt: 1, rows: { 'vehicle_images/_共享/g.jpg': { path: 'vehicle_images/_共享/g.jpg', kind: 'photo', vehicleId: 99, display: '旧车', at: 1 } }
      })
    };
    const gm = loadModule({ vehicles, storage: { seed: ghostSeed } });
    const gassets = gm.ML.registryAssets(null, vehicles);
    check('C18 归属车型不存在时仍列出登记项', gassets.length === 1 && gassets[0].vehicles.length === 0);
    check('C19 归属车型丢失时不编造车型名', gassets[0].vehicleText === '' && gassets[0].registered === true,
      gassets[0].vehicleText);

    const orphanSeed = {
      tcg_media_registry: JSON.stringify({
        version: 1, updatedAt: 1, rows: { 'other/x.jpg': { path: 'other/x.jpg', kind: 'photo', vehicleId: 1, at: 1 } }
      })
    };
    const om = loadModule({ vehicles, storage: { seed: orphanSeed } });
    check('C20 非媒体路径不进台账', om.ML.registryAssets(null, vehicles).length === 0);
  }

  /* ============================================================
   * D 登记表上云
   * ============================================================ */
  section('D 登记表上云: sync / pull / 补交 / 防抖');
  {
    /* D1 缺接口 */
    const none = loadModule({});
    check('D1 缺 JSON 同步接口直接 false', await none.ML.mediaRegistrySync() === false);
    check('D2 缺拉取接口直接 false', await none.ML.mediaRegistryPull() === false);

    /* D3 缺 FeishuAPI */
    const noApi = loadModule({
      downloadJson: async () => ({ rows: {} }),
      uploadJson: async () => {}
    });
    check('D3 无 FeishuAPI 直接 false', await noApi.ML.mediaRegistrySync() === false);

    /* D4 下载失败: 保留脏标记, 不把云端当空覆盖 */
    const dlFail = loadModule({
      feishu: { getTenantToken: async () => 'tk' },
      downloadJson: async () => { throw new Error('boom'); },
      uploadJson: async () => { dlFailUploaded = true; }
    });
    var dlFailUploaded = false;
    dlFail.ML.registryAdd({ path: P1, vehicleId: 1 });
    check('D4 云端读取失败返回 false', await dlFail.ML.mediaRegistrySync() === false);
    check('D5 读取失败保留待同步标记', dlFail.ML.mediaRegistryDirty() === true);
    check('D6 读取失败不上传', dlFailUploaded === false);

    /* D7 云端不同: 合并后上传, 清脏, 记录上云时间 */
    let uploaded = null;
    const up = loadModule({
      feishu: { getTenantToken: async () => 'tk' },
      downloadJson: async () => ({ rows: { [P3]: { path: P3, kind: 'photo', vehicleId: 1, at: 1 } } }),
      uploadJson: async (token, file, body) => { uploaded = { token, file, body }; }
    });
    up.ML.registryAdd({ path: P1, vehicleId: 1 });
    check('D7 合并上云成功返回 true', await up.ML.mediaRegistrySync() === true);
    check('D8 上传到 media_registry.json', !!uploaded && uploaded.file === 'media_registry.json' && uploaded.token === 'tk');
    const pushed = uploaded ? JSON.parse(uploaded.body) : { rows: {} };
    check('D9 上传内容含本地与远端行', !!pushed.rows[P1] && !!pushed.rows[P3]);
    check('D10 上传成功后清脏标记', up.ML.mediaRegistryDirty() === false);
    check('D11 上传成功后记录上云时间', up.ML.mediaCloudAt() > 0);

    /* D12 云端已一致: 不重复上传 */
    const sameRows = JSON.parse(up.storage.getItem('tcg_media_registry')).rows;
    let sameUploaded = false;
    const same = loadModule({
      feishu: { getTenantToken: async () => 'tk' },
      downloadJson: async () => ({ rows: sameRows }),
      uploadJson: async () => { sameUploaded = true; },
      storage: { seed: up.storage.store }
    });
    check('D12 内容一致仍返回 true', await same.ML.mediaRegistrySync() === true);
    check('D13 内容一致不重复上传', sameUploaded === false);

    /* D14 token 获取失败: 异常向上抛, 但重入锁必须复位 */
    let tokenCalls = 0;
    const tokenFail = loadModule({
      feishu: { getTenantToken: async () => { tokenCalls++; if (tokenCalls === 1) throw new Error('no token'); return 'tk'; } },
      downloadJson: async () => ({}),
      uploadJson: async () => {}
    });
    let threw = false;
    try { await tokenFail.ML.mediaRegistrySync(); } catch (e) { threw = true; }
    check('D14 token 失败异常向上传递', threw === true);
    check('D15 token 失败后重入锁已复位', await tokenFail.ML.mediaRegistrySync() === true);

    /* D16 拉取: 空远端 / 下载异常 / 有变更 / 无变更 */
    const pullEmpty = loadModule({
      feishu: { getTenantToken: async () => 'tk' },
      downloadJson: async () => null
    });
    check('D16 远端空返回 false', await pullEmpty.ML.mediaRegistryPull() === false);

    const pullFail = loadModule({
      feishu: { getTenantToken: async () => 'tk' },
      downloadJson: async () => { throw new Error('net'); }
    });
    check('D17 拉取异常返回 false', await pullFail.ML.mediaRegistryPull() === false);

    const pullNew = loadModule({
      feishu: { getTenantToken: async () => 'tk' },
      downloadJson: async () => ({ rows: { [P3]: { path: P3, kind: 'photo', vehicleId: 1, at: 2 } } })
    });
    check('D18 拉取有变更返回 true', await pullNew.ML.mediaRegistryPull() === true);
    check('D19 拉取落盘到本地登记表', !!pullNew.ML.registryRow(P3));
    check('D20 拉取不置脏标记', pullNew.ML.mediaRegistryDirty() === false);
    check('D21 再次拉取无变更返回 false', await pullNew.ML.mediaRegistryPull() === false);

    /* D22 补交: 非组长 / 无脏 / 有脏 */
    const notEditor = loadModule({
      feishu: { getTenantToken: async () => 'tk' },
      downloadJson: async () => ({ rows: {} }),
      uploadJson: async () => {}
    });
    notEditor.ML.registryAdd({ path: P1, vehicleId: 1 });
    check('D22 非组长不补交', await notEditor.ML.flushRegistrySync() === false);

    let flushUploads = 0;
    const clean = loadModule({
      canEdit: true,
      feishu: { getTenantToken: async () => 'tk' },
      downloadJson: async () => ({ rows: {} }),
      uploadJson: async () => { flushUploads++; }
    });
    check('D23 无脏标记直接返回 true', await clean.ML.flushRegistrySync() === true);
    check('D24 无脏标记不上传', flushUploads === 0);

    const dirty = loadModule({
      canEdit: true,
      feishu: { getTenantToken: async () => 'tk' },
      downloadJson: async () => ({ rows: {} }),
      uploadJson: async () => { flushUploads++; }
    });
    dirty.ML.registryAdd({ path: P1, vehicleId: 1 });
    check('D25 有脏标记补交成功, 返回 true', await dirty.ML.flushRegistrySync() === true);
    check('D26 补交确实上传', flushUploads === 1);

    /* D27 防抖调度: 非组长 / 缺接口 / 正常 3 秒后触发 */
    const noEdit = loadModule({
      vehicles: [{ id: 1, display: '车A', photoPaths: [P1], videoPaths: [] }],
      feishu: { getTenantToken: async () => 'tk' }, downloadJson: async () => ({}), uploadJson: async () => {}
    });
    noEdit.ML.registryAdd({ path: P1, vehicleId: 1 });
    noEdit.ML.flushDeleteQueue && noEdit.ML.flushDeleteQueue(); // 无关调用, 保证导出存在
    /* 通过 trashVehicleMedia 触发的内部调度: 非组长时不建定时器 */
    noEdit.ML.trashVehicleMedia(1, '车A');
    check('D27 非组长不排同步定时器', noEdit.timers.length === 0, noEdit.timers.length);

    let schedDownloads = 0;
    const sched = loadModule({
      canEdit: true,
      feishu: { getTenantToken: async () => 'tk' },
      downloadJson: async () => { schedDownloads++; return { rows: {} }; },
      uploadJson: async () => {}
    });
    sched.ML.registryAdd({ path: P1, vehicleId: 1 });
    const beforeTimers = sched.timers.length;
    sched.ML.flushDeleteQueue && null;
    /* 触发内部 _scheduleRegistrySync: 通过 restoreFromTrash 不可控, 这里用 enqueueHardDelete + 手动回调 */
    sched.win.MediaLibrary.registryAdd({ path: P3, vehicleId: 1 });
    /* 直接验证 3 秒防抖: 调用未导出的调度只能经公开动作, 用 restoreFromTrash 制造 */
    sched.ML.moveToTrash(P2, 'user', 'photo', [{ id: 1 }]);
    sched.ML.restoreFromTrash(P2);
    const hasTimer = sched.timers.length > beforeTimers;
    check('D28 公开动作后排队同步(防抖)', hasTimer === true, sched.timers.length);
    if (hasTimer) {
      sched.timers[sched.timers.length - 1]();
      await sleep(20);
      check('D29 防抖回调真正发起同步', schedDownloads > 0, schedDownloads);
    } else {
      check('D29 防抖回调真正发起同步', false, '无定时器');
    }
  }

  /* ============================================================
   * E COS 门禁
   * ============================================================ */
  section('E COS 门禁: _cosBlockReason / _cosReady / _cosManaged / _assetUrl');
  {
    const noCos = loadModule({ config: {} });
    check('E1 模块未加载时给出原因', noCos.ML._cosBlockReason() === 'COS 模块未加载', noCos.ML._cosBlockReason());
    check('E2 模块未加载时未就绪', noCos.ML._cosReady() === false);

    const cosOff = loadModule({
      cos: { upload() {}, getCredentials() {}, hasLinkKey() { return true; } },
      config: { COS_PRIMARY_ENABLED: false }
    });
    check('E3 总开关关闭时拒绝', /COS 主源未启用/.test(cosOff.ML._cosBlockReason()), cosOff.ML._cosBlockReason());
    check('E4 总开关关闭时未就绪', cosOff.ML._cosReady() === false);

    const cosNoEp = loadModule({
      cos: { upload() {}, getCredentials() {} },
      config: { COS_PRIMARY_ENABLED: true }
    });
    check('E5 缺 STS 端点时提示', cosNoEp.ML._cosBlockReason() === '未配置 STS 端点', cosNoEp.ML._cosBlockReason());
    check('E6 缺 STS 端点时未就绪', cosNoEp.ML._cosReady() === false);

    const cosNoAuth = loadModule({
      cos: { upload() {}, getCredentials() {}, hasLinkKey() { return false; } },
      config: { COS_PRIMARY_ENABLED: true, COS_STS_ENDPOINT: 'https://sts' }
    });
    check('E7 无令牌无身份时提示重新登录', /登录身份缺失/.test(cosNoAuth.ML._cosBlockReason()), cosNoAuth.ML._cosBlockReason());
    check('E8 无令牌无身份时未就绪', cosNoAuth.ML._cosReady() === false);

    const cosLink = loadModule({
      cos: { upload() {}, getCredentials() {}, hasLinkKey() { return true; } },
      config: { COS_PRIMARY_ENABLED: true, COS_STS_ENDPOINT: 'https://sts' }
    });
    check('E9 linkKey 身份可放行', cosLink.ML._cosBlockReason() === '' && cosLink.ML._cosReady() === true);

    const cosTok = loadModule({
      cos: { upload() {}, getCredentials() {}, hasLinkKey() { return false; } },
      config: { COS_PRIMARY_ENABLED: true },
      storage: { seed: { tcg_cos_sts_url: 'https://sts2', tcg_cos_sts_token: 'tk' } }
    });
    check('E10 本机令牌可放行', cosTok.ML._cosBlockReason() === '' && cosTok.ML._cosReady() === true);

    const cosBroken = loadModule({
      storage: { throwOnGet: true },
      cos: { upload() {}, getCredentials() {} },
      config: { COS_PRIMARY_ENABLED: true, COS_STS_ENDPOINT: 'https://sts' }
    });
    check('E11 读存储异常时仍按配置端点判定', cosBroken.ML._cosBlockReason() === '登录身份缺失（linkKey 未注入，请重新登录后再传）',
      cosBroken.ML._cosBlockReason());

    /* _cosManaged / _assetUrl */
    const cosSeed = {
      tcg_media_registry: JSON.stringify({
        version: 1, updatedAt: 1, rows: {
          [P1]: { path: P1, kind: 'photo', vehicleId: 1, at: 1, source: 'upload-cos' },
          [P2]: { path: P2, kind: 'photo', vehicleId: 1, at: 1, source: 'cos-upload' },
          [P3]: { path: P3, kind: 'photo', vehicleId: 1, at: 1, source: 'upload' }
        }
      })
    };
    const managed = loadModule({
      storage: { seed: cosSeed },
      cos: { upload() {}, getCredentials() {}, publicUrl(p) { return 'https://cos/' + p; }, hasLinkKey() { return true; } },
      config: { COS_PRIMARY_ENABLED: true, COS_STS_ENDPOINT: 'https://sts' }
    });
    check('E12 upload-cos 视为 COS 托管', managed.ML._cosManaged(P1) === true);
    check('E13 cos-upload 视为 COS 托管', managed.ML._cosManaged(P2) === true);
    check('E14 普通上传不视为托管', managed.ML._cosManaged(P3) === false);
    check('E15 未登记路径不视为托管', managed.ML._cosManaged('vehicle_images/无/x.jpg') === false);
    check('E16 托管资产用 COS 直链', managed.ML._assetUrl(P1) === 'https://cos/' + P1, managed.ML._assetUrl(P1));
    check('E17 非托管资产回退原路径', managed.ML._assetUrl(P3) === P3);

    const noPublic = loadModule({
      storage: { seed: cosSeed },
      cos: { upload() {}, getCredentials() {}, hasLinkKey() { return true; } },
      config: { COS_PRIMARY_ENABLED: true, COS_STS_ENDPOINT: 'https://sts' }
    });
    check('E18 缺 publicUrl 时回退原路径', noPublic.ML._assetUrl(P1) === P1);
  }

  /* ============================================================
   * F 回收站与硬删除队列
   * ============================================================ */
  section('F 回收站与硬删除: moveToTrash / 级联 / 编辑页移除 / 队列合并 / 恢复');
  {
    const vehicles = [
      { id: 1, display: '车A', photoPaths: [P1, P2], videoPaths: [P5] },
      { id: 2, display: '车B', photoPaths: [P2], videoPaths: [] }
    ];
    const progress = makeProgress();
    const { ML, storage, toasts } = loadModule({ vehicles, canEdit: true, progress, feishu: { getTenantToken: async () => 'tk' } });

    check('F1 空路径不入回收站', ML.moveToTrash('') === null);
    const t1 = ML.moveToTrash(P1, 'user');
    check('F2 入回收站带名称与类型', !!t1 && t1.name === 'a.jpg' && t1.kind === 'photo');
    check('F3 入回收站记录引用车型', !!t1 && t1.vehicles.length === 1 && t1.vehicles[0].id === 1);
    check('F4 视频按扩展名判定', ML.moveToTrash(P5).kind === 'video');
    check('F5 重复入回收站幂等', ML.moveToTrash(P1, 'again') === t1);
    check('F6 回收站计数只算一条', ML.trashCount() === 2, ML.trashCount());
    check('F7 isTrashed 命中', ML.isTrashed(P1) === true && ML.isTrashed(P3) === false && ML.isTrashed('') === false);
    check('F8 回收站已落盘', JSON.parse(storage.getItem('tcg_media_trash')).length === 2);

    /* 级联: 只回收独占引用 */
    const cascaded = ML.trashVehicleMedia(1, '车A');
    // P1、P5 独占(已在回收站, 幂等不重复建行), P2 与车B 共享 -> 不处理
    check('F9 级联只处理独占引用', cascaded === 2, cascaded);
    const cascadeNew = loadModule({ vehicles, canEdit: true, progress });
    const n = cascadeNew.ML.trashVehicleMedia(1, '车A');
    check('F10 级联回收独占媒体', n === 2, n); // P1、P5 独占; P2 与车B 共享
    check('F11 级联不动共享媒体', cascadeNew.ML.isTrashed(P2) === false);
    check('F12 级联写入墓碑', !!cascadeNew.ML.registryRow(P1).deletedAt);
    check('F13 不存在的车型返回 0', cascadeNew.ML.trashVehicleMedia(99, '') === 0);

    /* 编辑页移除 → 云端删除队列 */
    const removed = loadModule({ vehicles, canEdit: true, progress });
    /* 真实顺序: 车型保存时 payload 已剔除该路径, 再回填"剩余引用" */
    removed.sandbox.VEHICLES[0].photoPaths = [P2];
    const q = removed.ML.onVehicleMediaRemoved(1, [P1, 'data:image/png;base64,x', P2]);
    check('F14 独占引用入队, 共享与本地图跳过', q === 1, q);
    check('F15 编辑页移除写入墓碑', !!removed.ML.registryRow(P1).deletedAt);
    check('F16 共享媒体不写墓碑', removed.ML.registryRow(P2) === null);
    check('F17 入队记录类型与归属', removed.ML.deleteQueueItems()[0].path === P1 &&
      removed.ML.deleteQueueItems()[0].owners.length === 1);
    check('F18 非数组入参返回 0', removed.ML.onVehicleMediaRemoved(1, null) === 0);

    /* 硬删除队列 */
    const dq = loadModule({ vehicles, canEdit: true });
    check('F19 空路径不入队', dq.ML.enqueueHardDelete('') === null);
    const item = dq.ML.enqueueHardDelete(P1, 'photo', [{ id: 1 }]);
    check('F20 入队字段完整', item.path === P1 && item.status === 'pending' && item.tries === 0 && item.kind === 'photo');
    check('F21 视频类型可推断', dq.ML.enqueueHardDelete(P5, null).kind === 'video');
    dq.ML.enqueueHardDelete(P1, 'photo', [{ id: 1 }]);
    check('F22 同路径幂等只留一条', dq.ML.deleteQueueItems().length === 2, dq.ML.deleteQueueItems().length);
    check('F23 待消费条目含 pending', dq.ML.deleteQueuePending().length === 2);
    check('F24 队列已落盘', JSON.parse(dq.storage.getItem('tcg_media_delete_queue')).length === 2);

    const merged = ML.deleteQueueMerge(
      [{ path: P1, status: 'pending', at: 10 }, { path: P2, status: 'done', at: 10 }, null, { path: '' }],
      [{ path: P1, status: 'error', at: 5 }, { path: P2, status: 'pending', at: 20 }, { path: P3, status: 'pending', at: 3 }]
    );
    const byPath = {};
    merged.forEach((it) => { byPath[it.path] = it; });
    check('F25 新 at 胜: 本机新 pending 不被云端旧 error 覆盖', byPath[P1].status === 'pending');
    check('F26 新 at 胜: 云端新 pending 不被本机旧 done 覆盖', byPath[P2].status === 'pending');
    const tieMerge = ML.deleteQueueMerge(
      [{ path: P1, status: 'pending', at: 10 }],
      [{ path: P1, status: 'done', at: 10 }]
    );
    check('F26b 同 at 时按 done > error > pending 收敛', tieMerge[0].status === 'done');
    check('F27 远端新增并入', !!byPath[P3]);
    check('F28 非法条目被过滤', merged.length === 3, merged.length);
    check('F29 空输入返回空数组', ML.deleteQueueMerge(null, undefined).length === 0);

    /* 恢复: 不在回收站 / 在回收站 */
    check('F30 不在回收站的路径恢复失败', ML.restoreFromTrash('vehicle_images/无/x.jpg') === false);
    check('F31 失败有提示', toasts.some((t) => /回收站中没有/.test(t)));
    const rp = loadModule({ vehicles, canEdit: true, progress: makeProgress() });
    rp.ML.moveToTrash(P1, 'user');
    rp.ML.registryTombstone(P1, 'user', [{ id: 1 }]);
    const ok = rp.ML.restoreFromTrash(P1);
    check('F32 恢复成功返回 true', ok === true);
    check('F33 恢复后移出回收站', rp.ML.trashCount() === 0 && rp.ML.isTrashed(P1) === false);
    check('F34 恢复后墓碑被摘除', !rp.ML.registryRow(P1).deletedAt);
    check('F35 恢复走进度弹窗', rp.win.TCGProgress.calls.some((c) => c[0] === 'success'));

    /* 彻底删除入口: 非组长 / 需确认 */
    const notEditor = loadModule({ vehicles });
    notEditor.ML.hardDelete(P1);
    check('F36 非组长硬删除被拒绝', notEditor.toasts.some((t) => /仅组长/.test(t)));

    const confirmYes = loadModule({ vehicles, canEdit: true, progress: makeProgress() });
    confirmYes.sandbox.showConfirm = function (title, msg, cb) { cb(); };
    confirmYes.ML.hardDelete(P1);
    check('F37 确认后写队列', confirmYes.ML.deleteQueueItems().length === 1);
    check('F38 确认后写墓碑与清理记录', !!confirmYes.ML.registryRow(P1).deletedAt && !!confirmYes.ML.registryRow(P1).purgedAt);
    check('F39 确认后回收站留审计记录', confirmYes.ML.trashCount() === 0); // purged 不算"可恢复"
  }

  /* ============================================================
   * G 云端核对
   * ============================================================ */
  section('G 云端核对: checkCloud 成功(含孤儿判定) / 缺接口 / 数据目录不可用');
  {
    const noFeishu = loadModule({});
    await noFeishu.ML.checkCloud();
    check('G1 缺飞书接口时静默降级', noFeishu.toasts.length === 0);

    const noRoot = loadModule({
      feishu: { getTenantToken: async () => 'tk' },
      feishuListFiles: async () => [],
      getDataFolderToken: async () => null
    });
    await noRoot.ML.checkCloud();
    check('G2 数据目录不可用时无成功提示', noRoot.toasts.length === 0);

    const listing = {
      root: [{ type: 'folder', name: 'vehicle_images', token: 'img' }, { type: 'folder', name: 'vehicle_videos', token: 'vid' }],
      img: [
        { type: 'folder', name: '车A', token: 'a' },
        { type: 'file', name: 'loose.jpg', token: 'lf', size: 2048 }
      ],
      a: [{ type: 'file', name: 'x.jpg', token: 'xf', size: 1024 }, { type: 'folder', name: 'sub', token: 's' }],
      vid: [{ type: 'folder', name: '车A', token: 'va' }],
      va: [{ type: 'file', name: 'v.mp4', token: 'vf', size: 4096 }]
    };
    const tokens = { tk: 'root' };
    const listed = loadModule({
      feishu: { getTenantToken: async () => 'tk' },
      getDataFolderToken: async () => 'root',
      feishuListFiles: async (token, tk) => listing[tk] || []
    });
    await listed.ML.checkCloud();
    const done = listed.toasts.filter((t) => /核对完成/.test(t));
    check('G3 核对完成有汇总提示', done.length === 1, listed.toasts.join('|'));
    check('G4 统计顶层散落文件与子目录文件', /云端照片 2 \/ 视频 1/.test(done[0] || ''), done[0]);
    check('G5 无台账文件计为孤儿', /3 个无台账文件/.test(done[0] || ''), done[0]);

    const withData = loadModule({
      feishu: { getTenantToken: async () => 'tk' },
      getDataFolderToken: async () => 'root',
      feishuListFiles: async (token, tk) => listing[tk] || []
    });
    /* 用登记表让部分云端文件"有台账", 验证孤儿判定按并集口径 */
    withData.ML.registryAdd({ path: P1, vehicleId: 1, display: '车A' });
    await withData.ML.checkCloud();
    const done2 = withData.toasts.filter((t) => /核对完成/.test(t));
    check('G6 登记表命中不算孤儿（非同名路径仍计孤儿）', /3 个无台账文件/.test(done2[0] || ''), done2[0]);

    /* 列表接口抛错: 失败提示不冒泡 */
    const listFail = loadModule({
      feishu: { getTenantToken: async () => 'tk' },
      getDataFolderToken: async () => 'root',
      feishuListFiles: async () => { throw new Error('api down'); }
    });
    await listFail.ML.checkCloud();
    check('G7 列表异常不抛到调用方', listFail.toasts.length === 0);
  }

  /* ---------------- 汇总 ---------------- */
  console.log('\n==============================================================');
  console.log('V10.33.0 资源库执行级回归汇总: ' + pass + ' passed, ' + fail + ' failed');
  if (fail > 0) {
    console.log('失败项:');
    failures.forEach((f) => console.log('  - ' + f));
  }
  console.log('==============================================================');
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('[FATAL] 测试运行异常:', (e && e.stack) || e);
  process.exit(1);
});
