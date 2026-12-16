import type {
  ExecutionTrack,
  IntakeQuadrant,
  ModelTier,
  TriageLevel,
  WorkScale,
} from "./types.ts";

export type IntakeAction =
  | "record_backlog"
  | "execute"
  | "rework_existing_branch"
  | "preempt_contract_freeze";

export type BaseBranchPolicy =
  | "none"
  | "prod-main"
  | "release-baseline"
  | "existing-branch";

export interface IntakeConfig {
  readonly track1MaxFiles: number;
  readonly l2FilesMin: number;
  readonly l3FilesMin: number;
  readonly batchRecordMin: number;
  readonly batchRepeatedMin: number;
}

export const DEFAULT_INTAKE_CONFIG: IntakeConfig = {
  track1MaxFiles: 3,
  l2FilesMin: 4,
  l3FilesMin: 13,
  batchRecordMin: 50,
  batchRepeatedMin: 20,
};

export interface IntakeInput {
  readonly quadrant?: IntakeQuadrant;
  readonly estimatedFiles?: number;
  readonly recordCount?: number;
  readonly repeatedItems?: number;
  readonly hasContractChange?: boolean;
  readonly sharedSchemaChange?: boolean;
  readonly crossModule?: boolean;
  readonly crossDomain?: boolean;
  readonly majorArchitectureChange?: boolean;
  readonly isBugfix?: boolean;
  readonly requiresDiffReview?: boolean;
  readonly breaksFrozenContract?: boolean;
  readonly overrideTrack?: ExecutionTrack;
  readonly overrideLevel?: TriageLevel;
}

export interface IntakeDecision {
  readonly quadrant: IntakeQuadrant;
  readonly action: IntakeAction;
  readonly track: ExecutionTrack | null;
  readonly level: TriageLevel | null;
  readonly scale: WorkScale;
  readonly createBranch: boolean;
  readonly baseBranchPolicy: BaseBranchPolicy;
  readonly forceScriptPipeline: boolean;
  readonly upgradeFuseEnabled: boolean;
  readonly requireSpecFreeze: boolean;
  readonly requireBaselineBranch: boolean;
  readonly requireTwoLevelWorktree: boolean;
  readonly requireRedGreenTdd: boolean;
  readonly requireCrossFamily: boolean;
  readonly maxParallelWorkers: number;
  readonly plannerTier: ModelTier | null;
  readonly workerTier: ModelTier | null;
  readonly reviewerTier: ModelTier | null;
  readonly reason: string;
}

function decisionFromLevel(
  quadrant: IntakeQuadrant,
  level: TriageLevel,
  scale: WorkScale,
  reason: string,
  overrideTrack?: ExecutionTrack,
): IntakeDecision {
  switch (level) {
    case "S":
      return {
        quadrant,
        action: "execute",
        track: overrideTrack ?? "track-2",
        level: "S",
        scale: "batch",
        createBranch: true,
        baseBranchPolicy: "release-baseline",
        forceScriptPipeline: true,
        upgradeFuseEnabled: false,
        requireSpecFreeze: true,
        requireBaselineBranch: true,
        requireTwoLevelWorktree: false,
        requireRedGreenTdd: false,
        requireCrossFamily: true,
        maxParallelWorkers: 1,
        plannerTier: "tier-1",
        workerTier: "tier-2",
        reviewerTier: "tier-2",
        reason,
      };
    case "L3":
      return {
        quadrant,
        action: "execute",
        track: overrideTrack ?? "track-2",
        level: "L3",
        scale,
        createBranch: true,
        baseBranchPolicy: "release-baseline",
        forceScriptPipeline: false,
        upgradeFuseEnabled: false,
        requireSpecFreeze: true,
        requireBaselineBranch: true,
        requireTwoLevelWorktree: true,
        requireRedGreenTdd: false,
        requireCrossFamily: true,
        maxParallelWorkers: 6,
        plannerTier: "tier-1",
        workerTier: "tier-3",
        reviewerTier: "tier-2",
        reason,
      };
    case "L2":
      return {
        quadrant,
        action: "execute",
        track: overrideTrack ?? "track-2",
        level: "L2",
        scale,
        createBranch: true,
        baseBranchPolicy: "release-baseline",
        forceScriptPipeline: false,
        upgradeFuseEnabled: false,
        requireSpecFreeze: true,
        requireBaselineBranch: true,
        requireTwoLevelWorktree: true,
        requireRedGreenTdd: false,
        requireCrossFamily: true,
        maxParallelWorkers: 4,
        plannerTier: "tier-1",
        workerTier: "tier-3",
        reviewerTier: "tier-2",
        reason,
      };
    case "L1":
      return {
        quadrant,
        action: "execute",
        track: overrideTrack ?? "track-1",
        level: "L1",
        scale,
        createBranch: true,
        baseBranchPolicy: "release-baseline",
        forceScriptPipeline: false,
        upgradeFuseEnabled: true,
        requireSpecFreeze: false,
        requireBaselineBranch: false,
        requireTwoLevelWorktree: false,
        requireRedGreenTdd: false,
        requireCrossFamily: true,
        maxParallelWorkers: 1,
        plannerTier: null,
        workerTier: "tier-3",
        reviewerTier: "tier-2",
        reason,
      };
    case "L0":
      return {
        quadrant,
        action: "execute",
        track: overrideTrack ?? "track-l0",
        level: "L0",
        scale,
        createBranch: true,
        baseBranchPolicy: "release-baseline",
        forceScriptPipeline: false,
        upgradeFuseEnabled: true,
        requireSpecFreeze: false,
        requireBaselineBranch: false,
        requireTwoLevelWorktree: false,
        requireRedGreenTdd: false,
        requireCrossFamily: false,
        maxParallelWorkers: 1,
        plannerTier: null,
        workerTier: "tier-3",
        reviewerTier: null,
        reason,
      };
  }
}

function trackToDefaultLevel(track: ExecutionTrack): TriageLevel {
  switch (track) {
    case "track-0":
    case "track-1":
      return "L1";
    case "track-l0":
      return "L0";
    case "track-2":
      return "L2";
  }
}

/**
 * Deterministic 0-Token 2D Intake Router (Q1-Q4 Quadrant x Track 0/L0/1/2 x Batch Scale).
 * Unifies the track threshold at Track 1 <= 3 files and L2/Track 2 >= 4 files.
 */
export function evaluateIntake(
  input: IntakeInput,
  config: IntakeConfig = DEFAULT_INTAKE_CONFIG,
): IntakeDecision {
  const quadrant: IntakeQuadrant = input.quadrant ?? "Q2";
  const recordCount = input.recordCount ?? 0;
  const repeatedItems = input.repeatedItems ?? 0;
  const scale: WorkScale =
    recordCount >= config.batchRecordMin || repeatedItems >= config.batchRepeatedMin
      ? "batch"
      : "normal";

  if (quadrant === "Q4" && !input.overrideLevel && !input.overrideTrack) {
    return {
      quadrant,
      action: "record_backlog",
      track: null,
      level: null,
      scale,
      createBranch: false,
      baseBranchPolicy: "none",
      forceScriptPipeline: scale === "batch",
      upgradeFuseEnabled: false,
      requireSpecFreeze: false,
      requireBaselineBranch: false,
      requireTwoLevelWorktree: false,
      requireRedGreenTdd: false,
      requireCrossFamily: false,
      maxParallelWorkers: 0,
      plannerTier: null,
      workerTier: null,
      reviewerTier: null,
      reason:
        "Q4 unscheduled backlog item: record normalized issue without creating a branch or interrupting the active sprint",
    };
  }

  if (quadrant === "Q3") {
    return {
      quadrant,
      action: "execute",
      track: "track-0",
      level: "L1",
      scale,
      createBranch: true,
      baseBranchPolicy: "prod-main",
      forceScriptPipeline: false,
      upgradeFuseEnabled: false,
      requireSpecFreeze: false,
      requireBaselineBranch: false,
      requireTwoLevelWorktree: false,
      requireRedGreenTdd: true,
      requireCrossFamily: true,
      maxParallelWorkers: 1,
      plannerTier: null,
      workerTier: "tier-2",
      reviewerTier: "tier-2",
      reason:
        "Q3 production hotfix: preempt resources, branch strictly from clean prod main, require Red->Green TDD reproduction and minimal blast-radius blind review",
    };
  }

  if (quadrant === "Q1") {
    return {
      quadrant,
      action: "rework_existing_branch",
      track: "track-1",
      level: "L1",
      scale,
      createBranch: false,
      baseBranchPolicy: "existing-branch",
      forceScriptPipeline: false,
      upgradeFuseEnabled: true,
      requireSpecFreeze: false,
      requireBaselineBranch: false,
      requireTwoLevelWorktree: false,
      requireRedGreenTdd: false,
      requireCrossFamily: true,
      maxParallelWorkers: 1,
      plannerTier: null,
      workerTier: "tier-3",
      reviewerTier: "tier-2",
      reason:
        "Q1 in-scope rework: route back to existing story worktree/branch without resetting project baseline",
    };
  }

  if (input.breaksFrozenContract) {
    return {
      quadrant,
      action: "preempt_contract_freeze",
      track: "track-2",
      level: "L2",
      scale,
      createBranch: true,
      baseBranchPolicy: "release-baseline",
      forceScriptPipeline: false,
      upgradeFuseEnabled: false,
      requireSpecFreeze: true,
      requireBaselineBranch: true,
      requireTwoLevelWorktree: true,
      requireRedGreenTdd: false,
      requireCrossFamily: true,
      maxParallelWorkers: 4,
      plannerTier: "tier-1",
      workerTier: "tier-3",
      reviewerTier: "tier-2",
      reason:
        "Q2 immediate CR breaks frozen contract: trigger contract freeze preemption, pause conflicting leases, and issue incremental Contract-Delta commit",
    };
  }

  if (input.overrideLevel || input.overrideTrack) {
    const level =
      input.overrideLevel ??
      trackToDefaultLevel(input.overrideTrack ?? "track-2");
    return decisionFromLevel(
      quadrant,
      level,
      scale,
      `Explicit override to ${input.overrideTrack ?? level}`,
      input.overrideTrack,
    );
  }

  if (scale === "batch") {
    return decisionFromLevel(
      quadrant,
      "S",
      "batch",
      `Batch scale detected (records=${recordCount}, repeated=${repeatedItems}): force deterministic pipeline script instead of spawning per-item agents`,
    );
  }

  const files = input.estimatedFiles ?? 1;
  if (
    input.crossDomain ||
    input.majorArchitectureChange ||
    files >= config.l3FilesMin
  ) {
    return decisionFromLevel(
      quadrant,
      "L3",
      scale,
      `Large cross-domain or architectural scope (files=${files}, crossDomain=${Boolean(input.crossDomain)}, majorArch=${Boolean(input.majorArchitectureChange)})`,
    );
  }

  if (
    input.hasContractChange ||
    input.sharedSchemaChange ||
    input.crossModule ||
    files >= config.l2FilesMin
  ) {
    return decisionFromLevel(
      quadrant,
      "L2",
      scale,
      `Standard multi-file or contract work package (files=${files}, contract=${Boolean(input.hasContractChange)}, sharedSchema=${Boolean(input.sharedSchemaChange)}, crossModule=${Boolean(input.crossModule)})`,
    );
  }

  if (
    input.isBugfix ||
    input.requiresDiffReview ||
    (files >= 2 && files <= config.track1MaxFiles)
  ) {
    return decisionFromLevel(
      quadrant,
      "L1",
      scale,
      `Targeted Track 1 patch within <=${config.track1MaxFiles} files requiring cross-family diff review (files=${files}, bugfix=${Boolean(input.isBugfix)})`,
    );
  }

  return decisionFromLevel(
    quadrant,
    "L0",
    scale,
    "Single-file deterministic task verifiable by 0-Token local scripts",
  );
}
