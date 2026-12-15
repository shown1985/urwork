# SKILL: software/contract-freeze

> 适用角色：`Lead / Planner (Tier-1)` · 执行形态：线性检查点（前置未过物理阻断下一步）

## 步骤
1. **输入核验**：读取目标仓库 `AGENTS.md` 与需求描述，确认是否触及接口、共享类型或持久化结构。
2. **拆分无冲突路径**：为每个拟派生的并发子工单分配互不相交的 `writeAllowlist`。
3. **编写冻结规约**：生成 `.urwork/specs/issue-<id>.md`，明确非目标、接口契约、量化验收条款与 0-Token 门禁命令。
4. **门禁验证**：校验 `writeAllowlist` 两两无交集且所有门禁命令在本地可执行。
5. **交付**：提交 `chore(contract): freeze spec for issue-<id>` 并记录 40 位 `Contract-Commit` SHA。
