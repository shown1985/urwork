# urwork 演进路线图与原创资产复用清单

## 一、分阶段实施路线（Option C：先核心与 Track 1 闭环，再扩展全栈与生态）

### Phase 0：洁净立项与骨架初始化（已完成）
- [x] 建立全新独立仓库 `shown1985/urwork`（MIT，零上游历史与版权残留）
- [x] 确立跨领域定位与初步四元组抽象

### Phase 1a：Option C 架构收敛 + Track 1 闭环 + Gitea 底座（当前完成里程碑）
- [x] 按 Option C 重构包结构：`@urwork/core`（纯函数零 I/O）← `@urwork/runtime` ← `@urwork/cli`，移除相对路径跨包导入与空 `orca-plugin` 占位
- [x] 落地统一二维分诊（`intake.ts`：`Q1–Q4 × Track 0/L0/1/2 × batch`，消除 `3/4` 文件冲突）、双熔断（`upgrade-fuse.ts` + 1 次上限 `escalation.ts`）、跨家族校验（`cross-family.ts`）、上下文编译器与哈希防漂移（`compiler.ts`）、账本校验（`ledger.ts`）
- [x] 落地 `@urwork/runtime`：`fs-loaders`（含 0-Token `scanRepoCharter`）、`state-store`（租约状态、`resolveProjectSelection` 歧义拒绝、账本追加）、`git-worktree`（变更采集与祖先检查）、`DirectCliDriver.runLease`（真实子进程 + Principal Git 环境变量 + 超时强杀树）、`GiteaForgeAdapter`
- [x] 落地 `infra/gitea/`（~150MB 轻量 Gitea + 5 Bot Principal 账号 Token 引导脚本）
- [x] 落地统一 `@urwork/cli`（`status` / `roles` / `scan` / `intake` / `gate` / `check-family` / `ledger append` / `forge init` / `compile --target orca`）与 `role-hub/governance/`
- [ ] 在 1 个真实软件仓库使用 Gitea 跑通 3 个 Track 1 任务（记录人工介入次数、Token 消耗与返工轮数）

### Phase 1b：MCP 指挥台 + Orca 首要底座适配
- [x] 在 `@urwork/cli` 实现零依赖 JSON-RPC 2.0 `mcp-stdio.ts`（支持 NDJSON 与 `Content-Length` 帧，直接暴露 `commands.ts` 全部 `urwork_*` 工具）
- [x] 落地生产级 `OrcaDriver`（实现 `RuntimeDriver` 5 原语：`worktree create/activate/rm` + `orchestration run-create/worker-start/worker-show/worker-read/worker-stop/worker-release` + `inspectOrcaEnvironment`）
- [x] 对齐 Orca 真实 Bot 目录布局（`compile --target orca` 生成 `SOUL.md` / `AGENTS.md` / `CLAUDE.md` / 带哈希防漂移 `MEMORY.md` 与 `orca-setup-commands.txt`，实证 Orca 会回写 `MEMORY.md` 故运行态强制改走 MCP/Forge）
- [ ] 绑定首发 Orca Bot（`urwork-advisor` / `urwork-lead`）并在真实仓跑通 Orca 编排闭环
- [ ] 接入波次调度（`waves.ts`）与 `epic/release-*` + 抛弃式 `fat` 非交互组装/单点晋级器

### Phase 2：旗舰软件全栈 SDLC + 非软件跨领域实证 + 极薄 Orca Hook
- [ ] 完善 `kits/software/`：Sprint 0 五大模板、共享 Postgres 毫秒级模板建库沙盒（替代每 Worktree 独立 DB 容器）、空库单分支迁移回放门禁、CI 模板（详见 [docs/specs/software-sdlc.md](./specs/software-sdlc.md)）
- [ ] 在 1 个真实全栈软件项目跑通完整 `Sprint 0 (Gate 0) -> 波次并发 -> fat 验收打回/单点晋级 (Gate 1) -> Release Tag`
- [ ] 使用同一 `@urwork/core` 在 1 个 `medical` 或 `office` 项目跑通完整闭环，实证微内核 0 软件词汇泄漏
- [ ] 在经过实战验证后引入极薄 `orca-plugin`（fail-closed hook 硬锁 `main` 只读与危险命令，**不做拖拽流**）
- [ ] 按需扩展 `GitLabForgeAdapter` / 外部企业 GitLab 联邦草稿模式

### Phase 3：异步 `PMO` Release 复盘与双轨自进化
- [ ] Release 发版完成或周外科手术熔断 $\ge 3$ 次时异步唤醒 `PMO` 租约，基于 `ledger/evolution.jsonl` 产出双轨 PR（项目 `AGENTS.md` / Lint vs. 全局 `role-hub/`）
- [ ] 强制经异家族 `Advisor` 执行反官僚与 ROI 预审（优先确定性脚本替代冗余 Prompt），呈交人类 Owner 最终合并

---

## 二、本地归档仓（`orca-pod`）100% 原创资产择优复用清单

本地 `/Users/shawn/agents-dev-kit/orca-pod`（已冻结在 `v0.5.1`）中，**仅以下由 `shown1985` 从零原创的模块**可作为参考，按 `@urwork/core` / `@urwork/runtime` 清晰接口洁净重构（**严禁引入任何源自上游 `orca-sdlc-kit` 的文件**）：

| 原创模块（`orca-pod`） | 在 `urwork` 中的对应归属 | 复用策略 |
| :--- | :--- | :--- |
| `.orca/preflight.mjs` + `.orca/agent-scanner.mjs` | `@urwork/core/src/cross-family.ts` & `@urwork/runtime` | 提炼模型家族识别、跨家族防自审与本地 CLI 探测逻辑 |
| `.orca/gate-verify.mjs` | `@urwork/core/src/gate-verify.ts`（Phase 1b） | 提炼 `VERDICT: PASS` 与 `Contract-Commit == HEAD` 确定性校验 |
| `.orca/merge-danger.mjs` | `@urwork/core/src/merge-danger.ts`（Phase 1b） | 纯 Git diff 单向门风控（删表/改名迁移、权限/密钥文件、保护分支拦截） |
| `.orca/watchdog.mjs` + `.orca/health.mjs` | `@urwork/runtime` + `escalation.ts` | 提炼租约活性检测与 2 轮熔断触发器 |
| `.orca/worktree-isolation.mjs` | `@urwork/runtime/src/git-worktree.ts` | 仅保留纯 Git worktree 隔离 + 只读软链挂载（已完成基础版） |
| `.orca/issue-tracker.mjs` + `.orca/ledger.mjs` | `@urwork/runtime/src/forge/` + `state-store.ts` | 已重构为 `GiteaForgeAdapter` 与 `evolution.jsonl` 追加校验器 |
