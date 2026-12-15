# SKILL: medical/cohort-cleaning

> 适用角色：`Synthesized Task Agent (Tier-3)` · 执行形态：线性检查点

## 步骤
1. **只读输入核验**：核对 `data/raw/` 文件校验和与变量字典，确认未发生原始数据变更。
2. **编写清洗脚本**：按 `SPEC.md` 冻结的纳排标准编写可复现 R/Python 清洗脚本，输出 `data/derived/` 清洗集与 CONSORT 流程计数表。
3. **0-Token 守恒校验**：运行样本量守恒脚本（`初始 N - 各步剔除数 == 最终 N`）与缺失值统计脚本，退出码非 `0` 物理阻断。
4. **结构化回执**：提交脚本与计数摘要，写出 `.urwork/receipt.json` 后退场。
