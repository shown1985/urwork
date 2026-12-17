# AGENTS.md — urwork 仓库自举宪章

本文件是 `urwork` 自身仓库的长期宪章（遵循四层解耦模型第 2 层）。所有参与本仓库开发的 AI Agent 在动手前必须完整阅读并遵守。

---

## 1. 仓库画像（Option C：微内核 + 内容包 + 生成产物投影）

- **项目类型**：软件工程 / 跨领域多智能体治理框架（TypeScript Monorepo）
- **运行环境**：Node.js `>=22.18`（原生 TypeScript 执行与 `node:test`，**严格零外部 npm 依赖**；遵守 `erasableSyntaxOnly`、`verbatimModuleSyntax`、`exactOptionalPropertyTypes`）
- **包结构与职责边界（SSOT）**：
  - `packages/core` (`@urwork/core`)：纯领域逻辑、状态机、二维分诊、双熔断、防自审、编译器与账本 Schema校验。**零 I/O（禁止任何 `node:*` 导入），严禁引入 Orca / IDE / 特定 CLI 依赖。**
  - `packages/runtime` (`@urwork/runtime`)：底层执行车间与 I/O 适配（`GitWorktree`、`DirectCliDriver`、`OrcaDriver`、`fs-loaders`、`state-store`、`forge/gitea`）。
  - `packages/cli` (`@urwork/cli`)：统一控制面 CLI 入口与 MCP 工具目录（`commands.ts` 为唯一命令表，Phase 1b 包裹 stdio MCP Server）。
  - `role-hub/`：唯一角色人格、治理红线与原子线性 `SKILL.md` 内容源（`governance/` + `software/` + `medical/` + `office/`）。
  - `kits/`：目标业务仓脚手架与流水线模板（与 `role-hub/` 单源隔离，不重复定义治理逻辑）。
  - `infra/gitea/`：Phase 1 轻量 Gitea 底座编排与多 Principal 账号初始化脚本。
  - `ledger/evolution.jsonl`：只追加的组织级进化账本（仅允许经 `urwork ledger append` 校验写入）。
  - `dist/`（已进 `.gitignore`）：`urwork compile --target orca` 单向编译生成的 Orca Bot 投影产物，绝不手改或提交进 Git。

---

## 2. 不可违背的工程红线

1. **100% 净室原创（Zero Upstream Leakage）**：
   - 本仓库为全新独立项目，版权 100% 归属 `shown1985`（MIT）。
   - **严禁**从任何第三方衍生仓库复制带有上游版权归属的代码或历史脚本。
   - 若参考本地归档仓 `/Users/shawn/agents-dev-kit/orca-pod` 中的工程经验，**仅允许**迁移其中由 `shown1985` 100% 从零原创的治理模块思路（详见 `docs/roadmap.md`），且需按 `@urwork/core` 接口洁净重构。
2. **`main` 分支业务只读与生产基线纯净**：
   - 严禁在 `main` 分支直接做大范围无保护开发；常规开发必须在独立分支/Worktree（`feat/<slug>`、`fix/<slug>`、`epic/<slug>`）进行，经门禁校验通过后合并。
3. **单向依赖与纯度铁律**：
   - 依赖方向严格为：`cli` → `runtime` → `core`（必须通过包名 `@urwork/core`、`@urwork/runtime` 导入，**严禁相对路径跨包导入**）。
   - `packages/core/src/` **严禁引入任何 `node:*` 模块**或 import `runtime`/`cli`。
4. **先本体、后薄壳（Phase 1 优先）**：
   - Phase 1 先以 `@urwork/core` + `@urwork/runtime` + `@urwork/cli` + Gitea 底座跑通真实闭环；`orca-plugin` 推迟至 Phase 2 再以极薄 fail-closed hook 接入，**绝不过早写 UI 面板或拖拽编排**。
5. **跨家族复核与双熔断纪律**：
   - 具体执行层写审分离：主作者（Builder）与盲审员（Adversarial Reviewer）必须属于不同模型家族（`urwork check-family`）；常驻交互/异步治理角色（`Advisor` / `Lead` / `PMO`）可自由选配模型，不设同族避嫌限制；
   - 越界/破契约零重试立即触发 `UPGRADE_FUSE`；常规门禁/盲审连续失败 2 次触发 `SURGICAL_FUSE`（每工单最多 1 次 `unblock:` 外科手术，再败升级人类）。
6. **中立严谨与反过度设计纪律（所有模型评审与输出强制遵守）**：
   - **中立严谨**：所有模型的 Review 与 Response 输出必须基于事实、代码/数据证据与明确契约，保持客观中立，禁止情绪化修饰、礼貌性附和或无依据的假设性指摘；
   - **反过度设计与拒绝一步到位**：方案设计、编码与评审必须匹配当前阶段与工单边界（YAGNI），禁止追求脱离当前需求的抽象泛化、防御性冗余或苛求所有非核心细节一步到位；非阻塞改进项仅作记录或归入后续迭代，不得阻断当前合格交付。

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
