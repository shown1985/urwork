# SKILL: software/two-stage-diff-review

> 适用角色：`Adversarial Reviewer (Tier-2, 跨模型家族)` · 执行形态：两阶段证据锚定增量盲审

## 前置串行硬门禁（未全绿严禁唤醒本角色）
1. `0-Token Scope Guard` + `Upgrade Fuse` 通过（无越界、无私改 `contracts/`/`shared-*`、无超 3 文件违例）；
2. `0-Token Lint / Typecheck / 单测 / 自动化功能测试` 全部退出码为 `0`；
3. 主作者与当前评审员通过 `urwork check-family`（严格属于不同模型家族）。

## 隔离输入包（零历史对话污染）
- 仅读取：`.urwork/specs/issue-<id>.md`（或 Story AC）、`git diff <BASE_SHA>..<HEAD_SHA>`、`AGENTS.md` 红线切片、`.urwork/receipt.json`；
- **若存在外科手术接管记录 `.urwork/HANDOFF.md`（≤5 行），必须将其纳入只读输入包**，避免无状态盲审重复打回前任 `unblock:` 修复。

## 审查铁律（反伪阳性 & 零寒暄）
- **严禁输出表扬、寒暄或总结废话**；也**严禁“预设代码必有缺陷”而吹毛求疵**。
- **证据锚定**：每条 `VERDICT: REJECT` 意见必须精确引用：
  1. 违反的 `SPEC/AC` 条款或 `AGENTS.md` 红线；或
  2. 具体文件行号及可复现的并发、事务、越权、N+1、单向门或逻辑缺陷。
- 凡可由 Lint/Formatter 捕获的风格偏好一律禁止作为打回理由。

## 两阶段判定
1. **阶段一（规约与红线覆盖度）**：逐条核对 AC 兑现情况与边界越界（不通过则直接输出问题清单并 `VERDICT: REJECT`）。
2. **阶段二（工程质量与单向门风险）**：审视状态并发、异常吞没、空值边界与不可逆变更。
3. 在结论末尾输出唯一结构化判定：`VERDICT: PASS` 或 `VERDICT: REJECT`（单个子工单最多触发 1 次 `Tier-2 unblock:` 外科手术；术后再拒直接升级人类 `NEEDS_HUMAN`）。
