# AGENTS.md — urwork 仓库自举宪章

本文件是 `urwork` 自身仓库的长期宪章（遵循本项目提出的四层解耦模型第 2 层）。所有参与本仓库开发的 AI Agent 在动手前必须完整阅读并遵守。

---

## 1. 仓库画像

- **项目类型**：软件工程 / 跨领域多智能体治理框架（TypeScript Monorepo）
- **运行环境**：Node.js `>=22.18`（原生 TypeScript 执行与 `node:test`，核心微内核尽量保持零外部依赖）
- **包结构**：
  - `packages/core` (`@urwork/core`)：纯领域逻辑、状态机、分诊、门禁与类型契约。**严禁引入任何 Orca / IDE / 特定 CLI 的依赖。**
  - `packages/drivers` (`@urwork/drivers`)：底层工作区与进程租约驱动（`GitWorktree`、`DirectCliDriver`、`OrcaDriver`）。
  - `packages/mcp` (`@urwork/mcp`)：前台指挥台 MCP Server 与本地 CLI 入口。
  - `packages/orca-plugin`：Phase 2 极薄 Orca 插件外壳，仅调用 `@urwork/core`，严禁沉淀业务逻辑。
  - `role-hub/`：跨项目方法论资产库（软件工程、医学统计、职能办公）。

---

## 2. 不可违背的工程红线

1. **100% 净室原创（Zero Upstream Leakage）**：
   - 本仓库为全新独立项目，版权 100% 归属 `shown1985`（MIT）。
   - **严禁**从任何第三方衍生仓库复制带有上游版权归属的代码或历史脚本。
   - 若需参考本地归档仓 `/Users/shawn/agents-dev-kit/orca-pod` 中的工程经验，**仅允许**迁移其中由 `shown1985` 100% 从零原创的治理模块思路（详见 `docs/roadmap.md`），且需按 `@urwork/core` 接口洁净重构。
2. **`main` 分支业务只读与分支隔离**：
   - 严禁在 `main` 分支直接做大范围无保护开发；常规开发必须在独立分支/Worktree（`feat/<slug>`、`fix/<slug>`、`epic/<slug>`）进行，经门禁校验通过后合并。
3. **单向依赖原则**：
   - 依赖方向严格为：`orca-plugin` / `mcp` → `drivers` → `core`。
   - `packages/core` 绝不允许 import `drivers`、`mcp` 或 `orca-plugin`。
4. **先本体、后薄壳（Phase 1 优先）**：
   - 在 `core` Schema、`role-hub` 合成机制、0-Token 门禁与 MCP 工具跑通真实项目前，**不要过早投入精力写 UI 面板或拖拽式可视化编排**。
5. **跨家族复核与 2 轮熔断**：
   - 重要架构/契约/核心代码改动，编码与审查尽量采用不同模型家族；
   - 同一门禁或评审意见连续失败 2 次立即停止盲试，整理最小故障胶囊后升级处理。

---

## 3. 全局验证入口（0-Token 确定性门禁）

任何提交合入前，必须通过以下本地校验：

```bash
npm test
npm run status
npm run roles
```

新增核心模块必须同步补充 `node:test` 单元测试；修改 `role-hub/` 必须保持 `role-hub/manifest.json` 索引同步更新。

---

## 4. 提交规范

使用 Conventional Commits：`feat:`、`fix:`、`refactor:`、`docs:`、`test:`、`chore:`。
契约冻结或 Schema 变更提交建议使用 `feat(schema): ...` 或 `chore(contract): ...`。
