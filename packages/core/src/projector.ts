import {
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
    "",
  ].join("\n");
}

function buildCapabilityNotes(capabilities: readonly string[] | undefined): string {
  if (!capabilities || capabilities.length === 0) return "";
  const notes: string[] = [];
  if (capabilities.includes("bots.project-binding.v1")) {
    notes.push(
      "- **已探测宿主能力 (`bots.project-binding.v1`)**：Orca 原生支持 Bot 项目绑定，仍须以 `$URWORK_HOME/projects.json` 与 `urwork_scan` 校验为准。",
    );
  }
  if (capabilities.includes("orchestration.worker-auto-release.v1")) {
    notes.push(
      "- **已探测宿主能力 (`orchestration.worker-auto-release.v1`)**：Worker `worker_done` 后宿主流水线支持自动释放，无需重复抢占销毁。",
    );
  }
  if (notes.length === 0) return "";
  return `\n## 宿主版本能力协商 (${capabilities.length} 项治理/编排能力已探测)\n${notes.join("\n")}\n`;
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
    const capNotes = buildCapabilityNotes(host.capabilities);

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
      const agentsContent = capNotes
        ? `${base.agentsMd.trimEnd()}\n${capNotes}`
        : base.agentsMd;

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
