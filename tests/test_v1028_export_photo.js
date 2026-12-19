/**
 * ============================================================
 * test_v1028_export_photo.js — 单车导出照片内嵌(App 端 file:// 读取)测试
 * ============================================================
 * Bug: js/04-export.js fetchPhotoDataURL(path) 源①用 fetch(path) 读本地照片。
 *      Cordova App 的 www 是 file:///android_asset/www/, 浏览器 Fetch API 对
 *      file:// 协议被 CORS/安全策略拦截 → 源①必失败 → 只剩飞书源②(依赖 Secret/
 *      列目录/网络/20s 超时) → 任一环断即无图(用户报"单车导出未内嵌照片")。
 *
 * 期望: cordova 环境下源①改走 resolveLocalFileSystemURL + FileReader.readAsDataURL
 *       读取打包进 www/vehicle_images/ 的本地照片(返回 dataURL 供文档内嵌);
 *       网页端(非 cordova)仍走同源 fetch(不变); 现拍 data:image base64 直接内嵌不变。
 *
 * 运行: node tests/test_v1028_export_photo.js
 * 要求: 先红后绿——修复前 cordova 分支照片命中=0(红), 修复后走 FileReader 命中>0(绿)。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const src = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const { extractNamedBlock } = require('./e2e_harness');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra){ if(cond){ pass++; console.log('  [PASS] ' + name); } else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); } }
function section(t){ console.log('\n========== ' + t + ' =========='); }

const exportJs = src('js/04-export.js');

/** 构造 cordova 沙箱: fetch(file://)被阻断, resolveLocalFileSystemURL+FileReader 可用 */
function makeCtx(){
  const calls = { fetch: 0, resolve: 0 };
  let resolveImpl;
  class MockFileReader {
    readAsDataURL(file){
      const self = this;
      setTimeout(() => { self.result = 'data:image/jpeg;base64,QUJD'; if (self.onloadend) self.onloadend(); }, 0);
    }
  }
  const sandbox = {
    console,
    fetch: async () => { calls.fetch++; throw new Error('file:// fetch blocked by CORS'); },
    fetchFeishuPhotoDataURL: async () => null,       // 云端兜底不可用(无 Secret)
    blobToDataURL: async () => 'data:image/jpeg;base64,QUJD',
    _exportPhotoCache: {},
    FileReader: MockFileReader,
    setTimeout, clearTimeout,
    window: {
      cordova: { platformId: 'android', file: { applicationDirectory: 'file:///android_asset/' } },
      resolveLocalFileSystemURL: (url, ok, fail) => {
        calls.resolve++;
        if (String(url).indexOf('/www/vehicle_images/') >= 0) {
          ok({ file: (cb, errcb) => cb({ name: 'image1.jpeg', size: 12345 }) });
        } else {
          fail && fail(new Error('not found'));
        }
      }
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(extractNamedBlock(exportJs, 'fetchPhotoDataURL'), ctx, { filename: 'fetchPhotoDataURL.js' });
  return { ctx, calls, sandbox };
}

(async () => {
  /* ---------- 动态: cordova 环境照片命中 ---------- */
  section('动态: cordova 环境源①走 FileReader(非 fetch)');
  {
    const { ctx, calls } = makeCtx();
    let dataUrl = null, err = null;
    try { dataUrl = await vm.runInContext('fetchPhotoDataURL("vehicle_images/image1.jpeg")', ctx); }
    catch (e) { err = e; }
    check('cordova 环境照片命中(data:image dataURL)', typeof dataUrl === 'string' && /^data:image/.test(dataUrl), String(dataUrl));
    check('走 resolveLocalFileSystemURL/FileReader 分支(非 fetch)', calls.resolve >= 1 && calls.fetch === 0, JSON.stringify(calls));
  }

  /* ---------- 动态: 网页端(非 cordova)仍走 fetch ---------- */
  section('动态: 网页端(非 cordova)仍走同源 fetch');
  {
    const exportJs2 = exportJs;
    let fetchCalls = 0;
    const sandbox = {
      console,
      fetch: async () => { fetchCalls++; return { ok: true, blob: async () => ({ size: 999 }) }; },
      fetchFeishuPhotoDataURL: async () => null,
      blobToDataURL: async () => 'data:image/jpeg;base64,QUJD',
      _exportPhotoCache: {},
      window: {},   // 无 cordova
    };
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);
    vm.runInContext(extractNamedBlock(exportJs2, 'fetchPhotoDataURL'), ctx, { filename: 'fetchPhotoDataURL.js' });
    const dataUrl = await vm.runInContext('fetchPhotoDataURL("vehicle_images/image1.jpeg")', ctx);
    check('网页端照片命中(走 fetch)', /^data:image/.test(String(dataUrl)), String(dataUrl));
    check('网页端确实走了 fetch(未被改坏)', fetchCalls >= 1, fetchCalls);
  }

  /* ---------- 静态: 现拍 data:image 分支不变 + cordova 分支存在 ---------- */
  section('静态: data:image 分支 + cordova 分支');
  check('现拍 data:image base64 直接内嵌分支保留', exportJs.includes('data:image') && exportJs.includes('return path'));
  check('源①含 cordova resolveLocalFileSystemURL 分支', /resolveLocalFileSystemURL/.test(exportJs) && /readAsDataURL/.test(exportJs));

  console.log('\n==============================================================');
  console.log('导出照片内嵌测试汇总: ' + pass + ' passed, ' + fail + ' failed');
  if (failures.length) { console.log('失败项: ' + failures.join(' / ')); process.exit(1); }
  else console.log('全部通过 OK');
})();

/* ============================================================
 * V10.35.11 追加: 导出必须与详情页共用「合并媒体视图」
 * ------------------------------------------------------------
 * 现场症状: 资源库上传 / COS 页挂归属只写媒体登记表, 车型 photoPaths 仍是发版基线,
 *   于是详情页能看到 3 张照片, 导出的 Excel/Word/PDF 里只有 1 张 —— 分享出去就丢媒体。
 * 本段锁死: ① exportPhotoPaths/VideoPaths 优先走 mediaViewPaths;
 *           ② Excel 单车导出的"媒体资源/车辆照片"两张表都用合并结果;
 *           ③ fetchPhotoDataURL 在本地未命中时能取 COS 直链(否则照片内嵌为空)。
 * ============================================================ */
(async () => {
  section('V10.35.11 导出媒体来源 = 合并视图');

  function loadExport(mediaViewPathsImpl, extra) {
    const rows = [];
    const sandbox = {
      console: { log(){}, warn(){}, error(){} },
      XLSX: {
        utils: {
          book_new: () => ({ SheetNames: [], Sheets: {} }),
          aoa_to_sheet: (r) => { rows.push(r); return {}; },
          book_append_sheet: () => {},
        },
        write: () => new Uint8Array(8).buffer,
      },
      showToast: () => {},
      setTimeout, clearTimeout, Promise, Date, JSON, Math, Object, Array, String, Number, RegExp, Error,
      ...(extra || {}),
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    if (mediaViewPathsImpl) sandbox.mediaViewPaths = mediaViewPathsImpl;
    vm.runInContext(exportJs, vm.createContext(sandbox), { filename: '04-export.js' });
    return { sandbox, rows };
  }

  const veh = {
    id: 7, display: '三向闭环1219B',
    photoPaths: ['vehicle_images/基线1.jpeg'],
    videoPaths: ['media-library/baseline/base.mp4'],
    steps: ['断开负极'],
  };
  const mergedPhoto = ['vehicle_images/基线1.jpeg', 'vehicle_images/三向闭环1219B/b3_p.jpg', 'vehicle_images/三向闭环1219B/三向闭环1219B_p2_55212cb0.jpg'];
  const mergedVideo = ['media-library/baseline/base.mp4', 'media-library/baseline/tcgv_7d18d4776f.mp4'];

  /* ① 纯函数: 有合并视图就用合并视图 */
  {
    const { sandbox } = loadExport((v, kind) => (kind === 'photo' ? mergedPhoto : mergedVideo));
    check('exportPhotoPaths 走合并视图(含资源库/COS 追加)',
      JSON.stringify(sandbox.exportPhotoPaths(veh)) === JSON.stringify(mergedPhoto), sandbox.exportPhotoPaths(veh));
    check('exportVideoPaths 走合并视图',
      JSON.stringify(sandbox.exportVideoPaths(veh)) === JSON.stringify(mergedVideo));
  }

  /* ② 降级: 合并视图抛错时退回基线, 不允许导出整流中断 */
  {
    const { sandbox } = loadExport(() => { throw new Error('registry broken'); });
    check('合并视图抛错时降级基线(照片)', JSON.stringify(sandbox.exportPhotoPaths(veh)) === JSON.stringify(veh.photoPaths));
    check('合并视图抛错时降级基线(视频)', JSON.stringify(sandbox.exportVideoPaths(veh)) === JSON.stringify(veh.videoPaths));
  }

  /* ③ Excel 单车导出: 媒体资源表 + 车辆照片统计必须是合并后的 3 张 */
  {
    const { sandbox, rows } = loadExport((v, kind) => (kind === 'photo' ? mergedPhoto : mergedVideo));
    sandbox.generateExcelSingle(veh, {});
    const mediaSheet = rows.find(r => r[0] && r[0][0] === '类型' && r[0][1] === '路径/说明');
    const photoSheet = rows.find(r => r[0] && r[0][0] === '车辆照片');
    const photoRows = mediaSheet ? mediaSheet.filter(r => r[0] === '车辆图片') : [];
    const videoRows = mediaSheet ? mediaSheet.filter(r => r[0] === '视频') : [];
    check('Excel 媒体资源表照片行 = 合并后 3 张', photoRows.length === 3, photoRows.length);
    check('Excel 媒体资源表视频行 = 合并后 2 条', videoRows.length === 2, videoRows.length);
    check('Excel 媒体资源表写入资源库路径', JSON.stringify(mediaSheet).indexOf('b3_p.jpg') >= 0);
    check('Excel 车辆照片统计用合并数(3张)', photoSheet && String(photoSheet[1][0]).indexOf('3张') >= 0, photoSheet && photoSheet[1]);
  }

  /* ④ fetchPhotoDataURL: 本地 file:// 失败后必须能落 COS 直链 */
  {
    const cosKey = 'vehicle_images/三向闭环1219B/b3_p.jpg';
    let cosFetched = 0;
    const blob = { size: 2048 };
    const sandbox = {
      console: { log(){}, warn(){}, error(){} },
      fetch: async (u) => {
        if (String(u).indexOf('cos.example.com') >= 0) { cosFetched++; return { ok: true, blob: async () => blob }; }
        throw new Error('file:// blocked');
      },
      fetchFeishuPhotoDataURL: async () => null,
      blobToDataURL: async () => 'data:image/jpeg;base64,QUJD',
      _exportPhotoCache: {},
      setTimeout, clearTimeout, Promise, Date, JSON, Math, Object, Array, String, Number, RegExp, Error,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.mediaCosPhotoUrl = (p) => 'https://cos.example.com/' + encodeURI(p);
    vm.runInContext(exportJs, vm.createContext(sandbox), { filename: '04-export.js' });
    const dataUrl = await sandbox.fetchPhotoDataURL(cosKey);
    check('本地未命中 → 走 COS 直链取图', cosFetched === 1, cosFetched);
    check('COS 直链转出 dataURL 供内嵌', /^data:image/.test(String(dataUrl)), String(dataUrl));
  }

  console.log('\n==============================================================');
  console.log('导出媒体合并视图测试汇总: ' + pass + ' passed, ' + fail + ' failed');
  if (failures.length) { console.log('失败项: ' + failures.join(' / ')); process.exit(1); }
  else console.log('全部通过 OK');
})();
