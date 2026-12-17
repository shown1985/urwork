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

function buildOrcaV14AgentsMd(
  role: GovernanceRoleId,
  host: ProjectionHostContext,
): string {
  const caps = host.capabilities;
  const hasCap = (name: string) => Boolean(caps?.includes(name));
  const hasPrefix = (prefix: string) => Boolean(caps?.some((c) => c.startsWith(prefix)));
  const advisorName = host.botNames?.advisor ?? "urwork-advisor";
  const leadName = host.botNames?.lead ?? "urwork-lead";
  const pmoName = host.botNames?.pmo ?? "urwork-pmo";
  const workspaceLine = host.repoRootHint
    ? `- **控制面仓库路径**：\`${host.repoRootHint}\``
    : "- **控制面来源**：由 `urwork` MCP Server / CLI 统一提供";

  const roleSummary =
    role === "advisor"
      ? "- **角色定位**：跨项目参谋面（生产零写权），仅保留个人偏好与方案草稿，绝不执行写操作。"
      : role === "lead"
        ? "- **角色定位**：单仓库交付统筹面，统筹需求分诊、契约冻结、受管派单与验收晋级，严禁在 `main` 直改业务源码。"
        : "- **角色定位**：异步立法与 QA 审计租约（非阻塞），基于进化账本提双轨改进 PR，绝不介入实时派单。";

  const whitelist: string[] = [
    "- **工作区看板与引用联动**：使用 `orca reference add <url> --worktree ...` 挂载 Issue/PR 链接；使用 `orca worktree set --workspace-status <todo|in-progress|in-review|completed> --comment \"...\"` 同步看板状态；使用 `orca worktree ps` 只读查看全局工作区。",
  ];

  if (!caps || caps.length === 0 || hasCap("orchestration.peer-bot-mail.v1")) {
    const mailTarget =
      role === "advisor"
        ? `立项拍板后通过 \`orca orchestration send --to bot:${leadName} --subject "..." --body "..."\` 投递《立项指令书》给 Lead。`
        : role === "pmo"
          ? `生成 Release 复盘 PR 后通过 \`orca orchestration send --to bot:${advisorName} --subject "..." --body "..."\` 邮递给 Advisor 执行反官僚与精简度预审。`
          : `遇架构歧义时通过 \`orca orchestration send --to bot:${advisorName}\` 协同参谋，并向 \`bot:${pmoName}\` 保持异步审计隔离。`;
    whitelist.push(`- **跨 Bot 协同邮递**：${mailTarget}`);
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
      "- **项目绑定 (`bots.project-binding.v1`)**：支持 Orca 原生项目绑定，仍须以 `$URWORK_HOME/projects.json` 与 `urwork_scan` 校验为准。",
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
    `# AGENTS.md — Orca Bot 操作宪章 (${role}, orca@1.4)`,
    "",
    workspaceLine,
    roleSummary,
    "",
    "## 一、PMP 治理控制面铁律（必须通过 `urwork_*` MCP 工具，严禁绕过）",
    "1. **全闭环受控执行**：入口分诊（`urwork_intake`）、门禁与升格熔断（`urwork_gate`）、跨家族防自审（`urwork_check_family`）、受管租约派单与收尾（`urwork_dispatch`、`urwork_attach`、`urwork_cleanup`）、Gitea 建单/PR/盲审（`urwork_forge_issue`、`urwork_forge_pr`、`urwork_forge_review`）及进化账本追加（`urwork_ledger_append`）**必须经由 `urwork_*` MCP 工具完成**。",
    "2. **严禁绕过内核**：禁止直接调用裸 `orca worktree create/rm` 切分业务分支，禁止直接向 `main` 执行 `git merge`。",
    "3. **MEMORY.md 防漂移红线**：Orca 运行期会自动向 `MEMORY.md` 回写笔记，因此 **`MEMORY.md` 绝不可作为运行态真相源**；活跃 Worktree、租约、Milestone 与 Issue 状态必须实时调用 `urwork_*` / Gitea / `orca worktree ps` 查询。",
    `4. **${GLOBAL_RESPONSE_AND_REVIEW_DISCIPLINE.replace("：", "**：")}`,
    "",
    `## 二、Orca 原生能力白名单（不重复造轮子${caps && caps.length > 0 ? ` · 已探测 ${caps.length} 项宿主能力` : ""}）`,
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
 * Orca 1.4.x dedicated projector emitting SOUL.md + AGENTS.md + CLAUDE.md + MEMORY.md.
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
      const agentsContent = buildOrcaV14AgentsMd(input.role, host);

      files.push(
        makeProjectedFile(`bots/${input.role}/SOUL.md`, base.soulMd, false),
        makeProjectedFile(`bots/${input.role}/AGENTS.md`, agentsContent, false),
        makeProjectedFile(`bots/${input.role}/CLAUDE.md`, base.claudeMd, false),
        makeProjectedFile(`bots/${input.role}/MEMORY.md`, base.memoryMd, true),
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
