# `@urwork/orca-plugin` (Phase 2 Thin Adapter Shell)

> **设计纪律**：本目录在 Phase 1 保持为空壳占位，待 `@urwork/core`、`role-hub/` 与 `@urwork/mcp` 在真实项目跑顺后再接入，确保架构主权 100% 独立于 Orca。

## Phase 2 规划（仅放 3 件薄壳能力，绝不沉淀核心业务逻辑）

1. **Fail-Closed Hook 守卫**（使用 `orca plugin create --template hook`，`onError: "deny"`）
   - 硬拦截 `main` 分支业务写入（`main` 分支只读锁）；
   - 拦截危险破坏性命令与越权路径写入。
2. **仓库生命周期静默检测**
   - 监听仓库打开事件，检测是否存在 `AGENTS.md` 与 `.urwork/` 立项标记，未立项则提示首句引导。
3. **极简只读状态侧边栏**（`--template worker-panel`）
   - 仅只读展示当前工单的 `L0~L3/S` 定级、动态合成专员状态与 2 轮熔断计数（**不做可视化拖拽流**）。
