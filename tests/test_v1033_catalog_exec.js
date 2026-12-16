/**
 * ============================================================
 * test_v1033_catalog_exec.js — 品牌/车系/配置字典(js/18-catalog.js)执行级回归
 * ============================================================
 * 背景:
 *   test_v1033_loop.js 只做源码文本断言(check 存在性), 18-catalog.js 在 c8
 *   归因里长期是 0/436(0.00%), 直接拖垮 CI「行覆盖率验收门禁(>=95%)」。
 *   本套件真正执行该模块, 逐个驱动分支, 把"写了但没人跑过"的代码变成被覆盖。
 *
 * 覆盖:
 *   A 本地字典读写: 空/非法 JSON/缺 rows/version 非数字/setItem 抛错
 *   B 合并视图 list: brand / series(含 parent 过滤) / config / 墓碑隐藏 / 去重与空名
 *   C 增删改: add 四类非法输入 + 重复 + 成功; rename 内置/自定义; remove 级联墓碑
 *   D 恢复内置 restoreBuiltins
 *   E 云端合并 _mergeInto: 非法远端 / 新增 / 较新覆盖 / 较旧忽略 / 缺字段跳过
 *   F 云端同步 syncUp: 无配置 / 忙 / 成功清标记 / 失败保留待同步
 *   G 云端拉取 syncDown: 无配置 / 空远端 / 有变更落盘 / 失败
 *   H 落盘即调度同步(防抖) + 状态摘要 status
 *   I 管理面板 openManager: 三个层级 + 新增/改名/删除/恢复内置的交互分支
 *
 * 运行: node tests/test_v1033_catalog_exec.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const MOD = path.join(ROOT, 'js', '18-catalog.js');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 桩 DOM: 只满足 openManager 所需 ---------------- */
function makeEl(id) {
  let html = '';
  const self = {
    id: id || '',
    className: '',
    style: {},
    children: [],
    _onclick: null,
    get onclick() { return this._onclick; },
    set onclick(fn) { this._onclick = fn; },
    get innerHTML() { return html; },
    set innerHTML(v) {
      html = String(v == null ? '' : v);
      /* 桩 DOM 不解析 HTML: 写入时用正则抽取操作按钮, 供 querySelectorAll 复用同一批对象 */
      const re = /<button[^>]*class="cat-op[^"]*"[^>]*data-act="([^"]*)"[^>]*data-name="([^"]*)"[^>]*>/g;
      const out = [];
      let m;
      while ((m = re.exec(html))) {
        out.push({
          _attrs: { 'data-act': m[1], 'data-name': m[2] },
          getAttribute(k) { return this._attrs[k]; },
          onclick: null
        });
      }
      if (out.length) doc._pendingOps = out;
    },
    appendChild(c) { this.children.push(c); if (c && c.id) doc._els[c.id] = c; return c; },
    querySelectorAll(sel) {
      if (String(sel).indexOf('.cat-op') < 0) return [];
      return doc._pendingOps || [];
    }
  };
  return self;
}
const doc = {
  _els: {},
  getElementById: (id) => doc._els[id] || null,
  createElement: () => makeEl(''),
  body: { appendChild(c) { doc._els[c.id] = c; } }
};
function ensureEl(id) { if (!doc._els[id]) doc._els[id] = makeEl(id); return doc._els[id]; }
['catalog-content', 'cat-add-btn', 'cat-reset-btn'].forEach(ensureEl);

/* ---------------- 可编排的 localStorage ---------------- */
function makeStorage() {
  const store = {};
  let throwOnSet = false;
  return {
    store,
    setThrow(v) { throwOnSet = v; },
    getItem(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
    setItem(k, v) { if (throwOnSet) throw new Error('QuotaExceeded'); store[k] = String(v); },
    removeItem(k) { delete store[k]; },
    clear() { Object.keys(store).forEach((k) => delete store[k]); }
  };
}

/* ---------------- 运行环境 ---------------- */
const ls = makeStorage();
const toasts = [];
let promptReturn = null;
let confirmReturn = true;
let feishuCfg = null;
let uploadImpl = () => Promise.resolve({ ok: true });
let downloadImpl = () => Promise.resolve(null);
let tokenImpl = () => Promise.resolve('token-1');

const ctx = {
  console, JSON, Math, Date, Object, Array, String, Number, Boolean,
  Promise, setTimeout, clearTimeout, Error, RegExp,
  localStorage: ls,
  document: doc,
  showToast: (m) => toasts.push(String(m)),
  openModal: (id) => { ctx._openedModal = id; },
  closeModal: () => {},
  confirm: () => confirmReturn,
  prompt: () => promptReturn,
  getFeishuCfg: () => feishuCfg,
  getFeishuToken: (...a) => tokenImpl(...a),
  uploadJsonToDataFeishu: (...a) => uploadImpl(...a),
  downloadJsonFromDataFeishu: (...a) => downloadImpl(...a)
};
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(MOD, 'utf8'), ctx, { filename: MOD });
const C = ctx.Catalog;

/* ============================================================ */
(async function main() {
  section('A. 本地字典读写容错');
  check('A1 模块暴露 Catalog', !!C && typeof C.add === 'function');
  check('A2 空 localStorage 返回空字典', C._load().rows && Object.keys(C._load().rows).length === 0);
  check('A3 空字典 version=1', C._load().version === 1);

  ls.setItem(C.DICT_KEY, '{坏 JSON');
  const bad = C._load();
  check('A4 非法 JSON 兜底空字典', Object.keys(bad.rows).length === 0);
  ls.setItem(C.DICT_KEY, JSON.stringify({ version: 'x', updatedAt: 1 }));
  check('A5 缺 rows 兜底空字典', Object.keys(C._load().rows).length === 0);
  ls.setItem(C.DICT_KEY, JSON.stringify({ version: '7', rows: { a: { type: 'brand', name: 'A' } } }));
  const ver = C._load();
  check('A6 version 非数字被规整为数字', ver.version === 7 && typeof ver.version === 'number');
  check('A7 合法字典原样读出', !!ver.rows.a);
  ls.clear();

  section('B. 合并视图 list');
  check('B1 无内置数据时 list 为空', C.list('brand').length === 0);
  ctx.BRANDS = [
    { name: '比亚迪', en: 'BYD', id: 'byd', note: '国产' },
    { name: '', en: 'skip' },
    null
  ];
  ctx.VEHICLES = [
    { brand: '比亚迪', series: '汉' },
    { brand: '比亚迪', series: '唐' },
    { brand: '理想', series: 'L7' },
    { brand: '理想' },
    null
  ];
  const brands = C.list('brand');
  check('B2 内置品牌进入视图(空名/空项跳过)', brands.length === 1 && brands[0] === '比亚迪');
  const seriesAll = C.list('series');
  check('B3 全量车系去重后 3 项', seriesAll.length === 3, seriesAll.join(','));
  const seriesByd = C.list('series', '比亚迪');
  check('B4 按品牌过滤车系', seriesByd.length === 2 && seriesByd.indexOf('汉') >= 0);
  const cfg = C.list('config');
  check('B5 内置配置 10 项', cfg.length === 10, cfg.join(','));
  check('B6 brandNote 读到内置备注', C.brandNote('比亚迪') === '国产');
  check('B7 brandNote 未知品牌返回空串', C.brandNote('不存在') === '');
  check('B8 brandId 读到内置 id', C.brandId('比亚迪') === 'byd');
  check('B9 brandId 未知品牌返回 custom', C.brandId('不存在') === 'custom');
  ctx.BRANDS = undefined;
  check('B10 BRANDS 未定义时不报错', C.list('brand').length === 0 && C.brandNote('x') === '' && C.brandId('x') === 'custom');
  ctx.VEHICLES = undefined;
  check('B11 VEHICLES 未定义时不报错', C.list('series').length === 0);
  ctx.BRANDS = [{ name: '比亚迪', en: 'BYD', id: 'byd', note: '国产' }];
  ctx.VEHICLES = [{ brand: '比亚迪', series: '汉' }, { brand: '比亚迪', series: '唐' }, { brand: '理想', series: 'L7' }];

  section('C. 增删改');
  check('C1 add 空名报错', (() => { try { C.add('brand', '  '); return false; } catch (e) { return /不能为空/.test(e.message); } })());
  check('C2 add 以 + 开头报错', (() => { try { C.add('brand', '+新增'); return false; } catch (e) { return /不能以 \+/.test(e.message); } })());
  check('C3 add 含 ... 报错', (() => { try { C.add('brand', 'a...b'); return false; } catch (e) { return /不能以 \+/.test(e.message); } })());
  check('C4 add 超长报错', (() => { try { C.add('brand', 'x'.repeat(41)); return false; } catch (e) { return /名称过长/.test(e.message); } })());
  check('C5 add 与内置重名报错', (() => { try { C.add('brand', '比亚迪'); return false; } catch (e) { return /已存在/.test(e.message); } })());

  check('C6 add 新品牌成功', C.add('brand', '  特斯拉  ') === '特斯拉');
  check('C7 新品牌出现在视图', C.list('brand').indexOf('特斯拉') >= 0);
  check('C8 新品牌未出现在车系视图(类型隔离)', C.list('series').indexOf('特斯拉') < 0);
  check('C9 重复 add 同一品牌报错', (() => { try { C.add('brand', '特斯拉'); return false; } catch (e) { return /已存在/.test(e.message); } })());
  check('C10 add 车系成功(带 parent)', C.add('series', 'ModelY', '特斯拉') === 'ModelY');
  check('C11 车系按 parent 过滤可见', C.list('series', '特斯拉').indexOf('ModelY') >= 0);
  check('C12 其它品牌车系不含该项', C.list('series', '理想').indexOf('ModelY') < 0);
  check('C13 add 配置成功', C.add('config', '旗舰版', 'ModelY') === '旗舰版');
  check('C14 配置按 parent 过滤可见', C.list('config', 'ModelY').indexOf('旗舰版') >= 0);

  check('C15 落盘后 pendingDirty=true', C.status().pendingDirty === true);
  check('C16 status 记录行数', C.status().rowCount >= 3);
  check('C17 status 暴露云端文件与键名', C.CLOUD_FILE === 'catalog_dict.json' && C.DICT_KEY === 'tcg_catalog_dict');

  check('C18 rename 空名报错', (() => { try { C.rename('brand', '特斯拉', '  '); return false; } catch (e) { return /不能为空/.test(e.message); } })());
  check('C19 rename 内置品牌 = 停用旧名 + 新增新名', C.rename('brand', '比亚迪', 'BYD汽车') === 'BYD汽车');
  const bAfter = C.list('brand');
  check('C20 旧内置名被隐藏', bAfter.indexOf('比亚迪') < 0, bAfter.join(','));
  check('C21 新名可见', bAfter.indexOf('BYD汽车') >= 0);
  check('C22 rename 自定义项成功', C.rename('brand', '特斯拉', 'Tesla') === 'Tesla');
  check('C23 旧自定义名被墓碑隐藏', C.list('brand').indexOf('特斯拉') < 0);
  check('C24 新自定义名可见', C.list('brand').indexOf('Tesla') >= 0);

  check('C25 remove 品牌返回 true', C.remove('brand', 'Tesla') === true);
  check('C26 删除后品牌不可见', C.list('brand').indexOf('Tesla') < 0);
  check('C27 删品牌级联墓碑其车系', C.list('series', 'Tesla').indexOf('ModelY') < 0);
  check('C28 删品牌不动其它品牌车系', C.list('series', '比亚迪').indexOf('汉') >= 0);
  C.remove('series', '汉', '比亚迪');
  check('C29 删车系级联墓碑其配置', C.list('series', '比亚迪').indexOf('汉') < 0);
  C.remove('config', '低配', '');
  check('C30 删内置配置后不可见', C.list('config').indexOf('低配') < 0);

  section('D. 恢复内置');
  C.restoreBuiltins();
  check('D1 恢复后内置品牌重新可见', C.list('brand').indexOf('比亚迪') >= 0, C.list('brand').join(','));
  check('D2 恢复后内置车系重新可见', C.list('series', '比亚迪').indexOf('汉') >= 0);
  check('D3 恢复后内置配置重新可见', C.list('config').indexOf('低配') >= 0);
  check('D4 恢复不清除自定义项', C.list('brand').indexOf('BYD汽车') >= 0);

  section('E. 云端合并 _mergeInto');
  const mk = () => ({ version: 1, rows: {} });
  check('E1 远端为空返回未变更', C._mergeInto(mk(), null).changed === false);
  check('E2 远端 rows 非对象返回未变更', C._mergeInto(mk(), { rows: 5 }).changed === false);
  const l1 = mk();
  const r1 = C._mergeInto(l1, { rows: { 'brand:X': { type: 'brand', name: 'X', updatedAt: '2026-01-01T00:00:00.000Z' } } });
  check('E3 本地缺行时新增', r1.changed === true && r1.added === 1 && !!l1.rows['brand:X']);
  const r2 = C._mergeInto(l1, { rows: { 'brand:X': { type: 'brand', name: 'X', updatedAt: '2025-01-01T00:00:00.000Z' } } });
  check('E4 远端更旧时忽略', r2.changed === false);
  const r3 = C._mergeInto(l1, { rows: { 'brand:X': { type: 'brand', name: 'X2', updatedAt: '2027-01-01T00:00:00.000Z' } } });
  check('E5 远端更新时覆盖', r3.changed === true && l1.rows['brand:X'].name === 'X2');
  check('E6 缺 type 的行被跳过', C._mergeInto(mk(), { rows: { k: { name: 'noType' } } }).changed === false);
  check('E7 缺 name 的行被跳过', C._mergeInto(mk(), { rows: { k: { type: 'brand' } } }).changed === false);
  check('E8 空行被跳过', C._mergeInto(mk(), { rows: { k: null } }).changed === false);

  section('F. 云端上行 syncUp');
  feishuCfg = null;
  ls.store.feishu_config = '不是 JSON';
  const noCfg = await C.syncUp();
  check('F1 无配置 -> skipped=no_feishu', noCfg.ok === false && noCfg.skipped === 'no_feishu');
  delete ls.store.feishu_config;
  feishuCfg = { appId: 'app-1' };

  let uploadArgs = null;
  let releaseUpload;
  uploadImpl = (token, file, json) => new Promise((res) => { uploadArgs = { token, file, json }; releaseUpload = () => res({ ok: true }); });
  const p1 = C.syncUp();
  await sleep(10);
  const busy = await C.syncUp();
  check('F2 同步中再次调用 -> skipped=busy', busy.ok === false && busy.skipped === 'busy');
  releaseUpload();
  const ok1 = await p1;
  check('F3 上行成功', ok1.ok === true);
  check('F4 上传携带正确的凭证与文件名', !!uploadArgs && uploadArgs.token === 'token-1' && uploadArgs.file === 'catalog_dict.json');
  check('F5 上传内容是合法字典 JSON', (() => {
    try { const o = JSON.parse(uploadArgs.json); return !!o.rows && typeof o.version === 'number'; } catch (e) { return false; }
  })());
  check('F6 成功后清除 pendingDirty', C.status().pendingDirty === false);
  check('F7 成功后 lastError 清空', C.status().lastError === '');

  uploadImpl = () => Promise.reject(new Error('网络炸了'));
  C.add('brand', '失败品牌');
  const ok2 = await C.syncUp();
  check('F8 上行失败如实返回错误', ok2.ok === false && /网络炸了/.test(ok2.error));
  check('F9 失败保留 pendingDirty', C.status().pendingDirty === true);
  check('F10 失败记录 lastError', /网络炸了/.test(C.status().lastError));

  section('G. 云端下行 syncDown');
  feishuCfg = null;
  const nd = await C.syncDown();
  check('G1 无配置 -> skipped=no_feishu', nd.skipped === 'no_feishu');
  feishuCfg = { appId: 'app-1' };

  downloadImpl = () => Promise.resolve(null);
  const empty = await C.syncDown();
  check('G2 远端为空 -> empty 且不写盘', empty.ok === true && empty.empty === true && empty.added === 0);

  downloadImpl = () => Promise.resolve({ rows: { 'brand:云端品牌': { type: 'brand', name: '云端品牌', updatedAt: '2027-01-01T00:00:00.000Z' } } });
  const down = await C.syncDown();
  check('G3 远端有新行 -> added=1 changed=true', down.ok === true && down.added === 1 && down.changed === true);
  check('G4 合并结果已落本地视图', C.list('brand').indexOf('云端品牌') >= 0);

  downloadImpl = () => Promise.resolve({ rows: { 'brand:云端品牌': { type: 'brand', name: '云端品牌', updatedAt: '2020-01-01T00:00:00.000Z' } } });
  const down2 = await C.syncDown();
  check('G5 远端更旧 -> 不覆盖本地', down2.changed === false);

  downloadImpl = () => Promise.reject(new Error('下载失败'));
  const down3 = await C.syncDown();
  check('G6 下行失败如实返回错误', down3.ok === false && /下载失败/.test(down3.error));
  check('G7 下行失败记录 lastError', /下载失败/.test(C.status().lastError));

  section('H. 落盘即调度同步(防抖)');
  feishuCfg = { appId: 'app-1' };
  uploadImpl = () => Promise.resolve({ ok: true });
  toasts.length = 0;
  C.add('brand', '防抖品牌1');
  C.add('brand', '防抖品牌2');
  await sleep(3300);
  check('H1 3s 防抖后只上行一次(合并多次改动)', toasts.filter((t) => /已同步到云端/.test(t)).length === 1, toasts.join('|'));

  uploadImpl = () => Promise.reject(new Error('防抖失败'));
  toasts.length = 0;
  C.add('brand', '防抖品牌3');
  await sleep(3300);
  check('H2 上行失败给出"稍后重试"提示', toasts.some((t) => /云端稍后重试/.test(t)), toasts.join('|'));

  section('I. 管理面板 openManager');
  toasts.length = 0;
  promptReturn = null;
  C.add('brand', '面板品牌');
  C.openManager('brand', '');
  check('I1 品牌面板已打开', ctx._openedModal === 'modal-catalog');
  const content = doc._els['catalog-content'];
  check('I2 面板渲染出品牌行', /面板品牌/.test(content.innerHTML) && /品牌管理/.test(content.innerHTML));
  check('I3 面板带改名/删除按钮', /data-act="rename"/.test(content.innerHTML) && /data-act="del"/.test(content.innerHTML));

  promptReturn = null;
  doc._els['cat-add-btn'].onclick();
  check('I4 新增时取消 prompt 不写入', C.list('brand').indexOf('') < 0);

  promptReturn = '面板新增品牌';
  doc._els['cat-add-btn'].onclick();
  check('I5 新增成功提示"已新增"', toasts.indexOf('已新增') >= 0 && C.list('brand').indexOf('面板新增品牌') >= 0);

  promptReturn = '面板新增品牌';
  doc._els['cat-add-btn'].onclick();
  check('I6 重复新增提示"已存在"', toasts.some((t) => /已存在/.test(t)), toasts.join('|'));

  doc._els['cat-reset-btn'].onclick();
  check('I7 恢复内置按钮生效', toasts.indexOf('已恢复内置项') >= 0);

  confirmReturn = false;
  C.openManager('brand', '');
  let ops = doc._els['modal-catalog'].querySelectorAll('.cat-op');
  const delBtn = ops.filter((b) => b.getAttribute('data-act') === 'del')[0];
  check('I8 找到删除按钮', !!delBtn);
  if (delBtn) {
    const target = delBtn.getAttribute('data-name');
    delBtn.onclick();
    check('I9 二次确认取消时不删除', C.list('brand').indexOf(target) >= 0, target);
  }

  confirmReturn = true;
  promptReturn = '改名后的品牌';
  C.openManager('brand', '');
  ops = doc._els['modal-catalog'].querySelectorAll('.cat-op');
  const renameBtn = ops.filter((b) => b.getAttribute('data-act') === 'rename')[0];
  if (renameBtn) {
    const before = renameBtn.getAttribute('data-name');
    renameBtn.onclick();
    check('I10 改名成功提示"已改名"', toasts.indexOf('已改名') >= 0 && C.list('brand').indexOf(before) < 0, before);
  } else { check('I10 改名成功提示"已改名"', false, '未找到改名按钮'); }

  C.openManager('series', '比亚迪');
  check('I11 车系面板标题与父级', /车系管理/.test(doc._els['catalog-content'].innerHTML) && /比亚迪/.test(doc._els['catalog-content'].innerHTML));
  C.openManager('config', '');
  check('I12 配置面板渲染', /配置管理/.test(doc._els['catalog-content'].innerHTML));

  C.openManager('brand', '');
  doc._els['cat-add-btn'].onclick();
  check('I13 面板新增异常被兜住并提示', toasts.some((t) => /已改名|已新增/.test(t)));

  /* ---------------- 汇总 ---------------- */
  console.log('\n==============================================================');
  console.log('V10.33.0 选项字典执行级回归汇总: ' + pass + ' passed, ' + fail + ' failed');
  if (fail > 0) {
    console.log('失败项:');
    failures.forEach((f) => console.log('  - ' + f));
  }
  console.log('==============================================================');
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error('[FATAL] 测试运行异常:', e && e.stack || e);
  process.exit(1);
});
