import {
  GLOBAL_RESPONSE_AND_REVIEW_DISCIPLINE,
  compileGovernanceProjection,
  fnv1a64Hex,
  verifyCompiledProjectionHash,
} from "./compiler.ts";
import type { GovernanceRoleId } from "./types.ts";

export type ProjectionTargetId = "orca" | "generic" | (string & {});

export interface ProjectionHostContext {
  readonly target: ProjectionTargetId;
  readonly version?: string;
  readonly capabilities?: readonly string[];
  readonly repoRootHint?: string;
  readonly botNames?: Readonly<Partial<Record<GovernanceRoleId, string>>>;
}

export interface ProjectionRoleInput {
  readonly role: GovernanceRoleId;
  readonly soulContent: string;
  readonly intakeConfigJson?: string;
  readonly runtimeSnapshot?: string;
}

export interface ProjectedFile {
  readonly relativePath: string;
  readonly content: string;
  readonly hash: string;
  readonly trackedForDrift: boolean;
}

export interface ProjectionManifestFileEntry {
  readonly relativePath: string;
  readonly hash: string;
  readonly trackedForDrift: boolean;
}

export interface ProjectionManifest {
  readonly schemaVersion: "0.1";
  readonly target: ProjectionTargetId;
  readonly projectorId: string;
  readonly fallbackUsed: boolean;
  readonly detectedVersion?: string;
  readonly detectedCapabilities?: readonly string[];
  readonly files: readonly ProjectionManifestFileEntry[];
}

export interface ProjectionOutput {
  readonly manifest: ProjectionManifest;
  readonly files: readonly ProjectedFile[];
}

export interface TargetProjector {
  readonly id: string;
  readonly target: ProjectionTargetId;
  readonly versionRange: string;
  matches(host: ProjectionHostContext): boolean;
  project(
    roles: readonly ProjectionRoleInput[],
    host: ProjectionHostContext,
    opts?: { readonly fallbackUsed?: boolean },
  ): ProjectionOutput;
}

export function matchesMajorMinor(
  version: string | undefined,
  major: number,
  minor: number,
): boolean {
  if (!version) return false;
  const match = version.trim().match(/^v?(\d+)\.(\d+)(?:\.\d+)?/);
  if (!match || !match[1] || !match[2]) return false;
  return Number(match[1]) === major && Number(match[2]) === minor;
}

function makeProjectedFile(
  relativePath: string,
  content: string,
  trackedForDrift: boolean,
): ProjectedFile {
  return {
    relativePath,
    content,
    hash: fnv1a64Hex(content),
    trackedForDrift,
  };
}

function buildGenericAgentsMd(
  role: GovernanceRoleId,
  host: ProjectionHostContext,
): string {
  const workspaceLine = host.repoRootHint
    ? `- **控制面仓库路径**：\`${host.repoRootHint}\``
    : "- **控制面来源**：由 `urwork` CLI / MCP Server 统一提供";
  return [
    `# AGENTS.md — 通用宿主操作宪章 (${role}, target=${host.target})`,
    "",
    workspaceLine,
    "- **通用降级说明**：当前宿主或版本未命中专用投影器，已自动使用通用投影器 `generic@default`。",
    "",
    "## 单一控制面铁律",
    "1. 一切分诊、门禁检验、跨家族复核、Worktree 调度与账本追加**必须经过 `urwork` CLI / `urwork_*` MCP 工具**。",
    "2. `MEMORY.md` 不可作为运行态真相源，活跃任务与里程碑状态须实时查询 `urwork` 或 Forge。",
    `3. **${GLOBAL_RESPONSE_AND_REVIEW_DISCIPLINE.replace("：", "**：")}`,
    "",
  ].join("\n");
}

function buildOrcaV14CharterSection(
  role: GovernanceRoleId,
  host: ProjectionHostContext,
): string {
  const caps = host.capabilities;
  const hasCap = (name: string) => Boolean(caps?.includes(name));
  const hasPrefix = (prefix: string) => Boolean(caps?.some((c) => c.startsWith(prefix)));
  const advisorName = host.botNames?.advisor ?? "CEO";
  const coordinatorName = host.botNames?.coordinator ?? "COO";
  const pmoName = host.botNames?.pmo ?? "PMO";
  const workspaceLine = host.repoRootHint
    ? `- **控制面仓库路径**：\`${host.repoRootHint}\``
    : "- **控制面来源**：由 `urwork` MCP Server / CLI 统一提供";

  const roleSummary =
    role === "advisor"
      ? `- **角色定位**：跨项目首席参谋面（全局常驻 Bot \`${advisorName}\`，生产零写权，**非项目 PO**），专注战略/技术脑暴、原型推演、反官僚预审与立项拍板，保持 L1 私有记忆纯净，不承接高频派单、工单追踪或项目内 PO 排期。`
      : role === "coordinator"
        ? `- **角色定位**：跨项目路由与汇总分派官（全局常驻 Bot \`${coordinatorName}\`，生产零写权，**非项目 PO**），承接 Owner 诉求或 \`${advisorName}\` 拍板的《立项指令书》，负责跨项目路由派单、触发 \`${pmoName}\` 起草未建队项目入场草案、工单/Items 跟踪与 Owner 汇总汇报。`
        : role === "lead"
          ? "- **角色定位**：项目 `main` 主 Agent（单仓库 `Tech Lead`，协同项目团队内 `po`，严禁代行 `po` 优先级决策，严禁在 `main` 直改业务源码），负责架构评估、按需 Sprint 0、`urwork_project_init` 受控落盘、按 `.urwork/team.json` 跨家族派单与集成发布。"
          : `- **角色定位**：Scrum 流程合规监督、项目入场建队草案起草与异步 QA 进化租约（全局常驻 Bot \`${pmoName}\`，吸收已取消的 Scrum Master 流程监督职能，非阻塞），应 \`${coordinatorName}\` 请求起草 \`urwork_project_draft\` 入场草案并基于进化账本提双轨改进 PR。`;

  const mcpScopeLine =
    role === "advisor"
      ? "- **角色 MCP 权限域（`--role advisor` · 严格只读 7 项）**：仅开放 `urwork_status`（禁止 `reapOrphans: true`）、`urwork_roles`、`urwork_scan`、`urwork_check_family`、`urwork_orca_doctor`、`urwork_route`、`urwork_project_draft`；一切写/初始化（`urwork_project_init`）/派单/清理/账本工具均已物理隔离（fail-closed `-32602`）。"
      : role === "coordinator"
        ? "- **角色 MCP 权限域（`--role coordinator` · 严格只读 7 项）**：仅开放 `urwork_status`（禁止 `reapOrphans: true`）、`urwork_roles`、`urwork_scan`、`urwork_check_family`、`urwork_orca_doctor`、`urwork_route`、`urwork_project_draft`；一切写/初始化（`urwork_project_init`）/派单/清理/Forge/账本工具均已物理隔离（fail-closed `-32602`）。"
        : role === "pmo"
          ? "- **角色 MCP 权限域（`--role pmo` · 9 项）**：开放上述 7 项只读工具（含 `urwork_project_draft` 入场草案生成）+ `urwork_ledger_append` + `urwork_forge_pr`；物理禁止 `urwork_project_init`、`urwork_dispatch`、`urwork_cleanup`、`urwork_attach`、`urwork_install`、`urwork_forge_init`、`urwork_forge_issue`、`urwork_forge_review`、`urwork_gate`、`urwork_intake`、`urwork_compile`。"
          : "- **角色 MCP 权限域（`--role lead` · 全量 20 项，不含 `uninstall`）**：拥有完整项目控制面权限，入场草案与受控建队（`urwork_project_draft`、`urwork_project_init`）、入口分诊（`urwork_intake`）、门禁与升格熔断（`urwork_gate`）、跨家族防自审（`urwork_check_family`）、按 `.urwork/team.json` 受管租约异步/同步派单与收尾（`urwork_dispatch`、`urwork_attach`、`urwork_cleanup`）、项目路由（`urwork_route`）、Gitea 建单/PR/盲审（`urwork_forge_issue`、`urwork_forge_pr`、`urwork_forge_review`）及进化账本追加（`urwork_ledger_append`）必须经由 `urwork_*` MCP 工具完成。";

  const delegationDiscipline =
    role === "advisor"
      ? [
          "### 立项交接与记忆纯净纪律（严禁 `handoff` + `NO_REPLY`）",
          "1. 专注战略探讨、技术/架构交流、概念原型与反官僚预审，保持 `$URWORK_HOME/memory/advisor/` L1 私有记忆纯净，**不承接高频任务分派、工单/Items 跟踪或项目内 PO 需求排期**。",
          `2. 立项拍板输出《立项指令书》后，将跨项目派单与进度跟踪交由 \`bot:${coordinatorName}\`（通过 \`orca orchestration send --to bot:${coordinatorName} --type question --subject "<立项指令书标题>" --body-file <brief.md>\`）或由人类 Owner 转交 \`${coordinatorName}\` / 目标项目 \`main\` Tech Lead。`,
          `3. 收到 \`bot:${pmoName}\` 发来的进化提案 PR 预审请求时，按 ROI 与精简度过滤后向人类 Owner 输出 3 分钟决策摘要；**绝对禁止使用 \`handoff\` + \`NO_REPLY\`**。`,
        ]
      : role === "coordinator"
        ? [
            "### 跨项目路由、未建队入场闭环与独立只读核查纪律（严禁 `handoff` + `NO_REPLY`）",
            "1. 收到 Owner 诉求或 `CEO` 拍板的《立项指令书》后，**必须先调用 `urwork_route`** 按项目 ID/别名/路径确定目标项目 `main` 主 Agent 的 `orca_session_id:...`；若返回 `ambiguous`，立即停下并列出候选项目交 Owner 确认，绝不猜测派发。",
            `2. 首次接触未注册或缺少 \`.urwork/team.json\` 的项目时，委托 \`bot:${pmoName}\` 调用只读 \`urwork_project_draft\` 起草团队（含项目内 PO、无 Scrum Master）与 \`AGENTS.md\` 草案 → 交人类 Owner 拍板 → 再向目标项目 \`main\` Tech Lead 派发 \`urwork_project_init\` 受控建队任务。`,
            "3. 命中已建队会话后，使用 `orca orchestration send --to <orca_session_id:...> --type question --subject \"<任务标题>\" --body-file <brief.md>` 投递任务（由项目内 `po` 分级排期、`tech-lead` 统筹执行），并等待对方通过 `orca orchestration reply` 回传分支、提交 SHA、变更文件与门禁测试证据；收到回执后执行独立只读核查再汇总回报 Owner，**绝对禁止使用 `handoff` + `NO_REPLY`**。",
          ]
        : role === "lead"
          ? [
              "### 项目 `main` 技术统筹、Scrum 协作与回传纪律",
              `1. 接收来自 \`bot:${coordinatorName}\`（跨项目派单）、\`bot:${advisorName}\` 或人类 Owner 的《立项指令书》/入场指令后：若是已获 Owner 确认的建队任务，经 \`urwork_project_init\` 落盘 \`.urwork/team.json\` + \`AGENTS.md\` 并注册项目；若是业务诉求，协同项目内 \`po\` 完成需求分级（Hotfix/Bug/Story/Epic/Backlog）与 \`urwork_intake\` 分诊，严禁在 \`main\` 直接修改业务源码。`,
              "2. 所有实现与复核遵循 **1 Story = 1 干净隔离的 Worktree/会话**，按 `.urwork/team.json`（缺失项回退全局默认池）经 `urwork_dispatch` 派发跨家族 `developer`/`qa` 与 `reviewer`：长耗时构建可用 `urwork_dispatch --async` / `async: true` 非阻塞启动，完成后**必须**执行 `urwork_gate --stage post-build` 通过门禁验收；Adversarial Reviewer 须经同步 `urwork_dispatch` 完成（禁止 `--async`，或在人工复核后显式调用 `urwork_gate --stage review` 验签与计入熔断）。",
              `3. 交付验收通过后，通过 \`orca orchestration reply\` 向委托方回传结构化结果（分支、提交 SHA、变更文件、门禁与测试结果、遗留项）；遇架构或规则歧义时向 \`bot:${advisorName}\` 咨询。`,
            ]
          : [
              "### Scrum 流程监督、入场草案起草与异步复盘纪律",
              `1. 收到 \`bot:${coordinatorName}\` 的未建队项目入场委托时，调用只读 \`urwork_project_draft\` 生成推荐的 \`.urwork/team.json\`（不含 Scrum Master）与 \`AGENTS.md\` 草案并经 \`orca orchestration reply\` 回传，绝不越权执行初始化写盘。`,
              `2. 异步巡检各项目 Scrum 流程合规性并在 Release 复盘后生成双轨改进 PR，通过 \`orca orchestration send --to bot:${advisorName} --type question --subject "..." --body "..."\` 邮递给 ${advisorName} 执行反官僚与精简度预审，再由人类 Owner 最终合入；绝不接管 \`${coordinatorName}\` 的日常跨项目路由与派单。`,
            ];

  const whitelist: string[] = [
    "- **工作区看板与引用联动**：使用 `orca reference add <url> --worktree ...` 挂载 Issue/PR 链接；使用 `orca worktree set --workspace-status <todo|in-progress|in-review|completed> --comment \"...\"` 同步看板状态；使用 `orca worktree ps` 只读查看全局工作区。",
  ];

  if (!caps || caps.length === 0 || hasCap("orchestration.peer-bot-mail.v1")) {
    const mailTarget =
      role === "advisor"
        ? `立项拍板后通过 \`orca orchestration send --to bot:${coordinatorName} --type question --subject "..." --body-file <brief.md>\` 交由 ${coordinatorName} 路由派发与跟进；复盘预审可与 \`bot:${pmoName}\` 通信。`
        : role === "coordinator"
          ? `先调用 \`urwork_route\` 获取目标项目 \`main\` 主 Agent 的 \`orca_session_id:...\`，再通过 \`orca orchestration send --to <orca_session_id:...> --type question --subject "..." --body-file <brief.md>\` 投递并等待 \`orca orchestration reply\`；立项澄清可与 \`bot:${advisorName}\` 通信。`
          : role === "pmo"
            ? `生成 Release 复盘 PR 后通过 \`orca orchestration send --to bot:${advisorName} --type question --subject "..." --body "..."\` 邮递给 ${advisorName} 执行反官僚与精简度预审。`
            : `接收来自 \`bot:${coordinatorName}\` / \`bot:${advisorName}\` / Owner 的交付指令并经 \`orca orchestration reply\` 回传证据；遇架构歧义时通过 \`orca orchestration send --to bot:${advisorName}\` 协同参谋，并向 \`bot:${pmoName}\` 保持异步审计隔离。`;
    whitelist.push(`- **跨会话与跨 Bot 协同邮递**：${mailTarget}`);
  }

  if (hasPrefix("browser.")) {
    whitelist.push(
      "- **内置浏览器验收 (`browser.*`)**：验收 UI 或 FAT 预览页面时直接使用 Orca 内置浏览器（`orca browser`）打开验证并截图取证，无需另起第三方浏览器脚本。",
    );
  }

  if (
    hasCap("orchestration.federation.v1") ||
    hasCap("orchestration.worker-keep-open.v1")
  ) {
    whitelist.push(
      "- **联邦跨机与持续观察 (`federation` / `worker-keep-open`)**：调用 `urwork_dispatch` 时可透传 `on: \"<paired-server>\"` 借调配对机器算力，或设 `keepOpen: true` 保留聊天窗口供人类随时接管。",
    );
  }

  if (hasCap("bots.create.v1")) {
    whitelist.push(
      "- **原生建 Bot 提案 (`bots.create.v1`)**：向人类 Owner 提议新增治理 Bot 时，可使用 `orca bot create --offer` 弹出原生审批卡片。",
    );
  }

  if (hasCap("bots.project-binding.v1")) {
    whitelist.push(
      "- **项目绑定 (`bots.project-binding.v1`)**：支持 Orca 原生项目绑定，仍须以 `$URWORK_HOME/projects.json` 与 `urwork_scan` / `urwork_route` 校验为准。",
    );
  }

  if (hasCap("orchestration.worker-auto-release.v1")) {
    whitelist.push(
      "- **Worker 自动释放 (`orchestration.worker-auto-release.v1`)**：Worker `worker_done` 后宿主会自动释放终端，无需重复抢占销毁。",
    );
  }

  if (role === "pmo") {
    const ledgerPath = host.repoRootHint
      ? `${host.repoRootHint}/ledger/evolution.jsonl`
      : "ledger/evolution.jsonl";
    whitelist.push(
      `- **0-Token 定时巡检 (\`orca automations\`)**：使用 \`orca automations create --precheck "test -s ${ledgerPath}" ...\` 定时巡查进化账本（无新记录时不唤醒模型）。`,
    );
  }

  return [
    `## Orca 1.4 控制面操作宪章 (${role}, orca@1.4)`,
    "",
    workspaceLine,
    roleSummary,
    mcpScopeLine,
    "",
    "### 一、PMP 治理控制面铁律（严禁绕过 `urwork_*` MCP 工具）",
    "1. **全闭环受控执行**：一切分诊、门禁检验、跨家族复核、受管租约调度、项目路由与账本追加均须经由当前角色授权的 `urwork_*` MCP 工具完成。",
    "2. **严禁绕过内核**：禁止直接调用裸 `orca worktree create/rm` 切分业务分支，禁止直接向 `main` 执行 `git merge`。",
    "3. **MEMORY.md 防漂移红线**：Orca 运行期会自动向 `MEMORY.md` 回写对话笔记，因此 **绝不可将 `MEMORY.md` 视为运行态真相源**；活跃 Worktree、租约、项目会话、Milestone 与 Issue 状态必须实时调用只读 `urwork_*` MCP 工具（如 `urwork_status` / `urwork_route` / `urwork_scan`）或 Forge API 查询。",
    `4. **${GLOBAL_RESPONSE_AND_REVIEW_DISCIPLINE.replace("：", "**：")}`,
    "",
    ...delegationDiscipline,
    "",
    `### 二、Orca 原生能力白名单（不重复造轮子${caps && caps.length > 0 ? ` · 已探测 ${caps.length} 项宿主能力` : ""}）`,
    ...whitelist,
    "",
  ].join("\n");
}

function buildManifest(
  projectorId: string,
  host: ProjectionHostContext,
  files: readonly ProjectedFile[],
  fallbackUsed: boolean,
): ProjectionManifest {
  return {
    schemaVersion: "0.1",
    target: host.target,
    projectorId,
    fallbackUsed,
    ...(host.version ? { detectedVersion: host.version } : {}),
    ...(host.capabilities && host.capabilities.length > 0
      ? { detectedCapabilities: host.capabilities }
      : {}),
    files: files.map((f) => ({
      relativePath: f.relativePath,
      hash: f.hash,
      trackedForDrift: f.trackedForDrift,
    })),
  };
}

/**
 * Host-agnostic fallback projector emitting SOUL.md + AGENTS.md + hashed MEMORY.md.
 */
export const genericProjector: TargetProjector = {
  id: "generic@default",
  target: "generic",
  versionRange: "*",
  matches: () => true,
  project(roles, host, opts) {
    const files: ProjectedFile[] = [];
    for (const input of roles) {
      const base = compileGovernanceProjection({
        role: input.role,
        soulContent: input.soulContent,
        ...(input.intakeConfigJson !== undefined
          ? { intakeConfigJson: input.intakeConfigJson }
          : {}),
        ...(input.runtimeSnapshot !== undefined
          ? { runtimeSnapshot: input.runtimeSnapshot }
          : {}),
        ...(host.repoRootHint !== undefined
          ? { repoRootHint: host.repoRootHint }
          : {}),
      });
      files.push(
        makeProjectedFile(`bots/${input.role}/SOUL.md`, base.soulMd, false),
        makeProjectedFile(
          `bots/${input.role}/AGENTS.md`,
          buildGenericAgentsMd(input.role, host),
          false,
        ),
        makeProjectedFile(`bots/${input.role}/MEMORY.md`, base.memoryMd, true),
      );
    }

    return {
      manifest: buildManifest(
        "generic@default",
        host,
        files,
        opts?.fallbackUsed ?? true,
      ),
      files,
    };
  },
};

/**
 * Orca 1.4.x dedicated projector emitting:
 * - For advisor, coordinator & pmo: bots/{advisor,coordinator,pmo}/{SOUL.md,MEMORY.urwork-projected.md}
 *   (SOUL.md merges the control-plane charter; MEMORY.urwork-projected.md is drift-tracked).
 * - For lead: project-lead/LEAD.md (standalone control-plane charter for project main primary Agent).
 * Never emits Bot AGENTS.md, CLAUDE.md, bot.json, or runtime-writable MEMORY.md.
 */
export const orcaV14Projector: TargetProjector = {
  id: "orca@1.4",
  target: "orca",
  versionRange: "1.4.x",
  matches: (host) =>
    host.target === "orca" && matchesMajorMinor(host.version, 1, 4),
  project(roles, host, opts) {
    const files: ProjectedFile[] = [];

    for (const input of roles) {
      const base = compileGovernanceProjection({
        role: input.role,
        soulContent: input.soulContent,
        ...(input.intakeConfigJson !== undefined
          ? { intakeConfigJson: input.intakeConfigJson }
          : {}),
        ...(input.runtimeSnapshot !== undefined
          ? { runtimeSnapshot: input.runtimeSnapshot }
          : {}),
        ...(host.repoRootHint !== undefined
          ? { repoRootHint: host.repoRootHint }
          : {}),
      });
      const charterSection = buildOrcaV14CharterSection(input.role, host);
      const mergedSoul = `${base.soulMd.trim()}\n\n---\n\n${charterSection.trim()}\n`;

      if (input.role === "lead") {
        files.push(makeProjectedFile("project-lead/LEAD.md", mergedSoul, false));
        continue;
      }

      files.push(
        makeProjectedFile(`bots/${input.role}/SOUL.md`, mergedSoul, false),
        makeProjectedFile(
          `bots/${input.role}/MEMORY.urwork-projected.md`,
          base.memoryMd,
          true,
        ),
      );
    }

    return {
      manifest: buildManifest(
        "orca@1.4",
        host,
        files,
        opts?.fallbackUsed ?? false,
      ),
      files,
    };
  },
};

/**
 * Injectable registry mapping (target, version, capabilities) to versioned projectors,
 * automatically falling back to generic@default when no versioned projector matches.
 */
export class ProjectorRegistry {
  private readonly projectors: TargetProjector[] = [];
  private readonly fallbackProjector: TargetProjector;

  constructor(fallbackProjector: TargetProjector = genericProjector) {
    this.fallbackProjector = fallbackProjector;
  }

  register(projector: TargetProjector): this {
    // Prepend so injected overrides take precedence over earlier registrations.
    this.projectors.unshift(projector);
    return this;
  }

  list(): readonly {
    readonly id: string;
    readonly target: ProjectionTargetId;
    readonly versionRange: string;
  }[] {
    return [
      ...this.projectors.map((p) => ({
        id: p.id,
        target: p.target,
        versionRange: p.versionRange,
      })),
      {
        id: this.fallbackProjector.id,
        target: this.fallbackProjector.target,
        versionRange: this.fallbackProjector.versionRange,
      },
    ];
  }

  resolve(host: ProjectionHostContext): {
    readonly projector: TargetProjector;
    readonly fallbackUsed: boolean;
  } {
    const exactMatch = this.projectors.find(
      (p) => p.target === host.target && p.matches(host),
    );
    if (exactMatch) {
      return { projector: exactMatch, fallbackUsed: false };
    }

    const targetWildcard = this.projectors.find(
      (p) => p.target === host.target && p.versionRange === "*",
    );
    if (targetWildcard) {
      return { projector: targetWildcard, fallbackUsed: true };
    }

    return { projector: this.fallbackProjector, fallbackUsed: true };
  }

  compile(
    roles: readonly ProjectionRoleInput[],
    host: ProjectionHostContext,
  ): ProjectionOutput {
    const { projector, fallbackUsed } = this.resolve(host);
    return projector.project(roles, host, { fallbackUsed });
  }
}

export function createDefaultProjectorRegistry(): ProjectorRegistry {
  return new ProjectorRegistry(genericProjector).register(orcaV14Projector);
}

export function verifyProjectionManifest(
  manifest: ProjectionManifest,
  readContent: (relPath: string) => string | null,
): {
  readonly valid: boolean;
  readonly results: readonly {
    readonly relativePath: string;
    readonly valid: boolean;
    readonly reason?: string;
  }[];
} {
  const results = manifest.files.map((entry) => {
    const content = readContent(entry.relativePath);
    if (content === null) {
      return {
        relativePath: entry.relativePath,
        valid: false,
        reason: "Missing projected file",
      };
    }

    if (entry.trackedForDrift) {
      const driftCheck = verifyCompiledProjectionHash(content);
      if (!driftCheck.valid) {
        return {
          relativePath: entry.relativePath,
          valid: false,
          reason: "Compiled MEMORY.md drift header hash mismatch",
        };
      }
    }

    if (fnv1a64Hex(content) !== entry.hash) {
      return {
        relativePath: entry.relativePath,
        valid: false,
        reason: "File content hash mismatch against projection manifest",
      };
    }

    return {
      relativePath: entry.relativePath,
      valid: true,
    };
  });

  return {
    valid: results.length > 0 && results.every((r) => r.valid),
    results,
  };
}
