#!/usr/bin/env node
/**
 * 飞书 → GitHub Release 视频自动同步(P1 收尾: 解决组长新上传视频网页端无直链)
 *
 * 为什么存在: 组长在 App 端上传视频 → 存飞书 vehicle_videos/ → 但不会同步到
 * GitHub Release 的 media-videos tag → 网页端(无飞书 Secret)拿不到直链不可播。
 * 典型: 长安深蓝(G318)_v2.mp4(audit_media_consistency.js C2 告警追踪中)。
 *
 * 五阶段:
 *   ① 定位飞书 APP数据备份/vehicle_videos/, 列出全部视频(.mp4/.mov/.webm/.m4v/.avi/.mkv)
 *   ② 解析 media_direct_assets.js 的 MEDIA_DIRECT_ASSETS 键集合(V10.35.33 起外置)
 *   ③ 检测缺失: 飞书文件名按 _flattenForAssetKey 扁平化(保留 _v<N>)后比对,
 *      归一化仍无映射 → 缺直链(新 _v2 片即新增独立条目, 旧片不动)
 *   ④ 下载→上传: /files/{token}/download 流式下载 → SHA-256 前10位 → 资产名
 *      tcgv_<sha10>.mp4(内容相同加 _2 去重) → gh release upload media-videos
 *   ⑤ 补映射: media_direct_assets.js 末尾插 '<文件名>':'tcgv_<sha10>.mp4', 幂等(整文件重写)
 *
 * 用法:
 *   node scripts/sync_videos_to_release.js            # 同步(幂等, 无新视频零副作用)
 *   node scripts/sync_videos_to_release.js --dry-run  # 只报告不写
 *
 * 凭据(零硬编码, 全走 env/secrets):
 *   FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_FOLDER_TOKEN
 *   GH_TOKEN 或 GITHUB_TOKEN(GitHub Release 上传, 优先 GH_TOKEN)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const FEISHU_HOST = 'https://open.feishu.cn';
const MEDIA_TAG = 'media-videos';
const VIDEO_EXT = /\.(mp4|mov|webm|m4v|avi|mkv)$/i;

/* ===================== 纯函数(可测) ===================== */

/** 文件名 → 下划线扁平化(保留 _v<N> 与扩展名, 不转小写; 对齐 MEDIA_DIRECT_ASSETS 键约定) */
function _flattenForAssetKey(name){
  return String(name == null ? '' : name)
    .replace(/[（(【［｛{]/g, '_')
    .replace(/[）)】］｝}]/g, '_')
    // 注意: 不含 `.`, 以保留扩展名 `.mp4`(与 _normMediaKey 先剥扩展名再拍平 `.` 不同)
    .replace(/[\s\-\/\\·,、]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** 解析 media_direct_assets.js 的 MEDIA_DIRECT_ASSETS → {扁平化键: 资产名}
 *  V10.35.33: 映射表已从 js/00-bootstrap.js 外置到根目录数据文件(避免日常映射提交触发两端门禁)。 */
function parseMediaDirectAssets(src){
  const out = {};
  const m = String(src || '').match(/var MEDIA_DIRECT_ASSETS\s*=\s*\{([\s\S]*?)\n\};/);
  if(!m) return out;
  for(const mm of m[1].matchAll(/'([^']+)'\s*:\s*'([^']+)'/g)) out[mm[1]] = mm[2];
  return out;
}

/** 渲染 media_direct_assets.js 全文(单一写入口, 取代过去对 00-bootstrap.js 的脆性行插入) */
function renderAssetsFile(map){
  const keys = Object.keys(map);
  const lines = [];
  lines.push('/* ===========================================================');
  lines.push(' * 数据: media_direct_assets.js');
  lines.push(' * 内容: 视频文件名 → GitHub Release 直链资产名(media-videos tag)');
  lines.push(' * 说明: 由 scripts/sync_videos_to_release.js 自动维护(幂等追加), 请勿手改。');
  lines.push(' *       外置原因: 该映射由定时任务频繁增量提交, 若内联在 js/ 下会持续触发');
  lines.push(' *       「两端错配门禁」(共享代码改动必须伴随版本升号), 形成发布噪音。');
  lines.push(' *       本文件不属两端共享代码白名单(js/ demo.html feishu-api.js css/ vendor/),');
  lines.push(' *       加载顺序: 必须在 js/00-bootstrap.js 之前(defer)。');
  lines.push(' * =========================================================== */');
  lines.push('var MEDIA_DIRECT_ASSETS = {');
  keys.forEach((k, i) => {
    lines.push(`  '${k}': '${map[k]}',`); // 末项同样保留尾逗号: 与历史格式一致, 追加新条目时 diff 只有一行
  });
  lines.push('};');
  lines.push('');
  lines.push("if (typeof window !== 'undefined') { window.MEDIA_DIRECT_ASSETS = MEDIA_DIRECT_ASSETS; }");
  lines.push('');
  return lines.join('\n');
}

/** 检测缺直链视频: 飞书文件名(原始名 与 扁平化名)都不在映射键集合 → 缺失。
 *  关键: 映射 key 用**原始文件名**(App 端 mediaDirectUrl 是精确匹配原始名,
 *  扁平化键不会被命中); _flattenForAssetKey 仅用于「旧片已扁平化覆盖」的判定。 */
function detectMissingVideos(feishuFileNames, assetMap){
  const missing = [];
  for(const n of feishuFileNames){
    const flat = _flattenForAssetKey(n);
    const covered = assetMap && (
      Object.prototype.hasOwnProperty.call(assetMap, n) ||
      Object.prototype.hasOwnProperty.call(assetMap, flat)
    );
    if(!covered) missing.push({ file: n, key: n });
  }
  return missing;
}

/** 资产名生成: tcgv_<sha10>.mp4, 与现有资产名冲突则加 _2/_3... 去重 */
function assetNameFor(sha10, existingNames){
  const set = new Set(existingNames || []);
  let name = `tcgv_${sha10}.mp4`;
  let i = 2;
  while(set.has(name)){
    name = `tcgv_${sha10}_${i}.mp4`;
    i++;
  }
  return name;
}

/** 生成 MEDIA_DIRECT_ASSETS 映射行(带尾逗号, 便于插在最后一项后) */
function buildMappingLine(key, assetName){
  return `'${key}':'${assetName}',`;
}

/* ===================== 飞书 API ===================== */

async function _req(method, url, headers, body){
  const res = await fetch(url, {
    method,
    headers: Object.assign({}, headers),
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  if(!res.ok) throw new Error(`飞书请求失败 HTTP ${res.status}: ${url}`);
  return res.json();
}

async function feishuToken(appId, appSecret){
  const j = await _req('POST', `${FEISHU_HOST}/open-apis/auth/v3/tenant_access_token/internal`,
    { 'Content-Type': 'application/json' }, { app_id: appId, app_secret: appSecret });
  if(j.code !== 0) throw new Error('获取 tenant_access_token 失败: ' + JSON.stringify(j));
  return j.tenant_access_token;
}

async function feishuListFiles(token, folderToken){
  const out = [];
  let pageToken = '';
  do {
    const url = `${FEISHU_HOST}/open-apis/drive/v1/files?folder_token=${encodeURIComponent(folderToken)}&page_size=50${pageToken ? '&page_token=' + encodeURIComponent(pageToken) : ''}`;
    const j = await _req('GET', url, { Authorization: 'Bearer ' + token });
    if(j.code !== 0) throw new Error('列出云盘文件失败: ' + JSON.stringify(j));
    (j.data.files || []).forEach(f => out.push(f));
    pageToken = j.data.next_page_token || '';
  } while(pageToken);
  return out;
}

/**
 * V10.25.4: 递归列举(迁移后照片/视频都在 <车型名>/ 子目录里, 只列顶层会**永远找不到新文件**)。
 * 为什么必须改: V10.25 把媒体改成三段式布局后, 本脚本仍只列 vehicle_images/ 顶层,
 *   于是每晚 cron 实收 0 个文件 → 新增照片永远回不到仓库(Pages/APK 看不到), 且不报错。
 * 边界: 只下探一层(与约定 <top>/<车型目录>/<文件> 一致), 防符号链接环与无谓递归。
 */
async function feishuListFilesDeep(listFn, rootToken) {
  const root = await listFn(rootToken);
  const files = [];
  const subs = [];
  for (const f of root) {
    if (f.type === 'folder') subs.push(f);
    else files.push(f);
  }
  for (const sub of subs) {
    const kids = await listFn(sub.token);
    for (const k of kids) if (k.type !== 'folder') files.push(k);
  }
  return files;
}

async function feishuFindFolder(token, parentToken, name){
  const files = await feishuListFiles(token, parentToken);
  return (files.find(f => f.type === 'folder' && f.name === name) || null);
}

async function feishuDownloadTo(token, fileToken, destPath){
  // 下载接口对媒体文件直接返回二进制流(MP4 头 ftyp), 不能走 _req 的 res.json();
  // 仅当 Content-Type 为 JSON 信封({code,data:{url}})时才二次抓取真实文件
  const res = await fetch(`${FEISHU_HOST}/open-apis/drive/v1/files/${fileToken}/download`, {
    headers: { Authorization: 'Bearer ' + token },
  });
  if(!res.ok) throw new Error('下载飞书文件失败 HTTP ' + res.status);
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if(contentType.includes('json')){
    const meta = await res.json();
    if(!(meta && meta.data && meta.data.url)){
      throw new Error('飞书下载返回未知 JSON: ' + JSON.stringify(meta).slice(0, 120));
    }
    const res2 = await fetch(meta.data.url);
    if(!res2.ok) throw new Error('下载飞书文件失败 HTTP ' + res2.status);
    const buf = Buffer.from(await res2.arrayBuffer());
    fs.writeFileSync(destPath, buf);
    return buf.length;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(destPath, buf);
  return buf.length;
}

/* ===================== 主流程 ===================== */

async function main(){
  const dryRun = process.argv.includes('--dry-run');
  const appId = process.env.FEISHU_APP_ID || '';
  const appSecret = process.env.FEISHU_APP_SECRET || '';
  const folderToken = process.env.FEISHU_FOLDER_TOKEN || '';
  const ghToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';

  if(!appId || !appSecret){ console.error('[错误] 缺少 FEISHU_APP_ID / FEISHU_APP_SECRET'); process.exit(1); }
  if(!folderToken){ console.error('[错误] 缺少 FEISHU_FOLDER_TOKEN'); process.exit(1); }

  // ② 解析现有映射
  const assetsPath = path.join(ROOT, 'media_direct_assets.js');
  const assetMap = parseMediaDirectAssets(fs.readFileSync(assetsPath, 'utf8'));
  const assetKeys = Object.keys(assetMap);
  console.log(`[sync-videos] 现有直链映射 ${assetKeys.length} 条`);

  // ① 定位 vehicle_videos 并列出视频
  const token = await feishuToken(appId, appSecret);
  const dataFolder = await feishuFindFolder(token, folderToken, 'APP数据备份');
  if(!dataFolder){ console.log('[sync-videos] 未找到 APP数据备份 文件夹, 跳过'); return; }
  const videosFolder = await feishuFindFolder(token, dataFolder.token, 'vehicle_videos');
  if(!videosFolder){ console.log('[sync-videos] 未找到 vehicle_videos 文件夹, 跳过'); return; }
  const files = await feishuListFilesDeep(t => feishuListFiles(token, t), videosFolder.token);
  const videoFiles = files.filter(f => f.type === 'file' && VIDEO_EXT.test(f.name));
  console.log(`[sync-videos] 飞书 vehicle_videos 共 ${videoFiles.length} 个视频`);

  // ③ 检测缺失(同名去重: 飞书同目录存在重名条目时, 重复处理会生成 _2 冗余资产与重复映射键)
  const seenKeys = new Set();
  const missing = [];
  for(const m of detectMissingVideos(videoFiles.map(f => f.name), assetMap)){
    if(seenKeys.has(m.key)) continue;
    seenKeys.add(m.key);
    missing.push(m);
  }
  if(!missing.length){ console.log('[sync-videos] 无缺直链视频, 零副作用结束'); return; }
  console.log(`[sync-videos] 检出 ${missing.length} 个缺直链视频:`);
  missing.forEach(m => console.log(`  - ${m.file} (key=${m.key})`));

  if(dryRun){ console.log('[sync-videos] --dry-run: 不下载不上传不写映射'); return; }
  if(!ghToken){ console.error('[错误] 缺少 GH_TOKEN / GITHUB_TOKEN(Release 上传凭据)'); process.exit(1); }

  // ④ 下载→上传 + ⑤ 补映射
  const existingNames = Object.values(assetMap);
  const newLines = [];
  for(const m of missing){
    const fileEntry = videoFiles.find(f => f.name === m.file);
    if(!fileEntry){ console.warn(`[sync-videos] 飞书未找到文件条目, 跳过: ${m.file}`); continue; }
    const tmp = path.join(ROOT, '.tmp_' + Date.now() + '_' + m.file.replace(/[\\/:*?"<>|]/g, '_'));
    try{
      const size = await feishuDownloadTo(token, fileEntry.token, tmp);
      if(size <= 100){ console.warn(`[sync-videos] 下载体积异常(${size}B), 跳过: ${m.file}`); continue; }
      const sha = crypto.createHash('sha256').update(fs.readFileSync(tmp)).digest('hex');
      const sha10 = sha.slice(0, 10);
      const assetName = assetNameFor(sha10, existingNames.concat(newLines.map(l => l.assetName)));
      if(!dryRun){
        // gh release upload: GITHUB_TOKEN/GH_TOKEN 走 env
        execFileSync('gh', ['release', 'upload', MEDIA_TAG, tmp, '--clobber'], {
          cwd: ROOT,
          stdio: 'pipe',
          env: Object.assign({}, process.env, { GH_TOKEN: ghToken, GITHUB_TOKEN: ghToken }),
        });
      }
      newLines.push({ line: buildMappingLine(m.key, assetName), assetName, key: m.key });
      existingNames.push(assetName);
      console.log(`[sync-videos] 已上传: ${m.file} → ${assetName} (sha10=${sha10}, ${size}B)`);
    } finally {
      try{ fs.unlinkSync(tmp); }catch(e){ /* 临时文件清理失败无妨 */ }
    }
  }

  if(newLines.length){
    const cur = parseMediaDirectAssets(fs.readFileSync(assetsPath, 'utf8'));
    for(const n of newLines) cur[n.key] = n.assetName;
    fs.writeFileSync(assetsPath, renderAssetsFile(cur), 'utf8');
    console.log(`[sync-videos] 已补 ${newLines.length} 条映射 → media_direct_assets.js`);
    console.log('[sync-videos] 提示: 请运行 node scripts/gen_media_mapping.js 重新生成 manifest 并提交');
  }
}

if(require.main === module){
  main().catch(e => { console.error('[sync-videos] 失败:', e && e.message); process.exit(1); });
}

module.exports = {
  feishuListFilesDeep, _flattenForAssetKey, parseMediaDirectAssets, renderAssetsFile, detectMissingVideos, assetNameFor, buildMappingLine };
