import type { FaultCapsule, FuseAction } from "./types.ts";

export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 2;
export const DEFAULT_MAX_SURGICAL_ATTEMPTS = 1;

export interface EscalationLimits {
  readonly maxSpecLines: number;
  readonly maxDiffLines: number;
  readonly maxErrorLinesEach: number;
}

export const DEFAULT_CAPSULE_LIMITS: EscalationLimits = {
  maxSpecLines: 30,
  maxDiffLines: 60,
  maxErrorLinesEach: 25,
};

function truncateLines(text: string, maxLines: number, keepTail = false): string {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  if (lines.length <= maxLines) {
    return lines.join("\n");
  }
  const omitted = lines.length - maxLines;
  if (keepTail) {
    return [`... (${omitted} lines omitted)`, ...lines.slice(-maxLines)].join("\n");
  }
  return [...lines.slice(0, maxLines), `... (${omitted} lines omitted)`].join("\n");
}

/**
 * Circuit breaker: escalate to Tier-2 surgical lease after 2 consecutive failures
 * on the same gate or review issue.
 */
export function shouldTriggerSurgicalEscalation(
  consecutiveFailures: number,
  maxAllowed: number = DEFAULT_MAX_CONSECUTIVE_FAILURES,
): boolean {
  return consecutiveFailures >= maxAllowed;
}

/**
 * Dual-fuse router separating structural/scope breaches (Upgrade Fuse, zero retries)
 * from gate/review loops (Surgical Fuse, strictly capped at 1 surgical unblock per task).
 */
export function decideFuseTransition(opts: {
  readonly failureKind:
    | "scope_violation"
    | "upgrade_fuse"
    | "gate_failure"
    | "review_reject";
  readonly consecutiveFailures: number;
  readonly surgicalAttemptsUsed: number;
  readonly maxConsecutiveFailures?: number;
  readonly maxSurgicalAttempts?: number;
}): { readonly action: FuseAction; readonly reason: string } {
  if (
    opts.failureKind === "scope_violation" ||
    opts.failureKind === "upgrade_fuse"
  ) {
    return {
      action: "upgrade_fuse",
      reason:
        "Scope or contract boundary breach must escalate immediately to Lead / Track 2 without surgical bypass",
    };
  }

  const maxFailures =
    opts.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
  const maxSurgical =
    opts.maxSurgicalAttempts ?? DEFAULT_MAX_SURGICAL_ATTEMPTS;

  if (opts.consecutiveFailures < maxFailures) {
    return {
      action: "retry_worker",
      reason: `Consecutive failures (${opts.consecutiveFailures}) below surgical threshold (${maxFailures})`,
    };
  }

  if (opts.surgicalAttemptsUsed < maxSurgical) {
    return {
      action: "surgical_fuse",
      reason: `Reached ${opts.consecutiveFailures} consecutive failures; dispatching single capped Tier-2 surgical unblock lease`,
    };
  }

  return {
    action: "needs_human",
    reason: `Surgical unblock cap (${maxSurgical}) exhausted with repeated failures; escalating to human owner`,
  };
}

export function buildFaultCapsule(
  opts: {
    readonly taskId: string;
    readonly worktreePath: string;
    readonly failedGate: string;
    readonly attemptCount: number;
    readonly specExcerpt: string;
    readonly diffExcerpt: string;
    readonly recentErrors: readonly string[];
  },
  limits: EscalationLimits = DEFAULT_CAPSULE_LIMITS,
): FaultCapsule {
  return {
    schemaVersion: "0.1",
    taskId: opts.taskId,
    worktreePath: opts.worktreePath,
    failedGate: opts.failedGate,
    attemptCount: opts.attemptCount,
    specExcerpt: truncateLines(opts.specExcerpt.trim(), limits.maxSpecLines, false),
    diffExcerpt: truncateLines(opts.diffExcerpt.trim(), limits.maxDiffLines, false),
    recentErrors: opts.recentErrors
      .slice(-2)
      .map((err) => truncateLines(err.trim(), limits.maxErrorLinesEach, true)),
    constraints: {
      commitPrefix: "unblock:",
      maxHandoffLines: 5,
    },
  };
}

export function validateHandoffNote(handoffContent: string, maxLines = 5): {
  readonly valid: boolean;
  readonly lineCount: number;
} {
  const nonEmptyLines = handoffContent
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return {
    valid: nonEmptyLines.length > 0 && nonEmptyLines.length <= maxLines,
    lineCount: nonEmptyLines.length,
  };
}
