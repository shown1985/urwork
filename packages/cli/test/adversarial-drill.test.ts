import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  DirectCliDriver,
  getHeadSha,
  readLeaseState,
  readTaskFuseRecord,
  recordTaskFuseOutcome,
  upsertLeaseRecord,
} from "@urwork/runtime";
import { runCliCommand } from "../src/commands.ts";
import { URWORK_MCP_TOOLS, mcpArgsToCliArgv } from "../src/mcp-catalog.ts";

function initBusinessRepo(dir: string): void {
  // Deliberately NO .gitignore for .urwork/ to test business-repo cleanliness guarantees.
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Owner"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "owner@urwork.local"], { cwd: dir, stdio: "pipe" });
  mkdirSync(resolve(dir, "src"), { recursive: true });
  writeFileSync(
    resolve(dir, "package.json"),
    JSON.stringify({ name: "biz-app", scripts: { test: "node -e \"process.exit(0)\"" } }, null, 2),
    "utf8",
  );
  writeFileSync(
    resolve(dir, "src/price.ts"),
    [
      "export function calcTotal(total: number, discount: number): number {",
      "  if (!Number.isFinite(total)) throw new Error('nan');",
      "  return total - discount;",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );
  writeFileSync(
    resolve(dir, "src/caller.ts"),
    [
      "import { calcTotal } from './price.ts';",
      "export function bill(t: number): number {",
      "  return calcTotal(t, 5);",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
}

async function runCaptured(argv: readonly string[]): Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCliCommand(argv, {
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

describe("@urwork/cli process-level adversarial governance drills", () => {
  it("runs detached review loop over stdout JSON, blocks stale PR headSha, and submits bound Gitea review", async () => {
    const repoDir = mkdtempSync(resolve(tmpdir(), "urwork-drill-e2e-"));
    try {
      initBusinessRepo(repoDir);

      // Builder commits a change on feature branch (no .gitignore present).
      execFileSync("git", ["checkout", "-b", "feat/issue-10"], { cwd: repoDir, stdio: "pipe" });
      writeFileSync(
        resolve(repoDir, "src/price.ts"),
        [
          "export function calcTotal(total: number, discount: number): number {",
          "  if (!Number.isFinite(total)) throw new Error('nan');",
          "  return Math.max(0, total - discount);",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );
      execFileSync("git", ["add", "src/price.ts"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "fix: clamp discount total to zero"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      const builderSha = getHeadSha(repoDir);
      execFileSync("git", ["checkout", "main"], { cwd: repoDir, stdio: "pipe" });

      // Reviewer runs detached at Builder's commit in a read-only style subprocess, emitting receipt on stdout.
      const reviewerDriver = new DirectCliDriver({
        customCommand: () => ({
          cmd: process.execPath,
          args: [
            "-e",
            [
              'const { execFileSync } = require("node:child_process");',
              'const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();',
              'const receipt = { verdict: "PASS", headSha: sha, findings: [], witness: [{ file: "src/price.ts", line: 3, quote: "return Math.max(0, total - discount);" }] };',
              'console.log("Review complete.\\n```json\\n" + JSON.stringify(receipt) + "\\n```");',
            ].join(" "),
          ],
        }),
      });

      const reviewWs = await reviewerDriver.prepareWorkspace({
        repoRoot: repoDir,
        baseRef: "main",
        branch: "review/issue-10",
        checkoutRef: builderSha,
        detach: true,
      });

      const leaseRes = await reviewerDriver.runLease(
        reviewWs,
        {
          leaseId: "drill-rev-1",
          roleId: "software-reviewer",
          hierarchyLevel: "adversarial-reviewer",
          modelTier: "tier-2",
          principal: { id: "urwork-reviewer", gitName: "urwork-reviewer", gitEmail: "r@urwork.local" },
          systemPrompt: "sys",
          taskPrompt: "review",
          writeAllowlist: [],
          readonlyPaths: ["**"],
        },
        { maxAttemptsPerGate: 1, maxWallClockSec: 10 },
      );
      assert.equal(leaseRes.exitCode, 0);
      assert.ok(leaseRes.stdoutTail?.includes("```json"));

      // Verify via CLI `gate --stage review` using stdout receipt text.
      const gateRes = await runCaptured([
        "gate",
        "--stage",
        "review",
        "--repo",
        reviewWs.worktreePath,
        "--state-repo",
        repoDir,
        "--base",
        "main",
        "--level",
        "L1",
        "--task",
        "issue-10",
        "--review-text",
        leaseRes.stdoutTail!,
        "--author-model",
        "gemini-4-carbon",
        "--reviewer-model",
        "claude-opus-5-5",
      ]);
      assert.equal(gateRes.code, 0, gateRes.stdout);
      const parsedGate = JSON.parse(gateRes.stdout) as {
        outcome: string;
        reviewApproved: boolean;
        taskFuse: { consecutiveFailures: number; reviewerFaults: number };
      };
      assert.equal(parsedGate.outcome, "approved");
      assert.equal(parsedGate.reviewApproved, true);
      assert.equal(parsedGate.taskFuse.consecutiveFailures, 0);

      // Persist receipt outside worktree and verify Gitea `forge review` PR headSha binding.
      const receiptPath = resolve(repoDir, ".urwork/state/reviews/drill-rev-1.json");
      mkdirSync(resolve(repoDir, ".urwork/state/reviews"), { recursive: true });
      writeFileSync(receiptPath, leaseRes.stdoutTail!, "utf8");

      let mockPrSha = "0000000000000000000000000000000000000000";
      let submittedEvent = "";
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          res.setHeader("Content-Type", "application/json");
          if (req.method === "GET" && req.url?.endsWith("/pulls/7")) {
            res.end(
              JSON.stringify({
                number: 7,
                state: "open",
                head: { sha: mockPrSha, ref: "feat/issue-10" },
                base: { sha: "base", ref: "main" },
              }),
            );
            return;
          }
          if (req.method === "POST" && req.url?.endsWith("/pulls/7/reviews")) {
            submittedEvent = (JSON.parse(raw) as { event: string }).event;
            res.end(JSON.stringify({ id: 901 }));
            return;
          }
          res.end(JSON.stringify({ ok: true }));
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");

      try {
        // 1. Stale PR SHA must be rejected before posting to Gitea.
        const stalePr = await runCaptured([
          "forge",
          "review",
          "--url",
          `http://127.0.0.1:${addr.port}`,
          "--owner",
          "shown1985",
          "--repo",
          "biz-app",
          "--token",
          "tok",
          "--pr",
          "7",
          "--review-file",
          receiptPath,
          "--worktree",
          reviewWs.worktreePath,
          "--base",
          "main",
          "--author-model",
          "gemini-4-carbon",
          "--reviewer-model",
          "claude-opus-5-5",
        ]);
        assert.equal(stalePr.code, 1);
        assert.ok(stalePr.stdout.includes("does not match verified receipt headSha"));
        assert.equal(submittedEvent, "");

        // 2. Manual --verdict alongside --review-file must be refused.
        const conflictFlags = await runCaptured([
          "forge",
          "review",
          "--url",
          `http://127.0.0.1:${addr.port}`,
          "--owner",
          "shown1985",
          "--repo",
          "biz-app",
          "--token",
          "tok",
          "--pr",
          "7",
          "--verdict",
          "PASS",
          "--review-file",
          receiptPath,
          "--worktree",
          reviewWs.worktreePath,
          "--base",
          "main",
          "--author-model",
          "gemini-4-carbon",
          "--reviewer-model",
          "claude-opus-5-5",
        ]);
        assert.equal(conflictFlags.code, 1);

        // 3. Matching PR head SHA succeeds and posts APPROVED.
        mockPrSha = builderSha;
        const okPr = await runCaptured([
          "forge",
          "review",
          "--url",
          `http://127.0.0.1:${addr.port}`,
          "--owner",
          "shown1985",
          "--repo",
          "biz-app",
          "--token",
          "tok",
          "--pr",
          "7",
          "--review-file",
          receiptPath,
          "--worktree",
          reviewWs.worktreePath,
          "--base",
          "main",
          "--author-model",
          "gemini-4-carbon",
          "--reviewer-model",
          "claude-opus-5-5",
        ]);
        assert.equal(okPr.code, 0, okPr.stdout);
        assert.equal(submittedEvent, "APPROVED");
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }

      await reviewerDriver.cleanupWorkspace(reviewWs);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("isolates reviewer_fault (missing receipt, old SHA replay) from Builder fuse and enforces 2-fail -> 1 surgical -> needs_human", async () => {
    const repoDir = mkdtempSync(resolve(tmpdir(), "urwork-drill-fuse-"));
    try {
      initBusinessRepo(repoDir);
      execFileSync("git", ["checkout", "-b", "feat/issue-20"], { cwd: repoDir, stdio: "pipe" });
      // Commit 1: Builder deletes the NaN guard!
      writeFileSync(
        resolve(repoDir, "src/price.ts"),
        [
          "export function calcTotal(total: number, discount: number): number {",
          "  return total - discount;",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );
      execFileSync("git", ["add", "src/price.ts"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "feat: simplify calcTotal"], { cwd: repoDir, stdio: "pipe" });
      const commit1Sha = getHeadSha(repoDir);

      // (a) Missing receipt (read-only sandbox prose only) -> exit 2, reviewerFaults=1, consecutiveFailures=0.
      const missingRes = await runCaptured([
        "gate",
        "--stage",
        "review",
        "--repo",
        repoDir,
        "--base",
        "main",
        "--task",
        "issue-20",
        "--review-text",
        "Looks great, approved!",
        "--author-model",
        "gemini-4-carbon",
        "--reviewer-model",
        "claude-opus-5-5",
      ]);
      assert.equal(missingRes.code, 2);
      assert.equal(readTaskFuseRecord(repoDir, "issue-20")?.reviewerFaults, 1);
      assert.equal(readTaskFuseRecord(repoDir, "issue-20")?.consecutiveFailures, 0);

      // (b) Genuine deletion + ripple REJECT -> exit 1, outcome=author_rejected, consecutiveFailures=1 (retry_worker).
      const genuineReject = JSON.stringify({
        verdict: "REJECT",
        headSha: commit1Sha,
        findings: [
          {
            severity: "blocking",
            file: "src/price.ts",
            side: "base",
            lines: [2, 2],
            quote: "if (!Number.isFinite(total)) throw new Error('nan');",
            summary: "Deleted NaN guard.",
          },
          {
            severity: "blocking",
            file: "src/caller.ts",
            lines: [3, 3],
            quote: "return calcTotal(t, 5);",
            via: { file: "src/price.ts", line: 2 },
            summary: "Caller now receives NaN silently.",
          },
        ],
      });

      const rej1 = await runCaptured([
        "gate",
        "--stage",
        "review",
        "--repo",
        repoDir,
        "--base",
        "main",
        "--task",
        "issue-20",
        "--review-text",
        genuineReject,
        "--author-model",
        "gemini-4-carbon",
        "--reviewer-model",
        "claude-opus-5-5",
      ]);
      assert.equal(rej1.code, 1);
      const p1 = JSON.parse(rej1.stdout) as { outcome: string; fuseDecision: { action: string } };
      assert.equal(p1.outcome, "author_rejected");
      assert.equal(p1.fuseDecision.action, "retry_worker");

      // (c) Builder pushes commit 2; replaying commit 1 receipt must fail with head_sha_mismatch (exit 2).
      writeFileSync(
        resolve(repoDir, "src/price.ts"),
        [
          "export function calcTotal(total: number, discount: number): number {",
          "  // still missing NaN guard",
          "  return total - discount;",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );
      execFileSync("git", ["add", "src/price.ts"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "chore: comment"], { cwd: repoDir, stdio: "pipe" });
      const commit2Sha = getHeadSha(repoDir);

      const replay = await runCaptured([
        "gate",
        "--stage",
        "review",
        "--repo",
        repoDir,
        "--base",
        "main",
        "--task",
        "issue-20",
        "--review-text",
        genuineReject,
        "--author-model",
        "gemini-4-carbon",
        "--reviewer-model",
        "claude-opus-5-5",
      ]);
      assert.equal(replay.code, 2);
      assert.ok(replay.stdout.includes("head_sha_mismatch"));
      assert.equal(readTaskFuseRecord(repoDir, "issue-20")?.consecutiveFailures, 1);

      // (d) 2nd real rejection triggers surgical_fuse; after 1 surgical unblock, next rejection -> needs_human.
      const reject2Text = JSON.stringify({
        verdict: "REJECT",
        headSha: commit2Sha,
        findings: [
          {
            severity: "blocking",
            file: "src/price.ts",
            side: "base",
            lines: [2, 2],
            quote: "if (!Number.isFinite(total)) throw new Error('nan');",
            summary: "NaN guard still missing.",
          },
        ],
      });
      const rej2 = await runCaptured([
        "gate",
        "--stage",
        "review",
        "--repo",
        repoDir,
        "--base",
        "main",
        "--task",
        "issue-20",
        "--review-text",
        reject2Text,
        "--author-model",
        "gemini-4-carbon",
        "--reviewer-model",
        "claude-opus-5-5",
      ]);
      assert.equal(rej2.code, 1);
      assert.equal(
        (JSON.parse(rej2.stdout) as { fuseDecision: { action: string } }).fuseDecision.action,
        "surgical_fuse",
      );

      // Dispatch surgical unblock via real CLI command (not internal function call)
      const missingTaskSurgical = await runCaptured([
        "dispatch",
        "--surgical",
        "--dry-run",
        "--repo",
        repoDir,
        "--branch",
        "fix/surg",
      ]);
      assert.equal(missingTaskSurgical.code, 1);

      // Consume the single surgical unblock token via real CLI `dispatch --surgical` against an isolated mock Orca bin
      const mockWtDir = resolve(repoDir, ".urwork/worktrees/fix-surg-issue-20");
      mkdirSync(mockWtDir, { recursive: true });
      const mockOrcaBin = resolve(repoDir, ".urwork/mock-orca.mjs");
      writeFileSync(
        mockOrcaBin,
        [
          "#!/usr/bin/env node",
          'const args = process.argv.slice(2).join(" ");',
          `if (args.startsWith("worktree create")) console.log(JSON.stringify({ ok: true, result: { path: ${JSON.stringify(repoDir)} } }));`,
          'else if (args.startsWith("orchestration run-create")) console.log(JSON.stringify({ ok: true, result: { runId: "run_s1" } }));',
          'else if (args.startsWith("orchestration worker-start")) console.log(JSON.stringify({ ok: true, result: { dispatchId: "ctx_s1" } }));',
          'else if (args.startsWith("orchestration worker-show")) console.log(JSON.stringify({ ok: true, result: { state: "succeeded" } }));',
          "else console.log(JSON.stringify({ ok: true, result: {} }));",
        ].join("\n") + "\n",
        "utf8",
      );
      chmodSync(mockOrcaBin, 0o755);

      const surg1 = await runCaptured([
        "dispatch",
        "--surgical",
        "--task",
        "issue-20",
        "--repo",
        repoDir,
        "--driver",
        "orca",
        "--bin",
        mockOrcaBin,
        "--branch",
        "fix/surg-issue-20",
        "--spec",
        "unblock: add NaN guard",
      ]);
      assert.equal(surg1.code, 0);
      assert.equal(
        (JSON.parse(surg1.stdout) as { taskFuse: { surgicalAttemptsUsed: number } }).taskFuse
          .surgicalAttemptsUsed,
        1,
      );

      // Second surgical attempt (both dry-run and non-dry-run) fails closed with needs_human!
      const surg2Dry = await runCaptured([
        "dispatch",
        "--surgical",
        "--dry-run",
        "--task",
        "issue-20",
        "--repo",
        repoDir,
        "--branch",
        "fix/surg-issue-20-retry",
      ]);
      assert.equal(surg2Dry.code, 1);
      assert.equal(
        (JSON.parse(surg2Dry.stdout) as { action: string }).action,
        "needs_human",
      );

      const surg2Real = await runCaptured([
        "dispatch",
        "--surgical",
        "--task",
        "issue-20",
        "--repo",
        repoDir,
        "--driver",
        "orca",
        "--bin",
        mockOrcaBin,
        "--branch",
        "fix/surg-issue-20-retry2",
      ]);
      assert.equal(surg2Real.code, 1);
      assert.equal(
        (JSON.parse(surg2Real.stdout) as { action: string }).action,
        "needs_human",
      );

      const rejAfterSurgical = await runCaptured([
        "gate",
        "--stage",
        "review",
        "--repo",
        repoDir,
        "--base",
        "main",
        "--task",
        "issue-20",
        "--review-text",
        reject2Text,
        "--author-model",
        "gemini-4-carbon",
        "--reviewer-model",
        "claude-opus-5-5",
      ]);
      assert.equal(rejAfterSurgical.code, 1);
      assert.equal(
        (JSON.parse(rejAfterSurgical.stdout) as { fuseDecision: { action: string } }).fuseDecision
          .action,
        "needs_human",
      );
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("enforces Gate 0 lean checks, Track 1 upgrade_fuse persistence, 20 MCP tools invariant, and status --reap-orphans", async () => {
    assert.equal(URWORK_MCP_TOOLS.length, 20);
    assert.deepEqual(
      mcpArgsToCliArgv("urwork_status", { repo: "/tmp/x", reapOrphans: true }),
      ["status", "--repo", "/tmp/x", "--reap-orphans"],
    );
    assert.deepEqual(
      mcpArgsToCliArgv("urwork_dispatch", {
        branch: "fix/s1",
        task: "issue-20",
        surgical: true,
        dryRun: true,
      }),
      ["dispatch", "--branch", "fix/s1", "--task", "issue-20", "--surgical", "--dry-run"],
    );

    const repoDir = mkdtempSync(resolve(tmpdir(), "urwork-drill-g0-"));
    try {
      initBusinessRepo(repoDir);
      writeFileSync(
        resolve(repoDir, "spec.md"),
        "# SPEC\n- AC-1: Handle empty cart.\nSee AC-99 for refund.\n",
        "utf8",
      );
      writeFileSync(
        resolve(repoDir, "plan.json"),
        JSON.stringify({
          slices: [
            { taskId: "t1", wave: 1, writeAllowlist: ["src/**"] },
            { taskId: "t2", wave: 1, writeAllowlist: ["src/price.ts"] },
          ],
          gateCommands: ["npm run nonexistent-script"],
        }),
        "utf8",
      );

      const badG0 = await runCaptured([
        "gate",
        "--stage",
        "gate0",
        "--repo",
        repoDir,
        "--track",
        "track-2",
        "--level",
        "L2",
        "--spec-file",
        "spec.md",
        "--plan-file",
        "plan.json",
      ]);
      assert.equal(badG0.code, 1);
      const parsedG0 = JSON.parse(badG0.stdout) as { violations: { code: string }[] };
      const g0Codes = new Set(parsedG0.violations.map((v) => v.code));
      assert.ok(g0Codes.has("overlapping_write_allowlist"));
      assert.ok(g0Codes.has("missing_package_script"));
      assert.ok(g0Codes.has("spec_dangling_reference"));

      // Fix Gate 0 inputs and verify PATH warning does not fail Gate 0.
      writeFileSync(resolve(repoDir, "spec.md"), "# SPEC\n- AC-1: Handle empty cart.\n", "utf8");
      const okG0 = await runCaptured([
        "gate",
        "--stage",
        "gate0",
        "--repo",
        repoDir,
        "--track",
        "track-2",
        "--level",
        "L2",
        "--spec-file",
        "spec.md",
        "--gate-cmd",
        "npm test && definitely_missing_remote_tool_xyz",
      ]);
      assert.equal(okG0.code, 0, okG0.stdout);
      const okParsed = JSON.parse(okG0.stdout) as { warnings: string[] };
      assert.equal(okParsed.warnings.length, 1);

      // Track 1 Upgrade Fuse zero-retry persistence.
      mkdirSync(resolve(repoDir, "contracts"), { recursive: true });
      writeFileSync(resolve(repoDir, "contracts/api.yaml"), "openapi: 3.1.0\n", "utf8");
      const ufRes = await runCaptured([
        "gate",
        "--repo",
        repoDir,
        "--track",
        "track-1",
        "--task",
        "issue-30",
      ]);
      assert.equal(ufRes.code, 1);
      const ufParsed = JSON.parse(ufRes.stdout) as { fuseDecision: { action: string } };
      assert.equal(ufParsed.fuseDecision.action, "upgrade_fuse");

      // Status --repo --reap-orphans reconciles dead-owner Orca lease and always exits 0.
      upsertLeaseRecord(repoDir, {
        leaseId: "orphan-orca-1",
        roleId: "software-reviewer",
        worktreePath: repoDir,
        branch: "detached:123",
        driver: "orca",
        dispatchId: "ctx_orphan_99",
        ownerPid: 999_999_991,
        ownerFingerprint: "dead:0:0",
        startedAt: new Date().toISOString(),
        status: "running",
      });
      const stRes = await runCaptured(["status", "--repo", repoDir, "--reap-orphans"]);
      assert.equal(stRes.code, 0);
      assert.ok(stRes.stdout.includes("ctx_orphan_99"));
      assert.equal(readLeaseState(repoDir).leases["orphan-orca-1"]?.status, "owner_lost");
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
