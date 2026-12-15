/**
 * Core domain types for urwork (ADE-agnostic PMO-as-Code microkernel).
 * Strictly zero runtime/IDE dependencies.
 */

export type DomainId = "software" | "medical" | "office" | (string & {});

export type TriageLevel = "L0" | "L1" | "L2" | "L3" | "S";

export type ModelTier = "tier-1" | "tier-2" | "tier-3";

export type BotHierarchyLevel =
  | "owner"
  | "standing-lead"
  | "standing-gatekeeper"
  | "standing-reviewer"
  | "synthesized-task"
  | "independent-qa";

export interface BotPrincipal {
  readonly id: string;
  readonly gitName: string;
  readonly gitEmail: string;
  readonly forgeUsername?: string;
}

export interface RoleBlueprint {
  readonly schemaVersion: "0.1";
  readonly id: string;
  readonly domain: DomainId;
  readonly hierarchyLevel: BotHierarchyLevel;
  readonly modelTier: ModelTier;
  readonly principal: BotPrincipal;
  readonly soulPath: string;
  readonly skillIds: readonly string[];
  readonly requireCrossFamily?: boolean;
  readonly canModifyBusinessFiles: boolean;
  readonly surgicalLeaseAllowed?: boolean;
}

export interface LeaseBudget {
  readonly maxAttemptsPerGate: number;
  readonly maxWallClockSec: number;
  readonly maxPromptTokens?: number;
}

export interface SynthesizedAgent {
  readonly schemaVersion: "0.1";
  readonly id: string;
  readonly domain: DomainId;
  readonly displayName: string;
  readonly baseRolePack: string;
  readonly modelTier: ModelTier;
  readonly preferredFamily?: string;
  readonly skills: readonly string[];
  readonly writeAllowlist: readonly string[];
  readonly readonlyPaths: readonly string[];
  readonly gates: readonly string[];
  readonly budget: LeaseBudget;
}

export interface GateResult {
  readonly name: string;
  readonly passed: boolean;
  readonly exitCode: number;
  readonly outputTail?: string;
}

export interface DeliveryReceipt {
  readonly schemaVersion: "0.1";
  readonly issueId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly modelTier: ModelTier;
  readonly modelFamily: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly status: "ready_for_review" | "blocked" | "failed_gate" | "unblocked";
  readonly changedFiles: readonly string[];
  readonly gateResults: readonly GateResult[];
  readonly summary: string;
}

export interface FaultCapsule {
  readonly schemaVersion: "0.1";
  readonly taskId: string;
  readonly worktreePath: string;
  readonly failedGate: string;
  readonly attemptCount: number;
  readonly specExcerpt: string;
  readonly diffExcerpt: string;
  readonly recentErrors: readonly string[];
  readonly constraints: {
    readonly commitPrefix: "unblock:";
    readonly maxHandoffLines: 5;
  };
}

export interface WorkspaceHandle {
  readonly id: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly readonlyLinks: readonly string[];
}

export interface CompiledBotBundle {
  readonly leaseId: string;
  readonly roleId: string;
  readonly hierarchyLevel: BotHierarchyLevel;
  readonly modelTier: ModelTier;
  readonly principal: BotPrincipal;
  readonly systemPrompt: string;
  readonly taskPrompt: string;
  readonly writeAllowlist: readonly string[];
  readonly readonlyPaths: readonly string[];
}

export interface LeaseResult {
  readonly leaseId: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly durationMs: number;
  readonly receiptPath?: string;
  readonly escalatePath?: string;
  readonly stderrTail?: string;
}

/**
 * Minimal 5-primitive driver contract separating @urwork/core from any ADE/CLI.
 */
export interface RuntimeDriver {
  readonly name: string;
  prepareWorkspace(opts: {
    repoRoot: string;
    baseRef: string;
    branch: string;
    readonlyLinks?: readonly string[];
  }): Promise<WorkspaceHandle>;
  runLease(
    workspace: WorkspaceHandle,
    bundle: CompiledBotBundle,
    budget: LeaseBudget,
  ): Promise<LeaseResult>;
  abortLease(leaseId: string): Promise<void>;
  attachHuman?(workspace: WorkspaceHandle): Promise<void>;
  cleanupWorkspace(workspace: WorkspaceHandle): Promise<void>;
}

/**
 * Forge abstraction for System of Record (built-in Gitea, external GitLab, GitHub).
 */
export interface ForgeAdapter {
  readonly name: string;
  createIssue(opts: { title: string; body: string; labels?: readonly string[] }): Promise<{ id: string; url: string }>;
  postComment(issueId: string, body: string, principal?: BotPrincipal): Promise<void>;
  openMergeRequest(opts: {
    sourceBranch: string;
    targetBranch: string;
    title: string;
    body: string;
  }): Promise<{ id: string; url: string }>;
}
