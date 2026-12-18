# urwork — PMO-as-Code 跨领域多智能体治理框架

`urwork` 是一个**完全独立、ADE 无关**的多智能体工程与知识工作治理框架（Option C：**纯函数微内核 + 内容包 + 编译投影产物**），将 **软件工程**、**临床研究与医学统计**、**日常职能办公（财务、HR 等）** 统一抽象为 **Everything-as-Git-Artifacts（一切交付物皆为受 Git 版本控制的结构化资产）**。

## 双模使用导航：完整版（Full `urwork`）vs 轻量化简版（`urwork-lite` · Orca-Only）

| 维度 | 完整版（Full `urwork`） | 轻量化简版（`urwork-lite` · Orca-Only） |
| :--- | :--- | :--- |
| **适用场景** | 多项目 / 跨领域（软件 + 医学 + 办公）组织级治理 | 日常单项目软件研发（零 Docker Gitea、零全局 Bot、零 MCP 封装） |
| **运行时与架构** | `packages/{core,runtime,cli}` + 3 全局常驻 Bot（`CEO`/`COO`/`PMO`）+ 20 项角色隔离 MCP 工具 + 内置/远端 Gitea（7 角色 Principal + 17 标签） | 独立零依赖包 `packages/lite/`（`@urwork/lite`）+ `lite/`，100% 复用 Orca 1.4 原生 `worker-start` / `send` / `tab create` / `snapshot` 与宿主 Gitea/GitHub |
| **配置文件** | `~/.urwork/config.json` 与 `<repo>/.urwork/team.json` | `<repo>/.urwork-lite.json` 与 `<repo>/.agents/skills/urwork-lite/SKILL.md` |
| **入口命令** | `npm run tui` / `npm run install:orca` / `urwork <cmd>` | `node /path/to/urwork/packages/lite/src/cli.ts <cmd>`（仓内可运行 `npm run lite -- <cmd>`） |
| **Backlog 与 PR 流程** | Gitea 工单/协作者权限 + 二维分诊、双熔断与项目 Scrum 建制 | 以宿主 Forge Issue（`type:epic`/`story`/`bug`）承载 Backlog，内置 `issue` / `pr open\|status\|merge` 与两段式 `cleanup --stage task\|feature`；单任务按需自动跳过 Integrator |
| **互不干扰边界** | 两套代码包、配置与运行时状态完全物理隔离 | 与完整版零耦合、可共存，目标项目按需自由二选一；`urwork-lite init` 绝不修改已有 `AGENTS.md` / `CLAUDE.md` |

**极简 2 步启用 `urwork-lite`**：

1. 在目标业务仓初始化 `.urwork-lite.json` 与项目级 Skill（自动写入当前仓库绝对路径，零污染已有 `AGENTS.md` / `CLAUDE.md`）：
   ```bash
   node /path/to/urwork/packages/lite/src/cli.ts init --repo /path/to/your-project
   ```
2. 在 Orca 中打开目标项目的 `main` Worktree，选定协调者模型后直接对话触发 `urwork-lite` Skill（自动执行跨家族校验、Wave 规划、`issue` / `pr` 生命周期与两段式 Worktree 清理）。

完整设计说明与命令参考见 [docs/urwork-lite.md](./docs/urwork-lite.md)，协调者工作流规约见 [lite/skills/urwork-lite/SKILL.md](./lite/skills/urwork-lite/SKILL.md)。

## 核心设计原则

1. **垂直双层状态解耦（System of Record vs. System of Execution）**
   - **上层治理微内核（`@urwork/core` + Git / Gitea）**：纯函数、零 I/O、零外部依赖，负责二维分诊、双熔断、写入白名单、跨家族校验、上下文编译与进化账本。
   - **下层执行车间（`@urwork/runtime`）**：可插拔工作区与进程租约执行层（原生 `git worktree`、`DirectCliDriver`、`OrcaDriver`、`GiteaForgeAdapter`），统一由 `@urwork/cli`（含零依赖 MCP stdio Server）唯一控制面驱动。
2. **外部治理面 × 一项目一团队 Scrum 分离（3 全局 Bot + `.urwork/team.json`，无 Scrum Master）**
   - **3 个全局常驻 Bot**：`CEO`（`Advisor`，战略/架构脑暴、概念原型与反官僚预审，非 PO，`--role advisor` 物理仅 7 项只读 MCP 工具，保持 `$URWORK_HOME/memory/advisor/` L1 私有记忆纯净）、`COO`（`Coordinator`，跨项目路由、未建队项目触发 `PMO` 起草草案、工单/Items 跟踪与汇总，非 PO，`--role coordinator` 同样物理仅 7 项只读 MCP 工具）与 `PMO`（吸收原 Scrum Master 流程合规监督职能 + 应 `COO` 请求生成 `urwork_project_draft` 入场草案 + 异步 QA/进化 PR，`--role pmo` 仅 9 项受限 MCP 工具）；
   - **一项目一团队（`.urwork/team.json` + 全局默认池）**：软件项目内置 Scrum 角色 `po`（需求分级/Backlog/AC/按需 Sprint 0 决策/Sprint Review）、`tech-lead`（项目 `main` 主 Agent，`--role lead` 全量 20 项 MCP 工具，不含 `uninstall`，负责 `urwork_project_init`、技术规划与跨家族派单）、`developer` / `qa`（**1 Story = 1 clean isolated worktree/session**）与 `reviewer`（跨家族同步盲审），缺失模型/Agent 字段自动回退 `~/.urwork/config.json`；
   - **确定性调度内核 + 短命执行租约**：用 `@urwork/core` 状态机管理分诊、波次、项目团队校验与门禁，支持 `urwork dispatch --async` 非阻塞启动与 `--strict-model` 诚实透传校验。
3. **二维分诊 + 双熔断隔离**
   - **第一维（业务四象限 Q1–Q4）**：区分本期返工（`Q1`）、本期交付/强插 CR（`Q2`）、生产急救（`Q3` → `Track 0`）、远期点子（`Q4` → 仅建 Backlog 不切分支）。
   - **第二维（工程执行轨）**：`Track 0`（急救）、`Track L0`（单文件 0-Token 直通）、`Track 1`（≤3 文件无契约变更，开启 `Upgrade Fuse`）、`Track 2`（≥4 文件或契约冻结）+ 正交 `scale: batch`（批处理脚本不裂变 Agent）。
   - **双熔断**：越界/破契约零重试直达 `UPGRADE_FUSE`；门禁/盲审连败 2 次触发 `SURGICAL_FUSE`（160 行最小故障胶囊，每工单限 1 次 `unblock:`）。
4. **Phase 1 底座选择：内置自动点火轻量 Gitea（兼容外部 Gitea）**
   - 默认内置配套 ~150MB 内存的 rootless Gitea（[infra/gitea/](file:///Users/shawn/projects/urwork/infra/gitea/README.md)）：`npm run tui`（或 `npm run gitea:up`）自动拉起容器、开放 `http://localhost:13000` Web 访问、创建人类管理员账号（默认用户名 `urwork` / 初始密码 `urwork`），并自动签发 7 个独立角色 Principal API Key（`urwork-advisor` / `urwork-coordinator` / `urwork-po` / `urwork-lead` / `urwork-builder` / `urwork-reviewer` / `urwork-pmo`）与按项目 `.urwork/team.json` 推导的协作者权限及 17 项标准/Scrum 标签；亦可切换 `remote` 模式通过外部凭证接入已有 Gitea。

## 仓库结构

```text
urwork/
├── AGENTS.md                       # 本仓库自举宪章（Option C 红线与门禁）
├── docs/
│   ├── architecture.md             # 跨领域融合总架构（3 全局 Bot + 项目 main Lead + 单一控制面）
│   ├── schemas.md                  # 二维分诊、双熔断、故障胶囊与账本 Schema
│   ├── roadmap.md                  # Phase 1a → 1b → 2 → 3 演进路线
│   ├── bootstrap-handoff.md        # 历史冷启动记录
│   ├── urwork-lite.md              # Orca 专属轻量化简版（urwork-lite）设计说明与命令手册
│   └── specs/software-sdlc.md      # 软件工程旗舰全栈 SDLC 规约
├── role-hub/                       # 唯一方法论与人格源（governance + 3 大领域包）
│   ├── manifest.json               # 渐进式披露索引
│   ├── governance/                 # Advisor / Coordinator / Lead / PMO SOUL + intake.config.json
│   ├── software/                   # 软件工程技能与红线
│   ├── medical/                    # 临床医学与生物统计技能与红线
│   └── office/                     # 财税 / HR / 日常办公技能与红线
├── lite/                           # urwork-lite 协调者 Skill（skills/urwork-lite/SKILL.md）与模板（templates/）
├── kits/software/scaffold/         # 目标业务仓库标准脚手架模板
├── infra/gitea/                    # Phase 1 本地 Gitea 容器与多 Bot 账号引导脚本
├── ledger/evolution.jsonl          # 只追加组织级进化账本
└── packages/
    ├── core/                       # @urwork/core — 零依赖纯函数、零 I/O 微内核
    ├── runtime/                    # @urwork/runtime — git worktree / Direct CLI / Gitea / 本地状态库
    ├── cli/                        # @urwork/cli — 唯一控制面 CLI 与 MCP 目录
    └── lite/                       # @urwork/lite — Orca-Only 零依赖轻量化校验与 PR/清理 CLI
```

## 快速开始（首选 TUI 交互式向导配置 & 安装进本机 Orca）

### 第 1 步：本地链接与 TUI 向导初始化

```bash
# 1. 本地链接 workspace 包（离线零网络，Node >= 22.18）
npm install --offline --no-audit --no-fund

# 2. 启动交互式 TUI 向导（实时探测本机 Orca 环境与完整模型清单，支持直接输入关键字实时搜索、防跨服务器 Bot 混入、执行层跨家族拦截与内置 Gitea 自动点火）
npm run tui
# 等价命令: npm run init / npm run config
```

> **Linux (Ubuntu / Debian) 提示**：Debian / Ubuntu 官方 `apt` 源中的 `nodejs`（`+dfsg`）包通常在编译期剔除了 `amaro`（`--without-amaro`），即使版本号达到 `v22.22+`，直接执行 `.ts` 仍会报 `ERR_UNKNOWN_FILE_EXTENSION`。可执行 `node -p 'process.features.typescript'` 自检（正常官方构建应输出 `"strip"`）。若为 `false`，建议改用 **NodeSource**（`curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs`，或 `setup_22.x`）或 `nvm`/`fnm` 安装官方 Node 二进制；本机运行 `npm run install:orca` 时会自动将当前 `process.execPath` 固化到 Orca Bot 的 MCP 启动命令中。此外，在 Linux 非 Orca 终端环境下 `urwork` 会默认探测 `orca-ide` 以避免误拉起 Ubuntu 系统自带的 GNOME 读屏软件（`/usr/bin/orca`）；若 Orca CLI 安装在其他路径，可通过环境变量 `ORCA_CLI_COMMAND` 指定。

### 第 2 步：首次在 Orca 中激活 3 个全局常驻 Bot（`CEO` + `COO` + `PMO`）

> **为什么需要手动点一次创建？**  
> Orca 官方运行时禁止外部脚本静默创建常驻 Bot——`orca bot create --offer` 必须由已有本机 Bot 发起并经人类点击 **`Create bot`** 确认。默认仅需 **3 个全局 Bot（`CEO` Advisor + `COO` Coordinator + `PMO`）**，通过 `CEO`/`COO` 分权物理隔离高频派单噪音与 `CEO` 私有 L1 记忆；各项目 `Lead` 直接由项目 `main` 工作区主 Agent 担任（不创建全局 Lead Bot，也不触碰业务仓 `AGENTS.md`）：

- **方式 A（推荐 · 手建 1 个 `CEO`，弹卡片确认 `COO` 与 `PMO`）**：
  1. 在 Orca 左侧边栏 **Bots** 点击新建（位置选本机 / This computer），按 TUI 配置的名称（默认 `CEO`）创建第 1 个本机 Bot；
  2. 在该 Bot 聊天窗口中执行 `orca bot create --offer` 创建 `COO` 与 `PMO`（或在侧边栏直接新建）；
  3. 回到终端执行一次注入与角色级 MCP 绑定（仅写 `SOUL.md` 与 `MEMORY.urwork-projected.md`，绝不写 Bot `AGENTS.md`/`CLAUDE.md` 或覆盖 `MEMORY.md`）：
     ```bash
     npm run install:orca -- --apply-models
     ```
- **方式 B（直接在 Orca 侧边栏新建 `CEO`、`COO` 与 `PMO` 三个本机 Bot）**：
  1. 在 Orca 左侧边栏 **Bots** 依次新建 `CEO`、`COO` 与 `PMO`（如需传统全局 Lead Bot，可在 `npm run tui` 步骤 2 或 `--enable-lead-bot` 显式开启）；
  2. 执行 `npm run install:orca -- --apply-models`，自动匹配 `bot.json` 目录、写入含完整控制面宪章的 `SOUL.md`、按 `--role advisor` / `--role coordinator` / `--role pmo` 绑定隔离后的 MCP 工具并同步模型与推理强度。

```bash
# 后续任何时候修改了 role-hub 规则或重跑了 npm run tui，只需执行以下命令即可自动热更新（不覆盖已有 MEMORY.md）：
npm run install:orca -- --apply-models
```

## 日常验证命令（零外部依赖）

```bash
# 运行全量单元测试（core + 依赖边界守卫 + runtime + cli）
npm test

# 查看内核状态与 role-hub 索引
npm run status
npm run roles

# 0-Token 扫描项目并输出 AGENTS.md 草案，或生成/初始化项目级 Scrum 团队 (.urwork/team.json + AGENTS.md)
npm run scan
node packages/cli/src/cli.ts project draft --repo <path-to-repo>
node packages/cli/src/cli.ts project init --repo <path-to-repo> --project-id <id>

# 路线 A：按项目 ID/别名/路径确定性路由至目标项目 main 主 Agent 会话
node packages/cli/src/cli.ts route --project <project-id-or-alias>
# 路线 A：已有项目 main 主会话参考编译产出的独立 Lead 宪章 dist/orca/project-lead/LEAD.md（或 --write-project-lead-charter 写入 .urwork/lead-charter.md），
# 并在该会话/工作区绑定全量 lead MCP Profile（20 项控制面工具，不含 uninstall）：
"$(which node)" "$(pwd)/packages/cli/src/mcp-stdio.ts" --role lead

# 试跑二维分诊、异步/严格模型派单预演与跨家族检验
node packages/cli/src/cli.ts intake --quadrant Q2 --files 3 --bugfix
node packages/cli/src/cli.ts intake --quadrant Q2 --files 4
node packages/cli/src/cli.ts check-family --author-model claude-opus-5-5 --reviewer-model gemini-4-carbon
node packages/cli/src/cli.ts dispatch --branch feat/demo --async --dry-run

# 单向编译 Orca 治理投影（20 项 MCP 工具按角色隔离 + 7 文件无覆盖布局，输出至 gitignored dist/orca/）
npm run compile:orca
node packages/cli/src/cli.ts compile --target orca --check

# 检查本机 Orca 运行时就绪度、已安装 Agent CLI 与 Bot 列表
npm run orca:doctor

# 将角色隔离后的 urwork MCP stdio Server 绑定至 Orca Bot（见 dist/orca/orca-setup-commands.txt）
orca bot tools add "$(which node) $(pwd)/packages/cli/src/mcp-stdio.ts --role advisor" --name urwork --bot "CEO"
orca bot tools add "$(which node) $(pwd)/packages/cli/src/mcp-stdio.ts --role coordinator" --name urwork --bot "COO"
orca bot tools add "$(which node) $(pwd)/packages/cli/src/mcp-stdio.ts --role pmo" --name urwork --bot "PMO"
```

### 卸载（Uninstall）

```bash
# 1. 仅预览即将清理的范围（零文件修改、零 Docker/Orca 变更调用）
npm run uninstall -- --dry-run

# 2. 交互式卸载（展示预览摘要，确认后执行；本地 Gitea 默认保留数据卷，删除数据卷需二次输入 DELETE-GITEA-DATA）
npm run uninstall

# 3. 非交互式卸载（保留本地 Gitea 数据卷；如需同时删除本地 Gitea 数据卷需显式附加 --purge-gitea-data）
npm run uninstall -- --yes
npm run uninstall -- --yes --purge-gitea-data
```

> **安全边界**：
> - **外部/远程 Gitea 永不触碰**：仅在 `forge.mode === "local-docker"` 且 `forge.baseUrl` 为本机回环地址时才操作本地 Docker Compose；`remote`/`disabled` 模式即使携带 `--purge-gitea-data` 也会完全跳过。
> - **已注册 Orca Bot 仅解绑不删目录**：仅解绑 `urwork` MCP 工具并移除投影元数据/投射记忆文件，绝不删除已注册 Bot 目录或其 `AGENTS.md`/`CLAUDE.md`/`MEMORY.md`/`bot.json`/`SOUL.md`，并在报告中提示手动于 Orca 侧边栏删除。
> - **绝不通过 MCP 暴露**：`urwork uninstall` 仅限本机终端人工执行，永不注册为 MCP 工具。

详见 [docs/architecture.md](./docs/architecture.md)、[docs/schemas.md](./docs/schemas.md) 与 [docs/roadmap.md](./docs/roadmap.md)。
