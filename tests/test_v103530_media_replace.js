/**
 * V10.35.30 需求5 回归测试: 删除前置「替换文件」
 *
 * 现场诉求: 组长发现车型照片/视频传错了, 以前只能"删掉再补传", 删完详情缺一块,
 *   旧文件一旦硬删就回不来。新语义要求:
 *   ① 删除入口先提供「替换文件」;
 *   ② 替换 = 新文件入库 + 旧文件进回收站(不物理删除);
 *   ③ 旧文件软删/硬删由组长在回收站里决定;
 *   ④ 替换必须先上传成功再动旧文件(不能换了一半), 且类型必须一致;
 *   ⑤ 车辆详情页也要能直接替换(组长的发现路径在详情页)。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const SRC_PATH = path.join(ROOT, 'js', '13-media-library.js');
const SRC = fs.readFileSync(SRC_PATH, 'utf8');

let passed = 0, failed = 0;
function ok(name, fn){
  try{ fn(); passed++; console.log('  ✓ ' + name); }
  catch(e){ failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.message)); }
}

/** 从源码里抠出某个顶层函数(含嵌套大括号), 放进沙箱里执行以便做行为断言 */
function extractFn(name){
  const start = SRC.indexOf('function ' + name + '(');
  assert(start >= 0, '源码中找不到函数 ' + name);
  let i = SRC.indexOf('{', start), depth = 0;
  for(; i < SRC.length; i++){
    const c = SRC[i];
    if(c === '{') depth++;
    else if(c === '}'){ depth--; if(depth === 0){ i++; break; } }
  }
  return SRC.slice(start, i);
}

function sandboxWith(names){
  const ctx = { console: console, String: String, Number: Number, RegExp: RegExp };
  vm.createContext(ctx);
  names.forEach(function(n){ vm.runInContext(extractFn(n), ctx); });
  return ctx;
}

console.log('\nV10.35.30 需求5 · 删除前置「替换文件」');

/* ---------- T1 文件类型判定 ---------- */
const k = sandboxWith(['_fileKind']);
ok('T1 视频按 mime/扩展名识别为 video', function(){
  assert.strictEqual(k._fileKind({ name: 'a.bin', type: 'video/mp4' }), 'video');
  assert.strictEqual(k._fileKind({ name: '出差记录.MP4', type: '' }), 'video');
  assert.strictEqual(k._fileKind({ name: 'x.mov', type: '' }), 'video');
});
ok('T2 照片按 mime/扩展名识别为 photo', function(){
  assert.strictEqual(k._fileKind({ name: 'a.bin', type: 'image/jpeg' }), 'photo');
  assert.strictEqual(k._fileKind({ name: '现场照.JPG', type: '' }), 'photo');
  assert.strictEqual(k._fileKind({ name: 'x.heic', type: '' }), 'photo');
});
ok('T3 无法识别时返回空串(不猜)', function(){
  assert.strictEqual(k._fileKind({ name: 'readme.pdf', type: 'application/pdf' }), '');
  assert.strictEqual(k._fileKind(null), '');
});

/* ---------- T2 可行性判定 ---------- */
const p = sandboxWith(['planReplaceMedia', 'replaceReasonText']);
ok('T4 类型不一致必须拒绝(照片槽不能被视频顶替)', function(){
  const r = p.planReplaceMedia('vehicle_images/A/a.jpg', 'photo', 'video', 1);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'kind-mismatch');
});
ok('T5 同类型允许替换, 并标注是否共享', function(){
  const r1 = p.planReplaceMedia('vehicle_images/A/a.jpg', 'photo', 'photo', 1);
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.shared, false);
  const r2 = p.planReplaceMedia('vehicle_images/A/a.jpg', 'photo', 'photo', 3);
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.shared, true);
});
ok('T6 无路径/未知文件拒绝', function(){
  assert.strictEqual(p.planReplaceMedia('', 'photo', 'photo', 1).reason, 'no-path');
  assert.strictEqual(p.planReplaceMedia('a.jpg', 'photo', '', 1).reason, 'unknown-file');
});
ok('T7 拒绝文案按资产类型说人话', function(){
  assert(/照片/.test(p.replaceReasonText('kind-mismatch', 'photo')));
  assert(/视频/.test(p.replaceReasonText('kind-mismatch', 'video')));
  assert(/图片或视频/.test(p.replaceReasonText('unknown-file', 'photo')));
});

/* ---------- T3 删除弹层先给「替换」这条路 ---------- */
ok('T8 删除弹层出现「替换文件」按钮', function(){
  assert(/MediaLibrary\.replaceChosen\(\)/.test(SRC), '弹层缺少替换入口');
  assert(/<b>替换文件<\/b>/.test(SRC), '替换按钮缺少可读标题');
});
ok('T9 「替换文件」排在软删除之前(先给不丢数据的选项)', function(){
  const iRep = SRC.indexOf('MediaLibrary.replaceChosen()');
  const iSoft = SRC.indexOf('MediaLibrary.softDeleteChosen()');
  assert(iRep > 0 && iSoft > 0, '找不到两个入口');
  assert(iRep < iSoft, '替换应排在软删除之前');
});
ok('T10 弹层说清「原文件进回收站, 软/硬删自己定」', function(){
  assert(/原文件移入回收站/.test(SRC));
  assert(/软删除或硬删除/.test(SRC));
});

/* ---------- T4 替换执行顺序与旧文件归宿 ---------- */
ok('T11 replaceChosen 走同一条 replaceFlow, 不另起一套', function(){
  const body = extractFn('replaceChosen');
  assert(/replaceFlow\(path\)/.test(body));
});
ok('T12 先上传新文件, 后处理旧文件(顺序不可颠倒)', function(){
  const body = extractFn('_doReplaceMedia');
  const iUp = body.indexOf('await onUploadFiles(');
  const iTrash = body.indexOf('moveToTrash(');
  const iTomb = body.indexOf('registryTombstone(');
  assert(iUp > 0 && iTrash > 0 && iTomb > 0, '关键调用缺失');
  assert(iUp < iTrash && iUp < iTomb, '必须先上传成功再动旧文件');
});
ok('T13 旧文件进回收站 + 写墓碑, 不做物理删除', function(){
  const body = extractFn('_doReplaceMedia');
  assert(/moveToTrash\(path, 'replaced'/.test(body), '旧文件未按替换原因入回收站');
  assert(/registryTombstone\(path, 'replaced'/.test(body), '旧文件未写墓碑(视图隐藏)');
  assert(!/hardDelete\(/.test(body), '替换流程内不得自动硬删除');
  assert(!/runHardDelete\(/.test(body), '替换流程内不得自动清理云端');
});
ok('T14 上传失败不动旧资产', function(){
  const body = extractFn('_doReplaceMedia');
  /* V10.35.31: 上传结果从布尔 uploaded 改成结构体 up(需要拿到 reuse/added),
   * 失败判定仍必须出现在回收之前, 且文案要明确告知旧文件没动。 */
  assert(/if\(!up \|\| /.test(body), '缺少上传失败判定');
  const iFail = body.indexOf('if(!up ||');
  const iTrash = body.indexOf('moveToTrash(');
  assert(iFail > 0 && iFail < iTrash, '上传失败分支必须在回收之前返回');
  assert(/原文件保持不动/.test(body));
});
ok('T15 新文件必须真的多出一条资产才继续', function(){
  const body = extractFn('_doReplaceMedia');
  assert(/before\.indexOf\(p\) < 0/.test(body), '未做登记表前后差分');
  assert(/原文件保持不动/.test(body));
});
ok('T16 替换后同步云端并刷新三端视图', function(){
  const body = extractFn('_doReplaceMedia');
  assert(/_scheduleRegistrySync\(\)/.test(body), '登记表未同步');
  assert(/notifyMediaChange\('media-replaced'\)/.test(body), '未通知媒体变更');
});
ok('T17 不再原地覆盖旧文件(旧版 history 备份方案已退役)', function(){
  assert(SRC.indexOf('media-library/history/') < 0, '旧版原地覆盖备份逻辑仍在');
  const body = extractFn('onReplaceFile');
  assert(!/TCG_COS\.upload\(\{ key: path/.test(body), '仍在用同一 key 覆盖');
});

/* ---------- T5 详情页入口 ---------- */
ok('T18 车辆详情媒体块带「替换」按钮', function(){
  assert(/data-media-replace/.test(SRC), '详情页缺少替换入口');
  assert(/rb\.textContent = '替换'/.test(SRC));
});
ok('T19 详情页替换会锁定当前车型, 不再二次选车', function(){
  const body = extractFn('detailReplace');
  assert(/_replaceOwnerHint =/.test(body));
  assert(/replaceFlow\(path\)/.test(body));
  const onRep = extractFn('onReplaceFile');
  assert(/_replaceOwnerHint/.test(onRep), '替换主流程未消费车型提示');
});
ok('T20 共享媒体只替换当前车型, 不整体销毁', function(){
  const body = extractFn('onReplaceFile');
  assert(/baselineOnly: true/.test(body), '共享判定未用基线引用');
  assert(/_pickVehicleForReplace/.test(body), '共享媒体缺少车主选择');
  const pick = extractFn('_pickVehicleForReplace');
  assert(/owners\.length === 1/.test(pick), '单车主应直接放行');
});

/* ---------- T6 V10.35.31 现场回归: 选到库里的已有文件也必须能替换 ----------
 * 现场复现: 详情页点「替换」→ 相册选一张之前传过的照片 → 得到"资源上传失败1个 /
 * 新文件与资源库里已有内容重复（未新增资产）", 替换不了。组长真实意图没被理解:
 * 他要的是"这个槽位换成这张图", 内容在不在库里不是重点。 */
const uploadBody = (function(){
  const start = SRC.indexOf('async function onUploadFiles(');
  assert(start >= 0, '找不到 onUploadFiles');
  let i = SRC.indexOf('{', start), depth = 0;
  for(; i < SRC.length; i++){
    if(SRC[i] === '{') depth++;
    else if(SRC[i] === '}'){ depth--; if(depth === 0){ i++; break; } }
  }
  return SRC.slice(start, i);
})();
ok('T21 上传支持"允许复用量"并回传命中路径, 不再把意图静默丢弃', function(){
  assert(/function onUploadFiles\(fileList, opts\)/.test(uploadBody), '缺少 opts 入参');
  assert(/acceptDuplicate/.test(uploadBody), '缺少复用开关');
  assert(/reusePaths\.push\(seen\)/.test(uploadBody), '命中的既有资产未回传');
  assert(/return \{ ok: ok, fail: fail/.test(uploadBody), '缺少结果结构(调用方无法判断是否可复用)');
  assert(/addedPaths\.push\(rowPath\)/.test(uploadBody), '未记录本轮真实新增资产');
});
ok('T22 普通上传仍是"重复跳过", 行为未被替换逻辑污染', function(){
  const iDup = uploadBody.indexOf('if(acceptDup){');
  const iSkip = uploadBody.indexOf('skip++;', iDup);
  assert(iDup > 0 && iSkip > iDup, '默认分支必须继续 count skip');
  assert(/if\(seen && !isTrashed\(seen\) && !isPurged\(seen\)\)/.test(uploadBody), '墓碑/已清除资产不得被复用');
});
const dr = extractFn('_doReplaceMedia');
ok('T23 替换调用开启复用通道', function(){
  assert(/onUploadFiles\(\[file\], \{ acceptDuplicate: true \}\)/.test(dr), '替换未开启复用');
});
ok('T24 命中本车已有资产时按复用完成替换(旧件仍进回收站)', function(){
  assert(/let reused = false/.test(dr), '缺少复用分支');
  assert(/_ownersOf\(p, \{ baselineOnly: true \}\)/.test(dr), '未校验资产是否与本车共享');
  const iReuse = dr.indexOf('reused = true');
  const iTrash = dr.indexOf('moveToTrash(');
  assert(iReuse > 0 && iTrash > iReuse, '复用判定必须在回收旧件之前');
  assert(/已替换为资源库里相同内容的文件/.test(dr), '复用成功缺少真实提示');
});
ok('T25 别的车型独享媒体不许被抢过来', function(){
  assert(/不是本车共享件/.test(dr), '跨车复用缺少拒绝提示');
  const iMsg = dr.indexOf('不是本车共享件');
  const iTrash = dr.indexOf('moveToTrash(');
  assert(iMsg > 0 && iMsg < iTrash, '拒绝分支必须在回收旧件之前');
});
ok('T26 选中与原文件同内容时不做事、不动旧件', function(){
  assert(/_assetIdentity\(newPath\) === _assetIdentity\(path\)/.test(dr), '缺少自身比对');
  assert(/所选文件与当前文件内容相同，无需替换/.test(dr));
  const iSelf = dr.indexOf('无需替换');
  const iTrash = dr.indexOf('moveToTrash(');
  assert(iSelf > 0 && iSelf < iTrash, '自身比对必须在回收之前');
});
ok('T27 上传整体失败时不再误判为成功', function(){
  assert(/if\(!up \|\| \(!up\.ok && !\(up\.reuse && up\.reuse\.length\)\)\)/.test(dr), '失败判定不严');
});

console.log('\nV10.35.30 需求5 汇总: ' + passed + ' passed, ' + failed + ' failed');
if(failed){ process.exit(1); }
console.log('OK');
