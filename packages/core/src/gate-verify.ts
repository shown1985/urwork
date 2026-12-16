/**
 * 0-Token Zero-Trust Review Receipt Verifier (@urwork/core, strictly zero node:* I/O).
 *
 * Verifies reviewer receipts produced over stdout JSON (or file fallback) across
 * software, medical, and office domains:
 * - Fail-closed cross-family check (Builder != Reviewer)
 * - Empty diff rejection & HEAD SHA binding
 * - In-hunk `witness` quote verification (proves the reviewer inspected actual diff hunks)
 * - Blocking anchor verification supporting:
 *     - head-side edits (+/- line tolerance, whitespace-normalized quote)
 *     - base-side deletion bugs (`side: "base"`)
 *     - ripple breakage in unchanged files (`via: { file, line }` inside a changed hunk)
 *     - missing-implementation findings anchored to the SPEC snapshot
 * - Strict fault attribution: `reviewer_fault` vs `author_rejected` vs `approved`
 */

import { fnv1a64Hex } from "./compiler.ts";
import { checkCrossFamily, type CrossFamilyCheckResult } from "./cross-family.ts";
import type { ReviewVerdict, TriageLevel } from "./types.ts";

export type FindingSeverity = "blocking" | "note";
export type AnchorSide = "head" | "base";

export interface ReviewRippleVia {
  readonly file: string;
  readonly line: number;
}

export interface ReviewFinding {
  readonly severity: FindingSeverity;
  readonly file: string;
  /** 1-based inclusive [startLine, endLine]; required for multi-line blocking findings. */
  readonly lines?: readonly [number, number];
  /** Verbatim excerpt verified with whitespace stripping and +/- lineTolerance. */
  readonly quote?: string;
  /** Defaults to "head"; set to "base" when anchoring deleted code/rows. */
  readonly side?: AnchorSide;
  /** Required when anchoring a ripple defect in a tracked file outside changedFiles. */
  readonly via?: ReviewRippleVia;
  readonly summary: string;
}

export interface ReviewWitness {
  readonly file: string;
  readonly line: number;
  readonly quote: string;
  /** Required on L2/L3/S when SPEC defines explicit AC identifiers. */
  readonly ac?: string;
  /** Defaults to "head"; set to "base" for pure-deletion files. */
  readonly side?: AnchorSide;
}

export interface ReviewReceipt {
  readonly verdict: ReviewVerdict;
  readonly headSha: string;
  readonly findings: readonly ReviewFinding[];
  readonly witness?: readonly ReviewWitness[];
}

export interface VirtualFileEntry {
  /** UTF-8 text content from git object storage, or null if binary. */
  readonly content: string | null;
}

export interface DiffHunkSpec {
  readonly file: string;
  readonly newRanges: readonly (readonly [number, number])[];
  readonly oldRanges: readonly (readonly [number, number])[];
  readonly addedLines: number;
  readonly deletedLines: number;
  readonly deletedFile?: boolean;
}

export type GateVerifyErrorCode =
  | "receipt_missing"
  | "malformed_receipt"
  | "cross_family_violation"
  | "empty_diff_rejected"
  | "workspace_mutated"
  | "head_sha_mismatch"
  | "spec_drifted"
  | "handoff_drifted"
  | "verdict_contradiction"
  | "witness_missing"
  | "witness_file_missing"
  | "witness_outside_hunk"
  | "witness_quote_too_short"
  | "witness_quote_mismatch"
  | "missing_ac_verification"
  | "finding_file_missing"
  | "finding_binary_unsupported"
  | "finding_file_out_of_scope"
  | "finding_via_invalid"
  | "finding_lines_invalid"
  | "finding_quote_too_short"
  | "finding_quote_mismatch";

export interface GateVerifyViolation {
  readonly code: GateVerifyErrorCode;
  readonly message: string;
  readonly findingIndex?: number;
  readonly witnessIndex?: number;
}

export interface VerifyReviewInput {
  /** Raw JSON string OR full agent stdout containing a fenced ```json block. */
  readonly rawReceiptText: string | null | undefined;
  readonly level: TriageLevel;
  readonly currentHeadSha: string;
  readonly changedFiles: readonly string[];
  readonly diffHunks: readonly DiffHunkSpec[];
  /** Files read from `git show HEAD:<path>` (plus virtual spec snapshot if inline). */
  readonly headFiles: Readonly<Record<string, VirtualFileEntry>>;
  /** Files read from `git show <base>:<path>` for base-side deletion anchors. */
  readonly baseFiles?: Readonly<Record<string, VirtualFileEntry>>;
  readonly specPath?: string;
  readonly expectedAcIds?: readonly string[];
  readonly expectedSpecHash?: string;
  readonly actualSpecHash?: string;
  readonly expectedHandoffHash?: string;
  readonly actualHandoffHash?: string;
  readonly workspaceMutated: boolean;
  readonly mutatedFiles?: readonly string[];
  readonly authorModel?: string;
  readonly reviewerModel?: string;
  readonly lineTolerance?: number;
  readonly maxQuoteSpanLines?: number;
  readonly minQuoteNonWsChars?: number;
  readonly maxWitnessFiles?: number;
}

export interface VerifyReviewResult {
  /** True iff the reviewer followed protocol and all cited anchors are real. */
  readonly integrityPassed: boolean;
  /** True iff integrityPassed === true AND recomputedVerdict === "PASS". */
  readonly reviewApproved: boolean;
  /** Strict fault attribution: reviewer_fault never burns Builder retry/surgical budget. */
  readonly outcome: "approved" | "author_rejected" | "reviewer_fault";
  readonly receipt?: ReviewReceipt;
  readonly recomputedVerdict?: ReviewVerdict;
  readonly blockingCount: number;
  readonly noteCount: number;
  readonly crossFamily?: CrossFamilyCheckResult;
  readonly violations: readonly GateVerifyViolation[];
}

function normalizePosix(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function stripWs(text: string): string {
  return text.replace(/\s+/g, "");
}

export function computeContentHash(text: string): string {
  return fnv1a64Hex(text.replaceAll("\r\n", "\n").trim());
}

/**
 * Extracts review receipt JSON from either direct JSON text or the last fenced
 * ```json ... ``` block in agent stdout (agent-agnostic, works in read-only sandboxes).
 */
export function extractReviewReceiptJson(
  rawText: string | null | undefined,
): string | null {
  if (!rawText) return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const fencedMatches = Array.from(
    trimmed.matchAll(/```(?:json)?\s*\r?\n([\s\S]*?)```/gi),
  );
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    const candidate = fencedMatches[i]?.[1]?.trim();
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return candidate;
      }
    } catch {
      // Keep scanning earlier blocks.
    }
  }

  // Try raw JSON directly.
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed;
  }

  return null;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

export function parseReviewReceipt(
  rawText: string | null | undefined,
):
  | { readonly ok: true; readonly receipt: ReviewReceipt }
  | { readonly ok: false; readonly code: "receipt_missing" | "malformed_receipt"; readonly error: string } {
  const extracted = extractReviewReceiptJson(rawText);
  if (!extracted) {
    return {
      ok: false,
      code: "receipt_missing",
      error:
        "Reviewer produced no JSON receipt (ensure stdout outputs a fenced ```json block or receipt file is readable).",
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(extracted);
  } catch (err) {
    return {
      ok: false,
      code: "malformed_receipt",
      error: `Failed to parse review receipt JSON: ${(err as Error).message}`,
    };
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      code: "malformed_receipt",
      error: "Review receipt must be a JSON object.",
    };
  }

  const obj = raw as Record<string, unknown>;
  const verdict = obj.verdict;
  if (verdict !== "PASS" && verdict !== "REJECT") {
    return {
      ok: false,
      code: "malformed_receipt",
      error: `Invalid verdict '${String(verdict)}'; expected 'PASS' or 'REJECT'.`,
    };
  }

  const headSha = obj.headSha;
  if (typeof headSha !== "string" || !/^[0-9a-f]{7,40}$/i.test(headSha.trim())) {
    return {
      ok: false,
      code: "malformed_receipt",
      error: "Review receipt requires a valid git commit SHA in 'headSha'.",
    };
  }

  if (!Array.isArray(obj.findings)) {
    return {
      ok: false,
      code: "malformed_receipt",
      error: "Review receipt requires 'findings' array.",
    };
  }

  const findings: ReviewFinding[] = [];
  for (let i = 0; i < obj.findings.length; i += 1) {
    const item = obj.findings[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return {
        ok: false,
        code: "malformed_receipt",
        error: `findings[${i}] must be an object.`,
      };
    }
    const f = item as Record<string, unknown>;
    if (f.severity !== "blocking" && f.severity !== "note") {
      return {
        ok: false,
        code: "malformed_receipt",
        error: `findings[${i}].severity must be 'blocking' or 'note'.`,
      };
    }
    if (typeof f.file !== "string" || f.file.trim().length === 0) {
      return {
        ok: false,
        code: "malformed_receipt",
        error: `findings[${i}].file must be a non-empty string.`,
      };
    }
    if (typeof f.summary !== "string" || f.summary.trim().length === 0) {
      return {
        ok: false,
        code: "malformed_receipt",
        error: `findings[${i}].summary must be a non-empty string.`,
      };
    }

    let lines: readonly [number, number] | undefined;
    if (f.lines !== undefined) {
      if (
        !Array.isArray(f.lines) ||
        f.lines.length !== 2 ||
        !isPositiveInt(f.lines[0]) ||
        !isPositiveInt(f.lines[1])
      ) {
        return {
          ok: false,
          code: "malformed_receipt",
          error: `findings[${i}].lines must be [startLine, endLine] of positive integers.`,
        };
      }
      lines = [f.lines[0], f.lines[1]];
    }

    let side: AnchorSide | undefined;
    if (f.side !== undefined) {
      if (f.side !== "head" && f.side !== "base") {
        return {
          ok: false,
          code: "malformed_receipt",
          error: `findings[${i}].side must be 'head' or 'base'.`,
        };
      }
      side = f.side;
    }

    let via: ReviewRippleVia | undefined;
    if (f.via !== undefined) {
      if (
        !f.via ||
        typeof f.via !== "object" ||
        Array.isArray(f.via) ||
        typeof (f.via as Record<string, unknown>).file !== "string" ||
        ((f.via as Record<string, unknown>).file as string).trim().length === 0 ||
        !isPositiveInt((f.via as Record<string, unknown>).line)
      ) {
        return {
          ok: false,
          code: "malformed_receipt",
          error: `findings[${i}].via must be { file: string, line: positiveInt }.`,
        };
      }
      const viaObj = f.via as { file: string; line: number };
      via = { file: normalizePosix(viaObj.file.trim()), line: viaObj.line };
    }

    const quote =
      typeof f.quote === "string" && f.quote.trim().length > 0
        ? f.quote
        : undefined;

    findings.push({
      severity: f.severity,
      file: normalizePosix(f.file.trim()),
      ...(lines ? { lines } : {}),
      ...(quote !== undefined ? { quote } : {}),
      ...(side ? { side } : {}),
      ...(via ? { via } : {}),
      summary: f.summary.trim(),
    });
  }

  let witness: ReviewWitness[] | undefined;
  if (obj.witness !== undefined) {
    if (!Array.isArray(obj.witness)) {
      return {
        ok: false,
        code: "malformed_receipt",
        error: "Review receipt 'witness' must be an array when provided.",
      };
    }
    witness = [];
    for (let i = 0; i < obj.witness.length; i += 1) {
      const item = obj.witness[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return {
          ok: false,
          code: "malformed_receipt",
          error: `witness[${i}] must be an object.`,
        };
      }
      const w = item as Record<string, unknown>;
      if (typeof w.file !== "string" || w.file.trim().length === 0) {
        return {
          ok: false,
          code: "malformed_receipt",
          error: `witness[${i}].file must be a non-empty string.`,
        };
      }
      if (!isPositiveInt(w.line)) {
        return {
          ok: false,
          code: "malformed_receipt",
          error: `witness[${i}].line must be a positive integer.`,
        };
      }
      if (typeof w.quote !== "string" || w.quote.trim().length === 0) {
        return {
          ok: false,
          code: "malformed_receipt",
          error: `witness[${i}].quote must be a non-empty string.`,
        };
      }
      let side: AnchorSide | undefined;
      if (w.side !== undefined) {
        if (w.side !== "head" && w.side !== "base") {
          return {
            ok: false,
            code: "malformed_receipt",
            error: `witness[${i}].side must be 'head' or 'base'.`,
          };
        }
        side = w.side;
      }
      const ac =
        typeof w.ac === "string" && w.ac.trim().length > 0
          ? w.ac.trim()
          : undefined;
      witness.push({
        file: normalizePosix(w.file.trim()),
        line: w.line,
        quote: w.quote,
        ...(ac ? { ac } : {}),
        ...(side ? { side } : {}),
      });
    }
  }

  return {
    ok: true,
    receipt: {
      verdict,
      headSha: headSha.trim(),
      findings,
      ...(witness ? { witness } : {}),
    },
  };
}

function lineInRanges(
  line: number,
  ranges: readonly (readonly [number, number])[],
  tolerance = 0,
): boolean {
  return ranges.some(([start, end]) => line >= start - tolerance && line <= end + tolerance);
}

function quoteMatchesWindow(
  content: string,
  startLine: number,
  endLine: number,
  quote: string,
  tolerance: number,
): boolean {
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  const lo = Math.max(1, startLine - tolerance);
  const hi = Math.min(lines.length, endLine + tolerance);
  const windowText = lines.slice(lo - 1, hi).join("\n");
  return stripWs(windowText).includes(stripWs(quote));
}

function lookupFile(
  map: Readonly<Record<string, VirtualFileEntry>> | undefined,
  relPath: string,
): VirtualFileEntry | undefined {
  if (!map) return undefined;
  const norm = normalizePosix(relPath);
  if (norm in map) return map[norm];
  for (const [k, v] of Object.entries(map)) {
    if (normalizePosix(k) === norm) return v;
  }
  return undefined;
}

export function verifyReviewReceipt(input: VerifyReviewInput): VerifyReviewResult {
  const violations: GateVerifyViolation[] = [];
  const lineTolerance = input.lineTolerance ?? 3;
  const maxQuoteSpanLines = input.maxQuoteSpanLines ?? 120;
  const minQuoteNonWsChars = input.minQuoteNonWsChars ?? 6;
  const maxWitnessFiles = input.maxWitnessFiles ?? 3;

  // 1. Fail-closed cross-family separation (never optional).
  let crossFamily: CrossFamilyCheckResult | undefined;
  if (!input.authorModel?.trim() || !input.reviewerModel?.trim()) {
    violations.push({
      code: "cross_family_violation",
      message:
        "Both authorModel and reviewerModel are required for zero-trust cross-family verification.",
    });
  } else {
    crossFamily = checkCrossFamily({
      authorRole: "author",
      authorModel: input.authorModel,
      reviewerRole: "reviewer",
      reviewerModel: input.reviewerModel,
    });
    if (!crossFamily.passed) {
      violations.push({
        code: "cross_family_violation",
        message: crossFamily.reason,
      });
    }
  }

  // 2. Empty diff fail-closed.
  const normChanged = Array.from(
    new Set(input.changedFiles.map(normalizePosix).filter(Boolean)),
  );
  if (normChanged.length === 0) {
    violations.push({
      code: "empty_diff_rejected",
      message:
        "Changed file list is empty; refusing to verify or approve a review against an empty diff.",
    });
  }

  // 3. Read-only workspace integrity & runtime-tracked SPEC/HANDOFF drift.
  if (input.workspaceMutated) {
    violations.push({
      code: "workspace_mutated",
      message: `Reviewer mutated tracked workspace state or HEAD: ${(input.mutatedFiles ?? []).join(", ") || "unknown mutation"}.`,
    });
  }
  if (
    input.expectedSpecHash &&
    input.actualSpecHash &&
    input.expectedSpecHash !== input.actualSpecHash
  ) {
    violations.push({
      code: "spec_drifted",
      message: "SPEC content changed during review session.",
    });
  }
  if (
    input.expectedHandoffHash &&
    input.actualHandoffHash &&
    input.expectedHandoffHash !== input.actualHandoffHash
  ) {
    violations.push({
      code: "handoff_drifted",
      message: "HANDOFF.md content changed during review session.",
    });
  }

  // 4. Parse receipt.
  const parsed = parseReviewReceipt(input.rawReceiptText);
  if (!parsed.ok) {
    violations.push({ code: parsed.code, message: parsed.error });
    return {
      integrityPassed: false,
      reviewApproved: false,
      outcome: "reviewer_fault",
      blockingCount: 0,
      noteCount: 0,
      ...(crossFamily ? { crossFamily } : {}),
      violations,
    };
  }

  const receipt = parsed.receipt;
  const blockingFindings = receipt.findings.filter((f) => f.severity === "blocking");
  const noteCount = receipt.findings.length - blockingFindings.length;
  const recomputedVerdict: ReviewVerdict =
    blockingFindings.length === 0 ? "PASS" : "REJECT";

  // 5. Commit SHA binding (supports full 40-char SHA or unambiguous prefix match).
  const expectedSha = input.currentHeadSha.trim().toLowerCase();
  const declaredSha = receipt.headSha.trim().toLowerCase();
  if (
    expectedSha.length > 0 &&
    declaredSha !== expectedSha &&
    !(declaredSha.length >= 7 && expectedSha.startsWith(declaredSha))
  ) {
    violations.push({
      code: "head_sha_mismatch",
      message: `Receipt headSha '${receipt.headSha}' does not match current HEAD '${input.currentHeadSha}'.`,
    });
  }

  // 6. Verdict self-consistency.
  if (receipt.verdict !== recomputedVerdict) {
    violations.push({
      code: "verdict_contradiction",
      message: `Declared verdict '${receipt.verdict}' contradicts blocking count (${blockingFindings.length} -> '${recomputedVerdict}').`,
    });
  }

  // Index diff hunks by normalized file path.
  const hunkByFile = new Map<string, DiffHunkSpec>();
  for (const h of input.diffHunks) {
    hunkByFile.set(normalizePosix(h.file), h);
  }
  const changedSet = new Set(normChanged);
  const normSpecPath = input.specPath ? normalizePosix(input.specPath) : undefined;
  const directAllowedFiles = new Set<string>([
    ...normChanged,
    "AGENTS.md",
    ".urwork/HANDOFF.md",
    ...(normSpecPath ? [normSpecPath] : []),
  ]);

  // 7. Verify every blocking finding physically against git object text.
  for (let i = 0; i < receipt.findings.length; i += 1) {
    const f = receipt.findings[i]!;
    if (f.severity !== "blocking") continue;

    const side: AnchorSide = f.side ?? "head";
    const fileMap = side === "base" ? input.baseFiles : input.headFiles;

    // Scope check: directly allowed OR ripple defect with valid `via` inside a changed hunk.
    if (!directAllowedFiles.has(f.file)) {
      if (!f.via) {
        violations.push({
          code: "finding_file_out_of_scope",
          message: `findings[${i}] references unchanged file '${f.file}' without a 'via' link to a changed hunk.`,
          findingIndex: i,
        });
      } else {
        const viaHunk = hunkByFile.get(f.via.file);
        const viaValid =
          changedSet.has(f.via.file) &&
          viaHunk !== undefined &&
          (lineInRanges(f.via.line, viaHunk.newRanges, lineTolerance) ||
            lineInRanges(f.via.line, viaHunk.oldRanges, lineTolerance));
        if (!viaValid) {
          violations.push({
            code: "finding_via_invalid",
            message: `findings[${i}].via (${f.via.file}:${f.via.line}) does not point to a changed diff hunk.`,
            findingIndex: i,
          });
        }
      }
    }

    const entry = lookupFile(fileMap, f.file);
    if (!entry) {
      violations.push({
        code: "finding_file_missing",
        message: `findings[${i}] file '${f.file}' not found on ${side} side.`,
        findingIndex: i,
      });
      continue;
    }

    if (entry.content === null) {
      violations.push({
        code: "finding_binary_unsupported",
        message: `findings[${i}] points to binary file '${f.file}'; anchor blocking findings to a UTF-8 derived artifact instead.`,
        findingIndex: i,
      });
      continue;
    }

    const lines = entry.content.replaceAll("\r\n", "\n").split("\n");
    const totalLines = lines.length;
    const strippedQuote = stripWs(f.quote ?? "");
    const effectiveMinChars = Math.min(minQuoteNonWsChars, stripWs(entry.content).length);

    if (strippedQuote.length < Math.max(1, effectiveMinChars)) {
      violations.push({
        code: "finding_quote_too_short",
        message: `findings[${i}].quote must contain at least ${Math.max(1, effectiveMinChars)} non-whitespace characters.`,
        findingIndex: i,
      });
      continue;
    }

    if (totalLines === 1) {
      if (!stripWs(entry.content).includes(strippedQuote)) {
        violations.push({
          code: "finding_quote_mismatch",
          message: `findings[${i}].quote not found in single-line file '${f.file}' (${side}).`,
          findingIndex: i,
        });
      }
      continue;
    }

    if (!f.lines) {
      violations.push({
        code: "finding_lines_invalid",
        message: `findings[${i}] requires 'lines: [start, end]' for multi-line file '${f.file}'.`,
        findingIndex: i,
      });
      continue;
    }

    const [startLine, endLine] = f.lines;
    if (
      startLine < 1 ||
      endLine < startLine ||
      endLine > totalLines ||
      endLine - startLine + 1 > maxQuoteSpanLines
    ) {
      violations.push({
        code: "finding_lines_invalid",
        message: `findings[${i}].lines [${startLine}, ${endLine}] out of bounds for '${f.file}' (1..${totalLines}, max span ${maxQuoteSpanLines}).`,
        findingIndex: i,
      });
      continue;
    }

    if (!quoteMatchesWindow(entry.content, startLine, endLine, f.quote ?? "", lineTolerance)) {
      violations.push({
        code: "finding_quote_mismatch",
        message: `findings[${i}].quote not found within ${f.file}:${startLine}-${endLine} (±${lineTolerance} lines, ${side} side).`,
        findingIndex: i,
      });
    }
  }

  // 8. Witness verification (mandatory on PASS; proves reviewer actually opened changed diff hunks).
  const witnessList = receipt.witness ?? [];
  const validWitnessFiles = new Set<string>();
  const verifiedAcIds = new Set<string>();
  const requiresAcMapping =
    input.level === "L2" || input.level === "L3" || input.level === "S";

  if (recomputedVerdict === "PASS" || witnessList.length > 0) {
    for (let i = 0; i < witnessList.length; i += 1) {
      const w = witnessList[i]!;
      const side: AnchorSide = w.side ?? "head";
      const fileMap = side === "base" ? input.baseFiles : input.headFiles;
      const entry = lookupFile(fileMap, w.file);

      if (!entry || entry.content === null) {
        violations.push({
          code: "witness_file_missing",
          message: `witness[${i}] file '${w.file}' not found as UTF-8 text on ${side} side.`,
          witnessIndex: i,
        });
        continue;
      }

      const lines = entry.content.replaceAll("\r\n", "\n").split("\n");
      if (w.line < 1 || w.line > lines.length) {
        violations.push({
          code: "witness_outside_hunk",
          message: `witness[${i}] line ${w.line} out of bounds for '${w.file}' (1..${lines.length}).`,
          witnessIndex: i,
        });
        continue;
      }

      const strippedQuote = stripWs(w.quote);
      const minWitnessChars = Math.min(4, stripWs(entry.content).length);
      if (strippedQuote.length < Math.max(1, minWitnessChars)) {
        violations.push({
          code: "witness_quote_too_short",
          message: `witness[${i}].quote must contain at least ${Math.max(1, minWitnessChars)} non-whitespace characters.`,
          witnessIndex: i,
        });
        continue;
      }

      if (!quoteMatchesWindow(entry.content, w.line, w.line, w.quote, lineTolerance)) {
        violations.push({
          code: "witness_quote_mismatch",
          message: `witness[${i}].quote not found near ${w.file}:${w.line} (±${lineTolerance} lines, ${side} side).`,
          witnessIndex: i,
        });
        continue;
      }

      const hunk = hunkByFile.get(w.file);
      const targetRanges = hunk
        ? side === "base"
          ? hunk.oldRanges
          : hunk.newRanges
        : [];
      const inHunk = hunk !== undefined && lineInRanges(w.line, targetRanges, 0);

      if (inHunk) {
        validWitnessFiles.add(w.file);
        if (w.ac) verifiedAcIds.add(w.ac);
      } else if (w.ac && requiresAcMapping) {
        // On L2/L3/S, an AC anchor may point to a verified non-hunk line in a tracked file,
        // as long as the changed-hunk file coverage below is ALSO satisfied.
        verifiedAcIds.add(w.ac);
      } else {
        violations.push({
          code: "witness_outside_hunk",
          message: `witness[${i}] (${w.file}:${w.line}, ${side}) does not fall inside a changed diff hunk.`,
          witnessIndex: i,
        });
      }
    }

    if (recomputedVerdict === "PASS") {
      // Determine up to top `maxWitnessFiles` changed text files by diff churn.
      const requiredWitnessFiles = [...input.diffHunks]
        .filter((h) => {
          const norm = normalizePosix(h.file);
          if (!changedSet.has(norm)) return false;
          const hasTextHead = lookupFile(input.headFiles, norm)?.content !== null &&
            lookupFile(input.headFiles, norm) !== undefined;
          const hasTextBase = lookupFile(input.baseFiles, norm)?.content !== null &&
            lookupFile(input.baseFiles, norm) !== undefined;
          return (h.newRanges.length > 0 && hasTextHead) || (h.oldRanges.length > 0 && hasTextBase);
        })
        .sort((a, b) => {
          const diff =
            b.addedLines + b.deletedLines - (a.addedLines + a.deletedLines);
          return diff !== 0 ? diff : a.file.localeCompare(b.file);
        })
        .slice(0, maxWitnessFiles)
        .map((h) => normalizePosix(h.file));

      const missingFiles = requiredWitnessFiles.filter(
        (f) => !validWitnessFiles.has(f),
      );
      if (missingFiles.length > 0) {
        violations.push({
          code: "witness_missing",
          message: `PASS receipt missing in-hunk witness quote for changed file(s): ${missingFiles.join(", ")}.`,
        });
      } else if (requiredWitnessFiles.length === 0 && validWitnessFiles.size === 0) {
        violations.push({
          code: "witness_missing",
          message:
            "PASS receipt has no verifiable UTF-8 in-hunk witness (ensure changed text or derived artifact hunks are witnessed).",
        });
      }

      if (requiresAcMapping && input.expectedAcIds && input.expectedAcIds.length > 0) {
        const missingAcs = input.expectedAcIds.filter(
          (ac) => !verifiedAcIds.has(ac),
        );
        if (missingAcs.length > 0) {
          violations.push({
            code: "missing_ac_verification",
            message: `${input.level} PASS receipt missing witness 'ac' mapping for: ${missingAcs.join(", ")}.`,
          });
        }
      }
    }
  }

  const integrityPassed = violations.length === 0;
  const reviewApproved = integrityPassed && recomputedVerdict === "PASS";
  const outcome = !integrityPassed
    ? "reviewer_fault"
    : recomputedVerdict === "PASS"
      ? "approved"
      : "author_rejected";

  return {
    integrityPassed,
    reviewApproved,
    outcome,
    receipt,
    recomputedVerdict,
    blockingCount: blockingFindings.length,
    noteCount,
    ...(crossFamily ? { crossFamily } : {}),
    violations,
  };
}
