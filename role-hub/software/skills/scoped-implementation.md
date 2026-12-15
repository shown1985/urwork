# SKILL: software/scoped-implementation

> 适用角色：`Synthesized Task Agent (Tier-3)` · 执行形态：线性检查点

## 步骤
1. **输入核验**：仅读取分配到的 `.urwork/specs/issue-<id>.md` 切片、本角色 `writeAllowlist` 与相关目标文件。
2. **测试先行**：针对验收条款编写或更新最小单元测试（缺陷修复须先复现失败）。
3. **白名单内实现**：仅在 `writeAllowlist` 内做最小干净修改，绝不顺手重构范围外代码。
4. **0-Token 门禁自检**：依次运行 `scope-guard`、类型检查与单元测试；任一命令退出码非 `0` 禁止提交结单。
5. **结构化回执**：提交清晰 Conventional Commit，写出 `.urwork/receipt.json` 后退出释放租约。
