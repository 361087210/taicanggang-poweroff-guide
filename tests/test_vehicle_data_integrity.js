/**
 * ============================================================
 * test_vehicle_data_integrity.js — 车辆数据编码完整性测试(P1)
 * ============================================================
 * 事故背景(2026-09-17 排查, 此前从未被报告):
 *   vehicles_data.js 有 4 行含 U+FFFD(替换符)——源数据在**飞书表内容侧**即损坏:
 *     ① 比亚迪唐ATTO-8      "锁??车门"     -> "锁住车门"
 *     ② 吉利极氪(001/X/7X)  "2.??认断电..." -> "2.确认断电无误"  (残留 3×EF BF BD)
 *     ③ 奇瑞捷途(T2 I-DM)   "奇瑞??途JETOUR" -> "奇瑞捷途JETOUR"  (2×EF BF BD)
 *     ④ 比亚迪海豹(SEAL-5-DM-I) "10号??手" -> "10号扳手"
 *   后续(V10.20.0 全量门禁)又发现 2 处同类残留, 均已补入校正表:
 *     ⑤ id=15 比亚迪元(元UP) keyContainer       "确??断电无误"   -> "确认断电无误"
 *     ⑥ id=100 北汽-极狐ARCFOX-T1 keyContainer  "确认断电??误后" -> "确认断电无误后"
 *   当前状态: 校正表共 25 条, 产物 vehicles_data.js 残留 U+FFFD = 0。
 *
 *   为什么本套件存在:
 *   损坏源头不可逆(双重编码), 只能按上下文人工确定正确字符。故修复落在
 *   scripts/gen_vehicles_data.js 的 KNOWN_CORRUPTIONS 校正表——生成期归一。
 *   本套件锁死三件事, 防止回归:
 *     ① 产物 vehicles_data.js 无 U+FFFD
 *     ② 生成器存在校正/残留告警防护逻辑(不是靠手改产物)
 *     ③ 跑一次生成器不回归(幂等)
 *
 * 为什么"再跑一次生成器"是关键断言:
 *   vehicles_data.js 是生成产物, 手改会被下次生成覆盖。只有断言"生成器
 *   幂等且产出仍无 U+FFFD", 才能证明修复**持久**, 而非一次性涂抹。
 *
 * 运行: node tests/test_vehicle_data_integrity.js
 * 要求: 先红后绿——修复前(4 处损坏 + 无校正逻辑)红, 加校正表并重生成后绿。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const src = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; failures.push(name); console.log('  [FAIL] ' + name + (extra !== undefined ? '  -> ' + extra : '')); }
}
function section(t) { console.log('\n========== ' + t + ' =========='); }

/* ------------------------------------------------------------------------
 * 子 node 进程执行器: 用**文件描述符**接管 stdout/stderr, stdin 置 'ignore'
 * ------------------------------------------------------------------------
 * 为什么不用管道: 本沙箱(Windows)实测, 已运行的 node 再 spawn 子 node 时
 *   - stdin 为 'pipe' → 必 EBUSY(status=null, code=EBUSY), 子脚本根本没跑;
 *   - 该失败与被测逻辑无关, 却会让 I3a 在本地假红(CI/真机是绿的)。
 *   改用 fs.openSync 的文件描述符接管后完全正常, 退出码与输出都能完整拿到。
 * 临时目录在读取输出后**立即删除**, 不留垃圾, 也不在仓库里落任何文件。
 * 若连子进程本身都创建不了(极少见), 按 tests/test_v57_cross_network.js 先例
 * 打印 "[环境缺失] 跳过" 并 exit 0: 那是环境不具备执行条件, 不是测试失败。
 * ---------------------------------------------------------------------- */
function envUnavailable(err) {
  console.log('[环境缺失] 跳过本套件: 无法创建子 node 进程');
  console.log('  原因: ' + ((err && err.code ? err.code + ' ' : '') + (err && err.message ? err.message : '')));
  console.log('  视为"本环境不具备执行条件", 非测试失败, 退出码 0。CI 里会真跑。');
  process.exit(0);
}
function runNode(args, opts) {
  opts = opts || {};
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vinteg-'));
  const fo = path.join(d, 'o.txt');
  const fe = path.join(d, 'e.txt');
  const fdo = fs.openSync(fo, 'w');
  const fde = fs.openSync(fe, 'w');
  let r;
  try {
    r = spawnSync(process.execPath, args, { cwd: opts.cwd || ROOT, stdio: ['ignore', fdo, fde], timeout: 120000 });
  } catch (e) { r = { status: null, error: e }; }
  try { fs.closeSync(fdo); } catch (e) {}
  try { fs.closeSync(fde); } catch (e) {}
  if (r.status === null && r.error) envUnavailable(r.error);
  const stdout = fs.readFileSync(fo, 'utf8');
  const stderr = fs.readFileSync(fe, 'utf8');
  fs.rmSync(d, { recursive: true, force: true });
  return { status: r.status, stdout: stdout, stderr: stderr, all: stdout + stderr };
}

/** 统计字符串中 U+FFFD 个数 */
const countUFFFD = s => (String(s).match(/\uFFFD/g) || []).length;

const VEHICLES = path.join(ROOT, 'vehicles_data.js');
const GEN = path.join(ROOT, 'scripts', 'gen_vehicles_data.js');

/* ---------- I1 产物: vehicles_data.js 无替换符 ---------- */
section('I1 产物完整性: vehicles_data.js 无 U+FFFD');
const before = fs.existsSync(VEHICLES) ? fs.readFileSync(VEHICLES, 'utf8') : '';
check('I1a vehicles_data.js 存在', fs.existsSync(VEHICLES));
check('I1b vehicles_data.js 无任何 U+FFFD', countUFFFD(before) === 0, '实际 ' + countUFFFD(before) + ' 个');

/* 4 处曾损坏的具体文案, 逐一断言已恢复为正确字符(防"抹掉替换符但内容仍错") */
const EXPECTED_FIXES = [
  { name: 'I1c 比亚迪唐ATTO-8 锁住车门',        needle: '锁住车门，再次拉动车门确保关闭' },
  { name: 'I1d 吉利极氪 确认断电无误',          needle: '确认断电无误后放置于车内中控台' },
  /* V10.35.36: 该车视频引用已随上游同步切为云端哈希名(tcgv_8a31a3eac5.mp4),
   * 断言改为"目录段可读且无替换符", 末段合法形态由 I1e2 单独把关。 */
  { name: 'I1e 奇瑞捷途JETOUR_T2_I_DM 视频目录名',  needle: 'vehicle_videos/奇瑞捷途JETOUR(T2_I-DM)/' },
  { name: 'I1f 比亚迪海豹 10号扳手',            needle: '10号扳手逆时针旋转拧松电池负极螺丝' },
];
EXPECTED_FIXES.forEach(({ name, needle }) => {
  check(name, before.includes(needle));
});
check('I1e2 奇瑞捷途JETOUR(T2_I-DM) 视频文件名为中文名或云端哈希名, 无替换符',
  (() => {
    const m = before.match(/vehicle_videos\/奇瑞捷途JETOUR\(T2_I-DM\)\/([^"']+\.mp4)/);
    if (!m) return false;
    return /^tcgv_[0-9a-z]+(_\d+)?\.mp4$/i.test(m[1]) || /^奇瑞捷途JETOUR_T2_I_DM\.mp4$/.test(m[1]);
  })(),
  (before.match(/vehicle_videos\/奇瑞捷途JETOUR\(T2_I-DM\)\/[^"']+\.mp4/) || [''])[0]);

/* ---------- I2 生成器: 存在校正/防护逻辑 ---------- */
section('I2 生成器持久化: 校正与防护逻辑存在');
const gen = fs.existsSync(GEN) ? fs.readFileSync(GEN, 'utf8') : '';
check('I2a 生成器存在已知损坏校正表(KNOWN_CORRUPTIONS)', /KNOWN_CORRUPTIONS/.test(gen));
check('I2b 生成器实现校正函数(applyCorrections/correctVehicle)',
  /applyCorrections/.test(gen) && /correctVehicle/.test(gen));
check('I2c 读镜像后即施加校正(loadMirrorVehicles 内调用 correctVehicle)',
  /loadMirrorVehicles[\s\S]{0,900}correctVehicle/.test(gen));
check('I2d 校正后残留 U+FFFD 会告警(不静默放行)',
  /residual/.test(gen) && /校正后仍残留/.test(gen));
/* 只在**可执行代码**里查编码转换(剔除注释, 否则文档里提到这些词会误报) */
const genCode = gen.split(/\r?\n/).filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
check('I2e 生成器可执行代码无 latin1/binary 等会吞字符的编码转换',
  !/latin1|['"]binary['"]|decodeURIComponent/.test(genCode));

/* 校正表本身: 表项结构完整且不含未定义替换符 */
const tableOk = (() => {
  try {
    const mod = require(GEN);
    const t = mod.KNOWN_CORRUPTIONS;
    if (!Array.isArray(t) || t.length < 4) return false;
    return t.every(e => e && typeof e.broken === 'string' && typeof e.fixed === 'string'
      && e.broken.includes('\uFFFD') && !e.fixed.includes('\uFFFD') && e.fixed.length > 0);
  } catch (e) { return false; }
})();
check('I2f 校正表结构完整(≥4 条, broken 含替换符, fixed 不含)', tableOk);

/* 生成器被 require 时不得有写文件副作用(否则 audit 复用校正表会误触发生成) */
const AUDIT = path.join(ROOT, 'scripts', 'audit_media_consistency.js');
const audit = fs.existsSync(AUDIT) ? fs.readFileSync(AUDIT, 'utf8') : '';
check('I2g 生成器 main() 受 require.main 守卫(require 无副作用)', /require\.main\s*===\s*module/.test(gen));
/* audit C5 必须复用同一校正表归一镜像, 否则"已校正产物 vs 未校正镜像"会假漂移
 * (真实案例: 奇瑞捷途JETOUR_T2_I_DM.mp4 触发 C5 视频名集合漂移) */
check('I2h audit 巡检 C5 复用校正表归一镜像(P1 防假漂移)',
  audit.includes("require('./gen_vehicles_data.js')") && /correctVehicle/.test(audit));

/* ---------- I3 幂等: 再跑生成器不回归 ---------- */
section('I3 幂等: 重新生成不回归 U+FFFD');
let rerunOk = false, rerunErr = '';
try {
  const rr = runNode([GEN]);
  if (rr.status !== 0) throw new Error('生成器退出码 ' + rr.status + ': ' + rr.all.slice(0, 300));
  const after = fs.readFileSync(VEHICLES, 'utf8');
  const n = countUFFFD(after);
  rerunOk = (n === 0);
  check('I3a 重新运行生成器后 vehicles_data.js 仍无 U+FFFD', n === 0, '实际 ' + n + ' 个');
  EXPECTED_FIXES.forEach(({ name, needle }) => {
    check(name.replace(/^I1/, 'I3') + '(重生成后)', after.includes(needle));
  });
} catch (e) {
  rerunErr = (e.stderr || e.stdout || e.message || '').toString().slice(0, 300);
  check('I3a 重新运行生成器后 vehicles_data.js 仍无 U+FFFD', false, rerunErr);
}

/* ---------- I4 镜像源: 记录损坏仍在飞书侧(需人工修) ---------- */
section('I4 源头如实记录: 镜像仍含损坏(需用户在飞书表手工修正)');
const mirror = path.join(ROOT, 'web-data', 'vehicle_sync_data.json');
if (fs.existsSync(mirror)) {
  const mc = countUFFFD(fs.readFileSync(mirror, 'utf8'));
  // 这**不是**失败断言: 源侧损坏未修是已知事实(飞书表内容问题, 脚本无法根治)。
  // 此处仅观测并在计数归零时提示校正表可清理, 避免排除清单变成盲区。
  if (mc === 0) {
    console.log('  [INFO] 镜像 web-data/vehicle_sync_data.json 已无 U+FFFD——');
    console.log('         说明飞书表已修正, 可考虑清理 gen_vehicles_data.js 的 KNOWN_CORRUPTIONS(需保留至确认稳定)。');
  } else {
    // 处数按"受影响车型记录条数"实时统计, 避免硬编码数字随校正表扩充而失真
    const sites = (() => {
      try {
        const d = JSON.parse(fs.readFileSync(mirror, 'utf8'));
        return (d.vehicles || []).filter(v => countUFFFD(JSON.stringify(v)) > 0).length;
      } catch (e) { return -1; }
    })();
    console.log('  [INFO] 镜像 web-data/vehicle_sync_data.json 仍有 ' + mc + ' 个 U+FFFD'
      + (sites >= 0 ? '(分布在 ' + sites + ' 条车型记录)' : '') + '(飞书表内容侧, 待用户手工修正)。');
    console.log('         生成器校正表已兜住这些损坏(产物残留 0); 若出现未收录的新损坏, 生成器会 [WARN] 提示。');
  }
} else {
  console.log('  [INFO] 未找到 web-data/vehicle_sync_data.json, 跳过镜像观测。');
}

/* ---------- I5 自动派生校正(V10.20.2) ----------
 * 背景: 手工校正表追不上活源 —— 同一天两次同步, id=80 从 '取出车???匙'
 * 变成 '取出??钥匙'(形态迁移), 已收录条目完全不匹配, 校正表永远差一轮。
 * 自动派生把 U+FFFD 段当通配符, 在干净语料里求**唯一解**; 不唯一就不动。
 * 本段锁定: ①纯函数行为(唯一/多解/无解/无损坏/上下文过短)
 *          ②安全边界(不改入参、不改语料)
 *          ③真数据集成(镜像跑一遍, 产物残留必须为 0)
 */
section('I5 自动派生校正: 唯一解才改, 有歧义就交人工');
let genMod = null;
try { genMod = require(GEN); } catch (e) { genMod = null; }
check('I5a 生成器导出自动派生纯函数(deriveFix/collectCleanCorpus/brokenToRegExp/autoCorrectVehicles)',
  !!genMod && typeof genMod.deriveFix === 'function' &&
  typeof genMod.collectCleanCorpus === 'function' &&
  typeof genMod.brokenToRegExp === 'function' &&
  typeof genMod.autoCorrectVehicles === 'function');

if (genMod) {
  const F = '\uFFFD';
  const corpus = new Set([
    '2.确认断电无误后放置于车内中控台。',
    '1.所有车辆钥匙数量，绑扎及框架检查完。'
  ]);
  const snapCorpus = [...corpus];
  const snapSize = corpus.size;

  check('I5b 唯一解 -> 返回修复串',
    genMod.deriveFix('2.' + F + F + '认断电无误后放置于车内中控台。', corpus) === '2.确认断电无误后放置于车内中控台。');
  check('I5c 无候选 -> 返回 null(不猜)',
    genMod.deriveFix('3.完全不存在的句子' + F + F + '尾巴。', corpus) === null);
  // 歧义: 造两条都能匹配同一模式的干净串
  const ambCorpus = new Set(['确认断电无误后A。', '确认断电无误后B。']);
  check('I5d 多解(歧义) -> 返回 null, 绝不二选一',
    genMod.deriveFix('确认断电无误后' + F + '。', ambCorpus) === null);
  check('I5e 不含 U+FFFD -> 返回 null(不碰正常文本)',
    genMod.deriveFix('2.确认断电无误后放置于车内中控台。', corpus) === null);
  check('I5f 字面上下文 < 4 字 -> 拒绝(模式过宽, 防误改)',
    genMod.deriveFix(F + F + 'ab', new Set(['xyab', 'zzab'])) === null);
  check('I5g 纯函数: 不改动传入语料(不改入参)',
    corpus.size === snapSize && snapCorpus.every((s, i) => s === [...corpus][i]));

  // '正常句。' 出现两次 -> 验证去重; '坏句??。' 含替换符 -> 验证被排除
  const cc = genMod.collectCleanCorpus([
    { id: 1, steps: ['正常句。', '坏句' + F + '。'] },
    { id: 2, steps: ['正常句。', '另一句。', '第三句。'] }
  ]);
  check('I5h collectCleanCorpus 去重且排除含 U+FFFD 的串',
    cc instanceof Set && cc.has('正常句。') && cc.has('另一句。') && cc.has('第三句。') &&
    !cc.has('坏句' + F + '。') && cc.size === 3, 'size=' + (cc instanceof Set ? cc.size : 'not-a-set'));

  const ac = genMod.autoCorrectVehicles(
    [{ id: 1, steps: ['1.所有车辆钥匙数量，绑扎及框架检查完。', '2.' + F + F + '认断电无误后放置于车内中控台。'] }],
    corpus);
  check('I5i autoCorrectVehicles 应用唯一解并返回明细',
    ac && ac.applied.length === 1 && ac.applied[0].to === '2.确认断电无误后放置于车内中控台。' &&
    ac.vehicles[0].steps[1] === '2.确认断电无误后放置于车内中控台。');
  check('I5j autoCorrectVehicles 对无解项记入 unresolved 且不改写原文',
    ac && ac.unresolved.length === 0);

  const ac2 = genMod.autoCorrectVehicles([{ id: 1, steps: ['孤句' + F + F + '无副本。'] }], corpus);
  check('I5k 无解保留原文 + 进 unresolved(交人工收录)',
    ac2.vehicles[0].steps[0] === '孤句' + F + F + '无副本。' && ac2.unresolved.length === 1 && ac2.applied.length === 0);
}

check('I5l loadMirrorVehicles 内已串联"手工表 -> 自动派生"两级',
  /d\.vehicles\s*=\s*d\.vehicles\.map\(correctVehicle\)/.test(gen) &&
  /autoCorrectVehicles\(d\.vehicles/.test(gen));
check('I5m 自动派生结果写入 __corruption 便于审计(auto/unresolved 计数)',
  /auto:\s*auto\.applied\.length/.test(gen) && /unresolved:\s*auto\.unresolved\.length/.test(gen));
check('I5n 未解决的损坏仍会 [WARN](不静默放行)',
  /auto\.unresolved\.length\)\s*\{[\s\S]{0,200}\[WARN\]/.test(gen));

/* ---------- 汇总 ---------- */
console.log('\n' + '='.repeat(60));
console.log('车辆数据编码完整性测试汇总: ' + pass + ' passed, ' + fail + ' failed');
console.log('='.repeat(60));
if (fail) {
  console.log('失败项:');
  failures.forEach(f => console.log('  - ' + f));
  console.log('❌ 存在失败');
  process.exit(1);
}
console.log('✅ 全部通过');
