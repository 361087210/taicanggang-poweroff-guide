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
     * V10.19.3 移除的是旧字段名 GITHUB_REGISTER_REPO; 登记库配置现以
     * REGISTER_REPO / REGISTER_BRANCH / REGISTER_DIR 保留在下方「网页端自助
     * 注册登记通道」分节 —— 投递代码仍在, 但默认构建不注入写库令牌,
     * 运行期 doRegister 第一步即拒绝, 不产生上行请求。
     * (V10.35.19 修正: 原注释称"已一并移除", 与实现不符) */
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

    /* ---------- COS 主源 (V10.29.1, D3=公有读 + STS 只写) ----------
     * 读: 继续走 MEDIA_COS_BASE 公有读直链(永不过期、Range 原生、离线缓存友好), 本版不改读链。
     * 写: 经 COS_STS_ENDPOINT 用 X-Link-Key 换 900s 临时密钥(服务端按角色最小授权)。
     * 红线: 这里只放非机密配置; 永久密钥只在 SCF 环境变量与 CI Secrets。
     * COS_PRIMARY_ENABLED 为总开关(默认关): 关着时上传入口不显示、行为与 V10.29.0 一致;
     *   验证台 + STS 实测通过后再翻 true, 小范围灰度后全量。 */
    COS_BUCKET: 'tcg-poweroff-guide-1539213542',
    COS_REGION: 'ap-shanghai',
    COS_PUBLIC_READ: true,
    /* V10.29.3: 已部署的 cos-sts 云函数 HTTP 端点(函数 URL, 公开地址, 非机密)。
     * 端点本身不含任何密钥: 鉴权靠请求头(X-Link-Key 身份 或 x-tcg-token 共享令牌)。
     * 填默认值的原因: 早期版本留空 → `_cosReady()` 恒 false → 手机端组长即使已登录
     * 也永远不会走 COS 直传, 只能退回飞书; 这是"App 传不上 COS"的直接原因之一。 */
    COS_STS_ENDPOINT: 'https://1539213542-k0d2c9mqdu.ap-shanghai.tencentscf.com',
    /* 总开关: 手机端/网页端上传默认优先 COS 主源; 失败时回退飞书并明确告知原因。 */
    COS_PRIMARY_ENABLED: true,
    /* V10.34.0: 飞书写操作是否走服务端代理。默认 false = 老链路(客户端直连)。
     * 灰度开启: localStorage['tcg_feishu_proxy_enabled']='1'(单机) 或把本常量改 true。
     * 前提: sts-service 已注入 TCG_FEISHU_APP_ID / TCG_FEISHU_APP_SECRET 并重新部署。 */
    FEISHU_PROXY_ENABLED: false,
    COS_MULTIPART_THRESHOLD: 5 * 1024 * 1024,
    COS_PRESIGN_EXPIRES: 7200,
    COS_CRED_REFRESH_AHEAD: 60
  };
})();
