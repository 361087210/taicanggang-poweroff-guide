/* ===========================================================
 * 模块: 00-config.js  —  单一配置真源 (V10.18.0 重构引入)
 * -----------------------------------------------------------
 * 设计目标(重构原则: 单一 owner / 删除重复真源):
 *   此前飞书 appId/chatId、GITHUB_REPO/BRANCH、BASE_APP_TOKEN、
 *   FEEDBACK_TABLE_ID 等常量散落在 00-bootstrap / 09-web-sync /
 *   12-bitable 多处硬编码, 极易漂移。本模块统一集中, 所有模块改从
 *   此读取并保留兜底默认值, 不再各自写死。
 *
 * 安全说明(P0 脱敏): 旧手机号 sha256 枚举向量已删除, 账号连接键改用
 *   LINK_SALT —— 熵来自密码, 盐公开无妨(见 LINK_SALT 注释)。
 *
 * 安全红线(绝不突破):
 *   ❌ appSecret / GitHub PAT / 任何密钥 绝不出现在本文件或任何源码中。
 *   密钥仅来源: ① 构建期 inject_build_secrets.js 注入 window.__BUILD_SECRETS__
 *              ② CI 仓库 Secrets(FEISHU_APP_SECRET / FEISHU_APP_ID)
 *              ③ 用户设置页手动填写(仅存 localStorage)。
 * =========================================================== */
(function(){
  'use strict';
  window.TCG_CONFIG = {
    /* ---------- 飞书(公开字段, 非机密) ---------- */
    FEISHU_APP_ID: 'cli_aa315800e5f8dd14',
    FEISHU_FOLDER_TOKEN: 'CeT0fYNgalU4fQdW9etcJLJGn1b',

    /* ---------- 多维表格(bitable) ---------- */
    BASE_APP_TOKEN: 'Rv29b7CMAaKXj3sH2RBcRS5rnWb',
    FEEDBACK_TABLE_ID: 'tblxq32PwxKuUXOg',

    /* ---------- GitHub(仓库 / 分支) ----------
     * V10.19.3: 网页注册登记库(GITHUB_REGISTER_REPO)已随"网页端自助注册"下线一并移除。 */
    GITHUB_REPO: '361087210/taicanggang-poweroff-guide',
    GITHUB_BRANCH: 'main',

    /* ---------- 网页镜像桥 ----------
     * LINK_SALT 是账号连接键 linkKey = PBKDF2-HMAC-SHA256(password,
     * LINK_SALT + '|' + phone, 100000, 256bit) 的公开盐。
     * 熵完全来自密码(而非手机号): 攻击者拿不到明文密码就无法由公开镜像
     * 反推手机号, 故盐公开无妨。deriveLinkKey 实现在 js/00-bootstrap.js,
     * 安卓端与网页端共用同一原语; 镜像端(sync_web_data.js)只透传 linkKey,
     * 不再自己计算。 */
    LINK_SALT: 'tcg-link-2026',
    WEB_MIRROR_BASE: 'web-data/',

    /* ---------- 飞书群通知(组长拒绝注册时推送) ---------- */
    DEFAULT_CHAT_ID: 'oc_5f7c4e8becbfeb487b0eb107ede3f5fb',

    /* ---------- 网页端自助注册登记通道(V10.17.0 复投 / Issue2) ----------
     * 网页版为只读镜像, 无法直连飞书(无后端+CORS不可达); 注册申请统一投递到
     * 专用收集箱仓库 tcg-registration-inbox 的 registrations/ 目录,
     * 其 relay.yml(每5分钟)把 pending_reg_<phone>.json 转投飞书「注册申请/」,
     * 组长安卓端既有 60 秒轮询审批链路零改动即可看到申请。
     * 写库令牌: 不入源码, 经构建期注入 window.__BUILD_SECRETS__.registerTokenEnc
     * (scripts/inject_build_secrets.js 从 CI Secret TCG_REGISTER_TOKEN 注入,
     *  建议用仅含本收集箱仓库 contents:write 的 fine-grained PAT)。 */
    REGISTER_REPO: '361087210/tcg-registration-inbox',
    REGISTER_BRANCH: 'main',
    REGISTER_DIR: 'registrations',

    /* ---------- 视频播放主源(可选, V10.27.3) ----------
     * 留空 = 只用 GitHub Release(与旧版一致); 一旦填入对象存储的公开直链基址
     * (必须是 https 绝对地址, 末尾斜杠可有可无), 它就成为**主播放源**,
     * Release 自动降为备源: 主源失败 8 秒内(播放器超时)自动降级, 用户无感。
     * 例: MEDIA_CDN_BASE: 'https://cdn.example.com/tcg/media'
     * 资产命名沿用 Release 的内容哈希名(tcgv_<hash>.mp4), 同步时同一份文件
     * 写两处, 因此两个源的 URL 只是"基址不同、文件名相同"。
     * 为什么放在配置里而不是代码里: 换 CDN 服务商不该动播放链路
     * (依据见 docs/VIDEO_SOURCE_EVAL.md: 不同源尾部体验差两个数量级)。 */
    MEDIA_CDN_BASE: '',

    /* ---------- COS 国内源(V10.28.1, 腾讯云对象存储公有读桶) ----------
     * 与 MEDIA_CDN_BASE 的区别: 这里是本项目自己的桶, 路径契约固定
     * (docs/dev/20-媒体资源与COS播放源交接.md 20.8):
     *   media-library/baseline/<tcgv_*.mp4>   视频(与 GitHub Release 同名同字节)
     *   vehicle_images/<车型目录>/<文件名>      照片(与仓库三段式路径一致)
     * 留空 = 不启用, 行为与旧版一致; 非 https 一律忽略(避免混合内容)。
     * 为什么会多一个而不是复用 CDN: CDN 是"任意换成第三方"的通用挂钩,
     *   COS 需要固定路径前缀与照片域, 把两者混在一个常量里, 换任意一方都会
     *   悄悄改变另一方的 URL。 */
    MEDIA_COS_BASE: 'https://tcg-poweroff-guide-1539213542.cos.ap-shanghai.myqcloud.com',

    /* ---------- COS 端上直传(V10.29.0) ----------
     * 为什么需要 STS 服务: 桶是"公有读私有写", 客户端要上传/删除就必须有写权限;
     *   永久 SecretKey 一旦进 APK/网页即可被逆向, 与 SECURITY.md 的零明文红线冲突。
     *   因此写权限只以「900 秒临时密钥」形式下发, 由 cloudfunctions/cos-sts 签发,
     *   端上口令优先取 window.__BUILD_SECRETS__.cosStsToken, 其次组长在
     *   「同步中心 → COS 直传」里手填(仅存本机)。
     * 留空 = 不启用直传: 资源库回落到飞书上传 + CI 队列删除, 行为与旧版一致。
     * COS_BUCKET/COS_REGION 仅用于 SDK 参数, 不是机密。 */
    COS_BUCKET: 'tcg-poweroff-guide-1539213542',
    COS_REGION: 'ap-shanghai',
    COS_STS_URL: '',

    /* COS 是否作为照片/视频的**首选播放源**(V10.29.0)
     * 默认 true: 国内节点直出, 不再先等 GitHub Pages/Release。
     * 失败自动回退本地 → 飞书 → GitHub, 离线场景仍可用(多一次超时)。
     * 若某地网络访问 COS 反而更慢, 改 false 即可恢复"本地优先"。 */
    MEDIA_COS_PRIMARY: true
  };
})();
