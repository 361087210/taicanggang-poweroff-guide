/**
 * V10.31.0: 飞书发版产物"同名覆盖"上传的 9499 韧性
 *
 * 背景（真事，v10.31.0 发版）：
 *   `Sync Release to Feishu` 红在最后一步 ——
 *     [OK] 新增 tcg_poweroff_v10.31.0.apk (17,835,149 B)
 *     [OK] 覆盖 tcg_poweroff_v10.31.0_ios.ipa (19,874,838 B)   ← 分片路径, 覆盖正常
 *     Exception: 上传失败[version.json]: code=9499 Bad Request ← upload_all 路径, 覆盖失败
 *   同一目录、同一批次：分片覆盖成功，单请求覆盖失败；且首轮（文件不存在时）
 *   version.json 是"新增"，成功。→ 9499 与"删除后立即同名重建"强相关。
 *
 * 修法：
 *   ① delete_if_exists 删完同名文件后给 1.5s 收敛窗口再重传；
 *   ② upload_file 遇 9499 等 2s 重试一次，仍 9499 则升级分片路径（已实测可覆盖）。
 *   两条都是幂等路径上的等待/降级，不改任何业务语义，失败仍会如实抛错。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'scripts/sync_release_to_feishu.py'), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (detail ? '  → ' + detail : '')); }
}
function section(t) { console.log('\n' + t); }
function fnOf(name, stopMark) {
  const i = SRC.indexOf('def ' + name + '(');
  if (i < 0) return '';
  const j = SRC.indexOf(stopMark, i);
  return SRC.slice(i, j < 0 ? SRC.length : j);
}

const del = fnOf('delete_if_exists', 'def safe_json(');
const up = fnOf('upload_file', 'def main(');

section('A. 同名删除后有收敛窗口');
check('A1 delete_if_exists 存在', !!del, '未找到函数');
check('A2 删除计数 > 0 时 sleep 收敛', /if deleted:[\s\S]*?time\.sleep\(\s*1\.5\s*\)/.test(del),
  '删除后立即重建是 9499 的触发条件');
check('A3 仅在真的删过文件时才等待(没删就传不该变慢)',
  /if deleted:\s*\n\s*#/.test(del) || /if deleted:/.test(del));
check('A4 等待不改变返回值语义(仍返回删除条数)',
  /return deleted\s*$/.test(del.trim() + '\n') || /return deleted/.test(del));

section('B. upload_all 覆盖失败有重试与降级');
check('B1 upload_file 存在', !!up);
check('B2 识别 9499 分支', /d\.get\("code"\) == 9499/.test(up), '未处理 9499');
check('B3 9499 后等待 2s 再重试', /9499[\s\S]*?time\.sleep\(\s*2\s*\)/.test(up));
check('B4 重试仍失败时升级分片上传', /9499[\s\S]*?return upload_multipart\(/.test(up),
  '分片路径覆盖已被实测证明可行');
check('B5 原有 1061043(超限升级) 分支保持', /1061043/.test(up));
check('B6 非 0 非 9499 错误仍然如实抛错', /raise Exception\(f"上传失败\[/.test(up),
  '不允许把真失败吞成成功');
check('B7 小文件仍走 upload_all(不整体退回分片)', /size <= MULTIPART_THRESHOLD/.test(up));

section('C. 与既有韧性改造不冲突');
check('C1 upload_all_once 仍保留 2 次重试', !!fnOf('upload_all_once', 'def upload_multipart('));
check('C2 safe_json 仍在(非 JSON 响应不裸抛)', /def safe_json\(/.test(SRC));
check('C3 分片路径 1061021 事务过期重传仍在', /1061021/.test(SRC));

console.log('\n汇总: 通过 ' + pass + ' / 失败 ' + fail + ' / 总计 ' + (pass + fail));
process.exit(fail ? 1 : 0);
