# Testing Patterns

> 证据基线：`package.json`、`scripts/run_all_tests.js`、`scripts/check_ci_coverage.js`、`tests/README.md`、`tests/e2e_harness.js`、`tests/mock_feishu_server.js`、`.github/workflows/*`、`docs/codebase/.codebase-scan.txt`。

## Core Sections (Required)

### 1) Test Stack and Commands

- Primary test framework: **无标准框架**。不使用 Jest / Mocha / Vitest / pytest 框架本体；全部用例为可独立运行的 Node 脚本（`tests/test_*.js`）加少量 Python 脚本（`tests/test_v57_integration.py`）。唯一的 Node 依赖 `jsdom@^29.1.1`（`package.json:5-7`）承担 HTML 装载与 `window.eval` 断言，而非框架身份。
- Assertion / mocking tools：
  - 断言为两种混用风格 —— 约 5 个套件使用 Node 内置 `assert`（如 `tests/test_v1013_a3.js`、`tests/test_v1014_zero_config_member.js`）；其余多数使用自研 `check(desc, cond)` 计数式断言（累加 `PASSED` / `FAILED`，末尾按失败数决定 `process.exit`），见 `tests/test_v57_logic.js:55-96`。
  - Mock 全部自研，无第三方 mock 库：`tests/mock_feishu_server.js`（飞书开放平台 API 高保真桩）+ `tests/e2e_harness.js`（VM 沙箱 + `fetch`/`localStorage` 桩）。
- Commands:

```bash
npm run test:all        # 全量回归（133 套件）→ node scripts/run_all_tests.js，失败不中断
npm run test:logic      # V5.7 逻辑（jsdom）
npm run test:cross      # V5.7 跨网络（jsdom + mock fetch）
npm run test:integration# Python 真实 API 集成（需 TCG_FEISHU_APP_SECRET）
npm run test:coverage   # c8 包裹 test:all：全量回归 + 行覆盖率采集(--all --include="js/**/*.js")
npm run test:coverage-gate # 行覆盖率验收门禁（js/ 可归因源文件整体 >= 95%）
npm run test:ci-coverage# CI 测试可达性门禁（非行覆盖率）
```

> ⚠️ 文档偏差：`tests/README.md:37` 指引「一键全量回归 `npm test`」，但 `package.json` **未定义 `test` 脚本**，`npm test` 会报错；实际入口为 `npm run test:all`（`package.json:31`）。同理 `test:all` 在迁移到 `run_all_tests.js` 后已不再由 `&&` 串联。

### 2) Test Layout

- Test file placement pattern: **集中式** `tests/` 目录（非 co-located），约 57 个文件；生产源码不内嵌测试。
- Naming convention: `test_<version-or-feature>_<topic>.js`（如 `test_v1020_vehicles_crud.js`、`test_v1034_two_end_gate.js`）；Python 集成测试 `test_v57_integration.py`；基建文件不带 `test_` 前缀（`e2e_harness.js`、`mock_feishu_server.js`）。注意：`scripts/check_ci_coverage.js` 以 `isTestFile = /^test_[^_].*\.(js|py)$/` 识别测试资产，因此基建文件天然不计入门禁闭包。
- Setup files and where they run: 无全局 setup；每套件自带前置（示例 `tests/test_v57_logic.js:8-10` 在装载 `jsdom` 失败时 `process.exit(2)`）。共享基建按需 `require`：`tests/e2e_harness.js`、`tests/mock_feishu_server.js`。产物侧存在历史结果快照（如 `tests/v1010_e2e_results.json`）。

### 3) Test Scope Matrix

| Scope | Covered? | Typical target | Notes |
|-------|----------|----------------|-------|
| Unit | yes | 纯逻辑函数、版本一致性、数据校验 | 多为源码文本/行为断言，非隔离模块单测；`check()` 计数式为主 |
| Integration | yes | 飞书 API 边界、同步链路、Bitable 数据访问 | 分两类：① VM 沙箱 + `MockFeishuServer` 的**离线集成**（`tests/e2e_harness.js`）；② Python **真实 API 集成**（`tests/test_v57_integration.py`，需凭据） |
| E2E | partial | 端到端同步/上传下载/两端门禁 | 以 `test_v1010_sync_e2e.js`、`test_v1034_two_end_gate.js` 等覆盖同步闭环；无真实浏览器/真机端到端 |

### 4) Mocking and Isolation Strategy

- Main mocking approach：**从真实源码按名称提取函数 + 注入 VM 沙箱**。`tests/e2e_harness.js` 的 `loadCombinedSource()` 拼接 `demo.html` 与排序后的 `js/*.js`，`extractNamedBlock(src, name)` 以状态机扫描精确摘出声明块，再经 `DEMO_BLOCKS`（依赖序清单，含 `_feishuGate`/`httpFetch`/`getFeishuToken`/`State` 等）注入 `vm.createContext`。网络层由 `createMockFetch()` 将 `fetch` 路由到 `MockFeishuServer.handle`；`createLocalStorage()` 提供内存版存储；`createAppSandbox({window: undefined})` 强制走 fetch 路径。
- 飞书语义保真：`tests/mock_feishu_server.js` 的 `MockFeishuServer` 复现认证（`tenant_access_token`）、建/列目录、`upload_all`（20MB 硬上限 `UPLOAD_ALL_LIMIT`）、4MB 定长分片（`BLOCK_SIZE`）+ Adler-32 校验、`upload_finish`、`download`、`DELETE`，并还原错误码 `1061043/1061044/1061021/1062008/1062009/1062010`；支持故障注入 `opts.failPartOnce`、`opts.expireFirstSession` 以测重试/续传。
- Isolation guarantees：每个套件进程独立（`npm run` 子进程），无跨套件共享状态；沙箱内 `window`/`localStorage`/网络均为进程内桩，用例结束即丢弃。密钥隔离：飞书 App Secret 仅经环境变量 `TCG_FEISHU_APP_SECRET` 注入，禁止明文入库。
- Common failure mode in tests：断言依赖源码**文本/结构**（正则匹配 HTML、`w.eval(expr)`），对 `demo.html` 的结构调整、脚本拆分（A2 拆分后依赖 `inlineDeferScripts`/`inlineStylesheets` 兼容）或函数改名**高度敏感**，重构易致大面积误报，而非逻辑缺陷。

### 5) Coverage and Quality Signals

- Coverage tool + threshold：**c8（`c8@^10.1.3`）+ 行覆盖率硬门禁**。`npm run test:coverage` 以 c8（`--clean --all --include="js/**/*.js"`，reporter `text`/`json-summary`/`text-summary`）包裹 `npm run test:all`，单次运行即同时产出全量回归结果与覆盖率数据。**`--clean` 是必需的**：c8 默认不清 `coverage/tmp`，本地连续多次运行会把历史 V8 数据合并进来，行覆盖可虚高十余个百分点（实测 41.7% 的干净结果被历史数据抬到 95.9%），门禁随之失去可复现性。`npm run test:coverage-gate`（`scripts/check_coverage_threshold.js`）读取 `coverage/coverage-summary.json` 做**三段式判定**（V10.35.18 起）：① vm 归因段整体行覆盖率 ≥ 95%（`MIN_LINES_PCT`）；② JSDOM 装载段（5 个文件）合计 ≥ 60%（`JSDOM_SEGMENT_PCT`）且每个文件不低于其 `floor`；③ 反向校验 `JSDOM_LOADED` 中文件必须确实被归因（覆盖率 > `STALE_EPSILON`），否则判定归因机制失效直接 FAIL。`EXPECTED_UNATTRIBUTED` 排除机制保留但当前为空。任一不满足即 `exit 1`。CI 中两 step 均为独立步骤、退出码直接传播（**不写** `|| true` / `continue-on-error`），排在两端错配门禁之前。`coverage/` 产物不入库（见 `.gitignore`）。
- 归因机制（V10.35.18 打通，不再有静态排除盲区）：c8 按被装载文件的 **URL/文件名** 归因。`tests/e2e_harness.js` 经 `tests/coverage-attribution.js` 把 `vm.runInContext(block, ctx, { filename })` 的 filename 改写为项目绝对路径；JSDOM 装载侧则由 `e2e_harness.sourceUrlComment()` 在内联 `<script>` 尾部追加 `//# sourceURL=<仓库绝对路径>`，使 V8 用该路径作为脚本 URL，c8 因而能把 `js/00-config.js`、`09-web-sync.js`、`10-feedback.js`、`11-about.js`、`12-bitable.js` 归因到真实文件（此前实测恒为 0%）。
- **sourceURL 只允许加在白名单文件上**（`e2e_harness.SOURCE_URL_TARGETS`，即上述 5 个）：其余 `js/*.js` 同时存在 `vm.runInContext` 装载点，若再追加 sourceURL，V8 会把同一文件视为两个脚本条目，c8 合并时用 JSDOM 那份覆盖掉更完整的 vm 数据 —— 实测 `js/07-cache.js` 从 100% 掉到 43%、`js/09-web-sync.js` 段从 95.91% 掉到 41.70%，且 127 个套件仍全绿（说明这类退化不会以测试失败暴露，只能靠门禁发现）。
- sourceURL 必须是**裸绝对路径**且与 vm filename 完全一致；写成 `file://` 协议会被 V8 当成不同脚本，同样触发上述覆盖问题。
- 新增只能经 JSDOM 装载的模块时：把它加入 `SOURCE_URL_TARGETS`，同时在 `scripts/check_coverage_threshold.js` 的 `JSDOM_LOADED` 登记 `floor`/`goal`，否则它会以“未登记文件”身份计入 vm 段分母，拉低 95% 线。
- Current reported coverage（`npm run test:coverage-gate` 实测，基线 V10.35.18，27 个文件 23057 行）：
  - vm 归因段（22 个文件）合计 **95.91%（19229/20050 行）**，高于 95% 验收线。
  - JSDOM 装载段（5 个文件）合计 **71.80%（2159/3007 行）**：`00-config` 100%、`09-web-sync` 73.67%、`10-feedback` 57.81%、`11-about` 81.72%、`12-bitable` 50.32%。
  - 两段合计（整体口径）**92.76%（21388/23057 行）**，仅作参考，不参与判定。
  - `js/09-web-sync.js` 由 19.34% 提升至 **73.67%**（V10.35.18）：`tests/test_v103518_web_mirror_behavior.js` 以 `vm.runInContext` + mock fetch 真实执行该 IIFE，覆盖探测式激活（`meta.json` 无 `syncedAt`/404/无 fetch/Cordova/`file://`）、下行原语覆盖、`pullApprovedStatusFromFeishu` 的 id/linkKey 双匹配与改密采纳、`checkMemberAccountAlive` 存活守卫、上行封堵、`FeedbackBase` 只读、`webApplyMirror`/`webAutoSync` 对齐与节流、`doRegister` 校验链与"无令牌 ⇒ 零上行请求"强不变式、load/visibilitychange 生命周期；同时用 B10 段把"注释-实现一致性"变成可执行断言（防文档漂移复发）。floor 已由 17 上调至 70。
  - 余下最低点为 `js/12-bitable.js` 50.32%、`js/10-feedback.js` 57.81%（见 `JSDOM_LOADED[].goal`）。
- Reachability gate（非行覆盖率）：`scripts/check_ci_coverage.js`（`npm run test:ci-coverage`）校验**测试可达性** —— 三方一致性（`tests/` 资产 ⇄ `package.json` 的 `test:*` ⇄ workflows 引用），沿 `run_all_tests.js` 的 `TEST_SUITES` 展开闭包；`realMissing` / `badFileRefs` / `staleExcluded` 任一非空即 `exit 1`，`unreachable`（未被任何 CI 入口引用的 `test:*`）**仅提示不阻断**。`EXPECTED_EXCLUDED` 白名单当前仅 `test_v57_integration.py`（Python 集成，由 release 流程按需执行）。实测：测试文件 50 / 已覆盖 49 / 声明排除 1。
- Known gaps / flaky areas：
  - 无真实浏览器/真机 E2E，UI 渲染与 Cordova 原生能力（文件系统、通知）依赖桩模拟。
  - JSDOM 装载的 5 个文件虽已可归因，整体 71.80%，其中 `12-bitable.js` 50.32%、`10-feedback.js` 57.81% 仍属真实覆盖缺口（非度量限制），仅以文件级下限防回退，尚未达到 95% 线。
  - `test:all` 历史上因 `&&` 串联会「红灯静默吞掉」，已由 `run_all_tests.js` 修复（`scripts/run_all_tests.js:1-26` 注释记载），但该修复本身说明此前验收线长期不可信。
  - 套件与版本强绑定（`test:v10xx`），旧套件随重构可能需要同步维护，存在陈旧套件风险。

### 6) Evidence

- `package.json:8-75`（全部 `test:*` / `check:*` / `scan:*` 脚本定义；无 `test` 脚本）
- `scripts/run_all_tests.js:38-88`（`TEST_SUITES` 49 项单一真源 + 失败容忍执行器）
- `scripts/check_ci_coverage.js`（CI 测试可达性门禁）
- `scripts/check_coverage_threshold.js`（c8 行覆盖率门禁，`MIN_LINES_PCT = 95` + `EXPECTED_UNATTRIBUTED` STALE 检查）
- `tests/coverage-attribution.js`（改写 `vm.runInContext` filename，使 `js/` 源文件可被 c8 归因）
- `tests/e2e_harness.js`（VM 沙箱、`extractNamedBlock`、`DEMO_BLOCKS`、`createMockFetch`/`createLocalStorage`）
- `tests/mock_feishu_server.js`（`MockFeishuServer`、Adler-32、分片、错误码、故障注入）
- `tests/test_v57_logic.js:1-96`（jsdom + `check()` 断言范式）
- `tests/test_v57_integration.py`（Python 真实 API 集成）
- `tests/README.md`（`TCG_FEISHU_APP_SECRET`、V5.7 套件 82 用例、历史遗留说明）

## Extended Sections (Optional)

### 测试套件分组（按版本/主题）

| 分组 | 代表性套件 | 覆盖内容 |
|------|-----------|----------|
| 基建/一致性 | `test:version`、`check:two-end`、`test:two-end-gate` | 版本号三源一致、两端同步门禁 |
| V5.7 核心 | `test:logic`、`test:runtime`、`test:cross`、`test:integration` | 逻辑/运行时/跨网络/真实 API（共 82 用例） |
| 历次修复回归 | `test:v103` ~ `test:v1019` | 逐版本缺陷回归 |
| 数据/账号 | `test:v1020-crud`、`test:linkkey`、`test:web-account`、`test:vehicles-sync` | 车型 CRUD、账号连接键、网页账号、数据同步 |
| 安全/卫生 | `test:validate-web`、`test:v1019-hygiene`、`test:audit` | 网页资源校验、仓库卫生、审计日志 |
| 媒资/导出 | `test:video`、`test:video-sync`、`test:export-photo`、`test:docx-sheets` | 视频播放/发布同步、照片导出、文档表格 |
| 反馈流程 | `test:feedback-version`、`test:feedback-status`、`test:process-feedback` | 反馈字段/状态枚举/处理接线 |
| 反馈诊断证据层 (V10.35.22) | `test:v103522-feedback-diag`（41 项）、`test:v103522-feedback-coverage`（68 项） | 台账对象形态/墓碑 `deletedAt·purgedAt` 口径/队列三态结论前置/`toggleFeedbackDiag` 全局暴露/提交与审批链路行为 |
| 发版工作流 (V10.35.23) | `test:v103523-release-workflow`（26 项，`js-yaml` 解析两条 workflow） | Android 回写函数抽取与二段调用/丢弃 `cordova prepare` 副产物/`checkout -B main origin/main`/detached HEAD 直推禁令/版本回退保护/`apkSize` 回写/失败显式 `exit 1`/iOS 平台收敛在 `Add iOS platform` 之前/`cordova.platforms -> ['ios']`/plugins 与 devDependencies 保留 |

### 已知测试性能特征

- 串行执行：`run_all_tests.js` 逐个 `execSync('npm run <suite>')`，49 套件无法并行（为换取失败容忍与清晰输出）；在 CI 上为主要耗时点，`[TODO]` 无实测耗时基线。
