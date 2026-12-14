/**
 * COS 临时密钥最小权限策略生成器
 * ------------------------------------------------------------------
 * 原则：按角色 + 意图动态生成 policy，锁死 bucket/path 前缀，密钥零明文。
 *
 * 注意：腾讯云官方示例对 action 前缀存在两种写法（cos:XXX 与 name/cos:XXX）。
 * 本文件默认使用 cos:XXX（STS SDK 常见写法）；上线前请按所用 STS 版本实测，
 * 若 GetFederationToken 返回权限不生效，整体切换 PREFIX 常量，切勿混用。
 */

const ACTION_PREFIX = 'cos:';   // 若实测需要，改为 'name/cos:'

function a(name) { return ACTION_PREFIX + name; }

function buildResource(region, appid, bucket, pathPattern) {
  return `qcs::cos:${region}:uid/${appid}:${bucket}/${pathpath(pathPattern)}`;
}

function pathpath(p) { return String(p).replace(/^\/+/, ''); }

/**
 * 生成临时密钥 Policy
 * @param {object} o
 * @param {string} o.region    ap-shanghai
 * @param {string} o.bucket    tcg-poweroff-guide-1539213542
 * @param {string} o.appid     1539213542
 * @param {'admin'|'member'} o.role
 * @param {string} o.uid       opaque id（由 linkKey 派生，不含手机号）
 * @param {'rw'|'ro'} o.intent 读写 / 只读
 *
 * D3=公有读写：读走公有读直链，永久无需STS；本服务只签发【写】凭证。
 * 视频 key 契约 = media-library/baseline/（与 Release 资产同名），非 vehicle_videos/。
 */
function buildPolicy({ region, bucket, appid, role, uid, intent }) {
  const statements = [];

  const readActions = [a('GetObject'), a('HeadObject')];
  const writeActions = [
    a('PutObject'),
    a('InitiateMultipartUpload'),
    a('UploadPart'),
    a('ListParts'),
    a('ListMultipartUploads'),
    a('CompleteMultipartUpload'),
    a('AbortMultipartUpload'),
  ];
  const deleteActions = [a('DeleteObject')];

  const readResources = [
    buildResource(region, appid, bucket, 'vehicle_images/*'),
    buildResource(region, appid, bucket, 'media-library/baseline/*'),
  ];

  // ---- 只读：仅在 ro 意图或私有桶模式下需要；D3 公有读桶正常情况下客户端不申请 ro ----
  if (intent === 'ro') {
    statements.push({ effect: 'allow', action: readActions, resource: readResources });
  }

  if (intent === 'rw') {
    if (role === 'admin') {
      // 组长：可写规范路径（照片 vehicle_images/，视频 media-library/baseline/）；
      // 删除权不下发（走 CI 墓碑+队列物理删）。
      // 同时给 HeadObject 以支持幂等判重（HEAD 公有读本就匿名可读，带着无害）。
      // V10.29.6: 追加 media-library/history/*。资源库「原地替换」必须先把旧对象
      //   备份到 media-library/history/ 再覆盖；旧策略只放行 baseline，备份那一步
      //   恒定 403，表现为"替换失败"且原图被覆盖前无退路。
      statements.push({
        effect: 'allow',
        action: writeActions.concat([a('HeadObject')]),
        resource: [
          buildResource(region, appid, bucket, 'vehicle_images/*'),
          buildResource(region, appid, bucket, 'media-library/baseline/*'),
          buildResource(region, appid, bucket, 'media-library/history/*'),
        ],
      });
    } else if (role === 'member') {
      // 组员：只能写自己的 inbox 暂存区，由组长审批后 CI 提升至规范路径
      const safeUid = String(uid || 'anon').replace(/[^A-Za-z0-9_-]/g, '');
      statements.push({
        effect: 'allow',
        action: writeActions,
        resource: [buildResource(region, appid, bucket, `inbox/${safeUid}/*`)],
      });
    }
    // 注意：deleteActions 有意不下发给任何客户端角色。
  }

  const policy = {
    version: '2.0',
    statement: statements,
  };
  // 附加说明（不入 policy 本体，仅回传客户端提示用）
  policy.__scopeNote = intent === 'ro'
    ? 'readonly'
    : (role === 'admin' ? 'rw:vehicle_images/*,media-library/baseline/*,media-library/history/*' : `rw:inbox/${String(uid || 'anon').replace(/[^A-Za-z0-9_-]/g, '')}/*`);
  return policy;
}

module.exports = { buildPolicy, ACTION_PREFIX };
