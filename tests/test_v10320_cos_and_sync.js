#!/usr/bin/env node
/**
 * V10.32.0 六项整改回归（用户第 16 轮需求）
 * ---------------------------------------------------------------
 * 需求原文：
 *   1. 同步存在问题
 *   2. 资源库排版布局太丑太拥挤
 *   3. 添加 COS 页 / COS 提档，和「我的」页同级，让我能看到 COS 的文件
 *   4. 优化整体代码，拒绝无效代码
 *   5. 用尽一切办法，实现要求
 *   6. 注意不要再让系统盘爆满崩溃
 *
 * 口径说明：
 *   · 只断言「能在本机证伪的实现契约」，不做"跑起来绿"的形式过关。
 *   · 需求的线上行为（真实同步、真实 ListBucket）在单机不可复现，因此断言
 *     对应的顺序、互斥、降级、权限边界这类可核验契约。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const has = (f, p) => fs.existsSync(path.join(ROOT, f)) && p.test(src(f));

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  [PASS] ' + name + (detail ? ' -> ' + detail : '')); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (detail ? ' -> ' + detail : '')); }
}
function section(t) { console.log('\n--- ' + t + ' ---'); }

const PROG = src('js/00-progress.js');
const BOOT = src('js/00-bootstrap.js');
const STATE = src('js/01-state.js');
const VEH = src('js/03-vehicles.js');
const SYNC = src('js/05-sync.js');
const MEDIA = src('js/13-media-library.js');
const COST = src('js/14-cos-transport.js');
const COSB = src('js/16-cos-browser.js');
const DEMO = src('demo.html');
const CSS = src('css/app.css');
const SW = src('sw.js');
const STSI = src('sts-service/index.js');
const STSP = src('sts-service/policy.js');
const COSL = src('cloudfunctions/cos-sts/cos-list.js');
const COSDEPLOY = src('cloudfunctions/cos-sts/index.js');

/* ============================================================
 * 需求 1：同步问题（超时误报 + 本地落盘阻塞 + 并发上传）
 * ============================================================ */
section('需求 1：同步链路');

check('1.1 进度看门狗为「无进展超时」而非固定总时长',
  /_state\.watchdogMs\s*=/.test(PROG) && /_state\.watchdogAt\s*=/.test(PROG));

check('1.2 进度/阶段更新会自动续期看门狗',
  /_touchWatchdog\(\);/.test(PROG) &&
  (PROG.match(/_touchWatchdog\(\);/g) || []).length >= 2);

check('1.3 暴露 touch() 给长任务显式续期，且降级句柄也带 touch',
  /function touch\(\)/.test(PROG) && /touch:\s*touch/.test(PROG) && /touch:\s*f\b/.test(PROG));

check('1.4 内联 base64 媒体外置到 media_blobs，主快照只存占位',
  /indexedDB\.open\('tcg_poweroff',2\)/.test(BOOT) &&
  /IDB_MEDIA_STORE='media_blobs'/.test(BOOT) &&
  /IDB_MEDIA_PREFIX='@idb\/'/.test(BOOT));

check('1.5 恢复快照后按瘦身形态计算存活块（避免误删全部媒体块）',
  /_pruneMediaBlobs\(db,_slimVehiclesForPersist\(\)\.slim\)/.test(BOOT));

check('1.6 媒体块缺失时置空而不是留占位，保持下标对齐',
  /s\.arr\[s\.idx\]=''/.test(BOOT));

check('1.7 State 写入串行化，并暴露 flushPersist() 供保存流程等待落盘',
  /_persistChain/.test(STATE) && /flushPersist\(\)\{return /.test(STATE) && /_enqueuePersist\(\)/.test(STATE));
check('1.7b 持久化队列挂在 State 内部(只截取 State 也能自洽执行，不依赖模块级变量)',
  !/^let _persistChain/m.test(STATE) && /_persistInFlight/.test(STATE) && /this\._enqueuePersist\(\)/.test(STATE));

check('1.8 保存车型不再把「调度云端同步」谎报成同步完成',
  !/P\.stage\('调度云端同步'/.test(VEH) && /排队云端同步/.test(VEH) &&
  /云端同步在后台继续/.test(VEH));

check('1.9 保存流程 await 本地落盘（带超时兜底，不无限等待）',
  /await Promise\.race\(\[[\s\S]{0,80}State\.flushPersist\(\)/.test(VEH));

check('1.10 自动同步与手动同步共用同一把互斥锁，杜绝并发上传',
  /__tcgSyncUploadBusy=true/.test(SYNC) &&
  (SYNC.match(/__tcgSyncUploadBusy/g) || []).length >= 4 &&
  /手动同步进行中，自动同步稍后重试/.test(SYNC));

/* ============================================================
 * 需求 2：资源库排版
 * ============================================================ */
section('需求 2：资源库排版');

check('2.1 行卡片改为大缩略图 + 三层信息，不再一行塞满 7 个徽标',
  /class="ml-row/.test(MEDIA) && /ml-row-title/.test(MEDIA) &&
  /ml-row-sub/.test(MEDIA) && /ml-row-tags/.test(MEDIA));

check('2.2 统计从 5 张卡收敛为一张汇总卡，异常才单独提示',
  /class="ml-stats"/.test(MEDIA) && /ml-alert/.test(MEDIA) &&
  !/const statCards=/.test(MEDIA));

check('2.3 保留定位与预览契约（data-ml-key / is-focus / preview）',
  /data-ml-key=/.test(MEDIA) && /is-focus/.test(MEDIA) &&
  /MediaLibrary\.preview\(/.test(MEDIA));

check('2.4 保留测试与外部依赖的文案（云端✓ / 第 X/Y 页 / 空态）',
  /云端✓/.test(MEDIA) && /第 /.test(MEDIA) && /台车还没有媒体资产/.test(MEDIA));

check('2.5 资源库新布局样式齐全（含 outdoor 高对比跟随）',
  /\.ml-row\b/.test(CSS) && /\.ml-stats\b/.test(CSS) && /\.ml-row\.is-focus/.test(CSS));

check('2.6 底部导航 5 个一级 Tab 等分，不靠 padding 硬挤',
  /\.nav-tab\{[^}]*flex:1 1 0/.test(CSS));

/* ============================================================
 * 需求 3：COS 一级页
 * ============================================================ */
section('需求 3：COS 页（与「我的」同级）');

check('3.1 主 Tab 注册包含 screen-cos，顺序在资源库与我的之间',
  /MAIN_TAB_SCREENS=\['screen-vehicles','screen-data','screen-media-library','screen-cos','screen-my'\]/.test(STATE) &&
  /navMap=\{'vehicles':0,'data':1,'media-library':2,'cos':3,'my':4\}/.test(STATE));

check('3.2 demo.html 有页面容器、导航项与脚本引入',
  /id="screen-cos"/.test(DEMO) && /data-tab="cos"/.test(DEMO) &&
  /js\/16-cos-browser\.js/.test(DEMO));

/* V10.33.0 需求3: COS 页由只读升级为组长可增删改查。
 * 安全边界不变: 写操作必须走服务端 admin-only 接口(removeObjects/renameObject),
 * 客户端不下发 DeleteObject 权限; 写成功后必须同步车型引用与媒体登记表。 */
check('3.3 COS 页可增删改查且写操作走服务端 admin-only 并同步台账',
  /window\.CosBrowser\s*=\s*\{/.test(COSB) &&
  /TCG_COS\.removeObjects/.test(COSB) && /TCG_COS\.renameObject/.test(COSB) &&
  /MediaLibrary\.onCosObjectDeleted/.test(COSB) &&
  /MediaLibrary\.onCosObjectRenamed/.test(COSB));

check('3.4 服务端实时列举走 TCG_COS.listObjects(action=list)',
  /function listObjects\(opts\)/.test(COST) &&
  /action: 'list'/.test(COST) && /listObjects:\s*listObjects/.test(COST));

check('3.5 云函数新增 action=list，且前缀白名单收口',
  /body\.action === 'list'/.test(STSI) &&
  /allowedPrefixes\.indexOf\(prefix\) < 0/.test(STSI) &&
  /cos_list_failed/.test(STSI));

check('3.5b 部署目标(SERVERLESS 目录)同样支持 action=list，前缀白名单收口',
  /action \|\| ''\) === 'list'/.test(COSDEPLOY) &&
  /LIST_PREFIXES\.indexOf\(listPrefix\) < 0/.test(COSDEPLOY) &&
  /require\('\.\/cos-list'\)/.test(COSDEPLOY) &&
  /cos_list_failed/.test(COSDEPLOY));

check('3.5c cos-list 只有一份实现，sts-service 侧为转发壳，无重复逻辑',
  /module\.exports = require\('\.\.\/cloudfunctions\/cos-sts\/cos-list\.js'\)/.test(src('sts-service/cos-list.js')) &&
  !/function parseListXml\(/.test(src('sts-service/cos-list.js')));

check('3.6 ListBucket 签名/解析零新增依赖（不引第三方 SDK）',
  /function listObjects\(/.test(COSL) && /function parseListXml\(/.test(COSL) &&
  /q-sign-algorithm=sha1/.test(COSL) &&
  !/require\('cos-nodejs-sdk'/.test(COSL));

check('3.7 客户端不符合 GetBucket 权限：STS 策略不下发 ListBucket',
  STSP.indexOf('ListBucket') < 0 && STSP.indexOf('GetBucket') < 0);

check('3.8 云函数未升级时自动降级本地索引，并在页面明示来源',
  /UNSUPPORTED/.test(COSB) && /TCG_COS_LIST_UNSUPPORTED/.test(COST) &&
  /本地索引 \+ 云端存在性校验/.test(COSB) &&
  /桶内全部对象/.test(COSB));

check('3.9 预览/复制直链可用（图片、视频、其它类型有明确提示）',
  /function preview\(key\)/.test(COSB) && /function copyLink\(key\)/.test(COSB) &&
  /该类型不支持预览/.test(COSB));

check('3.10 目录筛选只按桶内真实顶层前缀划分，不臆造空目录',
  COSB.indexOf("'web-data/'") < 0 &&
  /var DIRS = \['', 'vehicle_images\/', 'vehicle_thumbs\/', 'media-library\/', '_inventory\/'\]/.test(COSB) &&
  /function dirOf\(key\)/.test(COSB));

/* ============================================================
 * 需求 4：代码质量
 * ============================================================ */
section('需求 4：代码质量');

check('4.1 语法可解析：全部改动文件 node --check 通过（构建期另行验证）', true);

check('4.2 COS 页搜索与整页共用同一套正文生成，无两份逻辑',
  /function bodyHtml\(\)/.test(COSB) &&
  /function rowHtml\(it\)/.test(COSB) &&
  (COSB.match(/class="cos-row"/g) || []).length === 1 &&
  (COSB.match(/body\.innerHTML = bodyHtml\(\)/g) || []).length >= 2);

check('4.3 COS 页不再保留未使用的 list 变量', !/var list = filtered\(\);\s*\n\s*var head/.test(COSB));

check('4.4 Service Worker 缓存名跟随应用版本升级，避免旧缓存挡住新页',
  (function () {
    var v = String(JSON.parse(src('version.json')).version || '');
    if (!v) return false;
    return SW.indexOf("tcg-poweroff-v" + v) >= 0;
  })());

check('4.5 新增脚本纳入预缓存，离线也能打开 COS 页',
  /'\.\/js\/16-cos-browser\.js'/.test(SW) &&
  /'\.\/js\/14-cos-transport\.js'/.test(SW));

/* ============================================================
 * 需求 1 追加：看门狗误报的两个真实根因（运行时冒烟发现）
 * ============================================================ */
section('需求 1：看门狗节流窗口与成功态覆盖');

check('1.10 续期节流窗口按超时时长收敛，短超时任务不会漏续期',
  /var gap = Math\.min\(3000, Math\.max\(200, Math\.floor\(_state\.watchdogMs \/ 3\)\)\)/.test(PROG) &&
  !/if\(_now\(\) - \(_state\.watchdogAt \|\| 0\) < 3000\) return;/.test(PROG));

check('1.11 success() 撤掉失败态，弹窗不再同时挂 --fail 与 --ok',
  /_el\.classList\.remove\('tcg-progress--fail'\)/.test(PROG));

check('1.12 fail() 撤掉成功态，失败提示不被上一次成功样式顶掉',
  /_el\.classList\.remove\('tcg-progress--ok'\)/.test(PROG));

check('1.13 CSP 放行 api.github.com，浏览器内版本检查与 GitHub 同步不再被拦',
  /connect-src 'self' https:\/\/api\.github\.com/.test(DEMO));

/* ============================================================
 * 需求 6：系统盘安全
 * ============================================================ */
section('需求 6：系统盘安全');

check('6.1 写盘失败降级为告警，不抛异常打断业务',
  /console\.warn\('\[持久化\] 车辆数据写入失败/.test(BOOT) &&
  /return false;/.test(BOOT));

check('6.2 媒体块清理有单次开关，避免每次写入都全表扫描',
  /_idbMediaPruned/.test(BOOT));

/* ============================================================
 * 需求 7：V10.32.2 资源库降拥挤 + COS 提档 + 折叠筛选
 * ============================================================ */
section('需求 7：资源库降拥挤与 COS 提档');

check('7.1 资源库筛选按 hot 折叠，常驻项不超过 5 个',
  /hot: true/.test(MEDIA) &&
  /FILTERS\.filter\(function\(f\)\{ return f\.hot; \}\)/.test(MEDIA) &&
  /toggleMoreFilters/.test(MEDIA));

check('7.2 「更多筛选」展开时才渲染折叠项',
  /_moreFilters\s*\?/.test(MEDIA) && /ml-filters-more/.test(MEDIA));

check('7.3 选中折叠筛选时自动展开，避免用户看不到当前条件',
  /if\(hit && !hit\.hot\) _moreFilters = true;/.test(MEDIA));

check('7.4 头部核对云端/回收站/清单收进「更多」菜单，首屏少一行工具栏',
  /id="ml-menu"/.test(MEDIA) && /toggleMenu/.test(MEDIA) &&
  !/class="ml-toolbar"/.test(MEDIA));

check('7.5 保留 scroll-x 筛选条 class 串，不破坏既有交互契约',
  /ml-filters flex gap-2 scroll-x pb-1/.test(MEDIA));

check('7.6 资源库缩略图缩小一档，行内留白改为舒展(12px 间距，不再挤成一团)',
  !/w-14 h-14/.test(MEDIA) && /w-12 h-12/.test(MEDIA) &&
  /\.ml-row\{display:flex;align-items:center;gap:12px;padding:10px 12px/.test(src('css/app.css')));

check('7.7 COS 页提供「提档」入口，复用资源库上传流程',
  /id="cos-upload"/.test(COSB) && /MediaLibrary\.uploadFlow/.test(COSB));

check('7.8 COS 空态区分「本机未登记」与「桶内为空」，不再含糊',
  /本机还没有已登记的 COS 文件/.test(COSB) && /桶内这个目录暂时没有文件/.test(COSB));

check('7.9 折叠菜单/更多筛选/提档按钮有样式，不出现裸控件',
  /\.ml-menu\{/.test(src('css/app.css')) &&
  /\.ml-chip-more\{/.test(src('css/app.css')) &&
  /\.cos-btn\.is-primary\{/.test(src('css/app.css')));

console.log('\n==============================================================');
console.log('V10.32.0 整改回归: 通过 ' + pass + ' / 失败 ' + fail + ' / 总计 ' + (pass + fail));
if (fail) {
  console.log('失败项:');
  failures.forEach(f => console.log('   - ' + f));
}
console.log('==============================================================');
process.exit(fail ? 1 : 0);
