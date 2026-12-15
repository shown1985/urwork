# SKILL: software/two-stage-diff-review

> 适用角色：`Methodology Reviewer (Tier-2, 跨模型家族)` · 执行形态：两阶段增量 Diff 评审

## 输入限制
- 仅读取 `.urwork/specs/issue-<id>.md`、`git diff <BASE_SHA>..<HEAD_SHA>` 与 `.urwork/receipt.json`；拒绝读取无关对话历史。

## 阶段一：规约覆盖度审查
- 逐条核对验收条款（AC）是否完全兑现；
- 核查是否存在越界改动或未声明的契约漂移。不通过则直接打回，不进入阶段二。

## 阶段二：方法学与工程质量审查
- 检查并发竞态、错误吞没、边界空值、单向门风险与测试有效性；
- 在评审结论末尾输出唯一判定：`VERDICT: PASS` 或 `VERDICT: REJECT`（附精确文件行号与最小修改建议）。
