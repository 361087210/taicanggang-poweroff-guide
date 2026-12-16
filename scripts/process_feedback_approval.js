#!/usr/bin/env node
'use strict';
/**
 * ============================================================
 * 反馈审批 → 云端修复流水线派发器 V1.0 (V10.33.0 需求2)
 * ============================================================
 * 闭环位置:
 *   待处理 ──(process_feedback.js)──> 分析中 + AI修复方案
 *        ──(本脚本: 组长在 App 点「同意执行」写回审批决定)──> repository_dispatch
 *        ──(.github/workflows/ai-fix-runner.yml)──> 建分支/改代码/跑全量测试/PR/合并/
 *                                                   bump 版本/打 tag/发版
 *        ──(runner 回写)──> 修复中 → 已修复(带 PR + 门禁 + Tag) / 修复失败(带原因)
 *
 * 规则:
 *   - 只处理「审批决定 = 同意执行」且「状态 = 分析中」的记录, 天然幂等:
 *     派发成功后立刻把状态置「修复中」, 下一轮不再扫到。
 *   - 组长「拒绝执行」的记录不派发, 只回写一条明确结论到「门禁结果」并通知,
 *     状态**保持分析中**, 客户端详情按 approval 文案展示, 不谎报已修复。
 *   - 未配置 GITHUB_TOKEN / GITHUB_REPOSITORY 时明确 exit 1, 绝不假装派发成功。
 *
 * 环境变量:
 *   FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_FEEDBACK_CHAT_ID  (飞书)
 *   GITHUB_TOKEN        有 actions:write + contents:write 的仓库令牌
 *   GITHUB_REPOSITORY   owner/repo (Actions 内置)
 * ============================================================
 */

const lib = require('./feedback_lib.js');

const GH_API = 'https://api.github.com';
const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const REPO = process.env.GITHUB_REPOSITORY || '';
const EVENT_TYPE = 'feedback-fix-approved';
const DRY = process.env.DRY_RUN === '1';

async function ghDispatch(payload) {
  if (!GH_TOKEN || !REPO) {
    throw new Error('缺少 GITHUB_TOKEN / GITHUB_REPOSITORY, 无法派发修复流水线');
  }
  const r = await lib.req('POST', GH_API + '/repos/' + REPO + '/dispatches', {
    Authorization: 'Bearer ' + GH_TOKEN,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }, { event_type: EVENT_TYPE, client_payload: payload });
  if (r.status !== 204 && r.status !== 200) {
    throw new Error('repository_dispatch 失败 HTTP ' + r.status + ': ' +
      JSON.stringify(r.body).slice(0, 300));
  }
  return true;
}

async function main() {
  const token = await lib.getToken();
  const fieldNames = await lib.listFields(token);
  const need = ['状态', 'AI修复方案', 'AI分析摘要', '审批决定', '审批时间'].concat(['修复PR链接', '门禁结果', '发版Tag']);
  const ck = lib.checkFields(fieldNames, need);
  if (!ck.ok) {
    console.error('[approval] ❌ 反馈表缺少闭环字段: ' +
      ck.missing.map((m) => '`' + m + '`').join('、') +
      ' —— 请先在多维表格补齐(缺列回写会被飞书静默丢弃)');
    console.error('approved_dispatched=0');
    process.exit(1);
  }

  const records = await lib.listRecords(token);
  console.log('[approval] 记录总数: ' + records.length);

  let dispatched = 0;
  let rejected = 0;
  let skipped = 0;

  for (const rec of records) {
    const f = rec.fields || {};
    const status = lib.flat(f['状态']);
    const decision = lib.flat(f['审批决定']).trim();
    const recordId = rec.record_id;
    const feedbackId = lib.flat(f['反馈ID']) || recordId;

    if (!decision) { skipped++; continue; }

    // 拒绝执行: 只落一条明确结论, 不派发
    if (decision === '拒绝执行' && status === lib.STATUS.ANALYZING) {
      if (DRY) { console.log('[dry] 将回写拒绝 ' + feedbackId); rejected++; continue; }
      try {
        await lib.updateRecord(token, recordId, {
          '门禁结果': '组长已拒绝执行该 AI 方案, 未改动任何代码',
        });
        await lib.notifyChat(token,
          '[反馈已驳回]\n反馈ID: ' + feedbackId + '\n结论: 组长拒绝执行 AI 方案, 未改动代码');
        rejected++;
        console.log('[approval] 已记录拒绝 ' + feedbackId);
      } catch (e) {
        console.error('[approval] 回写拒绝失败 ' + feedbackId + ': ' + e.message);
      }
      continue;
    }

    if (decision !== '同意执行' || status !== lib.STATUS.ANALYZING) { skipped++; continue; }

    const payload = {
      recordId,
      feedbackId,
      category: lib.flat(f['问题板块']) || '其他问题',
      platform: lib.flat(f['平台']),
      version: lib.flat(f['APP版本']),
      description: (lib.flat(f['问题描述']) || '').slice(0, 3000),
      solution: (lib.flat(f['AI修复方案']) || lib.flat(f['AI分析摘要']) || '').slice(0, 6000),
      approver: lib.flat(f['审批人']),
    };

    if (DRY) {
      console.log('[dry] 将派发 ' + feedbackId + ' → ' + EVENT_TYPE);
      dispatched++;
      continue;
    }

    try {
      await ghDispatch(payload);
      // 派发成功立即置「修复中」, 保证幂等(下一轮不会重复派发)
      const patch = { '状态': lib.STATUS.FIXING, '门禁结果': '已派发云端修复流水线, 等待自动化修复与门禁' };
      if (!lib.flat(f['审批时间'])) patch['审批时间'] = new Date().toISOString();
      await lib.updateRecord(token, recordId, patch);
      await lib.notifyChat(token,
        '[反馈进入修复]\n反馈ID: ' + feedbackId + '\n审批人: ' + (payload.approver || '组长') +
        '\n状态: 已派发云端修复流水线(建分支→改代码→跑全量测试→PR→合并→打 tag)');
      dispatched++;
      console.log('[approval] ✅ 已派发 ' + feedbackId);
    } catch (e) {
      console.error('[approval] ❌ 派发失败 ' + feedbackId + ': ' + e.message);
    }
  }

  console.log('approved_dispatched=' + dispatched);
  console.log('rejected=' + rejected);
  console.log('skipped=' + skipped);
  if (dispatched === 0 && rejected === 0) console.log('无待审批的反馈');
}

main().catch((e) => {
  console.error('[approval] 执行失败: ' + e.message);
  process.exit(1);
});
