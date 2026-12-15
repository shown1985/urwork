# urwork 演进路线图与原创资产复用清单

## 一、分阶段实施路线（先本体，后薄壳）

### Phase 0：洁净立项与骨架初始化（已完成）
- [x] 建立全新独立仓库 `shown1985/urwork`（MIT，零上游历史与版权残留）
- [x] 沉淀顶层设计文档（`pmo-as-code.md`、`architecture.md`、`schemas.md`、`roadmap.md`、`bootstrap-handoff.md`）
- [x] 建立跨领域 `role-hub/` 首批三核蓝图与渐进式披露索引（`software` / `medical` / `office`）
- [x] 搭建零依赖 TypeScript Monorepo 骨架（`@urwork/core`、`@urwork/drivers`、`@urwork/mcp`、`orca-plugin` 预留位）与首批 `node:test` 单测

### Phase 1：最小闭环 MVP（目标：在 1 个软件仓 + 1 个医学/办公仓真实跑通）
1. **核心内核（`@urwork/core`）**：
   - 完善 `role-hub` 渐进式披露加载器与 `.urwork/agents/<role>.yaml` 校验/合成器；
   - 实现 `ContextCompiler`（将 `AGENTS.md` 切片 + `SPEC.md` + 原子 `SKILL.md` 编译为结构化提示词包）；
   - 实现跨模型家族防自审校验（写审分离）与单向门合并风控；
   - 实现极简本地账本（`.urwork/ledger/`）与排他认领锁（Claim），预留 `ForgeAdapter`（Gitea / GitLab / GitHub）。
2. **双底层驱动（`@urwork/drivers`）**：
   - 落地 `GitWorktreeWorkspace`（纯原生 `git worktree` + 两级 `epic/`→`task/` + `.worktreeinclude` 只读软链挂载）；
   - 落地 `DirectCliDriver`（支持 `claude -p`、`codex exec`、`opencode run`、`gemini -p` 等原生非交互模式）；
   - 落地轻量 `OrcaDriver`（遵循 `orchestration run-create` → `worker-start` → `worker-release`，约 150 行）。
3. **前台指挥台（`@urwork/mcp`）**：
   - 将 `packages/mcp/src/server.ts` 接入真实 stdio MCP 协议，使任何前台 AI 客户端（Claude Code / Antigravity / Orca Chat）挂上后直接成为 `Lead Bot`。
   - 补齐本地 0-Token 仓库目录扫描器（首句对话自动起草 `AGENTS.md` 与拟合成工种）。

### Phase 2：融入 Orca 生态（极薄插件壳）与账本联邦
1. **极薄 Orca 插件（`packages/orca-plugin`）**：
   - 使用 `orca plugin create --template hook` 建立 fail-closed（`onError: "deny"`）守卫，硬锁死 `main` 分支业务只读与危险命令；
   - 视实战需求增加极简只读 `worker-panel`（展示定级、动态合成工种与熔断状态，**绝不做可视化拖拽流**）。
2. **Gitea / GitLab 双模账本**：
   - 提供轻量内置 Gitea 一键容器配置（~200MB 内存，自动创建三核 Bot 账号）；
   - 接入 `ForgeAdapter` 实现企业 GitLab 联邦草稿模式。

### Phase 3：独立 QA 巡查与双轨自进化
- 统计各 `SKILL.md` 的外科手术熔断频次（周 ≥ 3 次定向唤醒）或定时 Batch API 抽检；
- 区分“项目局部脏数据 → 当前仓 `AGENTS.md` PR”与“领域共性通病 → `role-hub/` PR”。

---

## 二、本地归档仓（`orca-pod`）100% 原创资产择优复用清单

本地 `/Users/shawn/agents-dev-kit/orca-pod`（已冻结在 `v0.5.1`）中，**仅以下由 `shown1985` 从零原创的模块**可作为参考，在 Phase 1 按 `@urwork/core` 清晰接口洁净重构（**严禁引入任何源自上游 `orca-sdlc-kit` 的文件**）：

| 原创模块（`orca-pod`） | 在 `urwork` 中的对应归属 | 复用策略 |
| :--- | :--- | :--- |
| `.orca/preflight.mjs` + `.orca/agent-scanner.mjs` | `@urwork/core/src/model-routing.ts` | 提炼本地 Agent CLI 扫描、模型家族识别、跨家族防自审与主备降级逻辑，剥离 Orca 硬耦合 |
| `.orca/gate-verify.mjs` | `@urwork/core/src/gate-verify.ts` | 提炼 `VERDICT: PASS` 与 `Contract-Commit == HEAD` 确定性校验，去掉面向多租户环境的过度复杂底层防御 |
| `.orca/merge-danger.mjs` | `@urwork/core/src/merge-danger.ts` | 几乎可直接按 TS 重写：纯 Git diff 单向门风控（删表迁移、权限/密钥文件、保护分支拦截） |
| `.orca/watchdog.mjs` + `.orca/health.mjs` | `@urwork/core/src/watchdog.ts` | 提炼活性检测与 2 轮熔断触发器，直接接入 `escalation.ts` 故障胶囊 |
| `.orca/worktree-isolation.mjs` | `@urwork/drivers/src/git-worktree.ts` | 仅保留纯 Git 两级 worktree 隔离 + 只读软链挂载，移除对 `orca worktree` 的硬依赖 |
| `.orca/issue-tracker.mjs` + `.orca/ledger.mjs` | `@urwork/core/src/forge/` + `ledger.ts` | 抽象为标准化 `ForgeAdapter`（Gitea / GitLab / GitHub）与仓库外排他认领锁 |

**明确舍弃（永不迁入）**：
- 所有上游遗留代码（`flow.mjs`、`lib/runner.mjs`、`lib/orca-cli.mjs`、`lib/status*`、`lib/nudge.mjs`、`lib/usage.mjs`、`test/fake-orca.cjs`、旧场景测试）。
