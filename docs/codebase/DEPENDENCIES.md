# 依赖安全基线(DEPENDENCIES)

> 适用版本:V10.35.18 起
> 巡检命令:`npm audit --registry=https://registry.npmjs.org`(项目默认镜像 npmmirror 不支持 security audit)

## 1. 依赖分区与暴露面

| 分区 | 内容 | 是否进入 App 产物 |
| --- | --- | --- |
| `dependencies` | `cordova@13.0.0`(仅构建期 CLI) | 否 |
| `devDependencies` | `c8`(覆盖率)、`jsdom`(DOM 测试环境) | 否 |

App 的 Web 层是仓库内手写 `js/` 与 `vendor/`,Cordova 运行的是原生 Android/iOS 壳,`node_modules` 不参与打包。因此 `node_modules` 内漏洞的暴露面为**构建机与 CI runner**,不是终端用户设备。

## 2. 审计结论(V10.35.18)

| 阶段 | critical | high | moderate | 合计 |
| --- | --- | --- | --- | --- |
| 修复前 | 1 | 3 | 21 | 25 |
| `npm audit fix` 后 | 0 | 1 | 18 | 19 |
| 当前(含评估结论) | 0 | 1 | 18 | 19 |

已消除的漏洞(可用 `git log -p package-lock.json` 追溯):

- `cross-spawn` 7.0.6 → 7.1.2(命令注入类,原 high)
- `systeminformation` 5.33.1 → 5.33.36(原 critical/high)
- `undici` 6.29.0 → 6.29.2(原 high)
- `tar` 7.5.22 → 7.5.24(部分 advisory 修复,仍有 1 条 high 未消,见下)

## 3. 剩余项与不可修原因

剩余 19 项(critical 0 / high 1 / moderate 18)全部落在构建工具链,均**无上游可用的非破坏性修复版本**:

| 来源链 | 代表包 | 为什么不能现在修 |
| --- | --- | --- |
| `cordova → cordova-lib/create/fetch → @npmcli/arborist/pacote` | `pacote`、`npm-packlist`、`ignore-walk`、`sigstore`、`minimatch`、`glob` | `npm audit` 给出的修复建议指向 `cordova@12.0.0`(低于当前 13.0.0,属 advisory 元数据滞后),实际需等 pacote 上游跟进 |
| `c8 → test-exclude → glob/minimatch` | `glob@13.0.7`、`minimatch@10.2.6` | advisory 覆盖 `glob <= 14.0.5`、`minimatch 7.0.0-11.0.7`,需 `glob@15`/`minimatch@11.1+`,c8 尚未跟进 |
| `tar`(high) | `tar@7.5.24` | 修复版 `tar@8.1.10` 与 `pacote@21.5.3` **不兼容**,实测见下 |

### tar 升级的实测否决记录

评估过用 `package.json` 的 `overrides` 把 `tar` 强推到 `^8.1.10`(唯一能满足 advisory 的版本):

```json
"overrides": { "tar": "^8.1.10" }
```

`npm ls` 显示 override 生效(tar@8.1.10),但真实解包路径直接崩溃:

```text
node -e "require('pacote').extract('cordova-plugin-device@2.1.0', '/tmp/x')"
→ FAIL: this.dest.on is not a function
```

原因是 `pacote@21` 按 `tar@7` 的流式 API 调用,tar 8 改了返回形态。该故障会直接打断 `cordova platform add` / `cordova plugin add`,即 Android/iOS 两条发版流水线。已回退该 overrides,并确认回退后同一解包命令恢复正常(输出 `pacote+tar 解包成功`)。

同理,把 `c8` 升到 `12.0.0` 对 audit 无收益(c8@12 引用的 `glob@13`/`minimatch@10` 仍命中 advisory),却会把 Node 基线抬高到 `^20.19 || ^22.12`,故不采用。

## 4. 处置约定

1. 每季度或每次发版前执行一次 `npm audit --registry=https://registry.npmjs.org`。
2. 只做 `npm audit fix`(非 `--force`);`--force` 会跨 major 破坏 cordova 工具链,禁止直接执行。
3. 新增依赖后必须回归以下三项:
   ```bash
   node scripts/run_all_tests.js
   npm run -s test:coverage-gate
   npm run -s test:version
   ```
4. 若上游发布兼容修复(cordova 工具链跟进 tar 8、c8 跟进 glob 15),按第 3 节的三项回归验证后再合入。
