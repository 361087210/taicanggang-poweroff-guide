# V10.35.18 网页镜像桥接层运行时验收 + 注册通道姿态对齐

- 版本: `10.35.18` / versionCode `103518`
- 基线: V10.35.17（本次为测试与安全姿态收口，无功能新增）

## 为什么要发 V10.35.18

两个现存风险项在 V10.35.17 之后被显式登记进 `docs/codebase/CONCERNS.md`：

1. **`js/09-web-sync.js` 是覆盖率最低的真实缺口**
   JSDOM 归因打通（V10.35.17 P1-1）后可以看清它只有 101/522 = 19.34%，
   所有既有测试都只做源码文本断言 —— 也就是说「网页镜像桥接层到底能不能跑」没有运行时证据。
   它承载的是网页端唯一的写入/登录/守卫路径：探测式激活、linkKey 双匹配登录、
   账号存活守卫、上行封堵、注册桥，任何一条静默失效都不会被现有断言发现。

2. **注册通道的注释与实现不一致，属安全姿态误判**
   `js/09-web-sync.js` 文件头声称「网页端自助注册已整体下线、登记库/上行接口/令牌密文三个常量已一并删除」，
   `js/00-config.js` 也称「`GITHUB_REGISTER_REPO` 已随下线一并移除」，
   但实现里 `doRegister()` 仍保留 GitHub Contents PUT 投递链路，
   `REGISTER_REPO / REGISTER_BRANCH / REGISTER_DIR` 仍在 `TCG_CONFIG`，
   `scripts/inject_build_secrets.js` 仍支持 `TCG_REGISTER_TOKEN`。
   即：真正的约束只有「默认构建不注入令牌」，却没有任何断言保证这句话成立。

## 修复内容

### 1. 新增运行时行为测试 `tests/test_v103518_web_mirror_behavior.js`（125 项）

用 `vm.runInContext(src, { filename: <仓库绝对路径> })` 装入 `js/09-web-sync.js`，
配合 mock `fetch` 构造镜像响应，让 IIFE 在沙箱里真实执行，覆盖：

- **B1 探测式激活**：`meta.json` 含 `syncedAt` 才安装覆盖；缺字段 / 404 / 无 `fetch` / Cordova / `file://` 一律不激活且不注册轮询。
- **B2 下行原语**：`downloadJsonFromDataFeishu` / `downloadJsonFromFolder` 改读同源镜像，`no-store` + 时间戳防缓存，`fetchSignalSafe` 垫片分支。
- **B3 登录校验** `pullApprovedStatusFromFeishu`：空表、未命中、id 命中、rejected、换设备 linkKey 重建、墓碑拦截、无密码、改密采纳、`fullMerge`、异常。
- **B4 账号存活守卫** `checkMemberAccountAlive`：非组员跳过、忙锁、空镜像、active 存活、停用/删除踢出、异常不误踢。
- **B5 上行封堵**：上传、改密、找回密码、推账号、pending 拉取与同步统一引导到安卓端。
- **B6 `FeedbackBase`** 只读语义（读镜像成功、写/审/上传抛错）。
- **B7 `webApplyMirror` / `webAutoSync`**：未登录、无更新、新数据对齐、0 车保护、无变化、60 秒节流、异常释放忙锁可重试。
- **B8 `doRegister`**：字段校验链、手机号格式、限流、令牌缺失、加密令牌解出、成功投递、投递失败不写限流水位。
- **B9 生命周期**：`load` / `visibilitychange` 注册与首查。
- **B10 注释-实现一致性门禁**：断言投递代码、`REGISTER_*` 常量、`inject_build_secrets` 支持、文件头注释四者必须同步，防止再次出现「只改注释不改代码」；并运行时断言「无令牌 ⇒ 零上行请求」。

### 2. `js/09-web-sync.js` 姿态对齐

- 文件头注释改为如实描述：上行投递代码保留，仅当构建期注入 `__BUILD_SECRETS__.registerTokenEnc / registerToken` 才具备写库能力；默认构建下 `doRegister` 第一步即拒绝，不发起请求、不伪造成功；历史隐患指向 `CONCERNS.md`「网页端注册上行通道遗留(待决策)」。
- `doRegister()` 把 `if(!_REGISTER_TOKEN)` 前置到字段校验与手机号校验之前：默认构建下用户不必填完整张表单才被拒，同时确立「无令牌 ⇒ 零上行请求」的强不变式。

### 3. `js/00-config.js` 注释修正

- 澄清 V10.19.3 移除的是旧字段名 `GITHUB_REGISTER_REPO`，登记库配置现以 `REGISTER_REPO / REGISTER_BRANCH / REGISTER_DIR` 分节保留。

### 4. 覆盖率门禁防回退

- `scripts/check_coverage_threshold.js`：`JSDOM_LOADED['js/09-web-sync.js']` 的 `floor` 由 17 上调至 70，`baseline` 记为 73.67，目标 80。
- `package.json` 新增 `test:v103518-web-mirror`，并登记到 `scripts/run_all_tests.js` 的 `TEST_SUITES`（避免 `check_ci_coverage` 门禁拦截）。

## 验证

- `node tests/test_v103518_web_mirror_behavior.js`：125 通过 / 0 失败
- `node scripts/run_all_tests.js`：128 通过 / 0 失败（新增 1 个套件）
- `npm run -s test:coverage`：整体行 92.76%（21388/23057），分支 79.93%，函数 82.21%
- `npm run -s test:coverage-gate`：vm 段 19229/20050 = 95.91%，JSDOM 段 2159/3007 = 71.80%，单文件下限全达标 → PASS
- `npm run -s test:ci-coverage`：测试文件 127，已覆盖 126，未覆盖 0，声明排除 1 → PASS
- `npm run -s test:version`：`10.35.18` / `103518` 七源对齐
- `js/09-web-sync.js` 行覆盖：19.34% → 73.67%（389/528），函数覆盖 96.29%（26/27）
- JSDOM 段整体：62.30% → 71.80%

## 已知非阻断项

- `js/09-web-sync.js` 距目标 80% 仍有约 6.3pp 缺口，主要是异常分支与老兼容路径；已由 `floor` 锁住不回退。
- 当前 JSDOM 段最低点转向 `12-bitable.js` 50.32%、`10-feedback.js` 57.81%，仍是真实覆盖缺口，留待后续整改。
- 网页端注册上行通道**代码**尚未删除（仅收紧为「无令牌即拒绝」），彻底下线需产品决策后单独清理。
