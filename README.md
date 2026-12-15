# urwork — PMO-as-Code 跨领域多智能体治理框架

`urwork` 是一个**完全独立、ADE 无关**的多智能体工程与知识工作治理框架（个人长期复利资产），将 **软件工程**、**临床研究与医学统计**、**日常职能办公（财务、HR 等）** 统一抽象为 **Everything-as-Git-Artifacts（一切交付物皆为受 Git 版本控制的结构化资产）**。

## 核心设计原则

1. **垂直双层状态解耦（System of Record vs. System of Execution）**
   - **上层结果态治理内核（`@urwork/core` + Git/Gitea/GitLab）**：低频、确定性、强审计留痕、100% 领域无关、ADE 无关。
   - **下层过程态施工车间（`@urwork/drivers`）**：高频、瞬态、用完即焚；支持原生 Direct CLI、tmux 以及 Orca 作为可插拔驱动。
2. **脱离 ADE 的 Bot 四元组与四级层级**
   - 不将 Bot 视作常驻后台的聊天黑盒，而是拆解为：**`Blueprint`（角色蓝图）+ `Principal`（账本签章主体）+ `Lease`（瞬态执行租约）+ `Memory`（分层只读投影）**。
   - **前台交互入口（MCP Server） + 后台租约状态机**：任何你常用的对话工具（Claude Code / Antigravity / Codex / OpenCode / Orca）挂上 `@urwork/mcp` 即可作为 `Lead Bot` 指挥台；后台 `Task Agent`、`Reviewer`、`QA` 均以短命 Lease 运行，实现 **0-Token 待机**。
3. **四层知识与角色解耦（常驻三核 → 动态合成）**
   - 每个专业领域仅维护 **3 个常驻核心治理角色**（`Lead` / `Gatekeeper` / `Methodology Reviewer`）；
   - 进驻具体业务仓读取 `AGENTS.md` 后，按需从 `role-hub/` 勾选原子线性 `SKILL.md` 与写入白名单，动态编译出项目专属 `.urwork/agents/<role>.yaml` 施工专员。
4. **五级分诊（`L0`–`L3` / `S`）+ 0-Token 门禁 + 外科手术式接管**
   - 连续 2 次门禁或评审失败触发熔断 → 回收 Tier-3 租约 → 打包 `Minimal Fault Capsule` → 临时租借同一 Worktree 交由 Tier-2 复核官定点提交 `unblock:` Commit → 交还 Tier-3 收尾。

## 仓库结构

```text
urwork/
├── AGENTS.md                 # 本仓库自举宪章（研发纪律与边界）
├── docs/
│   ├── pmo-as-code.md        # 顶层愿景与设计规约（原始思想底座）
│   ├── architecture.md       # ADE 无关 Bot 层级与核心架构设计
│   ├── schemas.md            # V0.1 契约 Schema 与 Token 预算红线
│   ├── roadmap.md            # 分阶段演进路线与原创模块复用清单
│   └── bootstrap-handoff.md  # 切入 Orca 继续开发的冷启动交接单
├── role-hub/                 # 跨领域个人方法论与常驻三核资产库
│   ├── manifest.json         # 渐进式披露索引（启动仅读索引）
│   ├── software/             # 软件工程三核 + 原子技能
│   ├── medical/              # 临床医学与生物统计三核 + 原子技能
│   └── office/               # 财税 / HR / 日常办公三核 + 原子技能
└── packages/
    ├── core/                 # @urwork/core — 零依赖纯 TS 微内核（分诊、作用域守卫、熔断胶囊）
    ├── drivers/              # @urwork/drivers — 原生 git worktree / Direct CLI / Orca 驱动抽象
    ├── mcp/                  # @urwork/mcp — 前台指挥台 MCP 工具目录与本地 CLI
    └── orca-plugin/          # Phase 2 预留：极薄 Orca Hook 守卫与只读面板外壳
```

## 快速验证（Node >= 22.18，零外部依赖）

```bash
# 运行核心微内核单元测试
npm test

# 查看当前仓库状态与架构模块
npm run status

# 查看 role-hub 渐进式披露索引
npm run roles

# 试跑五级分诊引擎
node packages/mcp/src/cli.ts triage --files 6 --cross-module --contract
```

## 开发路线摘要

- **Phase 1（当前）**：以「独立 `@urwork/core` + `role-hub` + `@urwork/mcp` + 轻量 `DirectCli/Orca` 驱动」为主，先在真实软件与医学/办公项目上打磨规则、Schema 与状态机。
- **Phase 2（规约稳定后）**：在 `packages/orca-plugin/` 包一层极薄的 Orca 原生插件（fail-closed `hook` 实现 `main` 只读锁 + 只读状态栏），同时保持核心 100% 脱离 Orca 独立运行。

详见 [docs/bootstrap-handoff.md](./docs/bootstrap-handoff.md) 与 [docs/roadmap.md](./docs/roadmap.md)。
