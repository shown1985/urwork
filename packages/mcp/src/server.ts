/**
 * Foreground MCP Command Desk tool catalog.
 * Mounting this MCP server in any interactive AI surface (Claude Code,
 * Antigravity, Codex, OpenCode, or Orca Chat) equips that session to act as
 * the Level-1 Lead Bot while keeping all worker leases headless and ADE-agnostic.
 */

export interface McpToolSpec {
  readonly name: string;
  readonly description: string;
  readonly phase: "phase-1" | "phase-2";
}

export const URWORK_MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: "urwork_scan_repo",
    description:
      "0-Token repository scan to detect domain, existing AGENTS.md, readonly data folders, and draft initial charter.",
    phase: "phase-1",
  },
  {
    name: "urwork_triage",
    description:
      "Run deterministic 5-level intake triage (L0~L3 / S) and return recommended worktree layout and model tiers.",
    phase: "phase-1",
  },
  {
    name: "urwork_list_roles",
    description:
      "Progressive disclosure index of role-hub standing domains and atomic linear skills (~150 tokens).",
    phase: "phase-1",
  },
  {
    name: "urwork_synthesize_agent",
    description:
      "Compile a project-specific .urwork/agents/<role>.yaml from AGENTS.md slice, role-hub skills, and non-overlapping writeAllowlist.",
    phase: "phase-1",
  },
  {
    name: "urwork_check_scope",
    description:
      "Run 0-Token write-scope guard against git changed files before invoking any LLM reviewer.",
    phase: "phase-1",
  },
  {
    name: "urwork_escalate",
    description:
      "Record a structured escalation or trigger Tier-2 surgical lease handoff with a bounded Minimal Fault Capsule.",
    phase: "phase-1",
  },
];
