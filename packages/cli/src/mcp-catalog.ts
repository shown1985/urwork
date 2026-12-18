/**
 * Unified MCP tool catalog derived 1:1 from @urwork/cli commands.
 * Used directly by mcp-stdio.ts so MCP tools and CLI subcommands share a single source of truth.
 */

import type { GovernanceRoleId } from "@urwork/core";

export type McpRole = GovernanceRoleId;

export interface JsonSchemaObject {
  readonly type: "object";
  readonly properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
}

export interface McpToolSpec {
  readonly name: string;
  readonly command: string;
  readonly description: string;
  readonly phase: "phase-1a" | "phase-1b";
  readonly inputSchema: JsonSchemaObject;
}

export const URWORK_MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: "urwork_status",
    command: "status",
    description:
      "Inspect urwork microkernel status, role-hub version, runtime drivers, active leases, and optionally reap dead-owner orphan leases.",
    phase: "phase-1a",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Optional repository path whose leases/tasks should be inspected." },
        reapOrphans: { type: "boolean", description: "Safely reconcile and terminate dead-owner orphan leases with verified PID fingerprints." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "urwork_roles",
    command: "roles",
    description:
      "Progressive disclosure index of governance planes and domain atomic skills.",
    phase: "phase-1a",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "urwork_scan",
    command: "scan",
    description:
      "0-Token repository charter scan detecting domain, AGENTS.md, readonly data directories, and draft charter.",
    phase: "phase-1a",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Target repository root path (defaults to current workspace)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "urwork_intake",
    command: "intake",
    description:
      "Run deterministic 2D intake routing (Q1-Q4 quadrant x Track 0/L0/1/2 x batch scale).",
    phase: "phase-1a",
    inputSchema: {
      type: "object",
      properties: {
        quadrant: { type: "string", enum: ["Q1", "Q2", "Q3", "Q4"] },
        files: { type: "number", description: "Estimated changed source file count." },
        records: { type: "number", description: "Record count for batch scale detection." },
        repeated: { type: "number", description: "Repeated item count for batch scale detection." },
        contract: { type: "boolean", description: "Touches public/frozen contracts." },
        sharedSchema: { type: "boolean", description: "Modifies shared database schema." },
        crossModule: { type: "boolean", description: "Spans multiple modules." },
        crossDomain: { type: "boolean", description: "Spans multiple domains." },
        majorArch: { type: "boolean", description: "Major architectural change." },
        bugfix: { type: "boolean", description: "Targeted bugfix." },
        diffReview: { type: "boolean", description: "Requires cross-family diff review." },
        breaksContract: { type: "boolean", description: "Immediate CR breaking frozen contracts." },
        track: { type: "string", enum: ["track-0", "track-l0", "track-1", "track-2"] },
        level: { type: "string", enum: ["L0", "L1", "L2", "L3", "S"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "urwork_gate",
    command: "gate",
    description:
      "Run 0-Token governance gates: post-build (ScopeGuard + UpgradeFuse), gate0 (Track 2 static contract check), or review (zero-trust receipt verification & fuse counter update).",
    phase: "phase-1a",
    inputSchema: {
      type: "object",
      properties: {
        stage: { type: "string", enum: ["post-build", "gate0", "review"], description: "Gate stage (defaults to post-build)." },
        repo: { type: "string", description: "Worktree or repository path." },
        stateRepo: { type: "string", description: "Repository root holding .urwork/state/leases.json for task fuse persistence." },
        base: { type: "string", description: "Base git ref (e.g. main or epic/release-v1)." },
        ref: { type: "string", description: "Target git ref for review verification (defaults to HEAD)." },
        track: { type: "string", enum: ["track-0", "track-l0", "track-1", "track-2"] },
        level: { type: "string", enum: ["L0", "L1", "L2", "L3", "S"] },
        task: { type: "string", description: "Task identifier for persistent dual-fuse counter tracking." },
        allow: {
          type: "array",
          items: { type: "string" },
          description: "Write allowlist glob patterns.",
        },
        readonly: {
          type: "array",
          items: { type: "string" },
          description: "Protected readonly glob patterns.",
        },
        modules: { type: "number", description: "Touched module count." },
        spec: { type: "string", description: "Inline SPEC markdown for gate0." },
        specFile: { type: "string", description: "Relative or absolute SPEC markdown path." },
        planFile: { type: "string", description: "JSON wave plan file ({ slices, gateCommands }) for gate0." },
        gateCommands: {
          type: "array",
          items: { type: "string" },
          description: "0-Token gate commands to validate during gate0.",
        },
        reviewFile: { type: "string", description: "Review receipt file path for stage=review." },
        reviewText: { type: "string", description: "Raw agent stdout or JSON receipt text for stage=review." },
        authorModel: { type: "string", description: "Author model ID (required for stage=review)." },
        reviewerModel: { type: "string", description: "Reviewer model ID (required for stage=review)." },
        ac: { type: "array", items: { type: "string" }, description: "Expected AC IDs for L2/L3/S witness mapping." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "urwork_check_family",
    command: "check-family",
    description:
      "Verify strict cross-family separation between execution Builder and Adversarial Reviewer models.",
    phase: "phase-1a",
    inputSchema: {
      type: "object",
      properties: {
        authorModel: { type: "string" },
        reviewerModel: { type: "string" },
        authorRole: { type: "string" },
        reviewerRole: { type: "string" },
      },
      required: ["authorModel", "reviewerModel"],
      additionalProperties: false,
    },
  },
  {
    name: "urwork_ledger_append",
    command: "ledger append",
    description:
      "Schema-validated append-only write to ledger/evolution.jsonl for PMO release retrospectives.",
    phase: "phase-1a",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        issue: { type: "string" },
        type: { type: "string", description: "Event type (e.g. fat_reject, hotfix_rca)." },
        domain: { type: "string", enum: ["software", "medical", "office"] },
        track: { type: "string", enum: ["project_agents", "global_role_hub"] },
        summary: { type: "string" },
        skill: { type: "string" },
        rootCause: { type: "string" },
        file: { type: "string" },
      },
      required: ["project", "issue", "type", "domain", "track", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "urwork_forge_init",
    command: "forge init",
    description:
      "Initialize standard urwork labels and rolling release milestones in a Gitea repository.",
    phase: "phase-1a",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        owner: { type: "string" },
        repo: { type: "string" },
        token: { type: "string" },
        home: { type: "string" },
        release: { type: "string" },
        teamRepo: { type: "string", description: "Optional repository path containing .urwork/team.json to derive collaborator principals." },
      },
      required: ["repo"],
      additionalProperties: false,
    },
  },
  {
    name: "urwork_forge_issue",
    command: "forge issue",
    description: "Create a structured Gitea issue (Q4 backlog or active story) via ForgeAdapter.",
    phase: "phase-1b",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        owner: { type: "string" },
        repo: { type: "string" },
        token: { type: "string" },
        home: { type: "string" },
        role: { type: "string", description: "Optional Forge principal role (e.g. 'po', 'lead'; defaults to 'lead')." },
        title: { type: "string" },
        body: { type: "string" },
        labels: { type: "array", items: { type: "string" } },
        milestone: { type: "string" },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "urwork_forge_pr",
    command: "forge pr",
    description: "Open a Gitea pull request from a branch to target integration/baseline branch.",
    phase: "phase-1b",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        owner: { type: "string" },
        repo: { type: "string" },
        token: { type: "string" },
        home: { type: "string" },
        source: { type: "string" },
        target: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        labels: { type: "array", items: { type: "string" } },
        milestone: { type: "string" },
      },
      required: ["source", "target", "title"],
      additionalProperties: false,
    },
  },
  {
    name: "urwork_forge_review",
    command: "forge review",
    description:
      "Submit an evidence-anchored Gitea PR review (PASS->APPROVED / REJECT->REQUEST_CHANGES) with cross-family verification and optional zero-trust receipt + PR headSha binding.",
    phase: "phase-1b",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        owner: { type: "string" },
        repo: { type: "string" },
        token: { type: "string" },
        home: { type: "string" },
        pr: { type: "number" },
        verdict: { type: "string", enum: ["PASS", "REJECT"] },
        body: { type: "string" },
        reviewFile: { type: "string", description: "Verified receipt file path (derives verdict, body, and hunk inline comments)." },
        worktree: { type: "string", description: "Local worktree path for receipt verification." },
        base: { type: "string", description: "Diff base ref for receipt verification." },
        ref: { type: "string", description: "Reviewed git ref (defaults to HEAD)." },
        level: { type: "string", enum: ["L0", "L1", "L2", "L3", "S"] },
        specFile: { type: "string" },
        authorModel: { type: "string" },
        reviewerModel: { type: "string" },
        principalId: { type: "string" },
        principalUser: { type: "string" },
      },
      required: ["pr"],
      additionalProperties: false,
    },
  },
  {
    name: "urwork_dispatch",
    command: "dispatch",
    description:
      "Compile narrow lease bundle, prepare isolated worktree (detached --review-ref for reviewers), attach Orca refs, and execute supervised worker lease (Orca or Direct CLI).",
    phase: "phase-1b",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string" },
        base: { type: "string" },
        reviewRef: { type: "string", description: "Committed Builder ref/SHA to check out detached for reviewer leases." },
        branch: { type: "string" },
        role: { type: "string" },
        level: { type: "string", enum: ["L0", "L1", "L2", "L3", "S"] },
        task: { type: "string", description: "Task ID for persistent dual-fuse tracking." },
        surgical: {
          type: "boolean",
          description:
            "Dispatch as single-use capped Tier-2 surgical unblock lease (requires task; fails closed with needs_human if cap already used).",
        },
        skill: { type: "string" },
        spec: { type: "string" },
        specFile: { type: "string" },
        driver: { type: "string", enum: ["orca", "direct-cli"] },
        agent: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        on: { type: "string", description: "Paired Orca server selector (--on)." },
        keepOpen: { type: "boolean" },
        allow: { type: "array", items: { type: "string" } },
        readonly: { type: "array", items: { type: "string" } },
        refs: { type: "array", items: { type: "string" } },
        maxSec: { type: "number" },
        authorModel: { type: "string" },
        home: { type: "string" },
        env: { type: "string" },
        bin: { type: "string" },
        async: {
          type: "boolean",
          description:
            "Non-blocking Orca dispatch: start worker lease and return dispatchId/runId/worktreePath immediately without polling.",
        },
        strictModel: {
          type: "boolean",
          description:
            "Fail closed immediately if the selected agent cannot pass through the requested --model flag via Orca.",
        },
        dryRun: { type: "boolean" },
      },
      required: ["branch"],
      additionalProperties: false,
    },
  },
  {
    name: "urwork_attach",
    command: "attach",
    description: "Activate/open a worktree in Orca for human inspection or deadlock resolution.",
    phase: "phase-1b",
    inputSchema: {
      type: "object",
      properties: {
        worktree: { type: "string" },
        repo: { type: "string" },
        env: { type: "string" },
        bin: { type: "string" },
      },
      required: ["worktree"],
      additionalProperties: false,
    },
  },
  {
    name: "urwork_cleanup",
    command: "cleanup",
    description: "Clean up a settled worktree via OrcaDriver or native git worktree.",
    phase: "phase-1b",
    inputSchema: {
      type: "object",
      properties: {
        worktree: { type: "string" },
        repo: { type: "string" },
        branch: { type: "string" },
        driver: { type: "string", enum: ["orca", "direct-cli"] },
        env: { type: "string" },
        bin: { type: "string" },
      },
      required: ["worktree"],
      additionalProperties: false,
    },
  },
  {
    name: "urwork_compile",
    command: "compile",
    description:
      "Compile role-hub governance projections using versioned host projectors with automatic generic fallback.",
    phase: "phase-1b",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Target execution host (e.g. 'orca', 'generic', or custom host id).",
        },
        version: {
          type: "string",
          description: "Host version (e.g. '1.4.311', 'auto', or omit for generic fallback).",
        },
        out: { type: "string" },
        home: { type: "string" },
        check: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "urwork_orca_doctor",
    command: "orca doctor",
    description:
      "Read-only readiness check against local or paired Orca runtime, installed agents, MCP servers, and bots.",
    phase: "phase-1b",
    inputSchema: {
      type: "object",
      properties: {
        bin: { type: "string", description: "Optional Orca CLI executable override." },
        env: { type: "string", description: "Orca environment selector (defaults to local)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "urwork_route",
    command: "route",
    description:
      "Deterministically resolve a registered project from $URWORK_HOME/projects.json and locate the newest active top-level Agent session on its main worktree (Route A).",
    phase: "phase-1b",
    inputSchema: {
      type: "object",
      properties: {
        project: {
          type: "string",
          description: "Project ID, exact name, alias, or repository path.",
        },
        home: { type: "string", description: "Optional URWORK_HOME override." },
        env: { type: "string", description: "Orca environment selector (defaults to local)." },
        since: { type: "string", description: "Lookback window passed to `orca worktree ps --since` (defaults to 7d)." },
        bin: { type: "string", description: "Optional Orca CLI executable override." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "urwork_install",
    command: "install",
    description:
      "Compile versioned governance projections and safely install them into local Orca (~/.orca/bots) with MCP binding.",
    phase: "phase-1b",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
        home: { type: "string" },
        botsDir: { type: "string" },
        out: { type: "string" },
        env: { type: "string" },
        bin: { type: "string" },
        bindMcp: { type: "boolean" },
        applyModels: { type: "boolean" },
        forceMemory: { type: "boolean" },
        dryRun: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "urwork_project_draft",
    command: "project draft",
    description:
      "Read-only project onboarding draft generator: scans repository and Orca environment to recommend .urwork/team.json (Scrum/domain roles, no Scrum Master) and AGENTS.md without mutating files.",
    phase: "phase-1b",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Target repository root path (defaults to current workspace)." },
        home: { type: "string", description: "Optional URWORK_HOME override." },
        projectId: { type: "string", description: "Optional project ID override." },
        domain: { type: "string", description: "Optional domain override (software, medical, office, or custom)." },
        env: { type: "string", description: "Orca environment selector (defaults to local)." },
        bin: { type: "string", description: "Optional Orca CLI executable override." },
        noProbeOrca: { type: "boolean", description: "Skip Orca environment probe and use global/default agent pool." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "urwork_project_init",
    command: "project init",
    description:
      "Controlled project onboarding initializer (lead-only): writes .urwork/team.json and AGENTS.md non-destructively and registers the project in $URWORK_HOME/projects.json.",
    phase: "phase-1b",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Target repository root path." },
        home: { type: "string", description: "Optional URWORK_HOME override." },
        teamFile: { type: "string", description: "Optional JSON file path providing a confirmed ProjectTeamConfig." },
        projectId: { type: "string", description: "Optional project ID override." },
        projectName: { type: "string", description: "Optional project display name." },
        alias: {
          type: "array",
          items: { type: "string" },
          description: "Optional project routing aliases.",
        },
        domain: { type: "string", description: "Optional domain override." },
        agentsFile: { type: "string", description: "Optional markdown file path for custom AGENTS.md content." },
        dryRun: { type: "boolean", description: "Preview planned file actions with zero filesystem mutations." },
        force: { type: "boolean", description: "Overwrite existing .urwork/team.json and AGENTS.md if present." },
      },
      additionalProperties: false,
    },
  },
];

const ADVISOR_READONLY_TOOLS: readonly string[] = [
  "urwork_status",
  "urwork_roles",
  "urwork_scan",
  "urwork_check_family",
  "urwork_orca_doctor",
  "urwork_route",
  "urwork_project_draft",
];

const COORDINATOR_READONLY_TOOLS: readonly string[] = ADVISOR_READONLY_TOOLS;

const PMO_SCOPED_TOOLS: readonly string[] = [
  ...ADVISOR_READONLY_TOOLS,
  "urwork_ledger_append",
  "urwork_forge_pr",
];

export const MCP_ROLE_TOOL_ALLOWLIST: Readonly<Record<McpRole, readonly string[]>> = {
  advisor: ADVISOR_READONLY_TOOLS,
  coordinator: COORDINATOR_READONLY_TOOLS,
  pmo: PMO_SCOPED_TOOLS,
  lead: URWORK_MCP_TOOLS.map((t) => t.name),
};

const MCP_ROLE_TOOL_SETS: Readonly<Record<McpRole, ReadonlySet<string>>> = {
  advisor: new Set(MCP_ROLE_TOOL_ALLOWLIST.advisor),
  coordinator: new Set(MCP_ROLE_TOOL_ALLOWLIST.coordinator),
  pmo: new Set(MCP_ROLE_TOOL_ALLOWLIST.pmo),
  lead: new Set(MCP_ROLE_TOOL_ALLOWLIST.lead),
};

export function parseMcpRole(raw?: string): McpRole {
  if (raw === undefined) {
    return "lead";
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new Error(
      "Invalid MCP role '<empty>'. Expected one of: advisor, coordinator, lead, pmo.",
    );
  }
  if (
    normalized === "advisor" ||
    normalized === "coordinator" ||
    normalized === "lead" ||
    normalized === "pmo"
  ) {
    return normalized;
  }
  throw new Error(
    `Invalid MCP role '${raw}'. Expected one of: advisor, coordinator, lead, pmo.`,
  );
}

export function getMcpToolsForRole(role: McpRole): readonly McpToolSpec[] {
  const allowed = MCP_ROLE_TOOL_SETS[role];
  const filtered = URWORK_MCP_TOOLS.filter((tool) => allowed.has(tool.name));
  if (role === "lead") {
    return filtered;
  }
  return filtered.map((tool) => {
    const stripBin = Object.prototype.hasOwnProperty.call(
      tool.inputSchema.properties,
      "bin",
    );
    const stripReapOrphans =
      tool.name === "urwork_status" &&
      Object.prototype.hasOwnProperty.call(
        tool.inputSchema.properties,
        "reapOrphans",
      );
    if (!stripBin && !stripReapOrphans) {
      return tool;
    }
    const nextProps: Record<string, Readonly<Record<string, unknown>>> = {};
    for (const [key, schema] of Object.entries(tool.inputSchema.properties)) {
      if (stripBin && key === "bin") continue;
      if (stripReapOrphans && key === "reapOrphans") continue;
      nextProps[key] = schema;
    }
    return {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: nextProps,
      },
    };
  });
}

export function isMcpToolAllowedForRole(toolName: string, role: McpRole): boolean {
  return MCP_ROLE_TOOL_SETS[role].has(toolName);
}

export function assertMcpToolAllowedForRole(
  toolName: string,
  role: McpRole,
  args?: Readonly<Record<string, unknown>>,
): void {
  if (!isMcpToolAllowedForRole(toolName, role)) {
    throw new Error(
      `MCP tool '${toolName}' is not allowed for role '${role}' (fail-closed role-scoped isolation).`,
    );
  }
  if (role !== "lead" && args?.bin !== undefined) {
    throw new Error(
      `MCP role '${role}' cannot override executable 'bin'; server uses trusted Orca binary configuration.`,
    );
  }
  if (role !== "lead" && toolName === "urwork_status") {
    if (args?.reapOrphans !== undefined) {
      throw new Error(
        `MCP role '${role}' cannot supply 'reapOrphans' on 'urwork_status' (lead-only parameter).`,
      );
    }
    if (args) {
      for (const [key, val] of Object.entries(args)) {
        if (typeof val === "string" && val.trimStart().startsWith("--")) {
          throw new Error(
            `MCP role '${role}' rejected flag-shaped argument '${key}' for 'urwork_status'.`,
          );
        }
      }
    }
  }
  if (role !== "lead" && toolName === "urwork_project_draft" && args) {
    for (const [key, val] of Object.entries(args)) {
      if (typeof val === "string" && val.trimStart().startsWith("-")) {
        throw new Error(
          `MCP role '${role}' rejected flag-shaped argument '${key}' for 'urwork_project_draft'.`,
        );
      }
    }
  }
}

function pushOptStr(argv: string[], flag: string, val: unknown): void {
  if (typeof val === "string" && val.length > 0) {
    argv.push(flag, val);
  }
}

function pushOptNum(argv: string[], flag: string, val: unknown): void {
  if (typeof val === "number" && Number.isFinite(val)) {
    argv.push(flag, String(val));
  }
}

function pushOptBool(argv: string[], flag: string, val: unknown): void {
  if (val === true) {
    argv.push(flag);
  }
}

function pushOptStrArray(argv: string[], flag: string, val: unknown): void {
  if (Array.isArray(val)) {
    for (const item of val) {
      if (typeof item === "string" && item.length > 0) {
        argv.push(flag, item);
      }
    }
  } else if (typeof val === "string" && val.length > 0) {
    argv.push(flag, val);
  }
}

export function mcpArgsToCliArgv(
  toolName: string,
  args: Readonly<Record<string, unknown>> = {},
): string[] {
  switch (toolName) {
    case "urwork_status": {
      const argv = ["status"];
      pushOptStr(argv, "--repo", args.repo);
      pushOptBool(argv, "--reap-orphans", args.reapOrphans);
      return argv;
    }
    case "urwork_roles":
      return ["roles"];
    case "urwork_scan": {
      const argv = ["scan"];
      pushOptStr(argv, "--repo", args.repo);
      return argv;
    }
    case "urwork_intake": {
      const argv = ["intake"];
      pushOptStr(argv, "--quadrant", args.quadrant);
      pushOptNum(argv, "--files", args.files);
      pushOptNum(argv, "--records", args.records);
      pushOptNum(argv, "--repeated", args.repeated);
      pushOptBool(argv, "--contract", args.contract);
      pushOptBool(argv, "--shared-schema", args.sharedSchema);
      pushOptBool(argv, "--cross-module", args.crossModule);
      pushOptBool(argv, "--cross-domain", args.crossDomain);
      pushOptBool(argv, "--major-arch", args.majorArch);
      pushOptBool(argv, "--bugfix", args.bugfix);
      pushOptBool(argv, "--diff-review", args.diffReview);
      pushOptBool(argv, "--breaks-contract", args.breaksContract);
      pushOptStr(argv, "--track", args.track);
      pushOptStr(argv, "--level", args.level);
      return argv;
    }
    case "urwork_gate": {
      const argv = ["gate"];
      pushOptStr(argv, "--stage", args.stage);
      pushOptStr(argv, "--repo", args.repo);
      pushOptStr(argv, "--state-repo", args.stateRepo);
      pushOptStr(argv, "--base", args.base);
      pushOptStr(argv, "--ref", args.ref);
      pushOptStr(argv, "--track", args.track);
      pushOptStr(argv, "--level", args.level);
      pushOptStr(argv, "--task", args.task);
      pushOptStrArray(argv, "--allow", args.allow);
      pushOptStrArray(argv, "--readonly", args.readonly);
      pushOptNum(argv, "--modules", args.modules);
      pushOptStr(argv, "--spec", args.spec);
      pushOptStr(argv, "--spec-file", args.specFile);
      pushOptStr(argv, "--plan-file", args.planFile);
      pushOptStrArray(argv, "--gate-cmd", args.gateCommands);
      pushOptStr(argv, "--review-file", args.reviewFile);
      pushOptStr(argv, "--review-text", args.reviewText);
      pushOptStr(argv, "--author-model", args.authorModel);
      pushOptStr(argv, "--reviewer-model", args.reviewerModel);
      pushOptStrArray(argv, "--ac", args.ac);
      return argv;
    }
    case "urwork_check_family": {
      const argv = ["check-family"];
      pushOptStr(argv, "--author-model", args.authorModel);
      pushOptStr(argv, "--reviewer-model", args.reviewerModel);
      pushOptStr(argv, "--author-role", args.authorRole);
      pushOptStr(argv, "--reviewer-role", args.reviewerRole);
      return argv;
    }
    case "urwork_ledger_append": {
      const argv = ["ledger", "append"];
      pushOptStr(argv, "--project", args.project);
      pushOptStr(argv, "--issue", args.issue);
      pushOptStr(argv, "--type", args.type);
      pushOptStr(argv, "--domain", args.domain);
      pushOptStr(argv, "--track", args.track);
      pushOptStr(argv, "--summary", args.summary);
      pushOptStr(argv, "--skill", args.skill);
      pushOptStr(argv, "--root-cause", args.rootCause);
      pushOptStr(argv, "--file", args.file);
      return argv;
    }
    case "urwork_forge_init": {
      const argv = ["forge", "init"];
      pushOptStr(argv, "--url", args.url);
      pushOptStr(argv, "--owner", args.owner);
      pushOptStr(argv, "--repo", args.repo);
      pushOptStr(argv, "--token", args.token);
      pushOptStr(argv, "--home", args.home);
      pushOptStr(argv, "--release", args.release);
      pushOptStr(argv, "--team-repo", args.teamRepo);
      return argv;
    }
    case "urwork_forge_issue": {
      const argv = ["forge", "issue"];
      pushOptStr(argv, "--url", args.url);
      pushOptStr(argv, "--owner", args.owner);
      pushOptStr(argv, "--repo", args.repo);
      pushOptStr(argv, "--token", args.token);
      pushOptStr(argv, "--home", args.home);
      pushOptStr(argv, "--role", args.role);
      pushOptStr(argv, "--title", args.title);
      pushOptStr(argv, "--body", args.body);
      pushOptStrArray(argv, "--label", args.labels);
      pushOptStr(argv, "--milestone", args.milestone);
      return argv;
    }
    case "urwork_forge_pr": {
      const argv = ["forge", "pr"];
      pushOptStr(argv, "--url", args.url);
      pushOptStr(argv, "--owner", args.owner);
      pushOptStr(argv, "--repo", args.repo);
      pushOptStr(argv, "--token", args.token);
      pushOptStr(argv, "--home", args.home);
      pushOptStr(argv, "--source", args.source);
      pushOptStr(argv, "--target", args.target);
      pushOptStr(argv, "--title", args.title);
      pushOptStr(argv, "--body", args.body);
      pushOptStrArray(argv, "--label", args.labels);
      pushOptStr(argv, "--milestone", args.milestone);
      return argv;
    }
    case "urwork_forge_review": {
      const argv = ["forge", "review"];
      pushOptStr(argv, "--url", args.url);
      pushOptStr(argv, "--owner", args.owner);
      pushOptStr(argv, "--repo", args.repo);
      pushOptStr(argv, "--token", args.token);
      pushOptStr(argv, "--home", args.home);
      pushOptNum(argv, "--pr", args.pr);
      pushOptStr(argv, "--verdict", args.verdict);
      pushOptStr(argv, "--body", args.body);
      pushOptStr(argv, "--review-file", args.reviewFile);
      pushOptStr(argv, "--worktree", args.worktree);
      pushOptStr(argv, "--base", args.base);
      pushOptStr(argv, "--ref", args.ref);
      pushOptStr(argv, "--level", args.level);
      pushOptStr(argv, "--spec-file", args.specFile);
      pushOptStr(argv, "--author-model", args.authorModel);
      pushOptStr(argv, "--reviewer-model", args.reviewerModel);
      pushOptStr(argv, "--principal-id", args.principalId);
      pushOptStr(argv, "--principal-user", args.principalUser);
      return argv;
    }
    case "urwork_dispatch": {
      const argv = ["dispatch"];
      pushOptStr(argv, "--repo", args.repo);
      pushOptStr(argv, "--base", args.base);
      pushOptStr(argv, "--review-ref", args.reviewRef);
      pushOptStr(argv, "--branch", args.branch);
      pushOptStr(argv, "--role", args.role);
      pushOptStr(argv, "--level", args.level);
      pushOptStr(argv, "--task", args.task);
      pushOptBool(argv, "--surgical", args.surgical);
      pushOptStr(argv, "--skill", args.skill);
      pushOptStr(argv, "--spec", args.spec);
      pushOptStr(argv, "--spec-file", args.specFile);
      pushOptStr(argv, "--driver", args.driver);
      pushOptStr(argv, "--agent", args.agent);
      pushOptStr(argv, "--model", args.model);
      pushOptStr(argv, "--effort", args.effort);
      pushOptStr(argv, "--on", args.on);
      pushOptBool(argv, "--keep-open", args.keepOpen);
      pushOptStrArray(argv, "--allow", args.allow);
      pushOptStrArray(argv, "--readonly", args.readonly);
      pushOptStrArray(argv, "--ref", args.refs);
      pushOptNum(argv, "--max-sec", args.maxSec);
      pushOptStr(argv, "--author-model", args.authorModel);
      pushOptStr(argv, "--home", args.home);
      pushOptStr(argv, "--env", args.env);
      pushOptStr(argv, "--bin", args.bin);
      pushOptBool(argv, "--async", args.async);
      pushOptBool(argv, "--strict-model", args.strictModel);
      pushOptBool(argv, "--dry-run", args.dryRun);
      return argv;
    }
    case "urwork_attach": {
      const argv = ["attach"];
      pushOptStr(argv, "--worktree", args.worktree);
      pushOptStr(argv, "--repo", args.repo);
      pushOptStr(argv, "--env", args.env);
      pushOptStr(argv, "--bin", args.bin);
      return argv;
    }
    case "urwork_cleanup": {
      const argv = ["cleanup"];
      pushOptStr(argv, "--worktree", args.worktree);
      pushOptStr(argv, "--repo", args.repo);
      pushOptStr(argv, "--branch", args.branch);
      pushOptStr(argv, "--driver", args.driver);
      pushOptStr(argv, "--env", args.env);
      pushOptStr(argv, "--bin", args.bin);
      return argv;
    }
    case "urwork_compile": {
      const argv = ["compile"];
      pushOptStr(argv, "--target", args.target ?? "orca");
      pushOptStr(argv, "--version", args.version);
      pushOptStr(argv, "--out", args.out);
      pushOptStr(argv, "--home", args.home);
      pushOptBool(argv, "--check", args.check);
      return argv;
    }
    case "urwork_orca_doctor": {
      const argv = ["orca", "doctor"];
      pushOptStr(argv, "--bin", args.bin);
      pushOptStr(argv, "--env", args.env);
      return argv;
    }
    case "urwork_route": {
      const argv = ["route"];
      pushOptStr(argv, "--project", args.project);
      pushOptStr(argv, "--home", args.home);
      pushOptStr(argv, "--env", args.env);
      pushOptStr(argv, "--since", args.since);
      pushOptStr(argv, "--bin", args.bin);
      return argv;
    }
    case "urwork_install": {
      const argv = ["install"];
      pushOptStr(argv, "--target", args.target);
      pushOptStr(argv, "--home", args.home);
      pushOptStr(argv, "--bots-dir", args.botsDir);
      pushOptStr(argv, "--out", args.out);
      pushOptStr(argv, "--env", args.env);
      pushOptStr(argv, "--bin", args.bin);
      if (args.bindMcp === false) argv.push("--no-bind-mcp");
      else if (args.bindMcp === true) argv.push("--bind-mcp");
      pushOptBool(argv, "--apply-models", args.applyModels);
      pushOptBool(argv, "--force-memory", args.forceMemory);
      pushOptBool(argv, "--dry-run", args.dryRun);
      return argv;
    }
    case "urwork_project_draft": {
      const argv = ["project", "draft"];
      pushOptStr(argv, "--repo", args.repo);
      pushOptStr(argv, "--home", args.home);
      pushOptStr(argv, "--project-id", args.projectId);
      pushOptStr(argv, "--domain", args.domain);
      pushOptStr(argv, "--env", args.env);
      pushOptStr(argv, "--bin", args.bin);
      pushOptBool(argv, "--no-probe-orca", args.noProbeOrca);
      return argv;
    }
    case "urwork_project_init": {
      const argv = ["project", "init"];
      pushOptStr(argv, "--repo", args.repo);
      pushOptStr(argv, "--home", args.home);
      pushOptStr(argv, "--team-file", args.teamFile);
      pushOptStr(argv, "--project-id", args.projectId);
      pushOptStr(argv, "--project-name", args.projectName);
      pushOptStrArray(argv, "--alias", args.alias);
      pushOptStr(argv, "--domain", args.domain);
      pushOptStr(argv, "--agents-file", args.agentsFile);
      pushOptBool(argv, "--dry-run", args.dryRun);
      pushOptBool(argv, "--force", args.force);
      return argv;
    }
    default:
      throw new Error(`Unknown MCP tool: ${toolName}`);
  }
}
