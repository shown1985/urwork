import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  DirectCliDriver,
  getProcessFingerprint,
  inspectProcessIdentity,
  parseLinuxProcStatStartTime,
  readLeaseState,
  readTaskFuseRecord,
  reconcileOrphanLeases,
  recordTaskFuseOutcome,
  settleDetachedLeasesForWorktree,
  signalVerifiedProcessTree,
  upsertLeaseRecord,
  withStateLockSync,
} from "@urwork/runtime";
import type { CompiledBotBundle } from "@urwork/core";

describe("@urwork/runtime cross-platform process guard & atomic state lock", () => {
  it("parses Linux /proc/stat starttime even when comm contains spaces and parentheses", () => {
    const normal = "1234 (node) S 1 1234 1234 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 987654 12345 100";
    assert.equal(parseLinuxProcStatStartTime(normal), "987654");

    const tricky = "4321 (tmux: (a) b)) S 1 4321 4321 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 555666 12345 100";
    assert.equal(parseLinuxProcStatStartTime(tricky), "555666");

    assert.equal(parseLinuxProcStatStartTime("corrupt-without-paren"), undefined);
  });

  it("verifies process identity fail-closed against reused or mismatched fingerprints", () => {
    const fp = getProcessFingerprint(process.pid);
    if (process.platform === "darwin" || process.platform === "linux") {
      assert.ok(fp && fp.length > 0);
      assert.equal(inspectProcessIdentity(process.pid, fp), "alive_same");
      assert.equal(inspectProcessIdentity(process.pid, "wrong:fingerprint:0"), "reused_pid");
    }
    assert.equal(inspectProcessIdentity(999_999_991, "any"), "dead");
    assert.equal(
      signalVerifiedProcessTree({
        pid: process.pid,
        expectedFingerprint: "definitely-wrong-fp",
        signal: "SIGTERM",
      }),
      false,
    );
  });

  it("enforces deterministic cross-process mutual exclusion, never breaks live locks, and reclaims dead locks", async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "urwork-lock-"));
    const targetFile = resolve(dir, "leases.json");
    const lockFile = `${targetFile}.lock`;

    try {
      // 1. Dead holder lock is reclaimed cleanly.
      writeFileSync(
        lockFile,
        JSON.stringify({
          lockId: "dead-lock-1",
          pid: 999_999_991,
          pidFingerprint: "dead:0:0",
          startedAt: new Date(0).toISOString(),
          acquiredAtMs: 0,
        }),
        "utf8",
      );
      const reclaimed = withStateLockSync(targetFile, () => {
        writeFileSync(targetFile, '{"ok":true}\n', "utf8");
        return "acquired";
      });
      assert.equal(reclaimed, "acquired");
      assert.equal(existsSync(lockFile), false);

      // 2. Deterministic contention: child holds lock for 220ms, parent waits and runs after.
      const readyFlag = resolve(dir, "holder-ready");
      const holderScript = [
        'const fs = require("node:fs");',
        `const lockPath = ${JSON.stringify(lockFile)};`,
        `const readyPath = ${JSON.stringify(readyFlag)};`,
        `const targetPath = ${JSON.stringify(targetFile)};`,
        'fs.writeFileSync(lockPath, JSON.stringify({ lockId: "child-lock", pid: process.pid, startedAt: new Date().toISOString(), acquiredAtMs: Date.now() }));',
        'fs.writeFileSync(readyPath, "1");',
        'setTimeout(() => {',
        '  fs.writeFileSync(targetPath, JSON.stringify({ step: 1 }));',
        '  fs.unlinkSync(lockPath);',
        '}, 220);',
      ].join("\n");

      const child = spawn(process.execPath, ["-e", holderScript], { stdio: "ignore" });
      try {
        // Wait until child has published the lock.
        const waitStart = Date.now();
        while (!existsSync(readyFlag) && Date.now() - waitStart < 3000) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
        assert.equal(existsSync(readyFlag), true);

        // Short timeout must FAIL without breaking the live child's lock.
        assert.throws(
          () => withStateLockSync(targetFile, () => "nope", { waitTimeoutMs: 60 }),
          /Timed out.*waiting for state lock/,
        );
        assert.equal(existsSync(lockFile), true);

        // Longer timeout must wait cleanly for child release and observe step 1.
        const observed = withStateLockSync(
          targetFile,
          () => JSON.parse(readFileSync(targetFile, "utf8")) as { step: number },
          { waitTimeoutMs: 2500 },
        );
        assert.equal(observed.step, 1);
      } finally {
        await new Promise<void>((r) => child.once("close", () => r()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists task-level fuse counters atomically and keeps reviewer_fault isolated from Builder failures", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "urwork-fuse-state-"));
    try {
      const r1 = recordTaskFuseOutcome(dir, { taskId: "issue-42", outcome: "reviewer_fault" });
      assert.equal(r1.reviewerFaults, 1);
      assert.equal(r1.consecutiveFailures, 0);
      assert.equal(r1.surgicalAttemptsUsed, 0);

      const r2 = recordTaskFuseOutcome(dir, { taskId: "issue-42", outcome: "author_rejected" });
      assert.equal(r2.consecutiveFailures, 1);
      assert.equal(r2.reviewerFaults, 1);

      const r3 = recordTaskFuseOutcome(dir, { taskId: "issue-42", outcome: "surgical_unblock" });
      assert.equal(r3.surgicalAttemptsUsed, 1);

      const r4 = recordTaskFuseOutcome(dir, { taskId: "issue-42", outcome: "approved" });
      assert.equal(r4.consecutiveFailures, 0);
      assert.equal(r4.reviewerFaults, 0);
      assert.equal(r4.surgicalAttemptsUsed, 1);
      assert.deepEqual(readTaskFuseRecord(dir, "issue-42"), r4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reconciles only owner-dead leases: preserves live-owner leases, marks Orca as owner_lost, and never kills mismatched PID", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "urwork-reconcile-"));
    try {
      const myFp = getProcessFingerprint(process.pid);
      // 1. Live owner lease (must NEVER be touched even if deadlineAt is old).
      upsertLeaseRecord(dir, {
        leaseId: "live-owner",
        roleId: "software-builder",
        worktreePath: resolve(dir, "wt-1"),
        branch: "feat/1",
        driver: "direct-cli",
        pid: process.pid,
        ...(myFp ? { pidFingerprint: myFp } : {}),
        ownerPid: process.pid,
        ...(myFp ? { ownerFingerprint: myFp } : {}),
        startedAt: new Date(0).toISOString(),
        deadlineAt: new Date(1000).toISOString(),
        status: "running",
      });

      // 2. Orca lease whose owner died (no local worker PID) -> owner_lost with hint.
      upsertLeaseRecord(dir, {
        leaseId: "orca-lost",
        roleId: "software-reviewer",
        worktreePath: resolve(dir, "wt-2"),
        branch: "detached:abc",
        driver: "orca",
        dispatchId: "ctx_dead_owner",
        ownerPid: 999_999_991,
        ownerFingerprint: "dead:0:0",
        startedAt: new Date().toISOString(),
        status: "running",
      });

      // 3. Local lease whose owner died AND worker PID is our own PID with WRONG fingerprint (simulates PID reuse).
      upsertLeaseRecord(dir, {
        leaseId: "reused-worker",
        roleId: "software-builder",
        worktreePath: resolve(dir, "wt-3"),
        branch: "feat/3",
        driver: "direct-cli",
        pid: process.pid,
        pidFingerprint: "wrong:boot:999",
        ownerPid: 999_999_992,
        ownerFingerprint: "dead:0:1",
        startedAt: new Date().toISOString(),
        status: "running",
      });

      // 4. Detached async Orca lease with future deadlineAt stays running after launcher exit.
      upsertLeaseRecord(dir, {
        leaseId: "orca-detached-active",
        roleId: "software-builder",
        worktreePath: resolve(dir, "wt-4"),
        branch: "feat/4",
        driver: "orca",
        dispatchId: "ctx_detached_live",
        ownershipMode: "detached",
        startedAt: new Date().toISOString(),
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        status: "running",
      });

      // 5. Detached async Orca lease with expired deadlineAt transitions to owner_lost with manual stop hint.
      upsertLeaseRecord(dir, {
        leaseId: "orca-detached-expired",
        roleId: "software-builder",
        worktreePath: resolve(dir, "wt-5"),
        branch: "feat/5",
        driver: "orca",
        dispatchId: "ctx_detached_expired",
        ownershipMode: "detached",
        startedAt: new Date(0).toISOString(),
        deadlineAt: new Date(Date.now() - 10_000).toISOString(),
        status: "running",
      });

      const report = reconcileOrphanLeases(dir, { terminateOrphans: true });
      assert.equal(report.scannedRunning, 5);
      assert.deepEqual(
        [...report.markedOwnerLost].sort(),
        ["orca-detached-expired", "orca-lost"],
      );
      assert.deepEqual(report.markedOrphaned, ["reused-worker"]);
      assert.deepEqual(report.terminatedPids, []);
      assert.ok(report.hints.some((h) => h.includes("ctx_dead_owner")));
      assert.ok(
        report.hints.some(
          (h) => h.includes("ctx_detached_expired") && h.includes("worker-stop --dispatch"),
        ),
      );

      const state = readLeaseState(dir);
      assert.equal(state.leases["live-owner"]?.status, "running");
      assert.equal(state.leases["orca-lost"]?.status, "owner_lost");
      assert.equal(state.leases["reused-worker"]?.status, "orphaned");
      assert.equal(state.leases["orca-detached-active"]?.status, "running");
      assert.equal(state.leases["orca-detached-expired"]?.status, "owner_lost");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("settles matching detached async leases as completed so reconcileOrphanLeases never marks them owner_lost", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "urwork-settle-detached-"));
    try {
      const targetWt = resolve(dir, "wt-target");
      const otherWt = resolve(dir, "wt-other");
      mkdirSync(targetWt, { recursive: true });
      mkdirSync(otherWt, { recursive: true });

      // Detached running lease on targetWt with an already-past deadlineAt
      upsertLeaseRecord(dir, {
        leaseId: "detached-target-1",
        roleId: "software-builder",
        worktreePath: targetWt,
        branch: "feat/settled",
        driver: "orca",
        dispatchId: "ctx_settled_1",
        ownershipMode: "detached",
        startedAt: new Date(0).toISOString(),
        deadlineAt: new Date(Date.now() - 60_000).toISOString(),
        status: "running",
      });

      // Supervised running lease on targetWt must NOT be touched by detached settlement
      const myFp = getProcessFingerprint(process.pid);
      upsertLeaseRecord(dir, {
        leaseId: "supervised-target-1",
        roleId: "software-builder",
        worktreePath: targetWt,
        branch: "feat/supervised",
        driver: "orca",
        dispatchId: "ctx_supervised_1",
        ownershipMode: "supervised",
        ownerPid: process.pid,
        ...(myFp ? { ownerFingerprint: myFp } : {}),
        startedAt: new Date().toISOString(),
        status: "running",
      });

      // Detached running lease on a different worktree must NOT be settled
      upsertLeaseRecord(dir, {
        leaseId: "detached-other-1",
        roleId: "software-builder",
        worktreePath: otherWt,
        branch: "feat/other",
        driver: "orca",
        dispatchId: "ctx_other_1",
        ownershipMode: "detached",
        startedAt: new Date().toISOString(),
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        status: "running",
      });

      const settled = settleDetachedLeasesForWorktree(
        dir,
        targetWt,
        "Settled via passing post-build gate.",
      );
      assert.deepEqual(settled, ["detached-target-1"]);

      const afterSettle = readLeaseState(dir);
      assert.equal(afterSettle.leases["detached-target-1"]?.status, "completed");
      assert.equal(
        afterSettle.leases["detached-target-1"]?.note,
        "Settled via passing post-build gate.",
      );
      assert.ok(afterSettle.leases["detached-target-1"]?.finishedAt);
      assert.equal(afterSettle.leases["supervised-target-1"]?.status, "running");
      assert.equal(afterSettle.leases["detached-other-1"]?.status, "running");

      // Subsequent orphan reconciliation (even though deadlineAt is in the past) must NOT mark it owner_lost
      const reconcile = reconcileOrphanLeases(dir, { terminateOrphans: false });
      assert.equal(reconcile.markedOwnerLost.includes("detached-target-1"), false);
      assert.equal(
        readLeaseState(dir).leases["detached-target-1"]?.status,
        "completed",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drains 4MB stdout without hanging and resolves timeout when leader exits while grandchild holds stdio", async () => {
    const repoDir = mkdtempSync(resolve(tmpdir(), "urwork-pipe-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["config", "user.name", "Owner"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "owner@urwork.local"], { cwd: repoDir, stdio: "pipe" });
      writeFileSync(resolve(repoDir, "README.md"), "# pipe test\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });

      const bundle: CompiledBotBundle = {
        leaseId: "lease-4mb",
        roleId: "software-reviewer",
        hierarchyLevel: "adversarial-reviewer",
        modelTier: "tier-2",
        principal: { id: "urwork-reviewer", gitName: "urwork-reviewer", gitEmail: "r@urwork.local" },
        systemPrompt: "sys",
        taskPrompt: "task",
        writeAllowlist: [],
        readonlyPaths: ["**"],
      };

      const bigStdoutDriver = new DirectCliDriver({
        customCommand: () => ({
          cmd: process.execPath,
          args: [
            "-e",
            'process.stdout.write("A".repeat(4 * 1024 * 1024) + "\\nTAIL_MARKER\\n");',
          ],
        }),
      });
      const ws = await bigStdoutDriver.prepareWorkspace({
        repoRoot: repoDir,
        baseRef: "main",
        branch: "review/pipe",
        detach: true,
      });

      const bigRes = await bigStdoutDriver.runLease(ws, bundle, {
        maxAttemptsPerGate: 1,
        maxWallClockSec: 5,
      });
      assert.equal(bigRes.exitCode, 0);
      assert.equal(bigRes.timedOut, false);
      assert.ok(bigRes.stdoutTail?.includes("TAIL_MARKER"));

      // Leader exits immediately while grandchild stays alive inheriting stdout/stderr pipes.
      const grandchildDriver = new DirectCliDriver({
        customCommand: () => ({
          cmd: process.execPath,
          args: [
            "-e",
            'const { spawn } = require("node:child_process"); spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit" }); process.exit(0);',
          ],
        }),
      });
      const t0 = Date.now();
      const gcRes = await grandchildDriver.runLease(
        ws,
        { ...bundle, leaseId: "lease-grandchild" },
        { maxAttemptsPerGate: 1, maxWallClockSec: 0.15 },
      );
      const elapsed = Date.now() - t0;
      assert.equal(gcRes.timedOut, true);
      assert.ok(elapsed < 3500, `Expected timeout cleanup < 3500ms, got ${elapsed}ms`);

      await bigStdoutDriver.cleanupWorkspace(ws);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
