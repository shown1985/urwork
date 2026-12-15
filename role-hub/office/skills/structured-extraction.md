# SKILL: office/structured-extraction

> 适用角色：`Synthesized Task Agent (Tier-3)` · 执行形态：线性检查点

## 步骤
1. **加载目标 Schema**：读取 `SPEC.md` 中指定的字段定义、必填项与枚举约束。
2. **逐项提取并溯源**：从源文档提取结构化 JSON/YAML，每条记录必须附带 `sourceFile` 与位置锚点；缺失字段显式填 `null` 并在 `warnings` 说明，严禁臆测补齐。
3. **0-Token Schema 校验**：运行本地 JSON Schema 校验脚本，不通过禁止进入复核。
4. **结构化回执**：提交提取底稿并写出 `.urwork/receipt.json`。
