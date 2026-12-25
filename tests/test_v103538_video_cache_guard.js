/* ===========================================================
 * V10.35.38 视频缓存有效性防护测试
 * 运行: node tests/test_v103538_video_cache_guard.js   (仓库根目录)
 *
 * 背景: 现场"车辆详情页视频打不开"的真实成因之一是历史版本把 COS 404/403
 * 错误页回包(几百字节 XML)当成视频写入 video_cache,之后每次点开命中的
 * 都是坏缓存,播放器报 MEDIA_ELEMENT_ERROR: Format error。
 *
 * 覆盖:
 *  1) CACHE_MIN_VIDEO_BYTES 常量为 64KB
 *  2) cacheSaveBlob 拒绝写入过小的"视频"
 *  3) cacheFileUrl 命中坏缓存时删除并返回 null(调用方回退网络源链)
 *  4) cacheFileUrl 命中正常缓存时照常返回 file:// URL
 *  5) cacheUrlToDisk 的 cordova 分支校验 HTTP 状态码与 Content-Type
 *
 * 零第三方依赖: node:vm + 极简 cordova 文件系统 mock,直接驱动真实源码。
 * =========================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const BOOT = fs.readFileSync(path.join(ROOT, 'js/00-bootstrap.js'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? '  -> ' + extra : '')); }
}

function extractFn(code, name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\(');
  const m = re.exec(code);
  if (!m) return null;
  const open = code.indexOf('{', m.index);
  let d = 0, j = open;
  for (; j < code.length; j++) {
    const c = code[j];
    if (c === '{') d++;
    else if (c === '}') { d--; if (d === 0) { j++; break; } }
  }
  return code.slice(m.index, j);
}

function extractConst(code, name) {
  const m = code.match(new RegExp('const\\s+' + name + '\\s*=\\s*([^;]+);'));
  return m ? m[1].trim() : null;
}

/* ---------------- 构造最小 cordova 文件系统环境 ---------------- */
function makeCtx(files) {
  // files: {name: sizeBytes}
  const removed = [];
  const written = [];
  const dirEntry = {
    getFile(name, opts, ok, err) {
      if (opts && opts.create) {
        return ok({
          createWriter(cb) {
            cb({
              write() {
                written.push(name);
                setImmediate(() => { if (this.onwriteend) this.onwriteend(); });
              },
              onwriteend: null,
              onerror: null,
            });
          },
          toURL() { return 'file:///data/tcg_cache/video_cache/' + name; },
        });
      }
      if (Object.prototype.hasOwnProperty.call(files, name)) {
        return ok({
          toURL() { return 'file:///data/tcg_cache/video_cache/' + name; },
          file(cb) { cb({ size: files[name] }); },
          remove(okR, errR) { removed.push(name); if (okR) okR(); },
        });
      }
      return err(new Error('NOT_FOUND'));
    },
    createReader() { return { readEntries(cb) { cb([]); } }; },
  };
  // rootEntry.getDirectory(CACHE_ROOT_DIR) -> cacheRoot; cacheRoot.getDirectory(sub) -> dirEntry
  const rootEntry = { getDirectory(n, o, ok) { ok({ getDirectory(n2, o2, ok2) { ok2(dirEntry); } }); } };
  const ctx = {
    console: { log() {}, warn() {}, debug() {}, error() {} },
    Promise, setTimeout, setImmediate, Date, Math, JSON, String, Number, Object, Array, Error,
    localStorage: { getItem() { return null; }, setItem() {} },
    window: { resolveLocalFileSystemURL: (p, ok) => ok(rootEntry) },
    cordova: { file: { dataDirectory: 'file:///data/' } },
    Blob,
    _removed: removed,
    _written: written,
  };
  ctx.window.cordova = ctx.cordova;
  vm.createContext(ctx);
  const code = [
    'const CACHE_ROOT_DIR=' + extractConst(BOOT, 'CACHE_ROOT_DIR') + ';',
    'const CACHE_DIR_VIDEOS=' + extractConst(BOOT, 'CACHE_DIR_VIDEOS') + ';',
    'const CACHE_DIR_DOCS=' + extractConst(BOOT, 'CACHE_DIR_DOCS') + ';',
    'const CACHE_MAX_FILE_BYTES=' + extractConst(BOOT, 'CACHE_MAX_FILE_BYTES') + ';',
    'const CACHE_MIN_VIDEO_BYTES=' + extractConst(BOOT, 'CACHE_MIN_VIDEO_BYTES') + ';',
    extractFn(BOOT, '_cacheIndexLoad'),
    extractFn(BOOT, '_cacheIndexSave'),
    extractFn(BOOT, '_cacheDirEntry'),
    extractFn(BOOT, 'cacheSaveBlob'),
    extractFn(BOOT, 'cacheFileUrl'),
  ].filter(Boolean).join('\n');
  vm.runInContext(code, ctx);
  return ctx;
}

(async () => {
  console.log('\n========== 1. 常量 ==========');
  const minRaw = extractConst(BOOT, 'CACHE_MIN_VIDEO_BYTES');
  check('CACHE_MIN_VIDEO_BYTES 已定义', !!minRaw, String(minRaw));
  check('CACHE_MIN_VIDEO_BYTES 为 64KB', /64\s*\*\s*1024/.test(String(minRaw)), String(minRaw));

  console.log('\n========== 2. cacheSaveBlob 拒绝错误页回包 ==========');
  const ctxA = makeCtx({});
  const tiny = await ctxA.cacheSaveBlob('video_cache', 'tcgv_bad.mp4', new Blob([Buffer.alloc(500)]));
  check('小于 64KB 的视频不写入缓存', tiny === null, String(tiny));
  check('未产生写入动作', ctxA._written.length === 0, JSON.stringify(ctxA._written));
  const okBlob = await ctxA.cacheSaveBlob('video_cache', 'tcgv_ok.mp4', new Blob([Buffer.alloc(2 * 1024 * 1024)]));
  check('正常体量视频允许缓存', typeof okBlob === 'string', String(okBlob));
  const docSmall = await ctxA.cacheSaveBlob('exported_docs', 'a.txt', new Blob([Buffer.from('hi')]));
  check('体积门禁只针对视频目录(文档不受影响)', typeof docSmall === 'string', String(docSmall));

  console.log('\n========== 3. cacheFileUrl 命中坏缓存 ==========');
  const ctxB = makeCtx({ 'tcgv_bad.mp4': 500 });
  const badUrl = await ctxB.cacheFileUrl('video_cache', 'tcgv_bad.mp4');
  check('坏缓存返回 null(触发网络源链回退)', badUrl === null, String(badUrl));
  check('坏缓存文件被删除', ctxB._removed.includes('tcgv_bad.mp4'), JSON.stringify(ctxB._removed));

  console.log('\n========== 4. cacheFileUrl 命中正常缓存 ==========');
  const ctxC = makeCtx({ 'tcgv_good.mp4': 8 * 1024 * 1024 });
  const goodUrl = await ctxC.cacheFileUrl('video_cache', 'tcgv_good.mp4');
  check('正常缓存返回 file:// URL', typeof goodUrl === 'string' && goodUrl.startsWith('file://'), String(goodUrl));
  check('正常缓存不被删除', ctxC._removed.length === 0, JSON.stringify(ctxC._removed));

  console.log('\n========== 5. cacheUrlToDisk 响应校验 ==========');
  const diskFn = extractFn(BOOT, 'cacheUrlToDisk') || '';
  check('校验状态码(非 200 拒绝)', /HTTP\s*['"+]?\s*\+?\s*st|HTTP ' \+ st/.test(diskFn) || /reject\(new Error\('HTTP '\+st\)\)/.test(diskFn), '未命中状态码校验');
  check('校验 Content-Type 必须 video/*', /video\\\//.test(diskFn) && /reject\(new Error\('Content-Type /.test(diskFn), '未命中类型校验');

  console.log('\n==== SUMMARY pass=' + pass + ' fail=' + fail + ' ====');
  process.exit(fail === 0 ? 0 : 1);
})();