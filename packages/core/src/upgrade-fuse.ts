import { matchesPathPattern } from "./scope-guard.ts";
import type { ExecutionTrack } from "./types.ts";

export const DEFAULT_CONTRACT_PATHS: readonly string[] = [
  "contracts/**",
  "docs/sprint-0/contracts/**",
  "packages/shared-*/**",
  "migrations/**",
  ".urwork/specs/**",
  "AGENTS.md",
];

export interface UpgradeFuseResult {
  readonly triggered: boolean;
  readonly currentTrack: ExecutionTrack;
  readonly recommendedTrack: ExecutionTrack;
  readonly reasons: readonly string[];
  readonly violatingFiles: readonly string[];
}

/**
 * Deterministic Track 1 / L0 boundary guard (Upgrade Fuse).
 * Immediately suspends lightweight execution and escalates to Track 2 when
 * changes touch protected contracts, shared bases, multiple modules, or >3 files.
 */
export function evaluateUpgradeFuse(opts: {
  readonly track: ExecutionTrack;
  readonly changedFiles: readonly string[];
  readonly maxTrack1Files?: number;
  readonly protectedContractPaths?: readonly string[];
  readonly touchedModulesCount?: number;
}): UpgradeFuseResult {
  if (opts.track === "track-2" || opts.track === "track-0") {
    return {
      triggered: false,
      currentTrack: opts.track,
      recommendedTrack: opts.track,
      reasons: [],
      violatingFiles: [],
    };
  }

  const maxFiles = opts.track === "track-l0" ? 1 : (opts.maxTrack1Files ?? 3);
  const protectedPaths = opts.protectedContractPaths ?? DEFAULT_CONTRACT_PATHS;
  const reasons: string[] = [];
  const violatingFiles = new Set<string>();

  if (opts.changedFiles.length > maxFiles) {
    reasons.push(
      `Changed file count (${opts.changedFiles.length}) exceeds ${opts.track} ceiling (${maxFiles})`,
    );
    for (const file of opts.changedFiles) {
      violatingFiles.add(file);
    }
  }

  for (const file of opts.changedFiles) {
    const matched = protectedPaths.find((rule) => matchesPathPattern(file, rule));
    if (matched) {
      reasons.push(`Protected contract/shared path touched: ${file} (rule: ${matched})`);
      violatingFiles.add(file);
    }
  }

  const modules = opts.touchedModulesCount ?? 1;
  if (modules > 1) {
    reasons.push(
      `Cross-module modification detected (${modules} modules) outside ${opts.track} boundary`,
    );
  }

  const triggered = reasons.length > 0;
  return {
    triggered,
    currentTrack: opts.track,
    recommendedTrack: triggered ? "track-2" : opts.track,
    reasons,
    violatingFiles: Array.from(violatingFiles),
  };
}
