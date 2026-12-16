# SKILL: software/contract-freeze

> 适用角色：`Lead / Planner (Tier-1)` · 执行形态：敏捷单轮快检（仅 `Track 2 / L2-L3` 启用，`L0 / Track 1` 直接跳过）

## 步骤
1. **输入核验**：读取目标仓库 `AGENTS.md` 与需求描述，确认是否触及接口、共享类型或持久化结构。
2. **拆分无冲突路径**：为每个拟派生的并发波次子工单分配互不相交的 `writeAllowlist`（可输出至波次 JSON 计划）。
3. **编写冻结规约**：生成 `.urwork/specs/issue-<id>.md`，明确非目标、接口契约、显式 `AC-1:` 验收条款与可执行本地 0-Token 门禁命令。
4. **单轮 0-Token 快检**：运行 `urwork gate --stage gate0 --track track-2 --spec-file .urwork/specs/issue-<id>.md --gate-cmd "<cmd>" [--plan-file <plan.json>]`，确认波次无交集、门禁命令在仓库内有效且无重复/悬空 AC 引用（不搞多轮纸面乒乓，过检即进编码）。
5. **交付**：提交 `chore(contract): freeze spec for issue-<id>` 并记录 40 位 `Contract-Commit` SHA。
