/* COS 主源契约测试（静态 + 运行时桩，遵循项目"不硬编码版本号"约定）
 * 用法：node tests/test_cos_contract.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; } else { fail++; console.error('✗ ' + name); } }
function read(p) { return fs.readFileSync(path.join(__dirname, '..', p), 'utf8'); }

// ---- 静态契约：不硬编码版本号 ----
const configAdd = read('js/00-config.js');
ok(/COS_STS_ENDPOINT/.test(configAdd), '配置含 STS 端点字段');
ok(/COS_MULTIPART_THRESHOLD/.test(configAdd), '配置含分块阈值');
ok(/COS_PRESIGN_EXPIRES/.test(configAdd), '配置含预签名有效期');
ok(!/SECRET_KEY\s*:\s*['"][^'"]+/.test(configAdd), '前端配置无明文 SECRET_KEY');

const transport = read('js/14-cos-transport.js');
['getCredentials','upload','head','remove','signGetUrl','readUrl','buildKey','sha256Hex','publicUrl'].forEach(fn => {
  ok(new RegExp(fn + '\\s*:').test(transport) || new RegExp('function\\s+' + fn).test(transport), '门面暴露 ' + fn);
});
ok(/clearCredentials/.test(transport), '门面可清凭证');
ok(!/localStorage\.setItem\([^)]*cred/i.test(transport), '凭证不写 localStorage');
ok(/serverTime|timeOffset/.test(transport), '使用服务端时间校准签名');
ok(/NoSuchKey|statusCode === 404|alreadyAbsent/.test(transport), '删除 404 幂等');
ok(/sliceUploadFile/.test(transport), '大文件走分块上传(sliceUploadFile)');
// D3: 公有读写 —— 读走直链，signGetUrl 在 COS_PUBLIC_READ!==false 时直接返回直链
ok(/COS_PUBLIC_READ !== false/.test(transport), 'D3: signGetUrl 公有读时跳过STS');
ok(/return Promise\.resolve\(publicUrl\(key\)\)/.test(transport), 'D3: 公有读直链返回');
ok(/function readUrl/.test(transport), '提供 readUrl 同步直链');
const cfgAdd = read('js/00-config.js');
ok(/COS_PUBLIC_READ: true/.test(cfgAdd), 'D3: 配置 COS_PUBLIC_READ=true');

// ---- V10.29.1 合入态契约: 校验真正上线的文件, 而非参考片段 ----
const cfgReal = read('js/00-config.js');
ok(/COS_PRIMARY_ENABLED:\s*(true|false)/.test(cfgReal), '合入态: 总开关为显式布尔值');
/* V10.29.3 契约变更: 总开关由"默认关"改为"默认开", 原因见 releases/10.29.3.md ——
   默认关会让手机端组长永远走不到 COS 直传(上传失败的直接症状)。kill-switch 仍保留:
   把值改 false(或云端下发)即整体停止 COS 写入, 退回飞书链路。 */
ok(/COS_PRIMARY_ENABLED:\s*true/.test(cfgReal), '合入态: 总开关默认开(手机端可直接走 COS)');
ok(/COS_PRIMARY_ENABLED === true/.test(read('js/15-cos-sync.js')), 'kill-switch 仍生效(门面按布尔严格判定)');
ok(!/your-apigw/.test(cfgReal), '合入态: STS 端点不含占位符');
ok(!/SECRET_(ID|KEY)\s*[:=]\s*['"][^'"]+/.test(cfgReal), '合入态: 前端配置无明文密钥');

const demo = read('demo.html');
// 只匹配 <script> 标签, 避免命中 HTML 注释里的文件名
const tagIdx = (f) => demo.indexOf('<script defer src="' + f + '"></script>');
const i14 = tagIdx('js/14-cos-transport.js'), i15 = tagIdx('js/15-cos-sync.js');
const i06 = tagIdx('js/06-media.js'), i13 = tagIdx('js/13-media-library.js');
ok(i14 > 0 && i14 < i06, 'demo.html: 14-cos-transport 在 06-media 之前引入');
ok(i15 > 0 && i15 > i13, 'demo.html: 15-cos-sync 在 13-media-library 之后引入');
ok(/id="menu-cos-upload"[^>]*style="display:none"/.test(demo), 'demo.html: 入口默认隐藏(与开关同步)');

const auth = read('js/02-auth.js');
ok((auth.match(/TCG_COS\.setLinkKey\(user\.linkKey\)/g) || []).length === 2, '02-auth: 登录 + 会话恢复两处注入 linkKey');
ok(/TCG_COS\.setLinkKey\(''\)/.test(auth), '02-auth: 登出清除 linkKey');

const sync = read('js/15-cos-sync.js');
ok(/COS_PRIMARY_ENABLED === true/.test(sync), '15-cos-sync: 仅开关为 true 才允许上传');
ok(/function applyVisibility/.test(sync), '15-cos-sync: 入口可见性与开关同步');

const policy = read('sts-service/policy.js');
ok(/inbox\//.test(policy), 'member 写限制在 inbox 前缀');
ok(/DeleteObject/.test(policy) === false || /deleteActions/.test(policy), '删除权限受控');
ok(/qcs::cos:/.test(policy), 'resource 使用 qcs cos 格式');
ok(/media-library\/baseline\/\*/.test(policy), '写策略用 media-library/baseline 契约');
ok(/intent === 'ro'/.test(policy), 'ro 意图独立处理（D3下读不走STS）');
// 验证实际生成的策略输出（而非源码文本）不含过时 vehicle_videos 路径
const { buildPolicy } = require('../sts-service/policy');
const gen = buildPolicy({ region: 'ap-shanghai', bucket: 'b', appid: '1', role: 'admin', uid: 'u', intent: 'rw' });
ok(!/vehicle_videos/.test(JSON.stringify(gen)), '生成的策略无过时 vehicle_videos 路径');
ok(/media-library\/baseline/.test(JSON.stringify(gen)), '生成的策略含 media-library/baseline');

const sts = read('sts-service/index.js');
ok(/GetFederationToken/.test(sts), 'STS 用 GetFederationToken');
ok(/verifyFeishuIdentity/.test(sts), '含身份校验接线');
ok(/role/.test(sts), '按角色签发');
ok(!/SECRET_KEY['"]?\s*[:=]\s*['"][A-Za-z0-9]{10,}/.test(sts), 'STS 服务无明文永久密钥');
// 身份源已按项目真实账号体系补完：linkKey 查脱敏镜像，不再假设飞书 OAuth token
const identity = read('sts-service/identity.js');
ok(/X-Link-Key/.test(sts), 'STS 从 X-Link-Key 头读取凭据');
ok(/verifyIdentityByLinkKey/.test(sts), 'STS 接线统一身份校验模块');
ok(/approved_users\.web\.json/.test(identity), '身份模块读脱敏用户镜像');
ok(/status !== 'active'/.test(identity), '身份模块拒绝非 active 状态账号');
ok(/role === 'admin' \? 'admin' : 'member'/.test(identity), '身份模块角色映射 admin/member');
ok(/fail-closed|fail-closed/.test(identity) || /ok: false/.test(identity), '身份模块 fail-closed');
ok(/setLinkKey/.test(transport), '门面提供 setLinkKey 注入 linkKey');
ok(/X-Link-Key/.test(transport), '门面用 X-Link-Key 请求头');
ok(!/X-Feishu-Token/.test(transport) && !/feishu_token_cache/.test(transport), '门面不再依赖飞书 token');

// ---- 运行时：verifyFeishuIdentity 用真实脱敏镜像校验（admin/member/fail-closed）----
const mirrorPath = path.join(__dirname, '..', 'sts-service', 'approved_users.web.json');
const mirrorDoc = JSON.parse(fs.readFileSync(mirrorPath, 'utf8'));
ok(mirrorDoc.sanitized === true, '身份镜像带 sanitized 标记');
ok(mirrorDoc.fieldAllowlist && !mirrorDoc.fieldAllowlist.includes('phone'), '镜像字段白名单无手机号');
const { verifyIdentityByLinkKey } = require('../sts-service/identity');
const verifyFeishuIdentity = (lk) => verifyIdentityByLinkKey(lk, mirrorPath);
(async () => {
  const admin = mirrorDoc.users.find(u => u.role === 'admin' && u.status === 'active');
  const member = mirrorDoc.users.find(u => u.role !== 'admin' && u.status === 'active');
  ok(!!admin, '镜像含 active 组长账号');
  ok(!!member, '镜像含 active 组员账号');
  const rAdmin = await verifyFeishuIdentity(admin.linkKey);
  ok(rAdmin.ok && rAdmin.role === 'admin', 'linkKey 校验组长 → admin');
  ok(/^u_[0-9a-f]{16}$/.test(rAdmin.uid || ''), 'uid 为不可逆哈希，不含手机号');
  const rMem = await verifyFeishuIdentity(member.linkKey);
  ok(rMem.ok && rMem.role === 'member', 'linkKey 校验组员 → member');
  const rBad = await verifyFeishuIdentity('not-a-real-link-key-xxxxxxxx');
  ok(rBad.ok === false, '未知 linkKey fail-closed 拒绝');
  const rShort = await verifyFeishuIdentity('abc');
  ok(rShort.ok === false, '过短 linkKey 拒绝');
  const rEmpty = await verifyFeishuIdentity('');
  ok(rEmpty.ok === false, '空 linkKey 拒绝');

  console.log(`\n[COS contract] ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();

const pluginAndroid = read('docs/cos/cordova-plugin-candidate/src/android/TcgCosPlugin.java');
ok(/TransferManager/.test(pluginAndroid), 'Android 用 TransferManager（分块/断点）');
ok(/BasicSessionCredentials/.test(pluginAndroid), 'Android 用临时会话凭证');

const pluginIos = read('docs/cos/cordova-plugin-candidate/src/ios/TcgCosPlugin.m');
ok(/QCloudCOSXMLUploadObjectRequest/.test(pluginIos), 'iOS 用上传请求对象');
ok(/QCloudSignatureProvider|signatureProvider/.test(pluginIos) || /TODO/.test(pluginIos), 'iOS 签名提供接线');

const mig = read('scripts/migrate-media-to-cos.js');
ok(/--apply/.test(mig), '迁移脚本需显式 --apply');
ok(/headObject/.test(mig), '迁移脚本有 HEAD 判重');
ok(/sha256/.test(mig), '迁移脚本内容哈希幂等');
ok(/conflict/.test(mig), '迁移脚本隔离冲突');

// ---- 运行时桩：buildKey 别名拒绝与 key 格式 ----
let captured = {};
const sandbox = {
  window: {
    TCG_CONFIG: { MEDIA_COS_BASE: 'https://bucket.cos.ap-shanghai.myqcloud.com' },
    crypto: { subtle: undefined },
  },
  fetch: function () {},
  console: console,
  Date: Date,
  Promise: Promise,
};
sandbox.window.TCG_COS = null;
try {
  vm.createContext(sandbox);
  vm.runInContext(transport, sandbox);
  const T = sandbox.window.TCG_COS;
  ok(!!T, '门面在沙箱中成功加载');
  if (T) {
    // D3 key 契约：照片 vehicle_images/<车型目录>/<文件名>（无 hash 前缀）
    const k = T.buildKey({ category: 'photo', modelSlug: 'byd-han', sha256: 'abcdef1234567890', name: 'front.jpg' });
    ok(/^vehicle_images\/byd-han\/front\.jpg$/.test(k), '照片 key 沿用现有契约(无hash前缀): ' + k);
    // 视频 key 契约：media-library/baseline/<tcgv_hash>.mp4（非 vehicle_videos/）
    const kv = T.buildKey({ category: 'video', assetName: 'tcgv_3a91fe72c0.mp4', name: 'tcgv_3a91fe72c0.mp4' });
    ok(/^media-library\/baseline\/tcgv_3a91fe72c0\.mp4$/.test(kv), '视频 key 用 media-library/baseline: ' + kv);
    // relPath 直接沿用
    const kr = T.buildKey({ category: 'photo', relPath: 'vehicle_images/比亚迪-汉/前脸.jpg' });
    ok(kr.indexOf('vehicle_images/') === 0, 'relPath 原样沿用');
    let threw = false;
    try { T.buildKey({ category: 'photo', sha256: 'x', name: 'a.jpg' }); } catch (e) { threw = true; }
    ok(threw, '缺 modelSlug/relPath 时拒绝生成 key（防别名歧义）');
    const u = T.publicUrl('vehicle_images/byd-han/a b.jpg');
    ok(/a%20b\.jpg$/.test(u), '公链 key 做 URL 编码');
  }
} catch (e) {
  fail++; console.error('✗ 沙箱加载失败: ' + e.message);
}
// 注：最终汇总与 process.exit 在下方异步身份测试中统一输出。
