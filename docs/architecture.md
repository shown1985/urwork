# urwork 架构设计：Option C 跨领域多智能体治理微内核

本文档为 `urwork` 的核心架构单源规范（Single Source of Truth）：结合 ADE 无关微内核与全栈 SDLC 权力分立治理思想，保持 **100% 跨领域通用（`software` / `medical` / `office`）**，并以 **软件工程** 作为首期快速试错与演化验证场（软件专项全栈细节见 [docs/specs/software-sdlc.md](./specs/software-sdlc.md)）。

---

## 1. Option C 形态公理：微内核 + 内容包 + 编译投影产物

为避免规则散落进无测试覆盖的脚本或造成 Markdown 双源漂移，仓库严格遵循单一事实源（SSOT）：

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ 内容源（role-hub/ + kits/）                                                  │
│   role-hub/governance/  -> Advisor / Coordinator / Lead / PMO 人格 & intake.config.json │
│   role-hub/<domain>/    -> 领域 SOUL.md 与原子线性 SKILL.md                  │
│   kits/<domain>/        -> 目标业务仓库脚手架（纯模板，禁止写治理状态逻辑）     │
└───────────────────────────────────┬────────────────────────────────────────┘
                                    │ 唯一控制面 API（@urwork/cli -> @urwork/runtime）
┌───────────────────────────────────▼────────────────────────────────────────┐
│ 纯函数治理微内核（@urwork/core — 零外部依赖、零 node:* I/O）                   │
│   二维分诊(Q1-Q4 × T0/L0/T1/T2/Batch) · 双熔断(Upgrade + 1次Surgical) ·     │
│   ScopeGuard · 跨家族防自审 · ContextCompiler + Hash防漂移 · 进化账本校验     │
└──────────────┬───────────────────────────────────────────┬─────────────────┘
               │ 单向编译投影（.gitignore）                  │ Pluggable Workshop & Forge
┌──────────────▼────────────────────┐      ┌───────────────▼─────────────────┐
│ dist/orca/bots/*（只读生成产物）     │      │ @urwork/runtime                 │
│   Advisor / Coordinator / PMO & Lead │      │  - GitWorktree & DirectCliDriver │
│   含 GENERATED 内容哈希防漂移头      │      │  - GiteaForgeAdapter (Phase 1)  │
└───────────────────────────────────┘      │  - OrcaDriver (Phase 1b/2)      │
                                           └─────────────────────────────────┘
```

### 单一控制面与宿主能力充分复用（PMP 高层抽象 + 角色级 MCP 隔离）
- **控制面闭环（18 项工具 + `--role` 物理隔离）**：分诊、门禁校验、跨家族防自审、项目 `main` 路由（`urwork_route`）、受管租约同步/异步调度、接管与清理（`urwork_dispatch` 含 `--async`/`--strict-model`、`urwork_attach`、`urwork_cleanup`）、Gitea 账本流转（`urwork_forge_*`）与进化账本追加（`urwork_ledger_append`）统一经过 `@urwork/cli` / MCP Server（18 项工具）执行，禁止绕过内核调裸 `orca worktree create/rm` 或直接向 `main` `git merge`。
  - `--role advisor`（`CEO`）：严格只读 6 项工具（且禁 `urwork_status(reapOrphans=true)`）；
  - `--role coordinator`（`COO`）：严格只读 6 项工具（与 `advisor` 同域，零生产写权，fail-closed `-32602`）；
  - `--role pmo`（`PMO`）：8 项工具（6 项只读 + `urwork_ledger_append` + `urwork_forge_pr`）；
  - `--role lead`（项目 `main` 主 Agent）：全量 18 项工具。
- **宿主能力双清单放行**：`orca@1.4` 投影器遵循“控制面走 `urwork_*`，原生红利直接用 Orca”原则——充分放行并注入 `urwork_route` → `orca orchestration send --to <orca_session_id:...> --type question --body-file ...`（路线 A 跨项目委托，禁 `handoff` + `NO_REPLY`）、`orca reference add` / `orca worktree set`（看板联动）、`orca browser`（内置浏览器验收）、`--on` / `--keep-open`（跨机联邦与持续观察）、`orca bot create --offer` 及 `orca automations --precheck`（0-Token 定时巡检）。

### 执行宿主与版本化目标投影器（`ProjectorRegistry`）
- **执行宿主（Execution Host / Target）**：指代 Orca、Claude Code、Codex、OpenHands 等具体运行与编排环境，上游 `role-hub/` 与 `@urwork/core` 永不耦合其版本细节。
- **版本化目标投影器注册表**：`ProjectorRegistry` 按 `(target, version, capabilities)` 注入并匹配专用投影器（`orca@1.4` 针对 Orca 1.4.x 仅产出 7 文件：为 `advisor`/`coordinator`/`pmo` 将完整控制面宪章合入受 Orca 保留的 `SOUL.md` 并产出 `MEMORY.urwork-projected.md` 防漂移快照，不再产出易被 Orca 覆盖的 Bot `AGENTS.md`/`CLAUDE.md`/`MEMORY.md`；为 `lead` 产出独立的 `project-lead/LEAD.md`，绝不篡改业务仓 `AGENTS.md`）；当目标宿主未知或版本尚未适配时，自动降级至通用投影器 **`generic@default`**（输出跨宿主极简 `SOUL.md / AGENTS.md / MEMORY.md`），并统一产出 `projection.manifest.json` 供 `--check` 检验漂移。

---

## 2. 路线 A 角色折叠与权力分立（3 全局常驻 Bot + 项目 `main` 主 Agent + 确定性引擎 + 瞬态租约）

摒弃 14 个重叠角色与拟人化 LLM 调度器，收敛为极简形态：**3 个全局常驻 Bot（`CEO` Advisor + `COO` Coordinator + `PMO`）+ 各已注册项目的 `main` 主 Agent（`Lead`）+ 0-Token 确定性引擎 + 瞬态执行租约**。将高频跨项目派单与工单追踪剥离至 `COO`，确保 `CEO` 的私有 L1 记忆（`$URWORK_HOME/memory/advisor/`）保持纯净：

| 层级与槽位 | 运行形态 | 唯一职责与特权 | 硬性禁令 |
| :--- | :--- | :--- | :--- |
| **Owner（人类）** | 人类决策者 | 立项拍板、Gate 0 基线确认、Gate 1 验收 `/approve`、宪政级规则 PR 合并 | 日常不在 `main` 亲自写业务 |
| **全局常驻 Bot A：`CEO` (`Advisor`)** | 战略参谋（跨项目只读，`--role advisor`） | 战略与技术/架构脑暴、概念原型推演（如 OpenDesign MCP）、拍板《立项指令书》交由 `COO`/Owner、**对 `PMO` 进化 PR 做反官僚预审** | **生产零写权**（物理仅 6 项只读 MCP 工具）；**禁承接高频派单/工单追踪**以防污染 L1 记忆；禁 `handoff` + `NO_REPLY` |
| **全局常驻 Bot B：`COO` (`Coordinator`)** | 跨项目任务分派官（跨项目只读，`--role coordinator`） | 承接 Owner 诉求或 `CEO` 拍板的《立项指令书》，吸收高频路由派单（`urwork_route`）、工单/Items 跟踪、独立只读回执核查与 Owner 汇总汇报 | **生产零写权**（物理仅 6 项只读 MCP 工具，写工具 fail-closed `-32602`）；与 `CEO` L1 记忆物理隔离；禁 `handoff` + `NO_REPLY` |
| **项目 `main` 主 Agent：`Lead`** | 单项目 `main` 主会话（默认不建全局 Bot，`--role lead`） | 人类在业务仓只读 `main` 的唯一交付统筹面；接收 `COO`/`CEO`/Owner 任务，调用 `urwork`（全量 18 项工具）执行分诊、契约冻结、异步/同步受管派单与验收回传 | **物理禁止在 `main` 直改业务源码/原始数据**；跨项目遇歧义必停 |
| **确定性调度内核 (`@urwork/core` + `runtime`)** | **0-Token 纯程序** | 取代原 `Dispatcher-Bot`：执行分诊路由、项目路由、波次拆解、门禁脚本、租约回收、`Throwaway` 集成重建与状态存储 | 不依赖 LLM 猜测或手动维护运行态列表 |
| **瞬态租约 1：`Builder / Toolsmith`** | 短命租约（Tier-3/2） | 合一原 Task Agent 与 Gatekeeper：在 `writeAllowlist` 内线性施工，或遇 `scale: batch` 编写批处理脚本 | 无派单权、禁改 `contracts/` / 公共底座 / `.urwork/specs/` |
| **瞬态租约 2：`Adversarial Reviewer`** | 短命租约（Tier-2 跨家族） | 0-Token 门禁与功能测试全绿后唤醒；基于 `SPEC + diff`（及 `HANDOFF.md`）做**证据锚定**盲审；唯一外科手术接管令牌 | 禁写表扬/寒暄、禁基于假设挑风格刺；手术期仅可提 1 个 `unblock:` Commit |
| **全局常驻 Bot C：`PMO` (`Auditor`)** | 离线异步租约（`--role pmo`，8 项受限 MCP） | 移出实时交付路径；仅在 Release 发版后或周熔断 $\ge 3$ 次时唤醒，基于 `evolution.jsonl` 提双轨改进 PR 交 `CEO` 预审 | 物理禁止派单/清理/门禁改写工具，绝不接管 `COO` 日常路由派单，严禁暗箱自改规则 |

---

## 3. 四层记忆与状态分离（终结 `MEMORY.md` 漂移）

严禁将活跃 Worktree、端口映射、配额或 Milestone 等**系统可探测派生态**交给 LLM 自由读写进 `MEMORY.md`：

1. **L1 个人偏好（`$URWORK_HOME/memory/advisor/`）**：用户审美、长期技术/架构偏好与决策原则，属于私有目录（不进公开 MIT 仓），仅 `CEO`（`Advisor`）常驻读写、`Lead` 只读极简摘要；**`CEO` 与 `COO` 物理分权后，高频跨项目派单、工单/Items 跟踪噪音全部由 `COO` 在独立 Bot 空间承接，不再污染 `CEO` 的 L1 记忆**。
2. **L2 全局项目花名册（`$URWORK_HOME/projects.json`）**：所有项目的 `id`、口语别名、路径、领域与摘要。`Lead` 在当前目录精确匹配；跨项目全局调用时仅精确 ID/别名自动定位，**存在任何模糊或部分命中即列出候选列表交用户确认**。
3. **L3 单仓现场与运行时状态（仓内隔离）**：
   - 长期现场：`AGENTS.md` + `role-hub` 技能投影（仅在进入对应项目时按需只读挂载）；
   - 运行态真相：`.urwork/state/leases.json` + `git worktree list` + Forge API（仅 `@urwork/runtime` 可写，唤醒时作为只读快照注入）。
   - 编译生成的 `dist/orca/bots/*/MEMORY.urwork-projected.md` 首行带 `<!-- GENERATED BY urwork compile ... | hash:<hex> -->` 校验头，由 `urwork compile --check` 防篡改漂移，绝不覆盖 Orca 运行期自动回写的 `MEMORY.md`。
4. **L4 跨项目方法论与进化账本**：`role-hub/` + `ledger/evolution.jsonl`（仅允许通过 `urwork ledger append` 经 Schema 校验追加，经 `PMO → Advisor → 人类` PR 进化）。

---

## 4. 无污染分支拓扑与生产基线保护

彻底修正“Sprint 0 未实现 Stub 直接合入 `main` 导致 Track 0 Hotfix 生产投毒”的漏洞：

- **`main` 分支 100% 等同已发布生产基线（Prod Tags）**：任何尚未全量冒烟验收的半成品绝不进 `main`。
- **`epic/release-v*` 准生产集成基线**：`Phase 0 / Gate 0` 产物先合入 `epic/release-v*`；`Track 2` 特性分支均从 `epic/release-v*` 切出并单点独立晋级合入 `epic/release-v*`，整期跑过全量冒烟后一次性合入 `main` 打正式 Release Tag。
- **`Q3 / Track 0 Hotfix`**：永远严格从纯净 `main` 切出，TDD Red → Green 后合入 `main` 发补丁 Tag，随后向 `epic/release-v*` 与空闲 Worktree 同步；**活跃中的租约绝不从外部强行 `git rebase`，改为更新账本 `minRequiredBaseSha` 并在租约边界安全同步**（晋级门禁以 `git merge-base --is-ancestor` 兜底校验）。
- **抛弃式预览分支（`fat` / `preview`）**：重置重建时使用非交互 `git merge --no-edit`，冲突分支立即 `merge --abort` 并标记 `conflict-quarantined` 移出队列，绝不在抛弃式分支上让 LLM 解冲突。

---

## 5. Bot 四元组抽象（`Blueprint + Principal + Lease + Memory`）

保留原 `urwork` 最核心的 ADE 无关四元组：
1. **`Blueprint`**：不可变编译源（`role-hub` `SOUL.md` + 原子 `SKILL.md`）。
2. **`Principal`**：每个职能角色的独立 Git Author 与 Gitea 账号（`urwork-advisor`、`urwork-lead`、`urwork-builder`、`urwork-reviewer`、`urwork-pmo`），保证审计留痕不可抵赖。
3. **`Lease`**：带 Worktree、允许路径白名单与超时预算的瞬态 OS 子进程租约，退出即销毁。
4. **`Memory`**：上述 4 层严格权限隔离的只读投影。
