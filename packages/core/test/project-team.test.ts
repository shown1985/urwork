import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  URWORK_FORGE_ROLE_PRINCIPALS,
  createDefaultGlobalConfig,
  createDefaultProjectTeamConfig,
  deriveProjectForgeCollaboratorRoles,
  resolveProjectRoleEffectiveConfig,
  validateProjectTeamConfig,
  type ProjectTeamConfig,
} from "@urwork/core";

describe("@urwork/core project-level Scrum team schema & resolver", () => {
  it("creates domain-appropriate default project team templates with no Scrum Master", () => {
    const globalCfg = createDefaultGlobalConfig({
      execution: {
        poAgent: "antigravity",
        poModel: "gemini-4-neon",
        poEffort: "high",
        builderAgent: "claude",
        builderModel: "claude-sonnet-5-5",
        builderEffort: "medium",
        reviewerAgent: "codex",
        reviewerModel: "gpt-6-astra",
        reviewerEffort: "high",
      },
    });

    const sw = createDefaultProjectTeamConfig({
      projectId: "demo-app",
      domain: "software",
      globalConfig: globalCfg,
    });
    assert.equal(sw.workflow, "scrum");
    assert.equal(sw.scrum?.enableSprint0OnDemand, true);
    assert.equal(sw.scrum?.processOversightBy, "pmo");
    assert.deepEqual(
      sw.roles.map((r) => r.id),
      ["po", "tech-lead", "developer", "qa", "reviewer"],
    );
    assert.equal(sw.roles.find((r) => r.id === "po")?.model, "gemini-4-neon");
    assert.equal(sw.roles.find((r) => r.id === "developer")?.agent, "claude");
    assert.equal(sw.roles.find((r) => r.id === "reviewer")?.agent, "codex");
    assert.equal(validateProjectTeamConfig(sw, globalCfg).valid, true);

    const med = createDefaultProjectTeamConfig({
      projectId: "cohort-study",
      domain: "medical",
      globalConfig: globalCfg,
    });
    assert.equal(med.workflow, "research");
    assert.deepEqual(
      med.roles.map((r) => r.id),
      ["po", "tech-lead", "researcher", "reviewer"],
    );
    assert.equal(validateProjectTeamConfig(med, globalCfg).valid, true);

    const off = createDefaultProjectTeamConfig({
      projectId: "finance-ops",
      domain: "office",
      globalConfig: globalCfg,
    });
    assert.equal(off.workflow, "operations");
    assert.deepEqual(
      off.roles.map((r) => r.id),
      ["po", "tech-lead", "analyst", "reviewer"],
    );
    assert.equal(validateProjectTeamConfig(off, globalCfg).valid, true);

    const custom = createDefaultProjectTeamConfig({
      projectId: "custom-lab",
      domain: "robotics",
      globalConfig: globalCfg,
    });
    assert.equal(custom.workflow, "custom");
    assert.deepEqual(
      custom.roles.map((r) => r.id),
      ["po", "tech-lead", "developer", "reviewer"],
    );
    assert.equal(validateProjectTeamConfig(custom, globalCfg).valid, true);
  });

  it("rejects Scrum Master roles, invalid oversight, bad IDs, and cross-family violations", () => {
    const globalCfg = createDefaultGlobalConfig();
    const base = createDefaultProjectTeamConfig({
      projectId: "demo-app",
      domain: "software",
      globalConfig: globalCfg,
    });

    // Reject Scrum Master role id
    const withSm: ProjectTeamConfig = {
      ...base,
      roles: [
        ...base.roles,
        {
          id: "scrum-master",
          kind: "custom",
          title: "Scrum Master",
          enabled: true,
          canModifyBusinessFiles: false,
        },
      ],
    };
    const smRes = validateProjectTeamConfig(withSm, globalCfg);
    assert.equal(smRes.valid, false);
    assert.ok(smRes.errors.some((e) => e.includes("Scrum Master")));

    // Reject invalid processOversightBy
    const badOversight = {
      ...base,
      scrum: {
        enableSprint0OnDemand: true,
        processOversightBy: "scrum-master" as "pmo",
      },
    };
    assert.equal(validateProjectTeamConfig(badOversight, globalCfg).valid, false);

    // Reject path traversal in projectId
    assert.equal(
      validateProjectTeamConfig({ ...base, projectId: "../escape" }, globalCfg).valid,
      false,
    );

    // Reject same-family reviewer vs developer (using explicit role models)
    const sameFamily: ProjectTeamConfig = {
      ...base,
      roles: base.roles.map((r) =>
        r.id === "developer"
          ? { ...r, model: "claude-sonnet-5-5" }
          : r.id === "reviewer"
            ? { ...r, model: "claude-opus-5-5" }
            : r,
      ),
    };
    const cfRes = validateProjectTeamConfig(sameFamily, globalCfg);
    assert.equal(cfRes.valid, false);
    assert.ok(cfRes.errors.some((e) => e.includes("Cross-family violation")));

    // Enforce cross-family even when requireCrossFamilyWith is omitted (falls back to all writable roles + global models)
    const implicitCrossFamily: ProjectTeamConfig = {
      ...base,
      roles: base.roles.map((r) => {
        if (r.id === "developer") {
          const { model: _m, ...rest } = r;
          return rest;
        }
        if (r.id === "reviewer") {
          const { requireCrossFamilyWith: _req, ...rest } = r;
          return { ...rest, model: "claude-opus-5-5" };
        }
        return r;
      }),
    };
    const implicitRes = validateProjectTeamConfig(implicitCrossFamily, globalCfg);
    assert.equal(implicitRes.valid, false);
    assert.ok(implicitRes.errors.some((e) => e.includes("Cross-family violation")));
  });

  it("resolves project roles with aliases, global fallbacks, and disabled-role fail-closed flags", () => {
    const globalCfg = createDefaultGlobalConfig({
      execution: {
        poAgent: "codex",
        poModel: "gpt-6-astra",
        poEffort: "high",
        builderAgent: "claude",
        builderModel: "claude-sonnet-5-5",
        builderEffort: "medium",
        reviewerAgent: "antigravity",
        reviewerModel: "gemini-4-carbon",
        reviewerEffort: "high",
      },
    });

    const team: ProjectTeamConfig = {
      schemaVersion: "0.1",
      projectId: "proj-a",
      domain: "software",
      workflow: "scrum",
      scrum: { enableSprint0OnDemand: true, processOversightBy: "pmo" },
      roles: [
        {
          id: "po",
          kind: "po",
          title: "PO",
          enabled: true,
          forgePrincipalRole: "po",
          canModifyBusinessFiles: false,
        },
        {
          id: "developer",
          kind: "developer",
          title: "Developer",
          enabled: true,
          agent: "codex",
          model: "gpt-6-astra",
          effort: "low",
          defaultSkill: "software/scoped-implementation",
          forgePrincipalRole: "builder",
          canModifyBusinessFiles: true,
        },
        {
          id: "qa",
          kind: "qa",
          title: "QA",
          enabled: false,
          forgePrincipalRole: "builder",
          canModifyBusinessFiles: true,
        },
        {
          id: "reviewer",
          kind: "reviewer",
          title: "Reviewer",
          enabled: true,
          defaultSkill: "software/two-stage-diff-review",
          forgePrincipalRole: "reviewer",
          canModifyBusinessFiles: false,
          requireCrossFamilyWith: ["developer"],
        },
      ],
    };

    // Alias software-builder -> developer (project-team override)
    const devResolved = resolveProjectRoleEffectiveConfig({
      roleId: "software-builder",
      teamConfig: team,
      globalConfig: globalCfg,
    });
    assert.equal(devResolved.source, "project-team");
    assert.equal(devResolved.roleDisabled, false);
    assert.equal(devResolved.agent, "codex");
    assert.equal(devResolved.model, "gpt-6-astra");
    assert.equal(devResolved.effort, "low");
    assert.equal(devResolved.defaultSkill, "software/scoped-implementation");

    // PO without role-level model falls back to globalConfig.execution.po*
    const poResolved = resolveProjectRoleEffectiveConfig({
      roleId: "software-po",
      teamConfig: team,
      globalConfig: globalCfg,
    });
    assert.equal(poResolved.source, "project-team");
    assert.equal(poResolved.isPo, true);
    assert.equal(poResolved.agent, "codex");
    assert.equal(poResolved.model, "gpt-6-astra");
    assert.equal(poResolved.effort, "high");

    // Disabled role sets roleDisabled=true
    const qaResolved = resolveProjectRoleEffectiveConfig({
      roleId: "qa",
      teamConfig: team,
      globalConfig: globalCfg,
    });
    assert.equal(qaResolved.source, "project-team");
    assert.equal(qaResolved.roleDisabled, true);

    // Without teamConfig -> global-fallback
    const fallbackRev = resolveProjectRoleEffectiveConfig({
      roleId: "adversarial-reviewer",
      teamConfig: null,
      globalConfig: globalCfg,
    });
    assert.equal(fallbackRev.source, "global-fallback");
    assert.equal(fallbackRev.isReviewer, true);
    assert.equal(fallbackRev.agent, "antigravity");
    assert.equal(fallbackRev.model, "gemini-4-carbon");
  });

  it("derives Gitea collaborator principals in canonical order from active team roles", () => {
    assert.equal(URWORK_FORGE_ROLE_PRINCIPALS.length, 7);
    assert.equal(deriveProjectForgeCollaboratorRoles(null).length, 7);

    const sw = createDefaultProjectTeamConfig({
      projectId: "demo",
      domain: "software",
    });
    const withoutPo: ProjectTeamConfig = {
      ...sw,
      roles: sw.roles.map((r) => (r.id === "po" ? { ...r, enabled: false } : r)),
    };
    const derived = deriveProjectForgeCollaboratorRoles(withoutPo);
    assert.deepEqual(
      derived.map((p) => p.role),
      ["advisor", "coordinator", "lead", "builder", "reviewer", "pmo"],
    );
  });
});
