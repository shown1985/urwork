import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  extractReviewReceiptJson,
  verifyReviewReceipt,
  type DiffHunkSpec,
} from "@urwork/core";

const HEAD_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4";
const sampleHeadFile = [
  "export function applyDiscount(total: number, discount: number): number {",
  "  if (discount < 0) throw new Error('negative');",
  "  if (discount > total) return total;",
  "  return total - discount;",
  "}",
].join("\n");

const sampleBaseFile = [
  "export function applyDiscount(total: number, discount: number): number {",
  "  if (!Number.isFinite(total)) throw new Error('nan');",
  "  return total - discount;",
  "}",
].join("\n");

const sampleCallerFile = [
  "import { applyDiscount } from './price.ts';",
  "export function checkout(t: number) {",
  "  return applyDiscount(t, 10);",
  "}",
].join("\n");

const sampleHunks: readonly DiffHunkSpec[] = [
  {
    file: "src/price.ts",
    newRanges: [[2, 3]],
    oldRanges: [[2, 2]],
    addedLines: 2,
    deletedLines: 1,
  },
];

describe("@urwork/core zero-trust gate-verify", () => {
  it("extracts last fenced JSON block from agent stdout and approves valid in-hunk PASS receipt", () => {
    const stdout = [
      "Checked src/price.ts diff hunks.",
      "```json",
      '{"note":"ignore earlier snippet"}',
      "```",
      "Final receipt:",
      "```json",
      JSON.stringify({
        verdict: "PASS",
        headSha: HEAD_SHA,
        findings: [],
        witness: [
          {
            file: "src/price.ts",
            line: 3,
            quote: "if (discount > total) return total;",
          },
        ],
      }),
      "```",
    ].join("\n");

    assert.ok(extractReviewReceiptJson(stdout)?.includes('"PASS"'));

    const res = verifyReviewReceipt({
      rawReceiptText: stdout,
      level: "L1",
      currentHeadSha: HEAD_SHA,
      changedFiles: ["src/price.ts"],
      diffHunks: sampleHunks,
      headFiles: { "src/price.ts": { content: sampleHeadFile } },
      baseFiles: { "src/price.ts": { content: sampleBaseFile } },
      workspaceMutated: false,
      authorModel: "gemini-4-carbon",
      reviewerModel: "claude-opus-5-5",
    });

    assert.equal(res.integrityPassed, true);
    assert.equal(res.reviewApproved, true);
    assert.equal(res.outcome, "approved");
    assert.equal(res.violations.length, 0);
  });

  it("rejects rubber-stamp PASS when witness is missing, outside hunk, or missing L2/L3/S AC mapping", () => {
    // Witness points to line 1 (outside hunk [2,3]).
    const outsideHunk = verifyReviewReceipt({
      rawReceiptText: JSON.stringify({
        verdict: "PASS",
        headSha: HEAD_SHA,
        findings: [],
        witness: [
          {
            file: "src/price.ts",
            line: 1,
            quote: "export function applyDiscount",
          },
        ],
      }),
      level: "L1",
      currentHeadSha: HEAD_SHA,
      changedFiles: ["src/price.ts"],
      diffHunks: sampleHunks,
      headFiles: { "src/price.ts": { content: sampleHeadFile } },
      workspaceMutated: false,
      authorModel: "gemini-4-carbon",
      reviewerModel: "claude-opus-5-5",
    });
    assert.equal(outsideHunk.outcome, "reviewer_fault");
    assert.ok(outsideHunk.violations.some((v) => v.code === "witness_outside_hunk"));

    // Level S requires expectedAcIds coverage just like L2/L3.
    const missingAc = verifyReviewReceipt({
      rawReceiptText: JSON.stringify({
        verdict: "PASS",
        headSha: HEAD_SHA,
        findings: [],
        witness: [
          {
            file: "src/price.ts",
            line: 2,
            quote: "if (discount < 0)",
            ac: "AC-1",
          },
        ],
      }),
      level: "S",
      currentHeadSha: HEAD_SHA,
      changedFiles: ["src/price.ts"],
      diffHunks: sampleHunks,
      headFiles: { "src/price.ts": { content: sampleHeadFile } },
      expectedAcIds: ["AC-1", "AC-2"],
      workspaceMutated: false,
      authorModel: "gemini-4-carbon",
      reviewerModel: "claude-opus-5-5",
    });
    assert.equal(missingAc.outcome, "reviewer_fault");
    assert.ok(missingAc.violations.some((v) => v.code === "missing_ac_verification"));
  });

  it("attributes genuine deletion, ripple, and missing-implementation REJECTs as author_rejected (not reviewer_fault)", () => {
    const specContent = "# SPEC\n- AC-1: Guard NaN totals.\n- AC-2: Clamp over-discount to 0.\n";

    const res = verifyReviewReceipt({
      rawReceiptText: JSON.stringify({
        verdict: "REJECT",
        headSha: HEAD_SHA,
        findings: [
          // 1. Deletion bug anchored to base side.
          {
            severity: "blocking",
            file: "src/price.ts",
            side: "base",
            lines: [2, 2],
            quote: "if (!Number.isFinite(total)) throw new Error('nan');",
            summary: "Deleted NaN guard.",
          },
          // 2. Ripple breakage in unchanged caller file linked via changed hunk.
          {
            severity: "blocking",
            file: "src/caller.ts",
            lines: [3, 3],
            quote: "return applyDiscount(t, 10);",
            via: { file: "src/price.ts", line: 3 },
            summary: "Caller assumes clamped output.",
          },
          // 3. Missing implementation anchored to SPEC snapshot.
          {
            severity: "blocking",
            file: ".urwork/specs/issue-12.md",
            lines: [3, 3],
            quote: "AC-2: Clamp over-discount to 0.",
            summary: "AC-2 not satisfied.",
          },
        ],
      }),
      level: "L2",
      currentHeadSha: HEAD_SHA,
      changedFiles: ["src/price.ts"],
      diffHunks: sampleHunks,
      headFiles: {
        "src/price.ts": { content: sampleHeadFile },
        "src/caller.ts": { content: sampleCallerFile },
        ".urwork/specs/issue-12.md": { content: specContent },
      },
      baseFiles: {
        "src/price.ts": { content: sampleBaseFile },
      },
      specPath: ".urwork/specs/issue-12.md",
      workspaceMutated: false,
      authorModel: "gemini-4-carbon",
      reviewerModel: "claude-opus-5-5",
    });

    assert.equal(res.integrityPassed, true);
    assert.equal(res.reviewApproved, false);
    assert.equal(res.outcome, "author_rejected");
    assert.equal(res.blockingCount, 3);
  });

  it("enforces fail-closed cross-family, empty-diff rejection, receipt_missing, SHA mismatch, and quote forgery", () => {
    const missing = verifyReviewReceipt({
      rawReceiptText: "Looks good to me!",
      level: "L1",
      currentHeadSha: HEAD_SHA,
      changedFiles: [],
      diffHunks: [],
      headFiles: {},
      workspaceMutated: true,
      mutatedFiles: ["src/price.ts"],
    });
    assert.equal(missing.outcome, "reviewer_fault");
    const codes = new Set(missing.violations.map((v) => v.code));
    assert.ok(codes.has("cross_family_violation"));
    assert.ok(codes.has("empty_diff_rejected"));
    assert.ok(codes.has("workspace_mutated"));
    assert.ok(codes.has("receipt_missing"));

    const forged = verifyReviewReceipt({
      rawReceiptText: JSON.stringify({
        verdict: "PASS",
        headSha: "deadbeef1234",
        findings: [
          {
            severity: "blocking",
            file: "src/price.ts",
            lines: [2, 3],
            quote: "nonexistent code line",
            summary: "Hallucinated bug",
          },
        ],
      }),
      level: "L1",
      currentHeadSha: HEAD_SHA,
      changedFiles: ["src/price.ts"],
      diffHunks: sampleHunks,
      headFiles: { "src/price.ts": { content: sampleHeadFile } },
      workspaceMutated: false,
      authorModel: "claude-sonnet-5-5",
      reviewerModel: "claude-opus-5-5",
    });
    const fCodes = new Set(forged.violations.map((v) => v.code));
    assert.ok(fCodes.has("cross_family_violation"));
    assert.ok(fCodes.has("head_sha_mismatch"));
    assert.ok(fCodes.has("verdict_contradiction"));
    assert.ok(fCodes.has("finding_quote_mismatch"));
  });
});
