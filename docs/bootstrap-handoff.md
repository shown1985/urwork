# Bootstrap Handoff — 在 Orca 中继续推进 `urwork` 的冷启动指南

> 本文档用于在 Orca 打开 `/Users/shawn/projects/urwork` 后，让新会话里的 Agent 在 30 秒内对齐全部上下文、设计决策与下一步最高优先级任务。

## 1. 已确立的核心共识（无需重复讨论）

1. **彻底独立的新项目**：`urwork` 与历史仓库 `orca-pod`（及其上游 `orca-sdlc-kit`）彻底断开，使用全新 Git 历史与 100% 归属 `shown1985` 的 MIT 许可证。
2. **定位**：个人长期沉淀的跨领域（**软件工程 / 临床医学与统计 / 财税 HR 职能办公**）多智能体治理资产；不做动态流和拖拽式可视化流水线。
3. **架构主权在 Orca 之上**：
   - 核心 `@urwork/core` 与 `role-hub/` 100% 脱离 Orca；
   - Bot 抽象为 `Blueprint + Principal + Lease + Memory`，采用**前台交互 MCP 指挥台 + 后台短命租约状态机**；
   - 先做 Phase 1（独立 Core + Role Hub + MCP + 轻量 Driver），在真实项目跑顺后再在 Phase 2 套一层极薄的 Orca Plugin（fail-closed `hook` + 极简只读面板）。

## 2. 当前仓库已就绪的初始资产

- `AGENTS.md`：本仓自举宪章与红线；
- `docs/pmo-as-code.md`：原始顶层规约；
- `docs/architecture.md`：ADE 无关 Bot 层级与核心架构；
- `docs/schemas.md`：V0.1 契约 Schema、分诊定量阈值与最小故障胶囊上限；
- `docs/roadmap.md`：Phase 1–3 路线及 `orca-pod` 原创模块复用边界；
- `role-hub/`：三大领域的常驻三核蓝图、职业红线 `SOUL.md`、首批原子线性 `SKILL.md` 及 `manifest.json` 渐进式披露索引；
- `packages/core/`：零依赖纯 TypeScript 微内核雏形（`types.ts`、`triage.ts`、`scope-guard.ts`、`escalation.ts`）+ 通过的 `node:test` 单测；
- `packages/drivers/`：`GitWorktree`、`DirectCliDriver`、`OrcaDriver` 接口骨架；
- `packages/mcp/`：可运行的本地 CLI（`status` / `roles` / `triage`）与 MCP 工具目录骨架。

## 3. 切到 Orca 后的建议首轮工作流（Phase 1 起步）

建议按以下顺序切出首个特性分支（如 `feat/phase1-core-and-mcp`）推进：

1. **优先项 A（最高杠杆）**：实现 `@urwork/core` 的 **`ContextCompiler` + `.urwork/agents/<role>.yaml` 合成校验器** + **仓库 0-Token 扫描器**（读取任意项目目录 → 匹配 `role-hub` 领域 → 生成 `AGENTS.md` 草案与拟合成工种）。
2. **优先项 B**：把 `packages/mcp/src/server.ts` 接入真实 **MCP stdio Server**，在 Orca/Claude Code/Antigravity 里挂载测试“前台对话即 Lead Bot”。
3. **优先项 C**：落地 `packages/drivers/src/git-worktree.ts`（原生 `git worktree` 两级沙箱 + 只读软链挂载）与 `DirectCliDriver` / `OrcaDriver`，并用一个小规模真实任务做端到端闭环验证（含 0-Token Scope Guard 与 2 轮熔断胶囊）。
4. **优先项 D**：按 `docs/roadmap.md` 择优迁入 `orca-pod` 的纯原创能力（模型家族防自审、单向门合并风控、`VERDICT + Contract-Commit` 门禁）。

## 4. 快捷核验命令

```bash
npm test
npm run status
npm run roles
```
