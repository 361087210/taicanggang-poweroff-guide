#!/usr/bin/env node
/**
 * 迁移脚本：把仓库基线媒体补齐到 COS（D3=公有读写）
 * ------------------------------------------------------------------
 * 现状基线：照片抽查 40 张全部 404；视频 46/49 在桶内（缺 3）。
 *
 * 纪律（与项目现有 cos_upload_*.py / process_media_delete_queue.py 一致）：
 *   - 默认 dry-run，只输出 PLAN，不写远端
 *   - 必须显式 --apply 且配置凭据才上传
 *   - 凭据从环境变量或 ~/.tcg/cos-credentials.json 读取，不打印、不入库
 *   - 内容哈希幂等：HEAD 存在且 hash 一致则跳过；不一致隔离告警不覆盖
 *
 * key 契约（严格沿用项目现有格式，勿改）：
 *   照片: vehicle_images/<车型目录>/<文件名>
 *   视频: media-library/baseline/<tcgv_<hash>.mp4>
 *
 * 用法：
 *   npm install cos-nodejs-sdk-v5
 *   node scripts/migrate-media-to-cos.js --manifest manifest.json            # 演练
 *   node scripts/migrate-media-to-cos.js --manifest manifest.json --apply    # 执行
 *
 * manifest.json 格式（数组，每项）：
 *   { "key": "vehicle_images/比亚迪-汉/前脸.jpg",
 *     "source": "https://raw.githubusercontent.com/.../vehicle_images/...",
 *     "sha256": "<可选,完整哈希>", "size": 123456 }
 * 可用同目录 gen_migration_manifest.js 生成。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let COS;
try {
  COS = require('cos-nodejs-sdk-v5');
} catch (_) {
  console.error('缺少依赖：请先 npm install cos-nodejs-sdk-v5');
  process.exit(2);
}

const APPLY = process.argv.includes('--apply');
const manifestIdx = process.argv.indexOf('--manifest');
const manifestPath = manifestIdx >= 0 ? process.argv[manifestIdx + 1] : 'manifest.json';
const LIMIT_IDX = process.argv.indexOf('--limit');
const LIMIT = LIMIT_IDX >= 0 ? parseInt(process.argv[LIMIT_IDX + 1], 10) : Infinity;

const REGION = process.env.TCG_COS_REGION || process.env.COS_REGION || 'ap-shanghai';
const BUCKET = process.env.TCG_COS_BUCKET || process.env.COS_BUCKET || 'tcg-poweroff-guide-1539213542';

// ---------- 凭据（仅环境变量 / 本地凭据文件，绝不打印）----------
function loadCredentials() {
  let id = process.env.COS_SECRET_ID || process.env.TCG_COS_SECRET_ID;
  let key = process.env.COS_SECRET_KEY || process.env.TCG_COS_SECRET_KEY;
  let token = process.env.COS_SESSION_TOKEN || process.env.TCG_COS_SESSION_TOKEN || '';
  if ((!id || !key) && process.env.HOME) {
    try {
      const p = path.join(process.env.HOME, '.tcg', 'cos-credentials.json');
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      id = id || j.secret_id;
      key = key || j.secret_key;
      token = token || j.token || '';
    } catch (_) {}
  }
  return { id, key, token };
}

function sha256Hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function headObject(cos, key) {
  return new Promise((resolve) => {
    cos.headObject({ Bucket: BUCKET, Region: REGION, Key: key }, (err, data) => {
      if (err) return resolve({ status: err.statusCode || 0, exists: false });
      const h = (data && data.headers) || {};
      resolve({
        exists: true,
        etag: h.etag || '',
        sha256: h['x-cos-meta-sha256'] || '',
        size: Number(h['content-length'] || 0),
      });
    });
  });
}

function putObject(cos, key, bytes, sha256, mime) {
  return new Promise((resolve) => {
    cos.putObject({
      Bucket: BUCKET, Region: REGION, Key: key,
      Body: bytes,
      ContentType: mime || 'application/octet-stream',
      Headers: { 'x-cos-meta-sha256': sha256, 'x-cos-meta-uploader': 'tcg-migration' },
    }, (err, data) => {
      resolve({ ok: !err, status: err ? (err.statusCode || 0) : 200, etag: (data && data.ETag) || '' });
    });
  });
}

async function main() {
  const cred = loadCredentials();
  if (!cred.id || !cred.key) {
    console.error('缺少 COS 凭据：请设置 COS_SECRET_ID / COS_SECRET_KEY 或配置 ~/.tcg/cos-credentials.json');
    process.exit(2);
  }
  let items = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!Array.isArray(items)) throw new Error('manifest 必须是数组');
  if (LIMIT < items.length) items = items.slice(0, LIMIT);

  const cos = new COS({ SecretId: cred.id, SecretKey: cred.key, SecurityToken: cred.token || undefined });

  const report = {
    mode: APPLY ? 'apply' : 'dry-run', bucket: BUCKET, region: REGION,
    expected: items.length, skippedIdentical: 0, uploaded: 0, conflict: 0,
    missing: 0, failed: 0, details: [],
  };
  console.log(`[migrate] ${APPLY ? 'APPLY' : 'DRY-RUN'} bucket=${BUCKET} region=${REGION} items=${items.length}`);

  let done = 0;
  for (const item of items) {
    done++;
    try {
      if (!item.key || !/^vehicle_images\/|^media-library\/baseline\//.test(item.key)) {
        report.failed++;
        report.details.push({ key: item.key, action: 'invalid-key', note: 'key 不符合现有契约' });
        continue;
      }
      const head = await headObject(cos, item.key);
      if (head.exists) {
        const same = item.sha256
          ? (head.sha256 === item.sha256 || head.etag.replace(/"/g, '') === item.sha256)
          : true; // manifest 未给哈希时，按存在即跳过（幂等，不覆盖）
        if (same) {
          report.skippedIdentical++;
          report.details.push({ key: item.key, action: 'skip-identical' });
          continue;
        }
        report.conflict++;
        report.details.push({ key: item.key, action: 'conflict', note: '同名哈希不一致，隔离告警不覆盖' });
        console.warn(`[conflict] ${item.key}`);
        continue;
      }
      if (!APPLY) {
        report.details.push({ key: item.key, action: 'plan-upload' });
        continue;
      }
      const res = await fetch(item.source);
      if (!res.ok) { report.missing++; report.details.push({ key: item.key, action: 'source-missing', status: res.status }); continue; }
      const bytes = Buffer.from(await res.arrayBuffer());
      const hash = sha256Hex(bytes);
      if (item.sha256 && hash !== item.sha256) {
        report.conflict++;
        report.details.push({ key: item.key, action: 'source-hash-mismatch' });
        continue;
      }
      const mime = item.key.endsWith('.mp4') ? 'video/mp4'
        : (item.key.endsWith('.png') ? 'image/png' : 'image/jpeg');
      const put = await putObject(cos, item.key, bytes, hash, mime);
      if (!put.ok) { report.failed++; report.details.push({ key: item.key, action: 'upload-failed', status: put.status }); continue; }
      const verify = await headObject(cos, item.key);
      if (!verify.exists || (item.sha256 && verify.sha256 !== item.sha256)) {
        report.failed++; report.details.push({ key: item.key, action: 'verify-failed' });
      } else {
        report.uploaded++; report.details.push({ key: item.key, action: 'uploaded' });
      }
    } catch (e) {
      report.failed++;
      report.details.push({ key: item.key, action: 'error', message: String(e.message || e) });
    }
    if (done % 20 === 0) console.log(`[progress] ${done}/${items.length}`);
  }

  const out = `migration-report${APPLY ? '' : '-dryrun'}.json`;
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`[done] ${JSON.stringify({ expected: report.expected, skippedIdentical: report.skippedIdentical, uploaded: report.uploaded, conflict: report.conflict, missing: report.missing, failed: report.failed })}`);
  console.log(`[report] ${out}`);
  if (!APPLY) console.log('这是演练。核对 PLAN 与 bucket 后加 --apply 执行。');
}

main().catch(e => { console.error(e); process.exit(1); });
