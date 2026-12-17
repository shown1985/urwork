/**
 * Core domain types for urwork (ADE-agnostic PMO-as-Code microkernel).
 * Strictly zero runtime/IDE/Node dependencies.
 */

export type DomainId = "software" | "medical" | "office" | (string & {});

export type TriageLevel = "L0" | "L1" | "L2" | "L3" | "S";

export type ModelTier = "tier-1" | "tier-2" | "tier-3";

export type GovernanceRoleId = "advisor" | "coordinator" | "lead" | "pmo";

export type IntakeQuadrant = "Q1" | "Q2" | "Q3" | "Q4";

export type ExecutionTrack = "track-0" | "track-l0" | "track-1" | "track-2";

export type WorkScale = "normal" | "batch";

export type ReviewVerdict = "PASS" | "REJECT";

export type FuseAction =
  | "retry_worker"
  | "upgrade_fuse"
  | "surgical_fuse"
  | "needs_human";

export type BotHierarchyLevel =
  | "owner"
  | "advisor"
  | "coordinator"
  | "lead"
  | "pmo"
  | "standing-lead"
  | "standing-gatekeeper"
  | "standing-reviewer"
  | "synthesized-task"
  | "builder"
  | "toolsmith"
  | "adversarial-reviewer"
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
  readonly stdoutTail?: string;
  readonly stderrTail?: string;
}

export interface ProjectRegistryEntry {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly repoPath: string;
  readonly domain: DomainId;
  readonly defaultBranch: string;
  readonly forgeUrl?: string;
  readonly summary: string;
}

export interface EvolutionLedgerEntry {
  readonly schemaVersion: "0.1";
  readonly timestamp: string;
  readonly projectId: string;
  readonly issueId: string;
  readonly eventType: string;
  readonly domain: DomainId;
  readonly skillId?: string;
  readonly summary: string;
  readonly rootCause?: string;
  readonly proposedTrack: "project_agents" | "global_role_hub";
}

export interface ForgeLabelSpec {
  readonly name: string;
  readonly color: string;
  readonly description?: string;
}

export interface ForgeMilestoneSpec {
  readonly title: string;
  readonly description?: string;
  readonly state?: "open" | "closed";
}

export interface ForgeInlineComment {
  readonly path: string;
  readonly line: number;
  readonly body: string;
}

/**
 * Minimal 5-primitive driver contract separating @urwork/core from any ADE/CLI.
 */
export interface RuntimeDriver {
  readonly name: string;
  prepareWorkspace(opts: {
    readonly repoRoot: string;
    readonly baseRef: string;
    readonly branch: string;
    readonly checkoutRef?: string;
    readonly detach?: boolean;
    readonly readonlyLinks?: readonly string[];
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
 * Forge abstraction for System of Record (Phase 1 Gitea, plus GitLab/GitHub).
 */
export interface ForgeAdapter {
  readonly name: string;
  ensureLabels(labels: readonly ForgeLabelSpec[]): Promise<void>;
  ensureMilestones(
    milestones: readonly ForgeMilestoneSpec[],
  ): Promise<readonly { readonly id: string; readonly title: string }[]>;
  createIssue(opts: {
    readonly title: string;
    readonly body: string;
    readonly labels?: readonly string[];
    readonly milestoneTitle?: string;
    readonly principal?: BotPrincipal;
  }): Promise<{ readonly id: string; readonly number: number; readonly url: string }>;
  postComment(
    issueOrPrNumber: string | number,
    body: string,
    principal?: BotPrincipal,
  ): Promise<void>;
  createPullRequest(opts: {
    readonly sourceBranch: string;
    readonly targetBranch: string;
    readonly title: string;
    readonly body: string;
    readonly labels?: readonly string[];
    readonly milestoneTitle?: string;
    readonly principal?: BotPrincipal;
  }): Promise<{ readonly id: string; readonly number: number; readonly url: string }>;
  submitReview(opts: {
    readonly prNumber: number;
    readonly verdict: ReviewVerdict;
    readonly body: string;
    readonly comments?: readonly ForgeInlineComment[];
    readonly principal?: BotPrincipal;
  }): Promise<{ readonly id: string }>;
}
