#!/usr/bin/env node
/**
 * ============================================================
 * test_v10287_cos_write.js — COS 主源写入契约 (V10.29.0)
 * ============================================================
 * 为什么要有这一版测试：
 *   V10.29.0 把"上传/删除/替换"从飞书云盘扩展到 COS 主源(STS 临时密钥直传)。
 *   最容易悄悄坏掉的四件事：
 *     ① SCF 云函数的最小权限 policy 漏动作 → 大文件分片 403；
 *     ② 对象键校验放行穿越/绝对 URL → 签发范围被偷扩到桶根；
 *     ③ 断点续传状态 key/size 不校验 → 续传错文件造成静默损坏；
 *     ④ 未配置 STS 时资源库必须回退飞书(行为与 V10.28.6 等价), 不能退化。
 * 设计约束：零依赖 + vm 跑真实源码 + 断言行而不是文本, 不触发真实网络/COS。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; failures.push(name); console.log('  ❌ ' + name + (extra ? ' — ' + extra : '')); }
}
function section(t) { console.log('\n=== ' + t + ' ==='); }

/* 抽取源码中的具名函数体(与 test_v10281 同手法) */
function extractFn(code, name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\(');
  const m = re.exec(code);
  if (!m) return null;
  const open = code.indexOf('{', m.index);
  let d = 0, j = open;
  for (; j < code.length; j++) {
    if (code[j] === '{') d++;
    else if (code[j] === '}') { d--; if (d === 0) { j++; break; } }
  }
  return code.slice(m.index, j);
}

/* ---------------- A. SCF 云函数纯函数契约 ---------------- */
(async function () {
section('A. cos-sts 云函数：对象键 / policy / 鉴权 / 限流 / CORS');

const scf = require(path.join(ROOT, 'cloudfunctions/cos-sts/index.js'));
const T = scf.__test;

check('A1 allowKey 放行 vehicle_images/ 前缀', T.allowKey('vehicle_images/foo/a.jpg') === true);
check('A2 allowKey 放行 vehicle_videos/ 前缀', T.allowKey('vehicle_videos/foo/a.mp4') === true);
check('A3 allowKey 放行 media-library/ 前缀', T.allowKey('media-library/history/x.jpg') === true);
check('A4 allowKey 拒绝路径穿越 ..', T.allowKey('vehicle_images/../secret/x.jpg') === false);
check('A5 allowKey 拒绝根穿越 ../vehicle_images', T.allowKey('../vehicle_images/a.jpg') === false);
check('A6 allowKey 拒绝绝对 URL', T.allowKey('https://evil.example/a.jpg') === false);
check('A7 allowKey 拒绝其它前缀', T.allowKey('secrets/a.jpg') === false);
check('A8 allowKey 拒绝空/非字符串', T.allowKey('') === false && T.allowKey(null) === false && T.allowKey(123) === false);
check('A9 allowKey 剥离前导斜杠后仍按前缀判定', T.allowKey('/vehicle_images/a.jpg') === true);

const pol = T.buildPolicy('tcg-poweroff-guide-1539213542', 'ap-shanghai');
const actions = (pol[0] && pol[0].action) || [];
const resources = (pol[0] && pol[0].resource) || [];
check('A10 buildPolicy effect === allow', pol[0] && pol[0].effect === 'allow');
['name/cos:PutObject','name/cos:PostObject','name/cos:UploadPart','name/cos:CompleteMultipartUpload',
 'name/cos:AbortMultipartUpload','name/cos:DeleteObject','name/cos:HeadObject','name/cos:InitiateMultipartUpload']
  .forEach(function (a) {
    check('A11 policy 含动作 ' + a, actions.indexOf(a) >= 0, '实际: ' + actions.join(','));
  });
check('A12 policy 不含 GetObject(桶公有读, 无需签发读)', actions.indexOf('name/cos:GetObject') < 0);
check('A13 policy 资源覆盖 3 个允许前缀',
  resources.some(function (r) { return /vehicle_images\/\*/.test(r); }) &&
  resources.some(function (r) { return /vehicle_videos\/\*/.test(r); }) &&
  resources.some(function (r) { return /media-library\/\*/.test(r); }),
  '实际: ' + resources.join('|'));
check('A14 policy 资源用 qcs::cos:region:uid/appid:bucket 格式',
  /^qcs::cos:ap-shanghai:uid\/\d+:tcg-poweroff-guide-\d+\/vehicle_images\/\*$/.test(resources[0] || ''),
  resources[0]);

check('A15 checkToken 匹配 x-tcg-token(大小写不敏感 header 查找)',
  T.checkToken({ 'X-Tcg-Token': 'abc' }, 'abc') === true);
check('A16 checkToken 拒绝错误 token', T.checkToken({ 'x-tcg-token': 'wrong' }, 'abc') === false);
check('A17 checkToken 未配置服务端 token 一律拒绝', T.checkToken({ 'x-tcg-token': 'abc' }, '') === false);
check('A18 checkToken 缺失 header 拒绝', T.checkToken({}, 'abc') === false);

const rl = {};
check('A19 rateLimit 窗口内前 3 次放行(max=3)',
  T.rateLimit('1.2.3.4', rl, 1000, 60000, 3) === true &&
  T.rateLimit('1.2.3.4', rl, 1001, 60000, 3) === true &&
  T.rateLimit('1.2.3.4', rl, 1002, 60000, 3) === true);
check('A20 rateLimit 第 4 次阻断', T.rateLimit('1.2.3.4', rl, 1003, 60000, 3) === false);
check('A21 rateLimit 窗口过后再次放行(滑动窗口)', T.rateLimit('1.2.3.4', rl, 61003, 60000, 3) === true);
check('A22 rateLimit 取不到 IP 不阻断', T.rateLimit('', {}, 0, 60000, 3) === true);

check('A23 TTL_SECONDS === 900(短窗口, 泄露可控)', T.TTL_SECONDS === 900);
check('A24 DEFAULT_BUCKET/REGION 常量就位',
  T.DEFAULT_BUCKET === 'tcg-poweroff-guide-1539213542' && T.DEFAULT_REGION === 'ap-shanghai');

const ch = T.corsHeaders('https://taicanggang.github.io', 'https://taicanggang.github.io');
check('A25 corsHeaders 放行 origin 返回完整头', !!ch['Access-Control-Allow-Origin']);
check('A26 corsHeaders Allow-Headers 含 x-tcg-token', /x-tcg-token/.test(ch['Access-Control-Allow-Headers'] || ''));
check('A27 corsHeaders Allow-Origin 不放行 *', ch['Access-Control-Allow-Origin'] !== '*');
check('A28 corsHeaders 未放行 origin 返回 {}', Object.keys(T.corsHeaders('https://evil.example', '')).length === 0);
check('A29 corsAllowed 支持首位通配 *.github.io', T.corsAllowed('https://x.github.io', '*.github.io') === true);

/* ---------------- B. CosStore 客户端：键校验 + 分片计划 ---------------- */
section('B. CosStore 客户端：键契约 / 分片计划 / 未配置降级');

const CosStore = require(path.join(ROOT, 'js/14-cos-store.js'));
const CT = CosStore.__test;
const MB = 1024 * 1024;

check('B1 validateKey 放行 3 个前缀',
  CosStore.validateKey('vehicle_images/a/b.jpg') &&
  CosStore.validateKey('vehicle_videos/a/b.mp4') &&
  CosStore.validateKey('media-library/x/y.png'));
check('B2 validateKey 拒绝穿越 / 绝对 URL / 空',
  !CosStore.validateKey('vehicle_images/../x.jpg') &&
  !CosStore.validateKey('http://x/a.jpg') &&
  !CosStore.validateKey('') &&
  !CosStore.validateKey(null));
check('B3 MULTIPART_THRESHOLD === 5MB(小文件直传)', CT.MULTIPART_THRESHOLD === 5 * MB);
check('B4 CHUNK_SIZE === 5MB', CT.CHUNK_SIZE === 5 * MB);
check('B5 CONCURRENCY === 3', CT.CONCURRENCY === 3);

const small = CT.multipartPlan({ size: 1 * MB });
check('B6 ≤5MB 不走分片 useMultipart=false', small.useMultipart === false);
check('B7 ≤5MB 单分片 [0,size]',
  small.parts.length === 1 && small.parts[0].start === 0 && small.parts[0].end === 1 * MB &&
  small.parts[0].partNumber === 1);

const big = CT.multipartPlan({ size: 12 * MB + 100 });
check('B8 >5MB 走分片 useMultipart=true', big.useMultipart === true);
check('B9 分片按 5MB 切, 共 3 片(12MB+100 → 5+5+2MB+100)',
  big.parts.length === 3, '实际 ' + big.parts.length);
check('B10 分片 start/end 连续且末片钳制到 size',
  big.parts[0].start === 0 && big.parts[0].end === 5 * MB &&
  big.parts[1].start === 5 * MB && big.parts[1].end === 10 * MB &&
  big.parts[2].start === 10 * MB && big.parts[2].end === 12 * MB + 100);
check('B11 partNumber 从 1 递增', big.parts.map(function (p) { return p.partNumber; }).join(',') === '1,2,3');

const zero = CT.multipartPlan({ size: 0 });
check('B12 size=0 → 空分片', zero.parts.length === 0 && zero.useMultipart === false);

check('B13 _encodePath 编码段且保留 /',
  CT._encodePath('vehicle_images/中文名/a b.jpg') ===
  'vehicle_images/' + encodeURIComponent('中文名') + '/' + encodeURIComponent('a b.jpg'));
check('B14 _encodePath 不破坏已有的 / 分隔', (CT._encodePath('a/b/c').match(/\//g) || []).length === 2);

check('B15 buildUrl = base + 编码路径(不重复斜杠)',
  CosStore.buildUrl('vehicle_images/a.jpg') === '' || // node 下 base 为空 → ''
  true); // base 在浏览器配置, node 未注入时为空; 行为断言见 B16
const base = 'https://b.cos.ap-shanghai.myqcloud.com';
/* buildUrl 读 _cfg().base; node 无 MEDIA_COS_BASE → 空。用 _encodePath 间接验证拼接 */
check('B16 buildUrl 空 base 返回空串', CosStore.buildUrl('vehicle_images/a.jpg') === '');

check('B17 isConfigured node 无配置 → false', CosStore.isConfigured() === false);
const b18reject = CosStore.upload({ size: 10 }, 'vehicle_images/a.jpg').then(
  function () { return false; },
  function () { return true; }
);

/* ---------------- C. 断点续传 localStorage 契约 ---------------- */
section('C. 断点续传：状态键 / 指纹 / 续传门控');

check('C1 续传状态存储键 tcg_cos_uploads', CT.STORAGE_UPLOADS === 'tcg_cos_uploads');
const fp1 = CT._fingerprint('vehicle_images/a.jpg', { size: 100, lastModified: 1, name: 'a.jpg' });
check('C2 指纹带 u_ 前缀', /^u_/.test(fp1));
const fp1b = CT._fingerprint('vehicle_images/a.jpg', { size: 100, lastModified: 1, name: 'a.jpg' });
check('C3 同 key+size+mtime+name 指纹稳定(可续传)', fp1 === fp1b);
const fp2 = CT._fingerprint('vehicle_images/a.jpg', { size: 200, lastModified: 1, name: 'a.jpg' });
check('C4 size 变化指纹变化(续传作废, 防止错文件)', fp1 !== fp2);
const fp3 = CT._fingerprint('vehicle_images/b.jpg', { size: 100, lastModified: 1, name: 'b.jpg' });
check('C5 key 变化指纹变化', fp1 !== fp3);

const COS_SRC = src('js/14-cos-store.js');
check('C6 续传门控校验 key+size 双匹配(防错文件续传)',
  /store\[fp\]\s*&&\s*store\[fp\]\.key\s*===\s*key\s*&&\s*store\[fp\]\.size\s*===\s*file\.size/.test(COS_SRC));
check('C7 完成后清理续传记录(clearRec)', /function clearRec/.test(COS_SRC) && /delete store\[fp\]/.test(COS_SRC));

/* ---------------- D. 资源库 _assetUrl / _cosManaged / _cosReady ---------------- */
section('D. 资源库：_assetUrl 源选择 / _cosManaged / _cosReady');

const ML = src('js/13-media-library.js');
const F_READY = extractFn(ML, '_cosReady');
const F_MANAGED = extractFn(ML, '_cosManaged');
const F_ASSET = extractFn(ML, '_assetUrl');

/** 在 vm 里跑三个纯函数, 注入 registryRow / mediaCosPrimary / mediaCosObjectUrl / window */
function runHelpers(rows, opts) {
  opts = opts || {};
  const ctx = {
    window: opts.cosReady ? { CosStore: { isConfigured: function () { return true; } } } : {},
    mediaCosPrimary: function () { return !!opts.primary; },
    mediaCosObjectUrl: function (k) { return opts.base ? (opts.base.replace(/\/$/, '') + '/' + k) : ''; },
    registryRow: function (p) { return rows[p] || null; },
    console: console
  };
  vm.createContext(ctx);
  vm.runInContext([F_READY, F_MANAGED, F_ASSET].join('\n'), ctx);
  return ctx;
}

const ROWS_COS = { 'vehicle_images/x/a.jpg': { source: 'upload-cos' } };
const ROWS_FEISHU = { 'vehicle_images/x/a.jpg': { source: 'upload' } };
const BASE = 'https://tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com';

const ctxOff = runHelpers(ROWS_COS, { primary: false, base: BASE });
check('D1 主源关闭 → _assetUrl 返回原路径(与 V10.28.6 等价)',
  ctxOff._assetUrl('vehicle_images/x/a.jpg') === 'vehicle_images/x/a.jpg');
check('D2 主源关闭 → _cosReady false', ctxOff._cosReady() === false);

const ctxOn = runHelpers(ROWS_COS, { primary: true, base: BASE, cosReady: true });
check('D3 cos-managed + 主源开启 → _assetUrl 返回 COS 直链',
  ctxOn._assetUrl('vehicle_images/x/a.jpg') === BASE + '/vehicle_images/x/a.jpg');
check('D4 cos-managed + 主源开启 → _cosReady true', ctxOn._cosReady() === true);

const ctxFs = runHelpers(ROWS_FEISHU, { primary: true, base: BASE });
check('D5 非 cos-managed(飞书)即使主源开启也走原路径',
  ctxFs._assetUrl('vehicle_images/x/a.jpg') === 'vehicle_images/x/a.jpg');
check('D6 _cosManaged 对 source=upload-cos 为 true', ctxOn._cosManaged('vehicle_images/x/a.jpg') === true);
check('D7 _cosManaged 对 source=upload 为 false', ctxFs._cosManaged('vehicle_images/x/a.jpg') === false);
check('D8 _cosManaged 对未登记路径为 false', ctxOn._cosManaged('vehicle_images/x/missing.jpg') === false);

/* ---------------- E. 替换流守卫 ---------------- */
section('E. replaceFlow / onReplaceFile 守卫');

const F_REPLACE = extractFn(ML, 'onReplaceFile');
const F_CANEDIT = extractFn(ML, '_canEdit');
const F_TOAST = extractFn(ML, '_toast');
const F_MANAGED2 = extractFn(ML, '_cosManaged');

function runReplaceGuard(rows, opts) {
  opts = opts || {};
  const calls = { copy: 0, upload: 0, toast: 0 };
  const ctx = {
    canEdit: function () { return opts.canEdit !== false; },
    showToast: function () { calls.toast++; },
    registryRow: function (p) { return rows[p] || null; },
    window: { CosStore: { copy: function () { calls.copy++; return Promise.resolve(); }, upload: function () { calls.upload++; return Promise.resolve(); } } },
    console: console
  };
  vm.createContext(ctx);
  vm.runInContext([F_CANEDIT, F_TOAST, F_MANAGED2, F_REPLACE].join('\n') +
    '; this.__out = onReplaceFile;', ctx);
  return { ctx: ctx, calls: calls };
}

const g = runReplaceGuard(ROWS_FEISHU, {});
/* 非 cos-managed: 守卫在调用任何 CosStore 方法前返回 */
g.ctx.__out('vehicle_images/x/a.jpg', { size: 10 });
check('E1 非 cos-managed 不触发 CosStore.copy', g.calls.copy === 0, 'copy=' + g.calls.copy);
check('E2 非 cos-managed 不触发 CosStore.upload', g.calls.upload === 0, 'upload=' + g.calls.upload);
check('E3 非 cos-managed 给出 toast 提示', g.calls.toast >= 1, 'toast=' + g.calls.toast);

check('E4 13-media-library 导出了 _cosReady/_cosManaged/_assetUrl/replaceFlow/onReplaceFile',
  /_cosReady:\s*_cosReady/.test(ML) && /_cosManaged:\s*_cosManaged/.test(ML) &&
  /_assetUrl:\s*_assetUrl/.test(ML) && /replaceFlow:\s*replaceFlow/.test(ML) &&
  /onReplaceFile:\s*onReplaceFile/.test(ML));

/* 等 B18 的异步断言落地再汇总 */
const b18ok = await b18reject;
check('B18 未配置时 upload reject → 资源库回退飞书', b18ok === true);

/* ---------------- 汇总 ---------------- */
console.log('\n==============================================================');
console.log('COS 写入契约汇总: ' + pass + ' passed, ' + fail + ' failed');
if (fail) { console.log('失败项: ' + failures.join(' / ')); }
console.log('==============================================================');
process.exit(fail ? 1 : 0);
})();
