/**
 * Lean Track 2 (L2/L3/S) Gate 0 Static Contract Checker (@urwork/core, zero node:* I/O).
 *
 * Agile by design (anti-waterfall):
 * - L0 / Track 1 / Track 0 return immediately (`skipped: true, passed: true`).
 * - Checks only 3 high-signal structural defects in a single pass:
 *   1. Conservative writeAllowlist overlap across concurrent wave slices (aligned with scope-guard.ts)
 *   2. Deterministic repo-fact gate command checks (non-empty, non-placeholder, relative scripts & package.json scripts)
 *      — PATH availability is strictly warning-only, never blocking GUI-launched MCP servers
 *   3. SPEC duplicate ID definitions and dangling ID references (after stripping code fences & inline code)
 */

import { matchesPathPattern } from "./scope-guard.ts";
import type { ExecutionTrack, TriageLevel } from "./types.ts";

export interface Gate0WaveSlice {
  readonly taskId: string;
  readonly wave?: number;
  readonly writeAllowlist: readonly string[];
}

export interface Gate0RepoCommandFacts {
  /** Known script keys in the nearest package.json (if present). */
  readonly packageScripts?: readonly string[];
  /** Relative script paths confirmed to exist on disk (normalized POSIX, e.g. "scripts/check.sh"). */
  readonly existingRelativeScripts?: readonly string[];
  /** Non-blocking warnings (e.g. PATH executable not visible under minimal GUI PATH). */
  readonly pathWarnings?: readonly string[];
}

export type Gate0ViolationCode =
  | "empty_allowlist"
  | "unbounded_wave_wildcard"
  | "overlapping_write_allowlist"
  | "empty_gate_commands"
  | "placeholder_gate_command"
  | "missing_relative_script"
  | "missing_package_script"
  | "spec_duplicate_id"
  | "spec_dangling_reference";

export interface Gate0Violation {
  readonly check: "allowlist_disjoint" | "gate_commands" | "spec_references";
  readonly code: Gate0ViolationCode;
  readonly message: string;
}

export interface Gate0CheckInput {
  readonly track: ExecutionTrack;
  readonly level?: TriageLevel;
  readonly slices?: readonly Gate0WaveSlice[];
  readonly gateCommands: readonly string[];
  readonly specMarkdown: string;
  readonly repoCommandFacts?: Gate0RepoCommandFacts;
}

export interface Gate0CheckResult {
  readonly skipped: boolean;
  readonly passed: boolean;
  readonly track: ExecutionTrack;
  readonly level: TriageLevel | null;
  readonly definedIds: readonly string[];
  readonly violations: readonly Gate0Violation[];
  readonly warnings: readonly string[];
}

function normalizePosix(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function hasWildcard(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

function staticPrefixBeforeWildcard(pattern: string): string {
  const idx = pattern.search(/[*?]/);
  return idx === -1 ? pattern : pattern.slice(0, idx);
}

/**
 * Conservative allowlist overlap detector consistent with `scope-guard.ts`.
 * Avoids NFA edge cases and never under-reports cross-directory `**` patterns.
 */
export function allowlistPatternsCanOverlap(
  rawA: string,
  rawB: string,
): boolean {
  const a = normalizePosix(rawA.trim());
  const b = normalizePosix(rawB.trim());
  if (!a || !b) return false;

  const wildA = hasWildcard(a);
  const wildB = hasWildcard(b);

  if (!wildA && !wildB) {
    if (a.endsWith("/")) return b.startsWith(a);
    if (b.endsWith("/")) return a.startsWith(b);
    return a === b;
  }
  if (!wildA) return matchesPathPattern(a, b);
  if (!wildB) return matchesPathPattern(b, a);

  const prefA = staticPrefixBeforeWildcard(a);
  const prefB = staticPrefixBeforeWildcard(b);
  return prefA.startsWith(prefB) || prefB.startsWith(prefA);
}

export interface ParsedCommandSegment {
  readonly raw: string;
  readonly executable: string;
  readonly relativeScriptPath?: string;
  readonly packageScriptName?: string;
}

const PLACEHOLDER_RE =
  /^(?:todo|tbd|<[^>]+>|true|:|echo(?:\s+.*)?)$/i;

export function splitShellSegments(command: string): readonly string[] {
  return command
    .split(/(?:&&|\|\||;|\|)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Extracts deterministic command facts from a single shell segment:
 * skips leading `VAR=val` env assignments, identifies relative script paths and
 * `npm|pnpm|yarn run <script>` / `npm test` (skips workspace-targeted `-w` invocations).
 */
export function parseCommandSegment(segment: string): ParsedCommandSegment | null {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) {
    idx += 1;
  }
  const executable = tokens[idx];
  if (!executable) return null;

  const rest = tokens.slice(idx + 1);
  const relativeScriptPath =
    executable.startsWith("./") || executable.startsWith("../")
      ? normalizePosix(executable)
      : undefined;

  let packageScriptName: string | undefined;
  const hasWorkspaceFlag = rest.some(
    (t) => t === "-w" || t === "--workspace" || t === "--workspaces" || t === "--filter",
  );
  if (!hasWorkspaceFlag && (executable === "npm" || executable === "pnpm" || executable === "yarn")) {
    if (rest[0] === "run" && rest[1] && !rest[1].startsWith("-")) {
      packageScriptName = rest[1];
    } else if (rest[0] === "test") {
      packageScriptName = "test";
    }
  }

  return {
    raw: segment.trim(),
    executable,
    ...(relativeScriptPath ? { relativeScriptPath } : {}),
    ...(packageScriptName ? { packageScriptName } : {}),
  };
}

function stripMarkdownCode(md: string): string {
  const lines = md.replaceAll("\r\n", "\n").split("\n");
  const kept: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar === null) {
      const open = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (open?.[1]) {
        fenceChar = open[1][0]!;
        fenceLen = open[1].length;
        kept.push("");
        continue;
      }
      // Strip inline code spans (`...`).
      kept.push(line.replace(/`[^`]*`/g, ""));
    } else {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (close?.[1] && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = null;
      }
      kept.push("");
    }
  }
  return kept.join("\n");
}

const SPEC_DEF_LINE_RE =
  /^\s*(?:[-*+]\s+|#{1,6}\s+)?(?:\*\*)?((?:AC|REQ|R)-\d+)(?:\*\*)?\s*[:：]/;
const SPEC_REF_RE = /\b((?:AC|REQ|R)-\d+)\b/g;

export function extractDefinedSpecIds(specMarkdown: string): readonly string[] {
  const stripped = stripMarkdownCode(specMarkdown);
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const line of stripped.split("\n")) {
    const m = line.match(SPEC_DEF_LINE_RE);
    if (m?.[1] && !seen.has(m[1])) {
      seen.add(m[1]);
      ids.push(m[1]);
    }
  }
  return ids;
}

export function runGate0StaticCheck(input: Gate0CheckInput): Gate0CheckResult {
  const level = input.level ?? null;
  if (input.track !== "track-2" || level === "L0" || level === "L1") {
    return {
      skipped: true,
      passed: true,
      track: input.track,
      level,
      definedIds: [],
      violations: [],
      warnings: [],
    };
  }

  const violations: Gate0Violation[] = [];
  const warnings: string[] = [...(input.repoCommandFacts?.pathWarnings ?? [])];

  // 1. Concurrent wave allowlist disjointness (when wave slices are provided).
  const slices = input.slices ?? [];
  const byWave = new Map<number, Gate0WaveSlice[]>();
  for (const slice of slices) {
    const wave = slice.wave ?? 1;
    const list = byWave.get(wave) ?? [];
    list.push(slice);
    byWave.set(wave, list);
  }

  for (const [wave, waveSlices] of byWave.entries()) {
    if (waveSlices.length <= 1) continue;
    for (const s of waveSlices) {
      if (s.writeAllowlist.length === 0) {
        violations.push({
          check: "allowlist_disjoint",
          code: "empty_allowlist",
          message: `Wave ${wave} task '${s.taskId}' has an empty writeAllowlist.`,
        });
      } else if (s.writeAllowlist.some((p) => normalizePosix(p) === "**" || normalizePosix(p) === "*")) {
        violations.push({
          check: "allowlist_disjoint",
          code: "unbounded_wave_wildcard",
          message: `Wave ${wave} task '${s.taskId}' uses unbounded wildcard in a concurrent wave.`,
        });
      }
    }

    for (let i = 0; i < waveSlices.length; i += 1) {
      for (let j = i + 1; j < waveSlices.length; j += 1) {
        const a = waveSlices[i]!;
        const b = waveSlices[j]!;
        let overlapped = false;
        for (const patA of a.writeAllowlist) {
          for (const patB of b.writeAllowlist) {
            if (allowlistPatternsCanOverlap(patA, patB)) {
              violations.push({
                check: "allowlist_disjoint",
                code: "overlapping_write_allowlist",
                message: `Wave ${wave} allowlist overlap between '${a.taskId}' (${patA}) and '${b.taskId}' (${patB}).`,
              });
              overlapped = true;
              break;
            }
          }
          if (overlapped) break;
        }
      }
    }
  }

  // 2. Deterministic repo-fact gate command checks.
  const cleanedCommands = input.gateCommands
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  if (cleanedCommands.length === 0) {
    violations.push({
      check: "gate_commands",
      code: "empty_gate_commands",
      message: "Track 2 Gate 0 requires at least one executable 0-Token gate command.",
    });
  } else {
    const knownScripts = input.repoCommandFacts?.packageScripts
      ? new Set(input.repoCommandFacts.packageScripts)
      : undefined;
    const knownRelScripts = input.repoCommandFacts?.existingRelativeScripts
      ? new Set(input.repoCommandFacts.existingRelativeScripts.map(normalizePosix))
      : undefined;

    for (const cmd of cleanedCommands) {
      const segments = splitShellSegments(cmd);
      if (segments.length === 0 || segments.every((s) => PLACEHOLDER_RE.test(s))) {
        violations.push({
          check: "gate_commands",
          code: "placeholder_gate_command",
          message: `Gate command '${cmd}' is a placeholder or no-op.`,
        });
        continue;
      }

      for (const seg of segments) {
        const parsed = parseCommandSegment(seg);
        if (!parsed) continue;
        if (parsed.relativeScriptPath && knownRelScripts && !knownRelScripts.has(parsed.relativeScriptPath)) {
          violations.push({
            check: "gate_commands",
            code: "missing_relative_script",
            message: `Gate command script '${parsed.relativeScriptPath}' does not exist in the repository.`,
          });
        }
        if (parsed.packageScriptName && knownScripts && !knownScripts.has(parsed.packageScriptName)) {
          violations.push({
            check: "gate_commands",
            code: "missing_package_script",
            message: `Gate command '${seg}' references undefined package.json script '${parsed.packageScriptName}'.`,
          });
        }
      }
    }
  }

  // 3. SPEC duplicate ID definitions & dangling ID references (code-stripped).
  const stripped = stripMarkdownCode(input.specMarkdown);
  const defined = new Set<string>();
  const definedList: string[] = [];
  const referenced = new Set<string>();

  for (const line of stripped.split("\n")) {
    const defMatch = line.match(SPEC_DEF_LINE_RE);
    let restOfLine = line;
    if (defMatch?.[1]) {
      const id = defMatch[1];
      if (defined.has(id)) {
        violations.push({
          check: "spec_references",
          code: "spec_duplicate_id",
          message: `Duplicate SPEC definition for '${id}'.`,
        });
      } else {
        defined.add(id);
        definedList.push(id);
      }
      restOfLine = line.slice(defMatch[0].length);
    }

    for (const refMatch of restOfLine.matchAll(SPEC_REF_RE)) {
      if (refMatch[1]) {
        referenced.add(refMatch[1]);
      }
    }
  }

  for (const refId of referenced) {
    if (!defined.has(refId)) {
      violations.push({
        check: "spec_references",
        code: "spec_dangling_reference",
        message: `SPEC references '${refId}' without a corresponding definition.`,
      });
    }
  }

  return {
    skipped: false,
    passed: violations.length === 0,
    track: input.track,
    level,
    definedIds: definedList,
    violations,
    warnings,
  };
}
