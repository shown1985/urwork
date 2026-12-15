# urwork 架构设计：ADE 无关的多层级 Bot 治理微内核

本文档将 [pmo-as-code.md](./pmo-as-code.md) 中的顶层思想进一步抽象到 **独立于 Orca 的上层架构**，确保 `urwork` 的核心方法论、角色资产与调度协议不绑定任何特定 IDE/ADE，同时能够以最小胶水成本向下兼容 Orca、Direct CLI、tmux 与容器化执行器。

---

## 1. 核心架构公理：解耦“结果态大脑”与“过程态车间”

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ Layer 0: 个人资产层（role-hub/ + 仓内 AGENTS.md）                            │
│   跨领域常驻三核（软件 / 医学统计 / 职能办公）、职业红线 SOUL、原子线性 SKILL   │
└───────────────────────────────────┬────────────────────────────────────────┘
                                    │ 声明式契约 + 渐进式披露
┌───────────────────────────────────▼────────────────────────────────────────┐
│ Layer 1: 结果态治理微内核（@urwork/core + Git / Gitea / GitLab）             │
│   五级分诊 · 蓝图编译器 · 写入白名单守卫 · 0-Token 门禁 · 2 轮熔断与故障胶囊  │
│   100% 领域无关 · 100% ADE 无关 · 0-Token 待机                              │
└──────────────┬───────────────────────────────────────────┬─────────────────┘
               │ 前台指挥台（MCP Server）                   │ 后台租约调度（RuntimeDriver）
┌──────────────▼────────────────────┐      ┌───────────────▼─────────────────┐
│ Foreground Command Desk           │      │ Pluggable Execution Workshops   │
│ 任意你偏好的交互入口挂载 @urwork/mcp │      │  - DirectCliDriver (默认/零依赖) │
│ (Claude Code / Antigravity /      │      │  - OrcaDriver (首发可视化车间)   │
│  Codex / OpenCode / Orca Chat)    │      │  - TmuxDriver (人工可随时接管)   │
└───────────────────────────────────┘      └─────────────────────────────────┘
```

---

## 2. 脱离 Orca 的 “Bot” 四元组模型

传统 ADE 把角色人设、私密记忆、运行进程、消息邮箱与 UI 揉成一个黑盒。在 `urwork` 上层模型中，一个 Bot 被严格拆解为 4 个透明、可版本化的构件：

1. **`Blueprint`（角色蓝图 — 不可变编译源）**
   - 由 `SOUL.md`（领域红线）、原子线性 `SKILL.md` 索引、`role.yaml`（模型 Tier、允许工具、写入白名单模板）组成；
   - 存放于 `role-hub/`，通过 `squad.lock` 在项目级锁版本，项目定制规则写入 `Overlay` 层而不污染上游包。
2. **`Principal`（账本主体 — 审计签章身份）**
   - 每个职能角色拥有独立的 Git Commit Author 与 Gitea/GitLab 账号（如 `urwork-lead`、`urwork-reviewer`、`urwork-task`）；
   - 谁起草契约、谁提交变更、谁执行外科手术式排障，全由 Git 签名与 Forge 账本不可篡改留痕。
3. **`Lease`（执行租约 — 瞬态进程实例）**
   - Bot 不是常驻后台进程；只有内核为其签发一张包含 **Worktree 路径 + 工单切片 + Token/时间预算** 的 `Lease` 时，才实例化为一个 CLI 子进程；
   - 任务结束、门禁通过或触发 2 轮熔断后立即销毁进程回收租约，真正实现 **0-Token 待机**。
4. **`Memory`（分层受控记忆 — 单向只读投影）**
   - 严禁 Bot 自由修改全局记忆文件防止污染；
   - 跨项目长期经验 = `role-hub/`（仅能通过 QA 组提 PR 进化）；
   - 单仓库现场知识 = 根目录 `AGENTS.md` + 仓内 Overlay；
   - 单任务瞬态上下文 = `.urwork/specs/issue-X.md` + `git log` + `.urwork/HANDOFF.md`（≤5 行）。

---

## 3. 四级 Bot 层级与权力边界

层级关系不依赖“聊天室里互相 @”，而由 **硬权力边界 + 状态机流转 + 0-Token 越权校验** 保证：

| 层级 | 角色 | 模型梯队 | 唯一特权 | 硬性禁令 |
| :--- | :--- | :--- | :--- | :--- |
| **Level 0** | 人类 Owner | 人类 | 立项拍板、L3 重大审批、合并 QA 制度 PR、死锁兜底 | 日常只在 `main` 只读面与 Lead 对话 |
| **Level 1** | 常驻三核 `Bot Group` | | | |
| ├ `Lead / Planner` | 首席统筹官 | Tier-1 | 读 `AGENTS.md`、五级分诊、冻结 `SPEC.md`、合成 `.urwork/agents/*.yaml` | **物理禁止修改业务源码/原始数据** |
| ├ `Gatekeeper / Toolsmith` | 门禁与工具官 | Tier-2/3 | 编写 0-Token 校验脚本、`S` 级批处理管线 | 不替代 Task Agent 写业务内容 |
| └ `Methodology Reviewer` | 领域方法学复核官 | Tier-2（跨家族） | 两阶段 Diff 评审、**唯一外科手术接管令牌** | 评审期只读 `SPEC + git diff`；接管期只许提交 `unblock:` Commit |
| **Level 2** | 动态合成 `Task Agent` | Tier-3 | 在独立 `task/` Worktree 写入白名单内线性执行 | **无派单权**、禁止修改白名单外文件及 `.urwork/specs/` |
| **Level 3** | 独立 QA 稽核组 | 离线/Batch | 异步审计归档台账与故障胶囊，提双轨改进 PR | 不介入实时业务关键路径，严禁暗箱改规则 |

---

## 4. 层级间通信与“外科手术式接管（Lease Handoff）”

### 4.1 确定性信封通信（替代易失 PTY 文本猜测）
- **下行派单**：`SPEC.md` + 动态编译的 `.urwork/agents/<role>.yaml` + 评审打回意见 `.urwork/feedback/round-N.md`。
- **上行交付**：`git commit`（对应 Principal 署名）+ 结构化回执 `.urwork/receipt.json` + 本地门禁脚本退出码。
- **0-Token 越权拦截**：每次 Task Agent 租约结束，内核先跑 `git diff --name-only`，一旦发现改动超出白名单或触碰冻结规约/只读原始数据（如 `data/raw/`），无需唤醒任何 LLM 直接判失败。
- **向上求助**：下级通过 MCP 工具 `urwork_escalate` 或落盘 `.urwork/escalate.json` 主动退出，由内核分级路由给 Lead（补规约）、Reviewer（排障）或人类（业务拍板）。

### 4.2 外科手术式接管状态机（Worktree 有状态，进程无状态）
```text
[wt: task/42-1] 原地保留全部代码、未合并提交与报错现场
   │
   ├─ 1. Tier-3 Task Agent 在同一门禁/评审意见上连续失败 2 次 → 触发熔断，abortLease() 立即回收进程
   ├─ 2. @urwork/core 自动打包 Minimal Fault Capsule（对应 SPEC 条款 + 局部 Diff + 最近 2 次精确报错）
   ├─ 3. 向【同一 Worktree 路径】签发 Surgical Lease 给 Tier-2 Methodology Reviewer
   │     硬约束：仅允许修复阻塞点，提交 1 个 `unblock:` commit + ≤5 行 `.urwork/HANDOFF.md` 后销毁租约
   └─ 4. 将【同一 Worktree 路径】重新签发给 Tier-3 Task Agent，读取 HANDOFF 低成本完成收尾与交付
```

---

## 5. 向下投影：Context Compiler 与极薄 Orca Plugin

- **`DirectCliDriver`（默认无头底座）**：将 Blueprint 编译为临时系统提示词与最小 MCP 配置，直接 `spawn` 各 Agent CLI 的非交互模式，拿操作系统原生 PID 与退出码。
- **`OrcaDriver`（首发可视化底座）**：将 Blueprint 单向编译投影到 Orca 目标配置，借助 `orca orchestration` 与 `orca repo` 执行；关闭 Orca 自由记忆污染与空转巡检。
- **`packages/orca-plugin`（Phase 2 极薄外壳）**：
  - 仅承载 3 项 Orca 原生能力：① `--template hook`（`onError: "deny"`）硬锁死 `main` 分支业务只读与危险命令；② 仓库打开时的未立项检测；③ 极简只读状态栏（不做拖拽流）。
  - 所有核心业务状态机仍在 `@urwork/core`，随时可脱离 Orca 独立运行。
