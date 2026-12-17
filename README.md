# urwork — PMO-as-Code 跨领域多智能体治理框架

`urwork` 是一个**完全独立、ADE 无关**的多智能体工程与知识工作治理框架（Option C：**纯函数微内核 + 内容包 + 编译投影产物**），将 **软件工程**、**临床研究与医学统计**、**日常职能办公（财务、HR 等）** 统一抽象为 **Everything-as-Git-Artifacts（一切交付物皆为受 Git 版本控制的结构化资产）**。

## 核心设计原则

1. **垂直双层状态解耦（System of Record vs. System of Execution）**
   - **上层治理微内核（`@urwork/core` + Git / Gitea）**：纯函数、零 I/O、零外部依赖，负责二维分诊、双熔断、写入白名单、跨家族校验、上下文编译与进化账本。
   - **下层执行车间（`@urwork/runtime`）**：可插拔工作区与进程租约执行层（原生 `git worktree`、`DirectCliDriver`、`OrcaDriver`、`GiteaForgeAdapter`），统一由 `@urwork/cli`（含零依赖 MCP stdio Server）唯一控制面驱动。
2. **极简治理面 + 短命租约（Role Collapse & 0-Token 待机）**
   - **2 个常驻交互面**：`Advisor`（跨项目探索、脑暴与反官僚预审，生产零写权）与 `Lead`（单仓库交付入口，通过 `urwork` 调动确定性流程）；
   - **确定性调度内核**：取代拟人化调度 Bot，用 `urwork` 状态机管理分诊、波次与门禁；
   - **用完即焚的瞬态租约 + 异步 `PMO`**：`Builder / Toolsmith`、`Adversarial Reviewer`（跨家族盲审 + 单次 `unblock:` 手术令牌）与异步 `PMO` 审计组均以短命 Lease 运行，**0-Token 待机**。
3. **二维分诊 + 双熔断隔离**
   - **第一维（业务四象限 Q1–Q4）**：区分本期返工（`Q1`）、本期交付/强插 CR（`Q2`）、生产急救（`Q3` → `Track 0`）、远期点子（`Q4` → 仅建 Backlog 不切分支）。
   - **第二维（工程执行轨）**：`Track 0`（急救）、`Track L0`（单文件 0-Token 直通）、`Track 1`（≤3 文件无契约变更，开启 `Upgrade Fuse`）、`Track 2`（≥4 文件或契约冻结）+ 正交 `scale: batch`（批处理脚本不裂变 Agent）。
   - **双熔断**：越界/破契约零重试直达 `UPGRADE_FUSE`；门禁/盲审连败 2 次触发 `SURGICAL_FUSE`（160 行最小故障胶囊，每工单限 1 次 `unblock:`）。
4. **Phase 1 底座选择：内置自动点火轻量 Gitea（兼容外部 Gitea）**
   - 默认内置配套 ~150MB 内存的 rootless Gitea（[infra/gitea/](file:///Users/shawn/projects/urwork/infra/gitea/README.md)）：`npm run tui`（或 `npm run gitea:up`）自动拉起容器、开放 `http://localhost:13000` Web 访问、创建人类管理员账号（默认用户名 `urwork` / 初始密码 `urwork`），并自动签发 5 个独立角色 Principal API Key（`urwork-advisor` / `urwork-lead` / `urwork-builder` / `urwork-reviewer` / `urwork-pmo`）与仓库协作者权限；亦可切换 `remote` 模式通过外部凭证接入已有 Gitea。

## 仓库结构

```text
urwork/
├── AGENTS.md                       # 本仓库自举宪章（Option C 红线与门禁）
├── docs/
│   ├── architecture.md             # 跨领域融合总架构（2 常驻面 + 瞬态租约 + 单一控制面）
│   ├── schemas.md                  # 二维分诊、双熔断、故障胶囊与账本 Schema
│   ├── roadmap.md                  # Phase 1a → 1b → 2 → 3 演进路线
│   ├── bootstrap-handoff.md        # 历史冷启动记录
│   └── specs/software-sdlc.md      # 软件工程旗舰全栈 SDLC 规约
├── role-hub/                       # 唯一方法论与人格源（governance + 3 大领域包）
│   ├── manifest.json               # 渐进式披露索引
│   ├── governance/                 # Advisor / Lead / PMO SOUL + intake.config.json
│   ├── software/                   # 软件工程技能与红线
│   ├── medical/                    # 临床医学与生物统计技能与红线
│   └── office/                     # 财税 / HR / 日常办公技能与红线
├── kits/software/scaffold/         # 目标业务仓库标准脚手架模板
├── infra/gitea/                    # Phase 1 本地 Gitea 容器与多 Bot 账号引导脚本
├── ledger/evolution.jsonl          # 只追加组织级进化账本
└── packages/
    ├── core/                       # @urwork/core — 零依赖纯函数、零 I/O 微内核
    ├── runtime/                    # @urwork/runtime — git worktree / Direct CLI / Gitea / 本地状态库
    └── cli/                        # @urwork/cli — 唯一控制面 CLI 与 MCP 目录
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

### 第 2 步：首次在 Orca 中激活常驻治理 Bot（重要：Orca 官方权限门禁说明）

> **为什么需要手动点一次创建？**  
> Orca 官方运行时禁止任何外部 CLI 或脚本在后台静默创建常驻 Bot——唯一的接口 `orca bot create --offer` 必须从**已有的本机 Bot 聊天**中发起，且必须由人类在界面上点击 **`Create bot`** 确认后才会签发 `bot.json` 并出现在侧边栏。因此**首次在全新本机 Orca 上部署**时，按以下任一方式激活即可（仅首次需要，后续更新配置与日常派发编码/盲审子 Worktree 均为 100% 全自动）：

- **方式 A（推荐 · 仅手建 1 个，其余弹卡片一键确认）**：
  1. 在 Orca 左侧边栏 **Bots** 点击新建（位置选本机 / This computer），先按你在 TUI 中配置的 `Lead` 名称创建 **第 1 个**本机 Bot；
  2. 在该 Bot 的聊天窗口中执行 `dist/orca/orca-setup-commands.txt` 里生成的另外两条 `orca bot create --offer ...` 命令（或让当前工作区 Agent 通过 `orca orchestration send --to bot:<你的首个Bot名>` 代发），在弹出的预填卡片上点击两次 **`Create bot`**；
  3. 回到终端执行一次注入与绑定命令：
     ```bash
     npm run install:orca -- --apply-models
     ```
- **方式 B（直接在 Orca 侧边栏新建 3 个）**：
  1. 在 Orca 左侧边栏 **Bots** 按你在 TUI 步骤 2 中填写的 3 个名称（对应 `Advisor` / `Lead` / `PMO`）依次新建 3 个本机 Bot（简介任意填写即可）；
  2. 执行一次注入与绑定命令，自动通过 `bot.json` 定位真实目录、写入编译后的 `SOUL.md` / `AGENTS.md` / `CLAUDE.md`、挂载 17 项 `urwork` MCP 工具并同步模型与推理强度：
     ```bash
     npm run install:orca -- --apply-models
     ```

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

# 0-Token 扫描项目并输出 AGENTS.md 草案
npm run scan

# 试跑二维分诊、派单预演与跨家族检验
node packages/cli/src/cli.ts intake --quadrant Q2 --files 3 --bugfix
node packages/cli/src/cli.ts intake --quadrant Q2 --files 4
node packages/cli/src/cli.ts check-family --author-model claude-opus-5-5 --reviewer-model gemini-4-carbon
node packages/cli/src/cli.ts dispatch --branch feat/demo --dry-run

# 单向编译 Orca 治理 Bot 投影（17 项 MCP 工具闭环 + 双清单宿主能力注入，输出至 gitignored dist/orca/）
npm run compile:orca
node packages/cli/src/cli.ts compile --target orca --check

# 检查本机 Orca 运行时就绪度、已安装 Agent CLI 与 Bot 列表
npm run orca:doctor

# 将 urwork MCP stdio Server 绑定至任意 Orca Bot（见 dist/orca/orca-setup-commands.txt）
orca bot tools add "$(which node) $(pwd)/packages/cli/src/mcp-stdio.ts" --name urwork --bot "<bot-name>"
```

详见 [docs/architecture.md](./docs/architecture.md)、[docs/schemas.md](./docs/schemas.md) 与 [docs/roadmap.md](./docs/roadmap.md)。
