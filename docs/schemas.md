# urwork V0.1 契约 Schema 与 Token 预算红线

本文件回应 [pmo-as-code.md](./pmo-as-code.md) 第 7 章的开放议题，为 Phase 1 建立可执行、可测试的最小契约标准。

---

## 1. 五级分诊定量启发式规则（Intake Triage V0.1）

| 等级 | 触发条件（按优先级自上而下匹配） | 并发上限 | 模型配置 |
| :--- | :--- | :--- | :--- |
| **`S`（规模批处理）** | `recordCount >= 50` 或 `repeatedItems >= 20`（如批量清洗 5000 份病历、批量迁移上百接口、批量核对上万报销单） | 1（脚本管线） | Tier-1/2 写脚本 + 统计抽样验收（**严禁按条数裂变 Agent**） |
| **`L3`（大型专项）** | `crossDomain === true` 或 `estimatedFiles > 12` 或 `majorArchitectureChange === true` | 多组两级 Worktree（`epic/` + `task/`） | Tier-1 联合立法 + 多组并发 + 人工门禁可选 |
| **`L2`（标准工作包）** | `hasContractChange === true` 或 `crossModule === true` 或 `estimatedFiles >= 4` | 2~4 并行 `task/` Worktree | Tier-1 冻结 `SPEC` + Tier-3 并行 + Tier-2 两阶段评审 |
| **`L1`（勘误补丁）** | `estimatedFiles` 在 `2~3` 或 `isBugfix === true` 或 `requiresDiffReview === true` | 1 单 Worktree | Tier-3 执行 + Tier-2 单次增量 Diff 复核 |
| **`L0`（即时事务）** | 单文件局部确定性改动、无契约变更、可由 0-Token 脚本完全验收 | 1 轻量 Worktree | 全程 Tier-3 + 0-Token 脚本直通结单 |

> 注：人类或 Lead 可在立项确认时显式覆写等级（`overrideLevel`），覆写原因记入工单账本。

---

## 2. 动态项目 Agent 合成契约（`.urwork/agents/<role>.yaml`）

由 `Lead Bot` 进驻仓库后依据 `AGENTS.md` 从 `role-hub/` 乐高式合成，严禁无约束自由发散：

```yaml
schemaVersion: "0.1"
id: "cox-modeler"
domain: "medical"
displayName: "Cox 回归建模专员"
baseRolePack: "role-hub/medical@0.1.0"
modelTier: "tier-3"
preferredFamily: "deepseek"          # 可选，供跨家族隔离参考
skills:                              # 仅勾选 role-hub 已登记的原子线性技能
  - "medical/cohort-cleaning"
  - "medical/statistical-modeling"
writeAllowlist:                      # 0-Token Scope Guard 硬校验白名单（glob / 前缀）
  - "analysis/models/**"
  - "outputs/tables/**"
readonlyPaths:                       # 绝对只读路径（软链共享且修改即阻断）
  - "data/raw/**"
  - ".urwork/specs/**"
  - "AGENTS.md"
gates:                               # 结单前必须全部退出码为 0 的 0-Token 校验命令
  - "Rscript scripts/verify_sample_conservation.R"
  - "node scripts/verify_table_schema.mjs"
budget:
  maxAttemptsPerGate: 2              # 连续 2 次失败触发外科手术熔断
  maxWallClockSec: 900
```

**Token 上限约束**：
- 启动时只向 Task Agent 注入 `AGENTS.md` 相关切片（建议 ≤ 600 tokens）+ 当前阶段对应的单个 `SKILL.md`（建议 ≤ 800 tokens）+ 当前子工单 `SPEC` 切片（建议 ≤ 800 tokens）。

---

## 3. 单工单交付契约（`.urwork/specs/issue-<id>.md`）

必备结构（冻结后写入 Git Commit，Task Agent 只读不可改）：

```markdown
---
issueId: "42"
triageLevel: "L2"
domain: "software"
contractCommit: "<40-char-git-sha>"
assignedAgents:
  - id: "backend-worker"
    writeAllowlist: ["packages/core/src/**", "packages/core/test/**"]
---

## 1. 目标与非目标
- 目标：...
- 非目标（严禁越界）：...

## 2. 冻结接口 / 数据契约
...

## 3. 量化验收条款（逐条对应门禁与 Diff 评审）
- [ ] AC-1: ...
- [ ] AC-2: ...

## 4. 0-Token 本地门禁命令
- `npm test`
```

---

## 4. 结构化交付回执（`.urwork/receipt.json`）

每次 `Lease` 结束落盘，供上层状态机与 `Methodology Reviewer` 消费：

```json
{
  "schemaVersion": "0.1",
  "issueId": "42",
  "taskId": "42-1",
  "agentId": "backend-worker",
  "modelTier": "tier-3",
  "modelFamily": "deepseek",
  "baseSha": "abc1234",
  "headSha": "def5678",
  "status": "ready_for_review",
  "changedFiles": ["packages/core/src/triage.ts"],
  "gateResults": [
    { "name": "scope-guard", "passed": true, "exitCode": 0 },
    { "name": "npm test", "passed": true, "exitCode": 0 }
  ],
  "summary": "实现五级分诊核心函数并补充边界单测。"
}
```

---

## 5. 最小故障胶囊（`Minimal Fault Capsule`）

触发 2 次连续失败熔断后由 `@urwork/core` 自动组装，**严格控制长度（硬上限 ≤ 160 行 / ~1,500 tokens）**，剥离全部无关历史聊天，仅给 Tier-2 专家喂入 4 块极窄现场：

1. **元信息**：`taskId`、`worktreePath`、`failedGate`、`attemptCount: 2`
2. **相关 SPEC 条款切片**（≤ 30 行）
3. **当前局部 `git diff --stat` 与聚焦 Diff 片段**（≤ 60 行）
4. **最近两次精确报错尾部日志**（每次 ≤ 25 行）

Tier-2 专家完成后必须满足两条硬验证：
- 仅提交前缀为 `unblock:` 的单一 Commit；
- 写入 `.urwork/HANDOFF.md` 且**不超过 5 行**，说明阻塞根因与后续注意事项后立即退出释放租约。

---

## 6. `RuntimeDriver` 跨 ADE 最小接口（5 原语）

定义见 [packages/core/src/types.ts](../packages/core/src/types.ts)：
1. `prepareWorkspace` — 准备两级 Git Worktree 沙箱并挂载只读大文件软链；
2. `runLease` — 投影编译后的角色包并启动一次有预算上限的短命租约；
3. `abortLease` — 熔断/超时后强制回收整棵子进程树；
4. `attachHuman`（可选）— 极端死锁时唤起交互界面由人类现场接管；
5. `cleanupWorkspace` — 合并归档后清理临时 Worktree。
