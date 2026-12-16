import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildFaultCapsule,
  checkCrossFamily,
  compileGovernanceProjection,
  compileTaskBundle,
  decideFuseTransition,
  evaluateIntake,
  evaluateUpgradeFuse,
  findSkillEntry,
  formatEvolutionJsonlLine,
  listAllSkillIds,
  normalizeModelFamily,
  parseRoleHubManifest,
  shouldTriggerSurgicalEscalation,
  triageTask,
  validateEvolutionEntry,
  validateHandoffNote,
  validateWriteScope,
  verifyCompiledProjectionHash,
} from "@urwork/core";

describe("@urwork/core 2D intake & triage compatibility", () => {
  it("routes Q4 items strictly to unscheduled backlog without creating a branch", () => {
    const res = evaluateIntake({
      quadrant: "Q4",
      estimatedFiles: 8,
      hasContractChange: true,
    });
    assert.equal(res.action, "record_backlog");
    assert.equal(res.track, null);
    assert.equal(res.createBranch, false);
    assert.equal(res.baseBranchPolicy, "none");
  });

  it("routes Q3 production faults to Track 0 from clean prod-main with TDD", () => {
    const res = evaluateIntake({ quadrant: "Q3", estimatedFiles: 1 });
    assert.equal(res.action, "execute");
    assert.equal(res.track, "track-0");
    assert.equal(res.baseBranchPolicy, "prod-main");
    assert.equal(res.requireRedGreenTdd, true);
    assert.equal(res.requireCrossFamily, true);
  });

  it("routes Q1 rejections back to existing branch rework", () => {
    const res = evaluateIntake({ quadrant: "Q1" });
    assert.equal(res.action, "rework_existing_branch");
    assert.equal(res.createBranch, false);
    assert.equal(res.baseBranchPolicy, "existing-branch");
  });

  it("triggers contract freeze preemption on Q2 contract-breaking CR", () => {
    const res = evaluateIntake({
      quadrant: "Q2",
      breaksFrozenContract: true,
    });
    assert.equal(res.action, "preempt_contract_freeze");
    assert.equal(res.track, "track-2");
    assert.equal(res.requireSpecFreeze, true);
  });

  it("enforces exact 3 vs 4 file boundary (Track 1 <= 3 files, Track 2/L2 >= 4 files)", () => {
    const threeFiles = evaluateIntake({ quadrant: "Q2", estimatedFiles: 3 });
    assert.equal(threeFiles.track, "track-1");
    assert.equal(threeFiles.level, "L1");
    assert.equal(threeFiles.upgradeFuseEnabled, true);

    const fourFiles = evaluateIntake({ quadrant: "Q2", estimatedFiles: 4 });
    assert.equal(fourFiles.track, "track-2");
    assert.equal(fourFiles.level, "L2");
    assert.equal(fourFiles.requireSpecFreeze, true);
  });

  it("keeps triageTask compatible across S, L0, L1, L2, L3", () => {
    assert.equal(triageTask({ recordCount: 5000, estimatedFiles: 2 }).level, "S");
    assert.equal(triageTask({ estimatedFiles: 1 }).level, "L0");
    assert.equal(triageTask({ estimatedFiles: 1, isBugfix: true }).level, "L1");
    assert.equal(triageTask({ estimatedFiles: 3, hasContractChange: true }).level, "L2");
    assert.equal(triageTask({ crossDomain: true, estimatedFiles: 5 }).level, "L3");
  });
});

describe("@urwork/core 0-token write scope guard & Track 1 upgrade fuse", () => {
  it("passes allowlisted non-readonly edits", () => {
    const res = validateWriteScope({
      changedFiles: ["packages/core/src/triage.ts", "packages/core/test/core.test.ts"],
      writeAllowlist: ["packages/core/**"],
    });
    assert.equal(res.passed, true);
    assert.equal(res.violations.length, 0);
  });

  it("rejects readonly paths even under wildcard allowlist", () => {
    const res = validateWriteScope({
      changedFiles: [".urwork/specs/issue-42.md", "data/raw/patients.csv"],
      writeAllowlist: ["**"],
    });
    assert.equal(res.passed, false);
    assert.equal(res.violations.length, 2);
  });

  it("triggers Upgrade Fuse on Track 1 when >3 files, contract path, or >1 module touched", () => {
    const ok = evaluateUpgradeFuse({
      track: "track-1",
      changedFiles: ["src/a.ts", "src/b.ts", "src/c.ts"],
    });
    assert.equal(ok.triggered, false);

    const tooManyFiles = evaluateUpgradeFuse({
      track: "track-1",
      changedFiles: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
    });
    assert.equal(tooManyFiles.triggered, true);
    assert.equal(tooManyFiles.recommendedTrack, "track-2");

    const contractHit = evaluateUpgradeFuse({
      track: "track-1",
      changedFiles: ["contracts/openapi.yaml"],
    });
    assert.equal(contractHit.triggered, true);
    assert.deepEqual(contractHit.violatingFiles, ["contracts/openapi.yaml"]);

    const crossMod = evaluateUpgradeFuse({
      track: "track-1",
      changedFiles: ["src/a.ts"],
      touchedModulesCount: 2,
    });
    assert.equal(crossMod.triggered, true);

    const track2Ignored = evaluateUpgradeFuse({
      track: "track-2",
      changedFiles: ["contracts/openapi.yaml", "a.ts", "b.ts", "c.ts", "d.ts"],
    });
    assert.equal(track2Ignored.triggered, false);
  });
});

describe("@urwork/core dual fuse, surgical capsule, and cross-family check", () => {
  it("never routes scope/upgrade violations to surgical unblock", () => {
    const scopeRes = decideFuseTransition({
      failureKind: "scope_violation",
      consecutiveFailures: 0,
      surgicalAttemptsUsed: 0,
    });
    assert.equal(scopeRes.action, "upgrade_fuse");

    const fuseRes = decideFuseTransition({
      failureKind: "upgrade_fuse",
      consecutiveFailures: 2,
      surgicalAttemptsUsed: 0,
    });
    assert.equal(fuseRes.action, "upgrade_fuse");
  });

  it("caps surgical unblock to 1 attempt per task before escalating to human", () => {
    assert.equal(shouldTriggerSurgicalEscalation(1), false);
    assert.equal(shouldTriggerSurgicalEscalation(2), true);

    assert.equal(
      decideFuseTransition({
        failureKind: "gate_failure",
        consecutiveFailures: 1,
        surgicalAttemptsUsed: 0,
      }).action,
      "retry_worker",
    );
    assert.equal(
      decideFuseTransition({
        failureKind: "review_reject",
        consecutiveFailures: 2,
        surgicalAttemptsUsed: 0,
      }).action,
      "surgical_fuse",
    );
    assert.equal(
      decideFuseTransition({
        failureKind: "review_reject",
        consecutiveFailures: 2,
        surgicalAttemptsUsed: 1,
      }).action,
      "needs_human",
    );
  });

  it("builds bounded fault capsules and validates <=5 line HANDOFF.md", () => {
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
    assert.equal(validateHandoffNote("line1\nline2\nline3").valid, true);
    assert.equal(validateHandoffNote("1\n2\n3\n4\n5\n6").valid, false);
  });

  it("enforces cross-family separation across Builder/Reviewer and PMO/Advisor", () => {
    assert.equal(normalizeModelFamily("claude-opus-5-5"), "anthropic");
    assert.equal(normalizeModelFamily("gpt-6.3-astra"), "openai");
    assert.equal(normalizeModelFamily("gemini-4-carbon"), "google");

    const pass = checkCrossFamily({
      authorRole: "builder",
      authorModel: "claude-opus-5-5",
      reviewerRole: "reviewer",
      reviewerModel: "gemini-4-carbon",
    });
    assert.equal(pass.passed, true);

    const sameAnthropic = checkCrossFamily({
      authorRole: "builder",
      authorModel: "claude-opus-5-5",
      reviewerRole: "reviewer",
      reviewerModel: "claude-sonnet-5-5",
    });
    assert.equal(sameAnthropic.passed, false);

    const sameOpenai = checkCrossFamily({
      authorRole: "pmo",
      authorModel: "codex",
      reviewerRole: "advisor",
      reviewerModel: "gpt-6.3-astra",
    });
    assert.equal(sameOpenai.passed, false);
  });
});

describe("@urwork/core compiler, ledger, and pure role-hub parser", () => {
  it("compiles task bundles with surgical HANDOFF.md and verifies Orca projection hashes", () => {
    const compiled = compileTaskBundle({
      leaseId: "lease-1",
      roleId: "software-reviewer",
      hierarchyLevel: "adversarial-reviewer",
      modelTier: "tier-2",
      principal: {
        id: "urwork-reviewer",
        gitName: "urwork-reviewer",
        gitEmail: "reviewer@urwork.local",
      },
      soulMd: "# Reviewer SOUL",
      agentsMdSlice: "# Repo AGENTS",
      skillMd: "# Two-stage Diff Review",
      specSlice: "# Issue 101 AC",
      handoffMd: "Fixed race condition in lease timer.",
      writeAllowlist: ["packages/core/src/**"],
      readonlyPaths: ["AGENTS.md"],
    });
    assert.ok(compiled.bundle.taskPrompt.includes("Fixed race condition in lease timer."));
    assert.ok(compiled.estimatedTokens.total > 0);

    const projection = compileGovernanceProjection({
      role: "lead",
      soulContent: "# Lead SOUL",
      intakeConfigJson: '{"track1MaxFiles":3}',
      runtimeSnapshot: "Active leases: 0",
      repoRootHint: "/tmp/demo-repo",
    });
    assert.equal(projection.claudeMd, "@AGENTS.md\n");
    assert.ok(projection.agentsMd.includes("urwork"));
    assert.ok(projection.agentsMd.includes("MEMORY.md"));
    assert.ok(projection.agentsMd.includes("/tmp/demo-repo"));
    assert.equal(verifyCompiledProjectionHash(projection.memoryMd).valid, true);
    const tampered = `${projection.memoryMd}\nInjected runtime drift`;
    assert.equal(verifyCompiledProjectionHash(tampered).valid, false);
  });

  it("validates evolution ledger entries and parses role-hub manifest purely", () => {
    const bad = validateEvolutionEntry({ schemaVersion: "0.1", summary: "" });
    assert.equal(bad.valid, false);

    const line = formatEvolutionJsonlLine({
      schemaVersion: "0.1",
      timestamp: "2026-12-16T10:00:00.000Z",
      projectId: "urwork",
      issueId: "12",
      eventType: "fat_reject",
      domain: "software",
      summary: "Missing empty-state check",
      proposedTrack: "project_agents",
    });
    assert.ok(line.includes('"proposedTrack":"project_agents"'));

    const manifest = parseRoleHubManifest(
      JSON.stringify({
        schemaVersion: "0.1",
        hubVersion: "0.2.0",
        description: "test",
        domains: [
          {
            id: "software",
            name: "Software",
            groupFile: "software/group.yaml",
            soulFile: "software/SOUL.md",
            skills: [
              {
                id: "software/scoped-implementation",
                summary: "impl",
                file: "software/skills/scoped-implementation.md",
                tier: "tier-3",
              },
            ],
          },
        ],
      }),
    );
    assert.deepEqual(listAllSkillIds(manifest), ["software/scoped-implementation"]);
    assert.equal(
      findSkillEntry(manifest, "software/scoped-implementation")?.skill.tier,
      "tier-3",
    );
  });
});
