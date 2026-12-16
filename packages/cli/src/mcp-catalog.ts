/**
 * Unified MCP tool catalog derived 1:1 from @urwork/cli commands.
 * Phase 1b wraps this catalog in a thin stdio JSON-RPC server over the same handlers.
 */

export interface McpToolSpec {
  readonly name: string;
  readonly command: string;
  readonly description: string;
  readonly phase: "phase-1a" | "phase-1b";
}

export const URWORK_MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: "urwork_status",
    command: "status",
    description:
      "Inspect urwork microkernel status, role-hub version, runtime drivers, and command catalog.",
    phase: "phase-1a",
  },
  {
    name: "urwork_roles",
    command: "roles",
    description:
      "Progressive disclosure index of governance planes and domain atomic skills.",
    phase: "phase-1a",
  },
  {
    name: "urwork_scan",
    command: "scan",
    description:
      "0-Token repository charter scan detecting domain, AGENTS.md, readonly data directories, and draft charter.",
    phase: "phase-1a",
  },
  {
    name: "urwork_intake",
    command: "intake",
    description:
      "Run deterministic 2D intake routing (Q1-Q4 quadrant x Track 0/L0/1/2 x batch scale).",
    phase: "phase-1a",
  },
  {
    name: "urwork_gate",
    command: "gate",
    description:
      "Run 0-Token write-scope guard and Track 1 Upgrade Fuse against changed files in a worktree.",
    phase: "phase-1a",
  },
  {
    name: "urwork_check_family",
    command: "check-family",
    description:
      "Verify strict cross-family separation between author/PMO and reviewer/Advisor.",
    phase: "phase-1a",
  },
  {
    name: "urwork_ledger_append",
    command: "ledger append",
    description:
      "Schema-validated append-only write to ledger/evolution.jsonl for PMO release retrospectives.",
    phase: "phase-1a",
  },
  {
    name: "urwork_forge_init",
    command: "forge init",
    description:
      "Initialize standard urwork labels and rolling release milestones in a Gitea repository.",
    phase: "phase-1a",
  },
  {
    name: "urwork_compile",
    command: "compile",
    description:
      "One-way compile role-hub governance SOUL.md and read-only MEMORY.md projections into dist/orca.",
    phase: "phase-1a",
  },
];
