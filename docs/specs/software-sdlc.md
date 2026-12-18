# 软件工程领域旗舰规约：全栈 Agentic SDLC（`kits/software` Spec）

> **定位**：本文件是 [architecture.md](../architecture.md) 在 `software` 领域的具体实现规范（归属 `kits/software/`），覆盖 Sprint 0 筑基、本地共享数据库沙盒、无污染 `epic/release` + 抛弃式 `fat` 分支流转及远端 K8s FAT 验收。**本文件中的 Docker / Helm / K8s / OpenDesign 概念严禁反向侵入 `@urwork/core` 或 `medical` / `office` 领域包。**

---

## 1. 项目级 Scrum 团队与入口分诊（无 Scrum Master）

软件项目采用 `.urwork/team.json` 定义的一项目一团队 Scrum 编制（不设 Scrum Master，流程监督与入场草案由全局 `PMO` 异步承接）：
- **项目内角色**：`po`（产品负责人，负责需求分级 `type:hotfix` / `type:bug` / `type:story` / `type:epic` / Backlog、Given-When-Then AC、触发 Sprint Planning、决定按需 Sprint 0 与 Sprint Review 验收）、`tech-lead`（项目 `main` 主 Agent，不直改业务源码，负责技术方案/按需 Sprint 0/分支边界/跨家族派单）、`developer` / `qa`（遵循 **1 Story = 1 clean isolated worktree/session**）与 `reviewer`（跨家族同步零信任盲审）。
- **入场初始化**：未建队项目由 `COO` 触发 `PMO` 执行 `urwork project draft` → Owner 确认 → 项目 `main` `Tech Lead` 执行 `urwork project init` 非破坏性落盘 `.urwork/team.json` + `AGENTS.md` 并注册项目。

所有软件工程诉求统一先经项目内 `po` 分级并配合 `urwork intake`（Q1–Q4 × Track 0/L0/1/2 × `batch`）：
- **Q4（远期点子）**：仅建 Gitea `Unscheduled (Product Backlog)` Issue，绝不拉分支打扰当前迭代。
- **Q3（生产故障 → `Track 0`）**：严格从纯净 **`origin/main`（生产 Tag 基线）** 切 `hotfix/*`，强制先写失败回归单测（Red）再修复（Green），由异家族资深架构租约做最小爆炸半径盲审。
- **Q1（FAT/评审返工）**：打回原 Story Worktree 修复重推。
- **Q2（本期交付）**：
  - `Track L0`：单文件局部确定性改动，0-Token 门禁过即结单；
  - `Track 1`：≤ 3 文件、不改 `contracts/`、不改共享表、不跨模块；开启 **`Upgrade Fuse`**，一旦突破红线立即挂起交 `Lead` 升格 `Track 2`；
  - `Track 2`：≥ 4 文件或涉契约/共享底座变更，走下述 Sprint 0 / 波次并发流。

---

## 2. 分支拓扑：生产 `main` 纯净 + `epic/release` + 抛弃式 `fat`

为避免“Sprint 0 半成品 Stub 或单点晋级特性提前合入 `main` 导致 Track 0 Hotfix 带脏代码上生产”：

```text
main (100% 严格等于已发布生产 Prod Tags，永远可安全切 Hotfix)
 ├──► epic/release-v1.x (承载 Sprint 0 与本期已验收通过的独立 Story)
 │     ├──► feat/story-101 (从 epic/release-v1.x 切出) ─┐
 │     ├──► feat/story-102 (从 epic/release-v1.x 切出) ─┼─► 非交互合并进 fat (可随时丢弃重建) ─► K8s FAT
 │     └──► feat/story-103 (从 epic/release-v1.x 切出) ─┘
 └──► (全里程碑在 epic/release-v1.x 冒烟通过后，一次性合入 main 打 v1.x.0 Tag)
```

### 三条刚性规则
1. **单点独立晋级**：`story-101`、`story-103` 在 FAT 通过而 `story-102` 被打回时，仅将 `101` 与 `103` 独立合入 `epic/release-v1.x`（前提：空库独立迁移回放门禁通过）；`102` 标 `Q1 rework` 回原 Worktree 修复。
2. **抛弃式 `fat` 防冲突雪崩**：重建 `fat` 时用非交互 `git merge --no-edit`，冲突分支立即 `git merge --abort` 并打标 `conflict-quarantined` 移出队列，绝不在 `fat` 上用 LLM 手工解冲突；每次硬重置 `fat` 时**必须同步重置 FAT 临时数据库**。
3. **租约边界安全同步**：`Hotfix` 合入 `main` 后只更新账本 `minRequiredBaseSha` 并合入 `epic/release-v1.x`；空闲干净 Worktree 自动 rebase，活跃租约中的 Worktree 等本轮短命租约退出后在边界安全同步（若文件冲突再 `abortLease` 回收）。

---

## 3. Sprint 0（Phase 0 / Gate 0）五大工程资产

Sprint 0 在 `sprint-0` 分支（基于 `epic/release-v1.x`）完成，**严禁混入单一业务特性实现逻辑**：

1. **需求与波次规划（`docs/sprint-0/prd-and-backlog.md` + `file-touch-map.yaml`）**：每条 Story 内嵌 `Given-When-Then` AC，并用 `file-touch-map` 切分无交集并发波次（并映射为各租约的 `writeAllowlist`）。
2. **交互式原型契约（`docs/sprint-0/opendesign.manifest`）**：由 `Advisor` 协同 OpenDesign MCP 导出 Design Tokens、组件树与状态流转。
3. **接口与数据基线契约（`docs/sprint-0/contracts/`）**：OpenAPI 3.1 / Protobuf / 错误码字典 + 自动生成前端强类型 SDK 与后端 Stubs；新增迁移强制使用 **`YYYYMMDDHHmm_<slug>.sql`** 命名，并发波次禁止破坏性删列/改名（遵守 Expand-Contract）。
4. **全栈共享代码底座（`packages/shared-backend`、`packages/shared-ui`、`deploy/helm/`）**：统一鉴权、标准响应信封、12-Factor 环境变量配置、带防抖锁原子组件；`Builder` 租约严禁私改底座。
5. **务实测试方案（`docs/sprint-0/test-plan.md`）**：
   - **必测**：Happy Path + 高频现实边界（空数组/空态、未登录/越权、必填缺失、分页边界、200ms 防抖、幂等重复提交）；
   - **禁测**：禁止构造脱离现实的极端畸形输入（如 50MB 随机二进制、无意义 Unicode 爆破）浪费算力。

**精简 Gate 0 评审流（防官僚拖沓）**：`0-Token Gate-0 结构脚本校验` → `1 次跨家族 Tier-1/2 对抗性契约盲审` → `人类 Owner Gate 0 拍板` → 合入 `epic/release-v1.x` 并初始化 `fat`。

---

## 4. 本地高并发沙盒与串行门禁流

1. **轻量本地数据库沙盒（替代每 Worktree 整套容器集群）**：
   - 宿主机维护 **1 个共享 Postgres + Redis 实例**，每个 Worktree 通过分支确定性端口偏移与毫秒级 `CREATE DATABASE wt_<hash> TEMPLATE seed` 隔离数据状态（单沙盒启动 `<0.5s`，内存降至 `<4GB`）；高优任务抢占资源时执行容器 `stop` 真正释放内存（不用仅冻 CPU 的 `pause`）。
2. **Worktree 内严格串行门禁顺序**：
   `0-Token ScopeGuard + UpgradeFuse` → `Lint / Typecheck / 单测` → `0-Token API + Playwright 务实边界自动化测试` → **全部退出码 0 后才唤醒跨家族 Tier-2 盲审**（读 `SPEC + git diff + HANDOFF.md`，基于证据输出行级 `REQUEST_CHANGES` 或 `APPROVED`）。
3. **双层环境衔接**：
   - 本地沙盒验证业务、UI 与数据库事务；
   - 远端 CI（Gitea Actions / GitLab CI）运行编译、安全扫描、`helm lint`、`kubeconform` 与**空库单分支独立迁移回放**；
   - 合入 `fat` 部署真实 K8s `app-fat` 命名空间供人类 Gate 1 实操 `/approve`。
