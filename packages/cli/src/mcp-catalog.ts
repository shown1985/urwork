/**
 * Unified MCP tool catalog derived 1:1 from @urwork/cli commands.
 * Used directly by mcp-stdio.ts so MCP tools and CLI subcommands share a single source of truth.
 */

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
      "Inspect urwork microkernel status, role-hub version, runtime drivers, and command catalog.",
    phase: "phase-1a",
    inputSchema: {
      type: "object",
      properties: {},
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
      "Run 0-Token write-scope guard and Track 1 Upgrade Fuse against changed files in a worktree.",
    phase: "phase-1a",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Worktree or repository path." },
        base: { type: "string", description: "Base git ref (e.g. main or epic/release-v1)." },
        track: { type: "string", enum: ["track-0", "track-l0", "track-1", "track-2"] },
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
      },
      additionalProperties: false,
    },
  },
  {
    name: "urwork_check_family",
    command: "check-family",
    description:
      "Verify strict cross-family separation between author/PMO and reviewer/Advisor.",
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
        release: { type: "string" },
      },
      required: ["owner", "repo"],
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
      "Submit an evidence-anchored Gitea PR review (PASS->APPROVED / REJECT->REQUEST_CHANGES) with cross-family verification.",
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
        authorModel: { type: "string" },
        reviewerModel: { type: "string" },
        principalId: { type: "string" },
        principalUser: { type: "string" },
      },
      required: ["pr", "verdict", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "urwork_dispatch",
    command: "dispatch",
    description:
      "Compile narrow lease bundle, prepare isolated worktree, attach Orca refs, and execute supervised worker lease (Orca or Direct CLI).",
    phase: "phase-1b",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string" },
        base: { type: "string" },
        branch: { type: "string" },
        role: { type: "string" },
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
];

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
    case "urwork_status":
      return ["status"];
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
      pushOptStr(argv, "--repo", args.repo);
      pushOptStr(argv, "--base", args.base);
      pushOptStr(argv, "--track", args.track);
      pushOptStrArray(argv, "--allow", args.allow);
      pushOptStrArray(argv, "--readonly", args.readonly);
      pushOptNum(argv, "--modules", args.modules);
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
      pushOptStr(argv, "--release", args.release);
      return argv;
    }
    case "urwork_forge_issue": {
      const argv = ["forge", "issue"];
      pushOptStr(argv, "--url", args.url);
      pushOptStr(argv, "--owner", args.owner);
      pushOptStr(argv, "--repo", args.repo);
      pushOptStr(argv, "--token", args.token);
      pushOptStr(argv, "--home", args.home);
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
      pushOptStr(argv, "--branch", args.branch);
      pushOptStr(argv, "--role", args.role);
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
      pushOptBool(argv, "--check", args.check);
      return argv;
    }
    case "urwork_orca_doctor": {
      const argv = ["orca", "doctor"];
      pushOptStr(argv, "--bin", args.bin);
      pushOptStr(argv, "--env", args.env);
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
    default:
      throw new Error(`Unknown MCP tool: ${toolName}`);
  }
}
