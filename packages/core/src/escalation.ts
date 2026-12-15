import type { FaultCapsule } from "./types.ts";

export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 2;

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
