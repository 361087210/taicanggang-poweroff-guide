/**
 * V10.35.24 需求4/5 回归：共享媒体「谁还在用」必须在删除入口与回收站讲清
 *
 * 现场问题（组长原话）：
 *  - 「车辆详情页 → 资源库看视频，一个在云端，一个待入库，看不懂」
 *  - 「优化详情 / 资源库 / COS 三者增删改查的互通性与统一性」
 *
 * 真实缺陷（本次用模拟器实测复现）：
 *  共享图片 vehicle_images/_共享/image2.jpeg 同时被车型 1、2 引用，
 *  在资源库「移出资源库」→ 软删除后，资源库列表里没了，但车型详情里还在，
 *  而且「移出资源库」弹层只显示文件名和路径，没有任何「谁还在用」的信息，
 *  回收站行显示的也是入队那一刻的快照（甚至出现过历史脏 display「测试车型」）。
 *  → 组长只能得出「删了没生效」或「三端不同步」的结论。
 *
 * 本测试锁定：
 *  1. 「移出资源库」弹层必须列出当前仍在引用的车型，并说明软删除/硬删除各自后果
 *  2. 无引用时不得显示该提示块（不占界面、不误导）
 *  3. 回收站行按**实时引用**显示，不再拿历史快照冒充当前状态
 *  4. 软删除仍然不动车型 payload（防止"旧快照把它同步回来"的老问题复活）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const LIB_SRC = fs.readFileSync(path.join(ROOT, 'js', '13-media-library.js'), 'utf8');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) { pass++; return; }
  fail++;
  failures.push(name + (detail ? ' :: ' + detail : ''));
}

function section(title) {
  console.log('\n--- ' + title + ' ---');
}

function slice(startMark, endMark) {
  const i = LIB_SRC.indexOf(startMark);
  const j = LIB_SRC.indexOf(endMark, i + startMark.length);
  if (i < 0 || j < 0) return '';
  return LIB_SRC.slice(i, j);
}

/* ---------------- 沙箱：移出资源库弹层 ---------------- */
function makeChoiceSandbox(owners) {
  const src = slice('/** 「移出资源库」入口: 软/硬两个选项平级, 不设默认 */', 'function closeDeleteChoice(){');
  check('T0 能抽取到 openDeleteChoice 函数块', src.length > 150, String(src.length));
  const ownersNode = { textContent: '', _hidden: true };
  ownersNode.classList = {
    add: function (c) { if (c === 'hidden') ownersNode._hidden = true; },
    remove: function (c) { if (c === 'hidden') ownersNode._hidden = false; }
  };
  const nodes = {
    'ml-del-name': { textContent: '' },
    'ml-del-path': { textContent: '' },
    'ml-del-owners': ownersNode
  };
  const el = { classList: { add: function () {}, remove: function () {} } };
  const ctx = {
    _canEdit: function () { return true; },
    _cloud: { byPath: { 'vehicle_images/_共享/image2.jpeg': { name: 'image2.jpeg' } } },
    _delChoicePath: '',
    _delChoiceName: '',
    _toast: function (m) { ctx.lastToast = m; },
    _ownersOf: function () { return owners; },
    ensureDeleteChoice: function () { return el; },
    document: {
      getElementById: function (id) { return nodes[id] || null; }
    },
    console
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\nthis._open = openDeleteChoice;', ctx);
  return { ctx: ctx, nodes: nodes };
}

section('T1 移出资源库：共享媒体必须讲清「谁还在用」');
const multi = makeChoiceSandbox([
  { id: 1, display: '比亚迪海豚DOLPHIN(低配)' },
  { id: 2, display: '比亚迪海豚EV' }
]);
multi.ctx._open('vehicle_images/_共享/image2.jpeg');
const ownersText = multi.nodes['ml-del-owners'].textContent;

check('T1.1 提示块显示（不再 hidden）', multi.nodes['ml-del-owners']._hidden === false);
check('T1.2 写明引用车型数量', ownersText.indexOf('2 个车型') >= 0, ownersText);
check('T1.3 列全引用车型名', ownersText.indexOf('比亚迪海豚DOLPHIN(低配)') >= 0 && ownersText.indexOf('比亚迪海豚EV') >= 0, ownersText);
check('T1.4 解释软删除的真实后果（资源库隐藏但车型详情仍显示）',
  ownersText.indexOf('资源库') >= 0 && ownersText.indexOf('仍会显示') >= 0, ownersText);
check('T1.5 解释硬删除会摘除各车型引用',
  ownersText.indexOf('彻底删除') >= 0 && ownersText.indexOf('摘除引用') >= 0, ownersText);
check('T1.6 仍正常设置文件名/路径',
  multi.nodes['ml-del-name'].textContent === 'image2.jpeg' &&
  multi.nodes['ml-del-path'].textContent === 'vehicle_images/_共享/image2.jpeg');
check('T1.7 记录本次删除目标路径', multi.ctx._delChoicePath === 'vehicle_images/_共享/image2.jpeg');

const single = makeChoiceSandbox([{ id: 7, display: '' }]);
single.ctx._open('vehicle_images/_共享/image2.jpeg');
check('T1.8 display 缺失时用车型 ID 兜底', single.nodes['ml-del-owners'].textContent.indexOf('车型 7') >= 0,
  single.nodes['ml-del-owners'].textContent);

const none = makeChoiceSandbox([]);
none.ctx._open('vehicle_images/_共享/image2.jpeg');
check('T1.9 无引用时不显示提示块', none.nodes['ml-del-owners']._hidden === true);
check('T1.10 无引用时清空旧文案（避免残留上一个文件的信息）',
  none.nodes['ml-del-owners'].textContent === '', none.nodes['ml-del-owners'].textContent);

/* 复用型沙箱：先有引用再切到无引用，模拟连续打开两个不同媒体 */
const reuse = makeChoiceSandbox([{ id: 1, display: '比亚迪海豚DOLPHIN(低配)' }]);
reuse.ctx._open('vehicle_images/_共享/image2.jpeg');
check('T1.11 第一次打开显示提示', reuse.nodes['ml-del-owners']._hidden === false);
reuse.ctx._ownersOf = function () { return []; };
reuse.ctx._open('vehicle_images/_共享/image2.jpeg');
check('T1.12 第二次打开（无引用）必须把提示隐藏回去', reuse.nodes['ml-del-owners']._hidden === true);
check('T1.13 第二次打开清空文案', reuse.nodes['ml-del-owners'].textContent === '');

/* ---------------- 沙箱：回收站行 ---------------- */
function makeTrashRowSandbox(liveOwners) {
  const src = slice('function trashRowHtml(t){', 'function trashHtml(){');
  check('T2 能抽取到 trashRowHtml 函数块', src.length > 150, String(src.length));
  const ctx = {
    _ownersOf: function () { return liveOwners; },
    mediaThumbBox: function () { return '<div class="thumb"></div>'; },
    esc: function (s) { return String(s == null ? '' : s); },
    console
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\nthis._row = trashRowHtml;', ctx);
  return ctx;
}

section('T2 回收站行：显示实时引用，不拿历史快照冒充当前状态');
const rowLive = makeTrashRowSandbox([{ id: 1, display: '比亚迪海豚DOLPHIN(低配)' }, { id: 2, display: '比亚迪海豚EV' }]);
const htmlLive = rowLive._row({
  path: 'vehicle_images/_共享/image2.jpeg',
  name: 'image2.jpeg',
  reason: 'user',
  at: Date.now(),
  vehicles: [{ id: 1, display: '测试车型' }]
});
check('T2.1 显示实时引用文案', htmlLive.indexOf('仍被') >= 0, htmlLive.slice(0, 400));
check('T2.2 列出实时车型名', htmlLive.indexOf('比亚迪海豚EV') >= 0);
check('T2.3 不再输出过期快照 display', htmlLive.indexOf('测试车型') < 0, '历史脏数据不该出现在行内');
check('T2.4 仍显示手动删除原因', htmlLive.indexOf('手动删除') >= 0);
check('T2.5 仍带恢复/彻底删除按钮',
  htmlLive.indexOf('restoreFromTrash') >= 0 && htmlLive.indexOf('purgeFromTrash') >= 0);

const rowStale = makeTrashRowSandbox([]);
const htmlStale = rowStale._row({
  path: 'vehicle_images/_共享/image3.jpeg',
  name: 'image3.jpeg',
  reason: 'vehicle_cascade',
  at: Date.now(),
  vehicles: [{ id: 9, display: '已删车型' }]
});
check('T2.6 已无引用时明确标注（已无引用）', htmlStale.indexOf('（已无引用）') >= 0, htmlStale.slice(0, 400));
check('T2.7 已无引用时仍保留车型快照便于追溯', htmlStale.indexOf('已删车型') >= 0);
check('T2.8 级联删除原因正确渲染', htmlStale.indexOf('车型删除级联') >= 0);

const rowEmpty = makeTrashRowSandbox([]);
const htmlEmpty = rowEmpty._row({ path: 'a/b.jpg', name: 'b.jpg', reason: 'user', at: Date.now(), vehicles: [] });
check('T2.9 既无实时引用也无快照时给「无车型引用」', htmlEmpty.indexOf('无车型引用') >= 0, htmlEmpty.slice(0, 400));

/* ---------------- 源码级约束 ---------------- */
section('T3 源码约束：三端一致性不许破坏老修复');
check('T3.1 软删除只写墓碑，不动车型 payload',
  /function deleteCloud\(path\)\{[\s\S]{0,900}?registryTombstone\(path/.test(LIB_SRC) &&
  !/function deleteCloud\(path\)\{[\s\S]{0,900}?photoPaths\.splice/.test(LIB_SRC));
check('T3.2 硬删除仍先写队列再联网（队列是唯一可靠通道）',
  /async function runHardDelete\(path, kind\)\{[\s\S]{0,600}?enqueueHardDelete\(/.test(LIB_SRC));
check('T3.3 三端改归属仍共用 onCosObjectReassigned',
  LIB_SRC.indexOf('onCosObjectReassigned') >= 0);
check('T3.4 资源库端不自己拼写车型引用（改归属必须走 onCosObjectReassigned）',
  /function doReassign\(\)\{[\s\S]{0,1200}?onCosObjectReassigned/.test(LIB_SRC));

console.log('\n' + (fail === 0 ? 'PASS' : 'FAIL') + ' ' + pass + ' passed / ' + fail + ' failed');
if (fail) {
  console.log('\nFailures:');
  failures.forEach(function (f) { console.log(' - ' + f); });
  process.exit(1);
}
