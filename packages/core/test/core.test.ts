import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
  triageTask,
  validateWriteScope,
  shouldTriggerSurgicalEscalation,
  buildFaultCapsule,
  validateHandoffNote,
  loadRoleHubManifest,
} from "../src/index.ts";

describe("@urwork/core triage", () => {
  it("routes large batch counts to S level instead of spawning per-item agents", () => {
    const res = triageTask({ recordCount: 5000, estimatedFiles: 2 });
    assert.equal(res.level, "S");
    assert.equal(res.maxParallelWorkers, 1);
    assert.equal(res.plannerTier, "tier-1");
  });

  it("routes single-file deterministic change to L0", () => {
    const res = triageTask({ estimatedFiles: 1 });
    assert.equal(res.level, "L0");
    assert.equal(res.requireSpecFreeze, false);
    assert.equal(res.reviewerTier, null);
  });

  it("routes bugfix to L1 with Tier-2 diff review", () => {
    const res = triageTask({ estimatedFiles: 1, isBugfix: true });
    assert.equal(res.level, "L1");
    assert.equal(res.workerTier, "tier-3");
    assert.equal(res.reviewerTier, "tier-2");
  });

  it("routes contract change to L2 with two-level worktree and spec freeze", () => {
    const res = triageTask({ estimatedFiles: 3, hasContractChange: true });
    assert.equal(res.level, "L2");
    assert.equal(res.requireSpecFreeze, true);
    assert.equal(res.requireTwoLevelWorktree, true);
  });

  it("routes cross-domain or large scope to L3", () => {
    const res = triageTask({ crossDomain: true, estimatedFiles: 5 });
    assert.equal(res.level, "L3");
    assert.equal(res.maxParallelWorkers, 6);
  });
});

describe("@urwork/core 0-token write scope guard", () => {
  it("passes when all changed files are within allowlist and avoid readonly paths", () => {
    const res = validateWriteScope({
      changedFiles: ["packages/core/src/triage.ts", "packages/core/test/core.test.ts"],
      writeAllowlist: ["packages/core/**"],
    });
    assert.equal(res.passed, true);
    assert.equal(res.violations.length, 0);
  });

  it("rejects readonly path even if allowlist is overly broad", () => {
    const res = validateWriteScope({
      changedFiles: [".urwork/specs/issue-42.md", "data/raw/patients.csv"],
      writeAllowlist: ["**"],
    });
    assert.equal(res.passed, false);
    assert.equal(res.violations.length, 2);
    assert.equal(res.violations[0]?.reason, "readonly_path");
    assert.equal(res.violations[1]?.reason, "readonly_path");
  });

  it("rejects edits outside agent writeAllowlist", () => {
    const res = validateWriteScope({
      changedFiles: ["packages/core/src/triage.ts", "packages/mcp/src/cli.ts"],
      writeAllowlist: ["packages/core/**"],
    });
    assert.equal(res.passed, false);
    assert.equal(res.violations.length, 1);
    assert.equal(res.violations[0]?.file, "packages/mcp/src/cli.ts");
    assert.equal(res.violations[0]?.reason, "outside_allowlist");
  });
});

describe("@urwork/core surgical escalation & fault capsule", () => {
  it("triggers circuit breaker at 2 consecutive failures", () => {
    assert.equal(shouldTriggerSurgicalEscalation(1), false);
    assert.equal(shouldTriggerSurgicalEscalation(2), true);
  });

  it("enforces strict line truncation and retains only the last 2 errors", () => {
    const longSpec = Array.from({ length: 50 }, (_, i) => `spec-line-${i + 1}`).join("\n");
    const longErr = Array.from({ length: 40 }, (_, i) => `err-line-${i + 1}`).join("\n");
    const capsule = buildFaultCapsule({
      taskId: "42-1",
      worktreePath: "/tmp/wt-42-1",
      failedGate: "npm test",
      attemptCount: 2,
      specExcerpt: longSpec,
      diffExcerpt: "diff --git a/x b/x",
      recentErrors: ["old-err", longErr, "final-err"],
    });

    assert.equal(capsule.recentErrors.length, 2);
    assert.ok(capsule.specExcerpt.includes("20 lines omitted"));
    assert.ok(capsule.recentErrors[0]?.includes("15 lines omitted"));
    assert.equal(capsule.constraints.commitPrefix, "unblock:");
    assert.equal(capsule.constraints.maxHandoffLines, 5);
  });

  it("validates <=5 non-empty lines for surgical HANDOFF.md", () => {
    assert.equal(validateHandoffNote("line1\nline2\nline3").valid, true);
    assert.equal(validateHandoffNote("1\n2\n3\n4\n5\n6").valid, false);
    assert.equal(validateHandoffNote("   \n\n").valid, false);
  });
});

describe("@urwork/core role-hub progressive disclosure", () => {
  it("loads all three initial standing domains from role-hub/manifest.json", () => {
    const roleHubDir = resolve(import.meta.dirname, "../../../role-hub");
    const manifest = loadRoleHubManifest(roleHubDir);
    const domainIds = manifest.domains.map((d) => d.id);
    assert.deepEqual(domainIds, ["software", "medical", "office"]);
  });
});
