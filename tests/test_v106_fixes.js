/**
 * V10.6.0 根因修复验证测试
 * 运行: node tests/test_v106_fixes.js  (需 jsdom: npm i)
 *
 * 覆盖维度:
 * A. 静态源码检查:
 *    A1-A8   问题1: Word真OOXML生成器+中文PDF画布链路(根因: HTML伪docx+jsPDF无CJK字形)
 *    A9-A13  问题2: 跨网络申请完全隐形(hidden标记+全UI过滤+即消费即删+仅console留痕)
 *    A14-A16 问题3: 本地备份直存通道(saveBlobToLocalFolder,不调分享控件)
 *    A17-A23 问题4: IndexedDB持久化+照片分离上传(根因: 内存态数据+base64直传膨胀)
 *    A24-A26 问题6: 版本10.6.0三处一致性
 * B. 运行时行为验证(jsdom加载demo.html真实执行):
 *    B1. _xmlEsc OOXML文本转义
 *    B2. _strHashDjb2 幂等哈希(照片去重文件名)
 *    B3. _b64ToU8 base64解码
 *    B4. generateDocxOOXML 产出真ZIP(PK魔数)+正确MIME+document.xml入包
 *    B5. _buildExportHtml 中文HTML模板完整性
 *    B6. persistVehicles/loadPersistedVehicles 无IndexedDB环境优雅降级
 */
const fs = require('fs');
const path = require('path');
let JSDOM;
try { JSDOM = require('jsdom').JSDOM; }
catch(e) { console.error('[SKIP] 缺少依赖 jsdom, 请先执行 npm i jsdom'); process.exit(2); }

const REPO = '.';
const _h = require('./e2e_harness'); // A2拆分兼容: js/*.js defer 内联回原时序 + css/app.css 内联回原文
const html = _h.inlineStylesheets(_h.inlineDeferScripts(fs.readFileSync(path.join(REPO, 'demo.html'), 'utf8')));
const configXml = fs.readFileSync(path.join(REPO, 'config.xml'), 'utf8');
const versionJson = JSON.parse(fs.readFileSync(path.join(REPO, 'version.json'), 'utf8'));

const PASSED = [], FAILED = [];
function check(name, cond, detail='') {
  (cond ? PASSED : FAILED).push(name);
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${name}` + (detail ? ` | ${detail}` : ''));
}

/* ============================================================
 * A. 静态源码检查
 * ============================================================ */
console.log('\n--- A. 静态源码检查 ---');

// ---- 问题1: 导出文档生成管线重构 ----
console.log('-- 问题1: Word真OOXML + 中文PDF画布 --');
/* V10.26.0 订正: 断言"意图"而非"实现细节"。
 * 原断言要求 demo.html 的 <head> 里有 `<script src="vendor/html2canvas.min.js">`;
 * 该库(194KB)只服务导出链路, V10.26.0 起改为首次导出时按需注入(ensureExportLibs),
 * head 里的标签被移除 —— 但"本地化打包、离线可用"这个意图没变, 因此改为:
 *   ① vendor 实体存在; ② 被 04-export 的装载清单引用; ③ 被 sw.js 预缓存。
 * 教训与 PENDING_ISSUES §1.5 同源: 修实现时别把断言改回去"迁就旧写法",
 * 也不能让断言绑死在实现细节上。 */
const _sw = fs.readFileSync(path.join(REPO, 'sw.js'), 'utf8');
check('A1 问题1: html2canvas本地化打包(实体+按需装载清单+SW预缓存)',
  fs.existsSync(path.join(REPO, 'vendor/html2canvas.min.js'))
  && html.includes("'vendor/html2canvas.min.js'")
  && _sw.includes("'./vendor/html2canvas.min.js'"));
check('A2 问题1: 真OOXML docx生成器存在(标准包结构)',
  /async function generateDocxOOXML\(vehicles,photoMap\)/.test(html)
  && html.includes('[Content_Types].xml') && html.includes('word/document.xml')
  && html.includes('word/styles.xml') && html.includes('_rels/.rels'));
check('A3 问题1: docx经_zipWrite产出真ZIP(非HTML伪装)', /const u8=_zipWrite\(entries\);/.test(html));
check('A4 问题1: docx中文按字体名引用微软雅黑(打开端本地渲染,天然无乱码)', html.includes('w:eastAsia="微软雅黑"') && html.includes('w:hint="eastAsia"'));
check('A5 问题1: generateWord主链路=真OOXML(失败才降级htmlDocx)',
  /async function generateWord\(vehicles,photoMap\)\{[\s\S]{0,200}return await generateDocxOOXML\(vehicles,photoMap\);/.test(html));
check('A6 问题1: 中文PDF画布链路存在(DOM→html2canvas→A4图像分页→jsPDF)',
  /async function generatePDFCanvas\(vehicles,photoMap\)/.test(html)
  && /html2canvas\(holder,\{scale:2/.test(html)
  && /pdf\.addImage\(slice\.toDataURL\('image\/jpeg'/.test(html));
check('A7 问题1: generatePDF主链路=画布中文渲染(失败回退文本链路)',
  /async function generatePDF\(vehicles,photoMap\)\{[\s\S]{0,120}return await generatePDFCanvas\(vehicles,photoMap\);/.test(html)
  && /generatePDFLegacy\(vehicles,photoMap\)/.test(html));
check('A8 问题1: 导出HTML模板抽取复用(Word降级链与PDF同源同构)', /function _buildExportHtml\(vehicles,photoMap(?:,opts)?\)/.test(html));

// ---- 问题2: 跨网络申请完全隐形 ----
console.log('-- 问题2: 跨网络申请隐形通过 --');
const pullFnMatch = html.match(/async function pullPendingFromFeishu[\s\S]*?\n\}/);
const rulesFnMatch = html.match(/async function applyApprovalRules[\s\S]*?\n\}/);
// A3四刀切: 即消费即删从 pullPendingFromFeishu 移入 applyApprovalRules(②业务规则), 行为等价
const consumeSrc = (pullFnMatch ? pullFnMatch[0] : '') + '\n' + (rulesFnMatch ? rulesFnMatch[0] : '');
check('A9 问题2: 跨端申请即时激活(active+hidden+crossPlatform三标记)',
  /u\.crossPlatform=true;\s*\n\s*u\.hidden=true;\s*\n\s*u\.status='active';/.test(html));
check('A10 问题2: 已存在用户补齐隐形标记(防旧数据漏过滤)',
  /existingUser\.status='active';\s*\n\s*existingUser\.crossPlatform=true;\s*\n\s*existingUser\.hidden=true;/.test(html));
check('A11 问题2: 即消费即删云端申请文件(防反复消费/目录堆积)',
  consumeSrc.includes('deletePendingFileFromFeishu(u.phone)'));
check('A12 问题2: 跨端处理完全隐形——仅console留痕,无Toast/通知/日志UI',
  /跨网络申请已默认通过\(不显示\)/.test(html) && !/leaderNotify\([^)]*跨网络/.test(html));
// V10.16.6 反馈修复: 跨端组员由"组长列表隐形"改为"列表可见可管理(带跨端角标)"——
// 原双过滤(组员列表+待审列表)致网页端注册组员"查看不到无法管理"。
// 现组员列表active过滤不再排除hidden/crossPlatform;待审列表保留过滤(防御性,
// 跨端申请自动通过永不进pending态);审批静默策略(A12)与即消费即删(A11)不变。
check('A13 问题2: 待审列表过滤隐形用户,组员列表可见可管理(V10.16.6反馈修复)',
  /!u\.hidden&&!u\.crossPlatform/.test(html)
  && /USERS\.filter\(u=>u\.role==='user'&&u\.status==='active'\)/.test(html)
  && /crossBadge/.test(html));

// ---- 问题3: 本地备份直存 ----
console.log('-- 问题3: 本地备份不调分享控件 --');
const backupFnMatch = html.match(/async function doBackup\(\)\{[\s\S]*?\n\}/);
const backupFnSrc = backupFnMatch ? backupFnMatch[0] : '';
check('A14 问题3: 本地备份走直存通道saveBlobToLocalFolder', backupFnSrc.includes('saveBlobToLocalFolder(blob,filename)'));
check('A15 问题3: 本地备份分支零分享调用(无shareFile/系统面板)',
  !/shareFile\(/.test(backupFnSrc.split("target==='feishu'")[0].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')));
check('A16 问题3: 直存通道复用V10.5.0目录解析+权限分流(下载/太仓港断电指导)',
  /async function saveBlobToLocalFolder\(blob,filename\)/.test(html)
  && html.includes('_resolveSaveDestDir()') && html.includes('_ensureSavePermission()'));

// ---- 问题4: 数据持久化+照片分离上传 ----
console.log('-- 问题4: IndexedDB持久化+照片分离上传 --');
check('A17 问题4: IndexedDB持久化层存在(库tcg_poweroff/仓vehicles/键user_data)',
  /async function persistVehicles\(\)/.test(html) && /async function loadPersistedVehicles\(\)/.test(html)
  && html.includes("indexedDB.open('tcg_poweroff'") && html.includes("'user_data'"));
// V10.7.0: 保存流程在persistVehicles()后新增scheduleAutoSyncAfterSave()调度
// (保存即自动同步,8秒防抖),持久化语义不变——断言放宽中间可插入调度调用
check('A18 问题4: 新增/编辑保存后立即持久化(A3经State API持久化+V10.7.0自动同步调度)',
  /State\.updateVehicle\(v\.id,\{/.test(html) && /State\.addVehicle\(\{brand,series,config,display/.test(html)
  && /scheduleAutoSyncAfterSave\(\);[\s\S]{0,1600}?showToast\('保存成功'\)/.test(html));
check('A19 问题4: 删除车辆同步持久化', /VEHICLES\.splice\(idx,1\);(?:persistVehicles|this\._enqueuePersist)\(\);/.test(html));
check('A20 问题4: 启动时序先恢复快照再渲染(异步IIFE包裹)', /\(async\(\)=>\{\s*\nawait loadPersistedVehicles\(\);/.test(html));
check('A21 问题4: 照片分离上传函数存在(降采样归一+哈希文件名+vehicle_images目录)',
  /* V10.31.0: 签名新增可选逐项回调 onItem(进度/内存治理), 断言放宽为"前两参不变" */
  /async function syncUploadVehiclePhotos\(token,vehicles(?:,\w+)?\)/.test(html)
  && /async function _normalizePhotoForUpload\(dataUrl,maxEdge\)/.test(html)
  && html.includes('_p${i+1}_${hash}.jpeg') && html.includes("getDataSubFolderToken(token,'vehicle_images')"));
// V10.7.0: 上传管线重构为_syncUploadPipeline(手动/自动共用单一事实源),
// 顺序断言改为管线内照片分离先于车型JSON上传(比旧"先于toast文案"更本质)
/* V10.31.0: 管线签名新增可选回调, 定位锚点同步放宽 */
const pipeStart = html.indexOf('async function _syncUploadPipeline(');
const pipeEnd = html.indexOf('function doSyncUpload()');
const pipeSrc = pipeStart >= 0 && pipeEnd > pipeStart ? html.substring(pipeStart, pipeEnd) : '';
check('A22 问题4: 同步上传前先分离照片再写JSON(根因修复顺序,V10.7.0管线内断言)',
  /* V10.31.0: 新增可选进度回调, 断言前缀匹配(不带右括号), 顺序语义不变 */
  /(?:(?:const|let)\s+)?photoStat=await syncUploadVehiclePhotos\(token,VEHICLES/.test(html)
  && pipeSrc.indexOf('syncUploadVehiclePhotos(token,VEHICLES') >= 0
  && pipeSrc.indexOf('syncUploadVehiclePhotos(token,VEHICLES') < pipeSrc.indexOf("uploadJsonToDataFeishu(token,'vehicle_sync_data.json'"));
check('A23 问题4: 照片/视频路径替换后持久化+同步合并后持久化(双钩子)',
  /if\(photoStat\.replaced>0\|\|videoStat\.replaced>0\)\{\s*\n\s*persistVehicles\(\);/.test(html)
  && /if\(totalChanges>0\)persistVehicles\(\);/.test(html));

// ---- 问题6: 版本一致性 ----
// V10.7.0: 版本断言改为"三端一致"动态校验(对齐v103/v104模式,发版免改测试)
console.log('-- 问题6: 版本三端一致性(动态) --');
const htmlVer = /const APP_VERSION='([0-9.]+)';/.exec(html);
const cfgVer = /version="([0-9.]+)"/.exec(configXml);
const cfgCode = /android-versionCode="(\d+)"/.exec(configXml);
check(`A24 问题6: demo.html APP_VERSION=${versionJson.version} 与version.json一致`,
  !!htmlVer && htmlVer[1] === versionJson.version);
check('A25 问题6: config.xml version/versionCode与version.json一致',
  !!cfgVer && !!cfgCode && cfgVer[1] === versionJson.version && Number(cfgCode[1]) === versionJson.versionCode,
  `config=${cfgVer&&cfgVer[1]}/${cfgCode&&cfgCode[1]} json=${versionJson.version}/${versionJson.versionCode}`);
check(`A26 问题6: version.json下载链接指向v${versionJson.version}`,
  versionJson.downloadUrl.includes('v'+versionJson.version));

/* ============================================================
 * B. 运行时行为验证
 * ============================================================ */
console.log('\n--- B. 运行时行为验证 ---');

const dom = new JSDOM(html, {
  runScripts: 'dangerously',
  url: 'https://app.local/demo.html',
  pretendToBeVisual: true,
  beforeParse(window) {
    // V10.30.2: jsdom(26.x) 未内置 TextEncoder/TextDecoder, 而业务代码 hashPassword/docx 依赖;
    // 浏览器与 WebView 原生具备, 此处仅为测试环境补齐(与 jsdom 版本无关的兼容层)。
    if (typeof window.TextEncoder === 'undefined') {
      window.TextEncoder = require('util').TextEncoder;
      window.TextDecoder = require('util').TextDecoder;
    }
    const { webcrypto } = require('crypto');
    try { Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true, writable: true }); }
    catch(_) { window.crypto = webcrypto; }
    const store = {};
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: k => (k in store ? store[k] : null),
        setItem: (k,v) => { store[k]=String(v); },
        removeItem: k => { delete store[k]; },
        clear: () => { for (const k in store) delete store[k]; },
      },
    });
    window.fetch = async () => ({ ok:true, json: async()=>({code:0, data:{files:[]}}) });
  },
});
const w = dom.window;
const G = expr => { try { return w.eval(expr); } catch(e) { return undefined; } };

setTimeout(async () => {
  check('B0 页面加载无JS语法错误(内联脚本已执行)', typeof G('goBack') === 'function');

  // B1: OOXML文本转义
  const esc = G(`_xmlEsc('<a&"b">')`);
  check('B1 _xmlEsc OOXML特殊字符转义', esc === '&lt;a&amp;&quot;b&quot;&gt;', String(esc));

  // B2: djb2哈希幂等性(照片去重文件名基础)
  const h1 = G(`_strHashDjb2('dataURL模拟内容')`), h2 = G(`_strHashDjb2('dataURL模拟内容')`);
  check('B2 _strHashDjb2 同输入同输出(幂等去重)', h1 === h2 && typeof h1 === 'number' && h1 >= 0, `${h1} vs ${h2}`);

  // B3: base64解码('aGVsbG8='='hello'的base64, 5字节)
  const u8len = G(`_b64ToU8('aGVsbG8=').length`);
  check('B3 _b64ToU8 base64解码长度正确', u8len === 5, String(u8len));

  // B4: 真OOXML docx生成——ZIP魔数+MIME+包结构
  try {
    const blob = await G(`(async()=>{
      const v={id:999,brand:'测试品牌',series:'测试车系',config:'测试配置',display:'测试车型',
        powerType:'纯电',position:'主驾驶位',steps:['步骤一','步骤二'],
        keyFrame:['框架处理'],keyContainer:['集装箱处理'],remarks:'',
        photos:0,photoPaths:[],videos:0,videoPaths:[]};
      return await generateDocxOOXML([v]);
    })()`);
    // V10.30.2: jsdom(26.x) 的 Blob 无 arrayBuffer(), 改用 FileReader 读取二进制(行为等价)
    const buf = await new Promise((resolve, reject) => {
      const fr = new dom.window.FileReader();
      fr.onload = () => resolve(Buffer.from(fr.result));
      fr.onerror = () => reject(fr.error || new Error('FileReader 读取失败'));
      fr.readAsArrayBuffer(blob);
    });
    const isZip = buf[0] === 0x50 && buf[1] === 0x4B; // 'PK' ZIP魔数
    const mimeOk = blob.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    check('B4 generateDocxOOXML 产出真ZIP docx(PK魔数+正确MIME)', isZip && mimeOk && blob.size > 1000,
      `size=${blob.size} type=${blob.type.split('.').pop()}`);
  } catch(e) {
    check('B4 generateDocxOOXML 产出真ZIP docx(PK魔数+正确MIME)', false, e.message);
  }

  // B5: 导出HTML模板(中文PDF渲染源)
  const htmlOut = G(`_buildExportHtml([{id:1,brand:'比',series:'系',config:'配',display:'车型X',powerType:'纯电',position:'位',steps:['甲','乙'],keyFrame:['k1'],keyContainer:['k2'],remarks:'备注',photos:0,photoPaths:[],videos:0,videoPaths:[]}],{})`);
  check('B5 _buildExportHtml 中文模板完整(DOCTYPE+中文内容)',
    typeof htmlOut === 'string' && /<!DOCTYPE html>/i.test(htmlOut) && htmlOut.includes('车型X') && htmlOut.includes('断电'),
    `长度${htmlOut ? htmlOut.length : 0}`);

  // B6: 持久化层优雅降级(无IndexedDB/写入失败均不抛异常)
  try {
    const r1 = await G(`persistVehicles()`);
    const r2 = await G(`loadPersistedVehicles()`);
    check('B6 持久化层无异常降级(返回布尔不抛出)', typeof r1 === 'boolean' && typeof r2 === 'boolean', `persist=${r1} load=${r2}`);
  } catch(e) {
    check('B6 持久化层无异常降级(返回布尔不抛出)', false, e.message);
  }

  // ===== 汇总 =====
  console.log('\n========== 测试总结 ==========');
  console.log(`通过: ${PASSED.length}  失败: ${FAILED.length}`);
  if (FAILED.length) { console.log('失败项:', FAILED.join(', ')); process.exit(1); }
  console.log('✅ V10.6.0 全部验证通过');
  process.exit(0);
}, 1500);
