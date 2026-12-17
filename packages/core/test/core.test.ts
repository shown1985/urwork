import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildFaultCapsule,
  checkCrossFamily,
  compileGovernanceProjection,
  compileTaskBundle,
  createDefaultGlobalConfig,
  createDefaultProjectorRegistry,
  decideFuseTransition,
  evaluateIntake,
  evaluateUpgradeFuse,
  findSkillEntry,
  formatEvolutionJsonlLine,
  listAllSkillIds,
  matchesMajorMinor,
  mergeModelCatalog,
  normalizeModelFamily,
  parseRoleHubManifest,
  resolveModelEfforts,
  shouldTriggerSurgicalEscalation,
  triageTask,
  validateEvolutionEntry,
  validateGlobalConfig,
  validateHandoffNote,
  validateWriteScope,
  verifyCompiledProjectionHash,
  verifyProjectionManifest,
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
    assert.ok(compiled.bundle.systemPrompt.includes("中立严谨与反过度设计"));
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
    assert.ok(projection.agentsMd.includes("中立严谨与反过度设计"));
    assert.ok(projection.agentsMd.includes("/tmp/demo-repo"));
    assert.equal(verifyCompiledProjectionHash(projection.memoryMd).valid, true);
    const tampered = `${projection.memoryMd}\nInjected runtime drift`;
    assert.equal(verifyCompiledProjectionHash(tampered).valid, false);

    const coordProjection = compileGovernanceProjection({
      role: "coordinator",
      soulContent: "# Coordinator SOUL",
      runtimeSnapshot: "Active leases: 0",
      repoRootHint: "/tmp/demo-repo",
    });
    assert.ok(coordProjection.agentsMd.includes("跨项目任务分派官"));
    assert.ok(coordProjection.agentsMd.includes("urwork_route"));
    assert.equal(verifyCompiledProjectionHash(coordProjection.memoryMd).valid, true);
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

describe("@urwork/core versioned ProjectorRegistry & generic fallback", () => {
  const sampleRoles = [
    { role: "advisor" as const, soulContent: "# Advisor SOUL" },
    { role: "coordinator" as const, soulContent: "# Coordinator SOUL" },
    { role: "lead" as const, soulContent: "# Lead SOUL", intakeConfigJson: '{"track1MaxFiles":3}' },
    { role: "pmo" as const, soulContent: "# PMO SOUL" },
  ];

  it("matches orca@1.4 for Orca 1.4.311 and falls back to generic@default on future/unknown hosts", () => {
    assert.equal(matchesMajorMinor("1.4.311", 1, 4), true);
    assert.equal(matchesMajorMinor("v1.4.0", 1, 4), true);
    assert.equal(matchesMajorMinor("2.9.0", 1, 4), false);

    const registry = createDefaultProjectorRegistry();

    const orca14 = registry.compile(sampleRoles, {
      target: "orca",
      version: "1.4.311",
      capabilities: [
        "bots.create.v1",
        "bots.project-binding.v1",
        "browser.page-zoom.v1",
        "orchestration.federation.v1",
        "orchestration.peer-bot-mail.v1",
        "orchestration.worker-auto-release.v1",
        "orchestration.worker-keep-open.v1",
      ],
      botNames: {
        advisor: "my-advisor",
        coordinator: "my-coo",
        lead: "my-lead",
        pmo: "my-pmo",
      },
      repoRootHint: "/tmp/urwork",
    });
    assert.equal(orca14.manifest.projectorId, "orca@1.4");
    assert.equal(orca14.manifest.fallbackUsed, false);
    assert.equal(orca14.files.length, 7);
    assert.deepEqual(
      orca14.files.map((f) => f.relativePath).sort(),
      [
        "bots/advisor/MEMORY.urwork-projected.md",
        "bots/advisor/SOUL.md",
        "bots/coordinator/MEMORY.urwork-projected.md",
        "bots/coordinator/SOUL.md",
        "bots/pmo/MEMORY.urwork-projected.md",
        "bots/pmo/SOUL.md",
        "project-lead/LEAD.md",
      ],
    );
    assert.equal(
      orca14.files.some((f) =>
        /(?:AGENTS\.md|CLAUDE\.md|\/MEMORY\.md|bot\.json)$/.test(f.relativePath),
      ),
      false,
    );
    const advisorSoul =
      orca14.files.find((f) => f.relativePath === "bots/advisor/SOUL.md")?.content ?? "";
    const coordinatorSoul =
      orca14.files.find((f) => f.relativePath === "bots/coordinator/SOUL.md")?.content ?? "";
    const leadCharter =
      orca14.files.find((f) => f.relativePath === "project-lead/LEAD.md")?.content ?? "";
    const pmoSoul =
      orca14.files.find((f) => f.relativePath === "bots/pmo/SOUL.md")?.content ?? "";
    assert.ok(leadCharter.includes("bots.project-binding.v1"));
    assert.ok(leadCharter.includes("bot:my-coo"));
    assert.ok(leadCharter.includes("bot:my-advisor"));
    assert.ok(leadCharter.includes("urwork_dispatch"));
    assert.ok(leadCharter.includes("urwork_gate --stage post-build"));
    assert.ok(leadCharter.includes("urwork_gate --stage review"));
    assert.ok(leadCharter.includes("禁止 `--async`"));
    assert.ok(leadCharter.includes("orca reference add"));
    assert.ok(leadCharter.includes("orca worktree set"));
    assert.ok(leadCharter.includes("orca browser"));
    assert.ok(leadCharter.includes("中立严谨与反过度设计"));
    assert.ok(leadCharter.includes('"track1MaxFiles":3'));
    assert.ok(advisorSoul.includes("bot:my-coo"));
    assert.ok(advisorSoul.includes("bot:my-pmo"));
    assert.ok(advisorSoul.includes("$URWORK_HOME/memory/advisor/"));
    assert.ok(advisorSoul.includes("--type question"));
    assert.ok(advisorSoul.includes("handoff"));
    assert.ok(advisorSoul.includes("MEMORY.md"));
    assert.ok(advisorSoul.includes("--role advisor"));
    assert.ok(coordinatorSoul.includes("--role coordinator"));
    assert.ok(coordinatorSoul.includes("urwork_route"));
    assert.ok(coordinatorSoul.includes("--type question"));
    assert.ok(coordinatorSoul.includes("orca orchestration reply"));
    assert.ok(coordinatorSoul.includes("handoff"));
    assert.ok(coordinatorSoul.includes("bot:my-advisor"));
    assert.ok(pmoSoul.includes("bot:my-advisor"));
    assert.ok(pmoSoul.includes("my-coo"));
    assert.ok(pmoSoul.includes("orca automations create"));
    assert.ok(pmoSoul.includes("--role pmo"));

    const orcaFuture = registry.compile(sampleRoles, {
      target: "orca",
      version: "2.9.0",
    });
    assert.equal(orcaFuture.manifest.projectorId, "generic@default");
    assert.equal(orcaFuture.manifest.fallbackUsed, true);
    assert.equal(orcaFuture.files.length, 12);

    const unknownHost = registry.compile(sampleRoles, {
      target: "openhands",
    });
    assert.equal(unknownHost.manifest.projectorId, "generic@default");
    assert.equal(unknownHost.manifest.fallbackUsed, true);
    assert.equal(unknownHost.files.length, 12);
  });

  it("supports runtime injection of custom versioned projectors and manifest drift verification", () => {
    const registry = createDefaultProjectorRegistry();
    registry.register({
      id: "orca@2.0",
      target: "orca",
      versionRange: "2.0.x",
      matches: (host) => matchesMajorMinor(host.version, 2, 0),
      project(roles, host, opts) {
        const files = roles.map((r) => ({
          relativePath: `bots/${r.role}/ORCA_V2.md`,
          content: `# v2 ${r.role}\n`,
          hash: "0000000000000000",
          trackedForDrift: false,
        }));
        return {
          manifest: {
            schemaVersion: "0.1",
            target: host.target,
            projectorId: "orca@2.0",
            fallbackUsed: opts?.fallbackUsed ?? false,
            ...(host.version ? { detectedVersion: host.version } : {}),
            files: files.map(({ relativePath, hash, trackedForDrift }) => ({
              relativePath,
              hash,
              trackedForDrift,
            })),
          },
          files,
        };
      },
    });

    const v2Out = registry.compile(sampleRoles, { target: "orca", version: "2.0.1" });
    assert.equal(v2Out.manifest.projectorId, "orca@2.0");
    assert.equal(v2Out.manifest.fallbackUsed, false);

    const v14Out = registry.compile(sampleRoles, { target: "orca", version: "1.4.311" });
    assert.equal(v14Out.manifest.projectorId, "orca@1.4");
    assert.equal(v14Out.manifest.fallbackUsed, false);

    const fileMap = new Map(v14Out.files.map((f) => [f.relativePath, f.content]));
    const validCheck = verifyProjectionManifest(v14Out.manifest, (p) => fileMap.get(p) ?? null);
    assert.equal(validCheck.valid, true);

    fileMap.set(
      "bots/advisor/MEMORY.urwork-projected.md",
      `${fileMap.get("bots/advisor/MEMORY.urwork-projected.md")}\ndrift`,
    );
    const tamperedCheck = verifyProjectionManifest(v14Out.manifest, (p) => fileMap.get(p) ?? null);
    assert.equal(tamperedCheck.valid, false);
  });
});

describe("@urwork/core global config validation", () => {
  it("validates 3-bot defaults (CEO, COO, PMO, lead.enabled=false) cleanly", () => {
    const cfg = createDefaultGlobalConfig();
    assert.equal(cfg.bots.advisor.name, "CEO");
    assert.equal(cfg.bots.advisor.enabled, true);
    assert.equal(cfg.bots.coordinator.name, "COO");
    assert.equal(cfg.bots.coordinator.agent, "antigravity");
    assert.equal(cfg.bots.coordinator.model, "gemini-4-neon");
    assert.equal(cfg.bots.coordinator.effort, "high");
    assert.equal(cfg.bots.coordinator.enabled, true);
    assert.equal(cfg.bots.pmo.name, "PMO");
    assert.equal(cfg.bots.pmo.enabled, true);
    assert.equal(cfg.bots.lead.name, "urwork-lead");
    assert.equal(cfg.bots.lead.enabled, false);
    const res = validateGlobalConfig(cfg);
    assert.equal(res.valid, true);
    assert.equal(res.errors.length, 0);
  });

  it("allows same-family Advisor/Coordinator/PMO while rejecting same-family Builder/Reviewer, duplicate bot names, and invalid Gitea URLs", () => {
    const sameFamilyGov = createDefaultGlobalConfig({
      bots: {
        advisor: { model: "claude-opus-5-5" },
        coordinator: { model: "claude-sonnet-5-5" },
        pmo: { model: "claude-sonnet-5-5" },
      },
    });
    assert.equal(validateGlobalConfig(sameFamilyGov).valid, true);

    const badExec = createDefaultGlobalConfig({
      execution: { builderModel: "gemini-4-neon", reviewerModel: "gemini-4-carbon" },
    });
    assert.equal(validateGlobalConfig(badExec).valid, false);

    const dupName = createDefaultGlobalConfig({
      bots: { advisor: { name: "shared-bot" }, pmo: { name: "shared-bot" } },
    });
    assert.equal(validateGlobalConfig(dupName).valid, false);

    const dupCoordName = createDefaultGlobalConfig({
      bots: { advisor: { name: "COO" } },
    });
    assert.equal(validateGlobalConfig(dupCoordName).valid, false);

    const badUrl = createDefaultGlobalConfig({
      forge: { mode: "remote", baseUrl: "ftp://invalid-url" },
    });
    assert.equal(validateGlobalConfig(badUrl).valid, false);
  });
});

describe("@urwork/core model catalog & effort helpers", () => {
  it("deduplicates live and preset models cleanly and retains saved custom models", () => {
    const live = [
      {
        id: "claude-opus-5-5",
        label: "Claude Opus 5.5 (Live)",
        family: "anthropic",
        efforts: [{ value: "high", label: "High" }],
        source: "orca-live" as const,
        agent: "antigravity",
      },
      {
        id: "gemini-4-carbon",
        label: "Gemini 4 Carbon",
        family: "google",
        source: "orca-live" as const,
        agent: "antigravity",
      },
    ];

    const liveOnly = mergeModelCatalog({
      liveModels: live,
      currentModel: "custom-local-model",
    });
    assert.equal(liveOnly.length, 3);
    assert.equal(liveOnly[0]?.label, "Claude Opus 5.5 (Live)");
    assert.equal(liveOnly[2]?.id, "custom-local-model");
    assert.equal(liveOnly[2]?.source, "custom");

    const withFallbacks = mergeModelCatalog({
      liveModels: live,
      includeFallbacks: true,
    });
    assert.equal(
      withFallbacks.filter((m) => m.id === "claude-opus-5-5").length,
      1,
    );
    assert.equal(withFallbacks[0]?.source, "orca-live");
    assert.ok(withFallbacks.some((m) => m.id === "gpt-6-astra" && m.source === "preset"));

    const emptyLive = mergeModelCatalog({ liveModels: [] });
    assert.ok(emptyLive.length >= 10);
    assert.equal(emptyLive[0]?.source, "preset");
  });

  it("resolves model efforts with default fallback and preserves custom effort", () => {
    const standard = resolveModelEfforts(undefined);
    assert.deepEqual(
      standard.map((e) => e.value),
      ["low", "medium", "high"],
    );

    const custom = resolveModelEfforts(
      {
        id: "codex-x",
        label: "Codex X",
        family: "openai",
        efforts: [
          { value: "low", label: "Low" },
          { value: "xhigh", label: "Extra High" },
        ],
        source: "orca-live",
      },
      "ultra",
    );
    assert.deepEqual(
      custom.map((e) => e.value),
      ["low", "xhigh", "ultra"],
    );
  });
});
