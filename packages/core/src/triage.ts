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
  batchRecordMin: 50,
  batchRepeatedMin: 20,
  l3FilesMin: 13,
  l2FilesMin: 4,
};

function buildDecision(level: TriageLevel, reason: string): TriageDecision {
  switch (level) {
    case "S":
      return {
        level,
        reason,
        maxParallelWorkers: 1,
        requireSpecFreeze: true,
        requireTwoLevelWorktree: false,
        plannerTier: "tier-1",
        workerTier: "tier-2",
        reviewerTier: "tier-2",
      };
    case "L3":
      return {
        level,
        reason,
        maxParallelWorkers: 6,
        requireSpecFreeze: true,
        requireTwoLevelWorktree: true,
        plannerTier: "tier-1",
        workerTier: "tier-3",
        reviewerTier: "tier-2",
      };
    case "L2":
      return {
        level,
        reason,
        maxParallelWorkers: 4,
        requireSpecFreeze: true,
        requireTwoLevelWorktree: true,
        plannerTier: "tier-1",
        workerTier: "tier-3",
        reviewerTier: "tier-2",
      };
    case "L1":
      return {
        level,
        reason,
        maxParallelWorkers: 1,
        requireSpecFreeze: false,
        requireTwoLevelWorktree: false,
        plannerTier: null,
        workerTier: "tier-3",
        reviewerTier: "tier-2",
      };
    case "L0":
      return {
        level,
        reason,
        maxParallelWorkers: 1,
        requireSpecFreeze: false,
        requireTwoLevelWorktree: false,
        plannerTier: null,
        workerTier: "tier-3",
        reviewerTier: null,
      };
  }
}

/**
 * Deterministic 0-Token Intake Triage router (L0~L3 / S).
 */
export function triageTask(
  input: TriageInput,
  thresholds: TriageThresholds = DEFAULT_TRIAGE_THRESHOLDS,
): TriageDecision {
  if (input.overrideLevel) {
    return buildDecision(input.overrideLevel, `Explicit override to ${input.overrideLevel}`);
  }

  const recordCount = input.recordCount ?? 0;
  const repeatedItems = input.repeatedItems ?? 0;
  if (recordCount >= thresholds.batchRecordMin || repeatedItems >= thresholds.batchRepeatedMin) {
    return buildDecision(
      "S",
      `Batch scale detected (records=${recordCount}, repeated=${repeatedItems}): force deterministic pipeline script instead of spawning per-item agents`,
    );
  }

  const files = input.estimatedFiles ?? 1;
  if (input.crossDomain || input.majorArchitectureChange || files >= thresholds.l3FilesMin) {
    return buildDecision(
      "L3",
      `Large cross-domain or architectural scope (files=${files}, crossDomain=${Boolean(input.crossDomain)}, majorArch=${Boolean(input.majorArchitectureChange)})`,
    );
  }

  if (input.hasContractChange || input.crossModule || files >= thresholds.l2FilesMin) {
    return buildDecision(
      "L2",
      `Standard multi-file or contract work package (files=${files}, contract=${Boolean(input.hasContractChange)}, crossModule=${Boolean(input.crossModule)})`,
    );
  }

  if (input.isBugfix || input.requiresDiffReview || files >= 2) {
    return buildDecision(
      "L1",
      `Targeted patch or bugfix requiring incremental diff review (files=${files}, bugfix=${Boolean(input.isBugfix)})`,
    );
  }

  return buildDecision(
    "L0",
    "Single-file deterministic task verifiable by 0-Token local scripts",
  );
}
