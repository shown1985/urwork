# urwork V0.2 契约 Schema 与双熔断规则

本文件定义 `@urwork/core` 中已落地并经 `node:test` 验证的确定性契约与阈值（替代分散在多个脚本/Markdown 中的重复规则）。

---

## 1. 统一二维分诊路由（`evaluateIntake`）

阈值唯一事实源：[role-hub/governance/intake.config.json](../role-hub/governance/intake.config.json)，与 `DEFAULT_INTAKE_CONFIG` 严格对齐，彻底消除 `Track 1 < 5` 与 `L2 >= 4` 的数值冲突。

### 1.1 第一维：业务入口四象限（`Q1`–`Q4`）

| 象限 | 判定条件 | 确定性动作 | 分支与基线策略 |
| :--- | :--- | :--- | :--- |
| **`Q4`**（远期点子/常规 Backlog） | 无“本期必上”强指令 | `record_backlog`：仅建标准 Issue 入 Gitea `Unscheduled` 池，**不创建分支** | `none`（零打扰当前冲刺） |
| **`Q3`**（生产线上故障） | 已发布生产 `main` 故障 | `execute`：强走 **`Track 0`**，要求 Red → Green TDD 与最小爆炸半径盲审 | 严格从纯净 **`prod-main`** 切 `hotfix/*` |
| **`Q1`**（本期返工 / FAT 打回） | 属于当前已锁定 Story 的 AC 返工 | `rework_existing_branch`：回流原分支 Worktree（默认走 `Track 1` 核验） | `existing-branch` |
| **`Q2`**（本期交付 / 紧急 CR） | 本期新增或强插需求 | 若 `breaksFrozenContract=true` 先触发 **`preempt_contract_freeze`**（挂起冲突租约 + `Contract-Delta`）；否则进入第二维定轨 | `release-baseline` |

### 1.2 第二维：执行轨道与正交规模标记

| 轨道 / 级别 | 精确触发阈值（自上而下匹配） | 并行上限 | 模型与门禁配置 |
| :--- | :--- | :--- | :--- |
| **`scale: "batch"`**（原 `S` 级） | `recordCount >= 50` 或 `repeatedItems >= 20` | `1`（禁裂变 Agent） | 强走批处理脚本管线：`Planner(T1)` + `Toolsmith(T2)` + 抽样盲审 |
| **`Track 2 / L3`** | `crossDomain` 或 `majorArchitectureChange` 或 `estimatedFiles >= 13` | `6`（两级 Worktree） | `Planner(T1)` 冻结 Phase 0 契约 + `Builder(T3)` + 跨家族 `Reviewer(T2)` |
| **`Track 2 / L2`** | `hasContractChange` 或 `sharedSchemaChange` 或 `crossModule` 或 `estimatedFiles >= 4` | `4`（两级 Worktree） | `Planner(T1)` 冻结 `SPEC` + `Builder(T3)` + 跨家族 `Reviewer(T2)` |
| **`Track 1 / L1`** | `estimatedFiles <= 3` 且无契约/共享表/跨模块变更，且（`isBugfix` 或 `requiresDiffReview` 或 `files >= 2`） | `1` | `Builder(T3)` + 开启 **`Upgrade Fuse`** + 0-Token 门禁 + 跨家族 `Reviewer(T2)` |
| **`Track L0`** | 单文件局部确定性修改、无契约变更、可由 0-Token 脚本完全验收 | `1` | `Builder(T3)` + 0-Token 门禁直通（免 LLM 盲审） |

---

## 2. 双熔断状态机（`UpgradeFuse` vs. `SurgicalFuse`）

由 `evaluateUpgradeFuse` 与 `decideFuseTransition` 实现硬分流，防止越界改动误走外科手术或盲审死循环：

| 失败类型 | 触发条件 | 确定性动作 | 说明 |
| :--- | :--- | :--- | :--- |
| **结构越界 / 升格熔断** (`scope_violation` / `upgrade_fuse`) | `Track 1` 改动 `> 3` 文件、`Track L0` `> 1` 文件、跨模块 `> 1`、或触碰 `contracts/**`、`docs/sprint-0/contracts/**`、`packages/shared-*/**`、`migrations/**`、`.urwork/specs/**`、`AGENTS.md` | **零重试立即 `upgrade_fuse`** | 挂起 Worktree 上报 `Lead` 驳回或升格 `Track 2`，**严禁**唤醒 Tier-2 提交 `unblock:` 绕过契约 |
| **常规门禁/盲审失败 第 1 次** | `consecutiveFailures < 2` | `retry_worker` | 由原 `Builder` 在同一 Worktree 内根据报错自愈修复 |
| **常规门禁/盲审连续失败 第 2 次** | `consecutiveFailures >= 2` 且 `surgicalAttemptsUsed === 0` | `surgical_fuse` | 立即 `abortLease` 销毁低阶进程，打包 ≤160 行 `FaultCapsule`，签发 1 次 Tier-2 跨家族 `unblock:` 手术 + ≤5 行 `.urwork/HANDOFF.md` |
| **手术后再败** | `surgicalAttemptsUsed >= 1` 仍失败/被拒 | `needs_human` | **每工单硬上限仅 1 次手术**；复审时必将 `HANDOFF.md` 纳入只读输入，再败立即升级人类，彻底阻断乒乓死循环 |

---

## 3. 最小故障胶囊（`Minimal Fault Capsule`）

- 硬上限：SPEC 片段 ≤ 30 行、局部 `git diff` ≤ 60 行、最近 2 次报错各取尾部 ≤ 25 行。
- 外科手术硬约束：单一 `unblock:` Commit；`.urwork/HANDOFF.md` 非空行数必须为 `1..5` 行（由 `validateHandoffNote` 校验）。

---

## 4. 跨家族防自审校验（`checkCrossFamily`）

`normalizeModelFamily` 将模型标识规范化为家族（`anthropic` / `openai` / `google` / `deepseek` / `qwen` / `zhipu` 等），强制要求：
1. `Builder` 与 `Adversarial Reviewer` 不同家族；
2. `PMO` 与 `Advisor` 不同家族（反官僚预审防同源盲区）。

---

## 5. 进化账本契约（`ledger/evolution.jsonl`）

仅允许通过 `urwork ledger append`（经 `validateEvolutionEntry` 校验）追加 JSONL 行：

```json
{
  "schemaVersion": "0.1",
  "timestamp": "2026-12-16T10:30:00.000Z",
  "projectId": "order-sys",
  "issueId": "102",
  "eventType": "fat_reject",
  "domain": "software",
  "skillId": "software/scoped-implementation",
  "summary": "空列表优惠券弹窗未做兜底断言",
  "rootCause": "缺少空数组边界测试",
  "proposedTrack": "project_agents"
}
```

---

## 6. `RuntimeDriver` 与 `ForgeAdapter` 契约

定义见 [packages/core/src/types.ts](../packages/core/src/types.ts)：
- **`RuntimeDriver`（5 原语）**：`prepareWorkspace`、`runLease`、`abortLease`、`attachHuman?`、`cleanupWorkspace`。
- **`ForgeAdapter`（Gitea Phase 1 底座）**：`ensureLabels`、`ensureMilestones`、`createIssue`、`postComment`、`createPullRequest`、`submitReview`（映射 `PASS -> APPROVED`、`REJECT -> REQUEST_CHANGES` 并支持行级 Diff 评论与独立 Bot Principal Token）。
