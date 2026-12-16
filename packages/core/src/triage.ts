import { DEFAULT_INTAKE_CONFIG, evaluateIntake } from "./intake.ts";
import type { ModelTier, TriageLevel } from "./types.ts";

export interface TriageInput {
  readonly estimatedFiles?: number;
  readonly recordCount?: number;
  readonly repeatedItems?: number;
  readonly hasContractChange?: boolean;
  readonly crossModule?: boolean;
  readonly crossDomain?: boolean;
  readonly majorArchitectureChange?: boolean;
  readonly isBugfix?: boolean;
  readonly requiresDiffReview?: boolean;
  readonly overrideLevel?: TriageLevel;
}

export interface TriageDecision {
  readonly level: TriageLevel;
  readonly reason: string;
  readonly maxParallelWorkers: number;
  readonly requireSpecFreeze: boolean;
  readonly requireTwoLevelWorktree: boolean;
  readonly plannerTier: ModelTier | null;
  readonly workerTier: ModelTier;
  readonly reviewerTier: ModelTier | null;
}

export interface TriageThresholds {
  readonly batchRecordMin: number;
  readonly batchRepeatedMin: number;
  readonly l3FilesMin: number;
  readonly l2FilesMin: number;
}

export const DEFAULT_TRIAGE_THRESHOLDS: TriageThresholds = {
  batchRecordMin: DEFAULT_INTAKE_CONFIG.batchRecordMin,
  batchRepeatedMin: DEFAULT_INTAKE_CONFIG.batchRepeatedMin,
  l3FilesMin: DEFAULT_INTAKE_CONFIG.l3FilesMin,
  l2FilesMin: DEFAULT_INTAKE_CONFIG.l2FilesMin,
};

/**
 * Compatibility wrapper delegating to the unified 2D Intake Router.
 */
export function triageTask(
  input: TriageInput,
  thresholds: TriageThresholds = DEFAULT_TRIAGE_THRESHOLDS,
): TriageDecision {
  const decision = evaluateIntake(
    {
      quadrant: "Q2",
      ...input,
    },
    {
      track1MaxFiles: Math.max(1, thresholds.l2FilesMin - 1),
      l2FilesMin: thresholds.l2FilesMin,
      l3FilesMin: thresholds.l3FilesMin,
      batchRecordMin: thresholds.batchRecordMin,
      batchRepeatedMin: thresholds.batchRepeatedMin,
    },
  );

  return {
    level: decision.level ?? "L0",
    reason: decision.reason,
    maxParallelWorkers: decision.maxParallelWorkers,
    requireSpecFreeze: decision.requireSpecFreeze,
    requireTwoLevelWorktree: decision.requireTwoLevelWorktree,
    plannerTier: decision.plannerTier,
    workerTier: decision.workerTier ?? "tier-3",
    reviewerTier: decision.reviewerTier,
  };
}
