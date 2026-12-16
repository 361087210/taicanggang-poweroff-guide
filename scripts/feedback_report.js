#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * 反馈修复结果回写器 V1.0 (V10.33.0 需求2)
 * ============================================================
 * 由 .github/workflows/ai-fix-runner.yml 在**任何结局**下调用(if: always()),
 * 把真实结果写回飞书多维表并推送群通知:
 *   成功: 状态=已修复  修复分支 / 修复PR链接 / 门禁结果 / 发版Tag
 *   失败: 状态=修复失败 门禁结果=具体失败原因(截断, 便于组长判断要不要重试)
 *
 * 为什么单独一个脚本:
 *   工作流里用 curl 拼 JSON 极易被反馈正文里的引号/换行打断, 且会把
 *   "写失败" 吞成绿色 —— 这里失败就 exit 1, 让流水线变红。
 *
 * 用法:
 *   node scripts/feedback_report.js --record-id recXXX --status 已修复 \
 *     --pr https://github.com/o/r/pull/12 --branch fix/feedback-recXXX \
 *     --gate "npm run test:all 118/118 通过" --tag v10.33.0
 * ============================================================
 */

const lib = require('./feedback_lib.js');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? def : v;
}

async function main() {
  const recordId = arg('record-id', '');
  const status = arg('status', '');
  if (!recordId) { console.error('[report] 缺少 --record-id'); process.exit(1); }
  const allowed = [lib.STATUS.FIXING, lib.STATUS.FIXED, lib.STATUS.FAILED, lib.STATUS.ANALYZING];
  if (allowed.indexOf(status) < 0) {
    console.error('[report] --status 必须是 ' + allowed.join(' / '));
    process.exit(1);
  }

  const token = await lib.getToken();
  const fields = { '状态': status };
  const pr = arg('pr', '');
  const branch = arg('branch', '');
  const gate = arg('gate', '');
  const tag = arg('tag', '');
  const reason = arg('reason', '');
  if (pr) fields['修复PR链接'] = pr.slice(0, 500);
  if (branch) fields['修复分支'] = branch.slice(0, 200);
  if (gate || reason) fields['门禁结果'] = (gate || reason).slice(0, 900);
  if (tag) fields['发版Tag'] = tag.slice(0, 120);

  // 字段存在性检查: 飞书对不存在的列是**静默丢弃**, 不检查就会"写成功但没数据"
  const fieldNames = await lib.listFields(token);
  const ck = lib.checkFields(fieldNames, Object.keys(fields));
  if (!ck.ok) {
    console.error('[report] ❌ 反馈表缺少字段: ' + ck.missing.join('、') + ' —— 拒绝静默写入');
    process.exit(1);
  }

  await lib.updateRecord(token, recordId, fields);
  console.log('[report] ✅ 已回写 ' + recordId + ' → ' + status +
    (tag ? ' tag=' + tag : '') + (pr ? ' pr=' + pr : ''));

  const head = status === lib.STATUS.FIXED
    ? '[反馈已修复并进入发版]'
    : (status === lib.STATUS.FAILED ? '[反馈修复失败]' : '[反馈修复进度]');
  const lines = [head, '记录ID: ' + recordId, '状态: ' + status];
  if (branch) lines.push('分支: ' + branch);
  if (pr) lines.push('PR: ' + pr);
  if (gate) lines.push('门禁: ' + gate);
  if (tag) lines.push('发版Tag: ' + tag);
  if (reason) lines.push('原因: ' + reason);
  const sent = await lib.notifyChat(token, lines.join('\n'));
  console.log('[report] 群通知: ' + (sent ? '已发送' : '未配置 CHAT_ID, 跳过'));
}

main().catch((e) => {
  console.error('[report] 执行失败: ' + e.message);
  process.exit(1);
});
