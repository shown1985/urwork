# PMO-as-Code：跨领域通用多智能体治理架构与 Orca 插件落地规范

> **文档定位**：本文档为自包含的系统架构与工程设计规约（Architecture & Design Specification），旨在与其他 AI 架构师/编码智能体同步核心设计理念、状态解耦边界、Token 经济学模型及首发底座（`stablyai/orca`）对接方案。

---

## 1. 核心愿景与顶层抽象（Everything-as-Git-Artifacts）

本方案旨在构建一套跨领域通用的多 Bot / 多 Agent 团队协作与治理框架，统一覆盖**代码与软件工程**、**临床研究与医学统计**、**日常职能办公（财务、HR 等）**。

其底层核心公理是将一切业务交付物统一抽象为**“受 Git 版本控制的结构化资产”**（代码、R/Python 统计脚本、Markdown 报告、JSON/YAML 提取底稿、审计台账）：
* **Git 分支与两级 Worktree**：天然的并发物理隔离沙箱。
* **Git Diff (`BASE_SHA..HEAD_SHA`)**：最精确的增量审查上下文切片（拒绝全库重复读取）。
* **GitLab / Gitea 的 Issue 与 PR/MR**：分布式、不可篡改的结果契约账本与看板。
* **本地确定性校验脚本（Gates）**：零 Token 消耗的硬性质量准入门禁。

---

## 2. 垂直双层状态解耦：结果态 vs. 过程态

本架构站在 **PMP（PMBOK）矩阵式项目管理** 的抽象高度，不重复造底层终端执行轮子，而是将系统垂直切分为**上层治理账本（结果态）**与**下层作业车间（过程态）**：

| 维度 | 顶层治理与结果契约层 (`pmo-core` + GitLab/Gitea) | 底层施工与过程执行层 (Orca 及未来现代化 ADE) |
| :--- | :--- | :--- |
| **系统角色** | **PMO 项目办 + 正式档案签章库 (System of Record)** | **隔离式数字化施工车间 (System of Execution)** |
| **状态本质** | **结果态 / 契约态**：低频、确定性、强审计留痕、不可绕过 | **过程态 / 瞬态**：高频、允许试错、内部通信消化、结项即焚 |
| **承载内容** | 复杂度定级 (`L0~L3/S`)、冻结版 `SPEC.md`、WBS 子工单依赖图、排他认领锁 (`Claim`)、门禁通过回执、正式变更评审 (`PR/MR`)、QA 制度改进提案 | 伪终端 (`PTY`) 会话流、子 Worker 邮箱问答、脚本报错后的即时微调、未提交草稿、临时 Worktree 沙箱 |
| **失败处理** | **管理级熔断与升级**：记录连续闯关失败次数，签发“Tier-2 专家定点排障工单”或挂起交人类裁决 | **车间级自愈**：CLI 进程重启、本地沙箱内第 1 次快速自检重试 |
| **工具耦合度** | 核心微内核 `100%` 领域无关、ADE 无关；内置容器化轻量 Gitea 开箱即用，通过 `ForgeAdapter` 对接外部企业 GitLab/Gitea | 通过标准化 `ADEDriver` 接口可插拔驱动；当前以 **Orca (`stablyai/orca`) 原生插件** 作为首发落地载体 |

### 内外双模账本协同（直连模式 vs. 联邦草稿模式）
1. **内置轻量 Gitea（默认自带）**：内存占用仅 ~200MB、秒级启动，自动注册各职能 Bot 独立账号与头像，为医学、财务、HR 等非研发人员提供清爽的可视化审批看板。
2. **内外双层联邦模式（对接企业外部 GitLab 时）**：外部企业 GitLab 仅作为面向人类的“总收发室”（接收总需求 Issue、最终只接收**唯一一份干净的汇总 Merge Request**）；高频拆解的子工单、失败重试、专家排障记录全部在内置 Gitea“作战草稿室”内闭环消化，避免刷爆人类团队通知，同时保留完整可穿透审计链。

---

## 3. 四层知识与角色解耦：常驻 `Bot Group` 动态合成项目 `Task Agent`

为避免把特定项目的临时背景（如某次临床试验方案 Protocol、某公司特定会计科目表、某微服务网关架构）写死在全局团队中，系统严格剥离**跨项目通用方法论**与**单仓库现场宪章**，建立四层正交结构：

```text
[第 1 层：跨项目全局资产]  常驻精干 Bot Group + Role Hub（通用方法论、职业红线 SOUL.md、原子线性 SKILL 库）
          │
          ▼ 进驻具体仓库，读取现场宪章
[第 2 层：单仓库长期宪章]  项目根目录 AGENTS.md（本项目业务类型、运行环境、只读数据源、目录规范、全局校验入口）
          │
          ▼ 按需“乐高式”动态拼装（禁止自由瞎编步骤）
[第 3 层：项目态施工编队]  仓内缓存 .pmo/agents/<role>.yaml（针对本项目特征合成的专属执行工种）
          │
          ▼ 认领具体工单，切分隔离沙箱
[第 4 层：单工单交付契约]  .pmo/specs/issue-X.md（单次输入切片、允许写入文件路径白名单、量化验收条款）
```

### 3.1 常驻 `Bot Group` 极简三核编制
无需预置数十个死板的常驻角色，任何专业领域的常驻 `Bot Group` 仅保留 **3 个核心治理角色**：
1. **首席统筹官 (`Lead / Planner Bot`, Tier-1 高阶模型)**：勘测目标仓 `AGENTS.md`，对需求做五级分诊，编写无文件冲突的 `SPEC.md`，并从技能库勾选模块**动态合成该项目所需的执行 Agent**。
2. **门禁与工具官 (`Gatekeeper / Toolsmith Bot`, Tier-2/3 模型)**：结合 `AGENTS.md` 配置本地 **0-Token 确定性校验脚本**；遇到 `S 级` 规模化任务时直接负责编写批处理管线脚本。
3. **领域方法学复核官 (`Methodology Reviewer Bot`, Tier-2 中阶模型)**：掌握跨项目通用专业红线（防并发死锁、防统计 P 值操纵/共线性遗漏、防财税合规越界），负责两阶段 Diff 评审及熔断后的**定点排障**。

### 3.2 动态项目 Agent 合成公式与跨行业映射
$$\text{动态项目 Agent (`.pmo/agents/*.yaml`)} = \text{AGENTS.md 背景切片} + \text{勾选的原子线性 SKILL 包} + \text{写入路径白名单} + \text{Tier-3 轻量模型}$$

* **代码工程示例**：常驻研发组进驻“支付网关仓”合成 `幂等锁开发员`；进驻“离线数仓”则合成 `ETL 清洗专员` + `SQL 血缘核验员`。
* **医学科学示例**：同一支常驻医学组进驻“新药注册临床试验仓（含 Protocol）”合成 `访视超窗核查员` + `SAE 一致性核对员`；次日进驻“门诊慢病纯回顾统计仓（无 Protocol）”则自动切换合成 `缺失值插补员` + `Cox 回归建模员` + `三线表绘图员`。
* **日常办公示例**：常驻财税/HR 组进驻“季度结账仓”合成 `三单匹配核销员`；进驻“秋招项目仓”则合成 `简历结构化提取员` + `面试排期撮合员`。

### 3.3 防发散与线性执行铁律
* **渐进式披露（Progressive Disclosure）**：启动时仅注入技能目录索引（~50 Tokens），进入具体阶段才挂载对应 `SKILL.md`。
* **线性状态锁**：每个 `SKILL.md` 强制规定阶段检查点（输入核验 $\rightarrow$ 转换执行 $\rightarrow$ 调用本地校验脚本 $\rightarrow$ 按 JSON Schema 输出产物），前置脚本退出码非 `0` 时物理阻断下一步。
* **包管理与保护机制**：通过 `pmo-core`（微内核）+ `role-hub`（语义化版本特性包）分发角色；在途项目以 `squad.lock` 锁定角色包版本防止中途变标准；机构涉密规则与本地错题本存于 `Overlay` 增量层，更新上游包绝不冲毁本地经验。

---

## 4. 五级分诊路由与极致 Token 经济学（含“外科手术式介入”）

### 4.1 入口五级策略分诊（Intake Triage）
所有需求进入系统先由极轻量规则/小模型按“复杂度 × 规模”定级，杜绝杀鸡用牛刀：

| 等级 | 场景定义与跨领域示例 | 调度阵型与并发配额上限 | 模型梯队配置 |
| :--- | :--- | :--- | :--- |
| **`L0` 即时事务** | 改单行配置 / 提取单篇文献元数据 / 开具标准在职证明 | 免 `SPEC` 直通车 $\rightarrow$ 单轻量 Worktree $\rightarrow$ 过本地脚本即结单 | 全程 `Tier-3` + 0-Token 脚本 |
| **`L1` 勘误补丁** | 已知 Bug 修复 / 统计表局部指标勘误 / 单人考勤补漏重算 | 微型核查清单 $\rightarrow$ 单一 Worktree 修改 $\rightarrow$ 单次增量 Diff 复核 | `Tier-3` 执行 + `Tier-2` 复核 |
| **`L2` 标准工作包** | 跨模块特性开发 / 单队列多因素统计报告 / 月度部门费用结账 | 冻结 `SPEC.md` $\rightarrow$ 动态合成 `2~4` 个项目专员并行 Worktree $\rightarrow$ 两阶段评审 | `Tier-1` 拆包 + `Tier-3` 并行 + `Tier-2` 评审 |
| **`L3` 大型专项** | 核心架构重构 / 多中心研究总结报告 / 年度调薪与预算联动测算 | 跨职能多 Bot Group 会诊 $\rightarrow$ 两级 Worktree (`epic/` + `task/`) + 交叉盲审 | `Tier-1` 联合立法 + 多组并发 + 人工门禁可选 |
| **`S` 规模批处理** | 上千接口迁移 / 5000 份病历清洗 / 上万张历史报销单清查 | **严禁按条数裂变 Agent 硬啃**：强制由工具官编写批处理脚本 + 异常样本兜底 | `Tier-1/2` 写管线脚本 + 统计抽样验收 |

### 4.2 三级模型预算金字塔与双重防线
* **算力分配目标**：`Tier-1 高阶决策模型`（占 `<8%` Token，仅立项写规约与拆包）；`Tier-2 中阶审查/救援模型`（占 `~15%` Token，仅读增量 Diff 评审与定点排障）；`Tier-3 低成本执行模型`（承接 `>75%` 工作量，窄上下文切片线性执行）。
* **第零道防线（0-Token 脚本挡刀）**：编译单测、JSON Schema 核验、会计借贷试算平衡公式、医学样本量守恒/DOI 真实性核查全部由本地脚本先行拦截，未通过前绝不唤醒 Reviewer 模型。
* **两阶段增量评审（Two-Stage Diff Review）**：脚本全绿后唤醒 `Tier-2` 复核官，**仅投喂 `SPEC.md` + `git diff`**（剥离执行过程废话）——第一阶段只查规约条款覆盖度，通过后第二阶段再查逻辑与专业质量。

### 4.3 “专家定点排障 / 外科手术式介入”（Surgical Escalation）协议
1. **连续 2 次失败熔断**：当某个 `Tier-3` 项目 Agent 在同一本地门禁或同一条评审意见上**连续失败 2 次**，调度器立即冻结并释放该低阶会话，阻断死循环烧钱。
2. **最小故障胶囊（Minimal Fault Capsule）**：自动提取极窄现场——仅包含：① 该子任务对应的几行 `SPEC` 条款；② 卡住的文件局部片段与 `git diff`；③ 最近两次精确报错日志。
3. **局部疏通与交还（Spot Unblocking）**：临时租借**同一个 Worktree** 现场，拉起 `Tier-2` 专家模型，硬性约束其**“只允许修复阻塞点并提交 `unblock:` Commit，留下不超过 5 行的 `.pmo/HANDOFF.md` 说明后立即销毁会话退出，严禁顺手重构周边或代写后续常规步骤”**。
4. **低成本收尾**：控制权重新交还给 `Tier-3` 项目 Agent，基于打通后的节点完成格式化、填表与交付清单整理。

---

## 5. 独立 QA 巡查团队与双轨自进化闭环

独立于所有业务组之外设立异步、非阻塞的 **独立内控稽核组（Independent QA Team）**，绝不介入实时业务关键路径：
* **低成本唤醒**：仅当某项 Skill 一周内触发 $\ge 3$ 次“外科手术排障”时定向唤醒，或每日凌晨利用大模型厂商半价 **Batch API** 按比例抽检已归档台账。
* **双轨资产分流沉淀（以 PR 驱动，严禁模型暗箱自改生产规则）**：
  1. **项目局部脏数据/环境特性**（如某医院导出日期格式混杂） $\longrightarrow$ 自动向**当前业务仓库**提 PR，补充至仓内 `AGENTS.md` 或本地门禁脚本，绝不污染全局知识库。
  2. **跨项目领域共性通病**（如多个统计项目均遗漏多重共线性 VIF 检验） $\longrightarrow$ 自动脱敏后向**全局 `role-hub` 仓库**提 PR，固化进标准 `SKILL.md` 步骤或通用门禁模板，经审批合并后赋能后续所有项目。

---

## 6. 与 `stablyai/orca` 结合的首发落地架构（原生插件方案）

### 6.1 形态定位：`pmo-orca-plugin` 原生内嵌
利用 Orca（v1.4.245+）的 `orca-plugin.json` 插件机制，将纯 TypeScript 编写的 `@pmo/core` 状态机包装为 Orca 原生插件：
* **`trusted-worker` 后台进程**：常驻进程外 Node 运行时，负责 Gitea/GitLab Webhook 同步、0-Token 门禁脚本执行、失败计数熔断与 `orca` CLI 编排调用。
* **`sandboxed-ui` 右侧治理面板**：在 Orca 界面直接展示工单看板、复杂度定级、动态合成专员状态与一键初始化按钮。
* **`MCP Server` + `shared-skills`**：向 Claude Code、Codex 等受管 CLI 统一分发线性 SOP 与结构化回执工具。

### 6.2 初始化与“第一句对话触发”混合拦截机制
针对 Orca 源码中 `agent.launch.before` 钩子仅拦截终端启动而不覆盖原生聊天视图（`--surface chat`）的现状，采用**三段式混合触发**：
1. **插件安装时（一次性全局配底座）**：配置 `pmo-tier1 / tier2 / tier3` 三档模型 CLI 包装器、挂载常驻 `Bot Group` 缓存、连接外部 GitLab 或一键拉起本地容器化 Gitea。
2. **创建/打开仓库时（0-Token 静默预检）**：监听 `workspace.created / changed` 检查是否存在 `.pmo/initialized.lock` 与 `AGENTS.md`，未初始化则在侧边栏亮起引导并注入轻量引导桩。
3. **人类在协调者发出“第一句话”时（首句双态自适应拦截）**：
   * **未立项新仓库**：底层 CLI 的 `UserPromptSubmit` 钩子与引导桩 Skill 阻止模型直接改业务文件，先运行本地 0-Token 目录扫描脚本，在首轮回复中同步给出 **`AGENTS.md` 草案 + 匹配的 Bot Group + 首句需求定级与拟合成工种清单**；人类回复“确认开工”即落盘立项并派单。
   * **已立项仓库**：首句对话直接进入 **PMO 五级分诊流程**，登记 Gitea/GitLab 结果态 Issue 后派发下层 Worktree。

### 6.3 人机工作面隔离与四大源码级防坑铁律

```text
👤 人类唯一日常交互面 ──▶ [Workspace: main 分支 (常驻协调者 Tier-1)]
                           ├─ 铁律：main 开启“业务只读锁”，严禁直接改业务文件，永远保持 clean 状态
                           │
                           └──(run-create & worker-start 后台派单)
                                 ▼
                         [wt: epic/issue-42 (Group 级集成缓冲 Worktree：冻结 SPEC + 合成 .pmo/agents/*.yaml)]
                           ├─ [wt: task/42-1 (Tier-3 专员A + 0-Token门禁)] ◀─┐ (连败 2 次释放 Tier-3，由 Tier-2
                           └─ [wt: task/42-2 (Tier-3 专员B + 0-Token门禁)] ◀─┘  临时租借同一 Worktree 定点排障)
```

1. **`main` 分支业务只读锁 + 两级 Worktree 缓冲**：人类全程驻守 `main` 与协调者对话，但协调者绝不在 `main` 直接修改业务文件（防 dirty tree 阻塞合并）；`L2/L3` 任务先切 `epic/issue-X` 集成沙箱（并通过 `orca repo set-base-ref` 设为子任务基线），再派生 `task/` 叶子沙箱，全部验收合入 `epic` 后一次性干净合入 `main`。
2. **强制走 `Orchestration` 监督流而非裸 Worktree 启动**：源码中 `orca worktree create --prompt` 无持久化邮箱会导致后续 `orchestration send` 报 `terminal_not_found`；插件统一调用 `orchestration run-create` $\rightarrow$ `worker-start --keep-open` $\rightarrow$ `worker-read --limit 80` $\rightarrow$ 结单后 `worker-release`。
3. **单向覆写防记忆污染**：将 `~/.orca/bots/` 视为只读编译目标，派单前由插件从受控的 `Role Pack + Overlay` 单向生成写入，屏蔽 Orca 默认 Preamble 自动向记忆文件混入未审计的对话噪音，且关闭 Orca 内置定时空转巡检（Look around）以实现 **0-Token 待机**。
4. **未入库大文件零冗余只读共享**：针对临床大体积脱敏 CSV 数据集或成批财务 PDF 票据（处于 `.gitignore`），立项时自动配置 `.worktreeinclude` 与 `orca.yaml` 的 `scripts.setup` 钩子，在新建子 Worktree 瞬间自动挂载 `data/raw/` **只读软链接**，既省磁盘又防 Agent 误改原始底表；极端业务死锁时支持人类一键 `workspace.open` 切入对应 Worktree 现场拍板兜底。

---

## 7. 待进一步协同探讨的开放议题（供跨 AI 评审切入）

1. **契约 Schema 细节**：`AGENTS.md`、`.pmo/agents/<role>.yaml` 以及 `Minimal Fault Capsule`（最小故障胶囊）的最优字段颗粒度与 Token 长度硬上限设置。
2. **分诊边界校准**：`L1/L2` 与 `S 级（规模批处理）` 的定量判定阈值（例如涉及文件数、数据行数或预估循环次数的启发式规则）。
3. **跨 ADE 抽象接口**：`ADEDriver` 核心原语（`initEpicWorkspace`、`spawnTaskWorker`、`sendFeedback`、`leaseForSurgicalFix`、`teardown`）在兼容 Orca 之外其他工具（如无头 Claude Code/Codex 集群、OpenHands、ACP 编辑器）时的边界适配。