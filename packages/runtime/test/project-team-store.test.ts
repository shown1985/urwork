import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  createDefaultGlobalConfig,
  createDefaultProjectTeamConfig,
  type ProjectTeamConfig,
} from "@urwork/core";
import {
  PROJECT_TEAM_REL_PATH,
  buildProjectOnboardingDraft,
  initializeProjectTeam,
  loadProjectTeamConfig,
  loadProjectRegistry,
  resolveProjectLeadTarget,
  resolveProjectSelection,
  saveProjectTeamConfig,
  upsertProjectRegistryEntry,
  type OrcaCommandRunner,
} from "@urwork/runtime";

describe("@urwork/runtime project team store & onboarding workflow", () => {
  it("loads, validates, saves atomically, and rejects malformed JSON or symlinks fail-closed", () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-team-store-"));
    const repoDir = resolve(tmpRoot, "app");
    mkdirSync(repoDir, { recursive: true });
    try {
      const missing = loadProjectTeamConfig(repoDir);
      assert.equal(missing.exists, false);
      assert.equal(missing.config, null);
      assert.equal(missing.error, undefined);

      const globalCfg = createDefaultGlobalConfig();
      const team = createDefaultProjectTeamConfig({
        projectId: "app",
        domain: "software",
        globalConfig: globalCfg,
      });
      const savedPath = saveProjectTeamConfig(repoDir, team, globalCfg);
      assert.equal(savedPath, resolve(repoDir, PROJECT_TEAM_REL_PATH));

      const loaded = loadProjectTeamConfig(repoDir);
      assert.equal(loaded.exists, true);
      assert.equal(loaded.error, undefined);
      assert.equal(loaded.config?.projectId, "app");
      assert.equal(loaded.config?.workflow, "scrum");

      // Malformed JSON never throws uncaught
      writeFileSync(savedPath, "{ not-valid-json", "utf8");
      const badJson = loadProjectTeamConfig(repoDir);
      assert.equal(badJson.exists, true);
      assert.equal(badJson.config, null);
      assert.ok(badJson.error);

      // Symlinked team.json rejected fail-closed on both load and save
      const outside = resolve(tmpRoot, "outside.json");
      writeFileSync(outside, JSON.stringify(team), "utf8");
      rmSync(savedPath);
      symlinkSync(outside, savedPath);

      const symLoaded = loadProjectTeamConfig(repoDir);
      assert.equal(symLoaded.config, null);
      assert.ok(symLoaded.error?.includes("symlink"));
      assert.throws(
        () => saveProjectTeamConfig(repoDir, team, globalCfg),
        /symlink/i,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("builds read-only project onboarding draft with Orca probe and degrades cleanly offline", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-team-draft-"));
    const repoDir = resolve(tmpRoot, "web-shop");
    const homeDir = resolve(tmpRoot, "home");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(resolve(repoDir, "package.json"), JSON.stringify({ name: "web-shop" }), "utf8");

    try {
      const mockRunner: OrcaCommandRunner = async (_bin, args) => {
        const key = args.slice(0, 2).join(" ");
        if (key.startsWith("status")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              ok: true,
              result: { runtime: { reachable: true, appVersion: "1.4.311", capabilities: [] } },
            }),
          };
        }
        if (key === "agent installed") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              ok: true,
              result: {
                agents: [
                  { id: "antigravity", name: "Antigravity", default: true },
                  { id: "codex", name: "Codex", default: false },
                ],
              },
            }),
          };
        }
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { servers: [], bots: [] } }) };
      };

      const draft = await buildProjectOnboardingDraft({
        repoRoot: repoDir,
        urworkHome: homeDir,
        orcaRunner: mockRunner,
      });

      assert.equal(draft.ok, true);
      assert.equal(draft.projectId, "web-shop");
      assert.equal(draft.alreadyRegistered, false);
      assert.equal(draft.existingFiles.hasTeamJson, false);
      assert.equal(draft.existingFiles.hasAgentsMd, false);
      assert.equal(draft.recommendedTeam?.workflow, "scrum");
      assert.equal(draft.validation.valid, true);
      assert.equal(draft.availableOrcaAgents.length, 2);
      assert.ok(draft.draftAgentsMd.includes("不设 Scrum Master"));
      assert.ok(draft.draftAgentsMd.includes("1 Story = 1"));
      assert.ok(draft.nextStepCommand.includes("urwork project init"));

      // Strictly read-only: zero files created in repo or URWORK_HOME
      assert.equal(existsSync(resolve(repoDir, ".urwork")), false);
      assert.equal(existsSync(resolve(repoDir, "AGENTS.md")), false);
      assert.equal(existsSync(resolve(homeDir, "projects.json")), false);

      // Degrades cleanly when Orca probe throws
      const offlineDraft = await buildProjectOnboardingDraft({
        repoRoot: repoDir,
        urworkHome: homeDir,
        orcaRunner: async () => {
          throw new Error("orca unreachable");
        },
      });
      assert.equal(offlineDraft.ok, true);
      assert.deepEqual(offlineDraft.availableOrcaAgents, []);
      assert.ok(offlineDraft.warnings.length > 0);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("initializes project team non-destructively, supports dryRun and --force, preserves aliases, and blocks symlinks/invalid configs", () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-team-init-"));
    const repoDir = resolve(tmpRoot, "orders-api");
    const homeDir = resolve(tmpRoot, "home");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(resolve(repoDir, "package.json"), JSON.stringify({ name: "orders-api" }), "utf8");

    try {
      // Pre-register existing entry with aliases to verify preservation
      upsertProjectRegistryEntry(
        {
          id: "orders-api",
          name: "Orders API",
          aliases: ["订单服务", "orders"],
          repoPath: repoDir,
          domain: "software",
          defaultBranch: "main",
          summary: "existing",
        },
        homeDir,
      );

      // 1. dryRun writes nothing
      const dryRes = initializeProjectTeam({
        repoRoot: repoDir,
        urworkHome: homeDir,
        dryRun: true,
      });
      assert.equal(dryRes.ok, true);
      assert.equal(dryRes.dryRun, true);
      assert.equal(dryRes.teamConfigAction, "created");
      assert.equal(dryRes.agentsMdAction, "created");
      assert.equal(dryRes.registryUpdated, false);
      assert.equal(existsSync(resolve(repoDir, PROJECT_TEAM_REL_PATH)), false);
      assert.equal(existsSync(resolve(repoDir, "AGENTS.md")), false);

      // 2. Real init creates files and preserves existing aliases
      const createdRes = initializeProjectTeam({
        repoRoot: repoDir,
        urworkHome: homeDir,
      });
      assert.equal(createdRes.ok, true);
      assert.equal(createdRes.teamConfigAction, "created");
      assert.equal(createdRes.agentsMdAction, "created");
      assert.equal(createdRes.registryUpdated, true);
      assert.equal(existsSync(resolve(repoDir, PROJECT_TEAM_REL_PATH)), true);
      assert.equal(existsSync(resolve(repoDir, "AGENTS.md")), true);

      const registry = loadProjectRegistry(resolve(homeDir, "projects.json"));
      const regEntry = registry.find((e) => e.id === "orders-api");
      assert.deepEqual(regEntry?.aliases, ["订单服务", "orders"]);

      // 3. Re-running without force preserves custom AGENTS.md and team.json
      writeFileSync(resolve(repoDir, "AGENTS.md"), "# Custom Hand-Crafted Charter\n", "utf8");
      const preserveRes = initializeProjectTeam({
        repoRoot: repoDir,
        urworkHome: homeDir,
      });
      assert.equal(preserveRes.ok, true);
      assert.equal(preserveRes.teamConfigAction, "preserved_existing");
      assert.equal(preserveRes.agentsMdAction, "preserved_existing");
      assert.equal(
        readFileSync(resolve(repoDir, "AGENTS.md"), "utf8"),
        "# Custom Hand-Crafted Charter\n",
      );

      // 4. force: true overwrites both
      const forceRes = initializeProjectTeam({
        repoRoot: repoDir,
        urworkHome: homeDir,
        force: true,
        agentsMdContent: "# Forced Charter\n",
      });
      assert.equal(forceRes.ok, true);
      assert.equal(forceRes.teamConfigAction, "overwritten");
      assert.equal(forceRes.agentsMdAction, "overwritten");
      assert.equal(
        readFileSync(resolve(repoDir, "AGENTS.md"), "utf8"),
        "# Forced Charter\n",
      );

      // 5. Invalid team config (Scrum Master) fails closed with zero writes
      const badTeam: ProjectTeamConfig = {
        ...createDefaultProjectTeamConfig({ projectId: "orders-api", domain: "software" }),
        roles: [
          {
            id: "scrum_master",
            kind: "custom",
            title: "SM",
            enabled: true,
            canModifyBusinessFiles: false,
          },
        ],
      };
      const badRes = initializeProjectTeam({
        repoRoot: repoDir,
        urworkHome: homeDir,
        teamConfig: badTeam,
        force: true,
      });
      assert.equal(badRes.ok, false);
      assert.ok(badRes.errors.some((e) => e.includes("Scrum Master")));

      // 6. Symlinked AGENTS.md fails closed
      const symTarget = resolve(tmpRoot, "outside-agents.md");
      writeFileSync(symTarget, "# outside\n", "utf8");
      rmSync(resolve(repoDir, "AGENTS.md"));
      symlinkSync(symTarget, resolve(repoDir, "AGENTS.md"));
      const symRes = initializeProjectTeam({
        repoRoot: repoDir,
        urworkHome: homeDir,
        force: true,
      });
      assert.equal(symRes.ok, false);
      assert.ok(symRes.errors.some((e) => e.toLowerCase().includes("symlink")));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("preserves existing registered projectId, deduplicates canonical repoPath upserts on rename, and fails closed on ID collisions or malformed projects.json", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-team-reg-dedup-"));
    const repoDir = resolve(tmpRoot, "actual-dir-name");
    const otherRepoDir = resolve(tmpRoot, "other-repo");
    const homeDir = resolve(tmpRoot, "home");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(otherRepoDir, { recursive: true });
    writeFileSync(resolve(repoDir, "package.json"), JSON.stringify({ name: "actual-dir-name" }), "utf8");
    writeFileSync(resolve(otherRepoDir, "package.json"), JSON.stringify({ name: "other-repo" }), "utf8");

    try {
      // Pre-register repo under custom id != basename(repoDir)
      upsertProjectRegistryEntry(
        {
          id: "my-proj",
          name: "My Project",
          aliases: ["mp"],
          repoPath: repoDir,
          domain: "software",
          defaultBranch: "main",
          summary: "registered before onboarding",
        },
        homeDir,
      );
      upsertProjectRegistryEntry(
        {
          id: "other-proj",
          name: "Other Project",
          aliases: ["op"],
          repoPath: otherRepoDir,
          domain: "software",
          defaultBranch: "main",
          summary: "other repo",
        },
        homeDir,
      );

      // 1. Draft preserves registered projectId ("my-proj"), not basename("actual-dir-name")
      const draft = await buildProjectOnboardingDraft({
        repoRoot: repoDir,
        urworkHome: homeDir,
        probeOrca: false,
      });
      assert.equal(draft.ok, true);
      assert.equal(draft.alreadyRegistered, true);
      assert.equal(draft.projectId, "my-proj");
      assert.equal(draft.recommendedTeam?.projectId, "my-proj");
      assert.ok(draft.nextStepCommand.includes("my-proj"));

      // 2. initializeProjectTeam without --project-id preserves id="my-proj" & aliases=["mp"], no duplicate entry
      const initRes = initializeProjectTeam({
        repoRoot: repoDir,
        urworkHome: homeDir,
      });
      assert.equal(initRes.ok, true, initRes.errors.join("; "));
      assert.equal(initRes.projectId, "my-proj");
      const loadedTeam = loadProjectTeamConfig(repoDir);
      assert.equal(loadedTeam.config?.projectId, "my-proj");

      const registryAfterInit = loadProjectRegistry(resolve(homeDir, "projects.json"));
      const repoEntriesAfterInit = registryAfterInit.filter((e) => e.repoPath === repoDir);
      assert.equal(repoEntriesAfterInit.length, 1);
      assert.equal(repoEntriesAfterInit[0]?.id, "my-proj");
      assert.deepEqual(repoEntriesAfterInit[0]?.aliases, ["mp"]);

      // 3. initializeProjectTeam with force + renamed projectId replaces in-place (still 1 entry for repoDir, aliases preserved)
      const renameRes = initializeProjectTeam({
        repoRoot: repoDir,
        urworkHome: homeDir,
        force: true,
        projectId: "renamed-proj",
      });
      assert.equal(renameRes.ok, true, renameRes.errors.join("; "));
      assert.equal(renameRes.projectId, "renamed-proj");
      assert.equal(loadProjectTeamConfig(repoDir).config?.projectId, "renamed-proj");

      const registryAfterRename = loadProjectRegistry(resolve(homeDir, "projects.json"));
      assert.equal(registryAfterRename.length, 2); // renamed-proj + other-proj
      const repoEntriesAfterRename = registryAfterRename.filter((e) => e.repoPath === repoDir);
      assert.equal(repoEntriesAfterRename.length, 1);
      assert.equal(repoEntriesAfterRename[0]?.id, "renamed-proj");
      assert.deepEqual(repoEntriesAfterRename[0]?.aliases, ["mp"]);

      // Routing by alias "mp" stays unambiguous
      const sel = resolveProjectSelection(registryAfterRename, { query: "mp" });
      assert.equal(sel.status, "matched");
      if (sel.status === "matched") {
        assert.equal(sel.project.id, "renamed-proj");
      }

      const routeRes = await resolveProjectLeadTarget({
        projectQuery: "mp",
        urworkHome: homeDir,
        runner: async () => ({
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  workspaceKind: "git",
                  path: repoDir,
                  branch: "refs/heads/main",
                  isMainWorktree: true,
                  agents: [
                    {
                      address: "orca_session_id:sess-lead-mp",
                      parentPaneKey: null,
                      agent: "antigravity",
                      state: "idle",
                      updatedAt: 1700000100000,
                    },
                  ],
                },
              ],
            },
          }),
        }),
      });
      assert.equal(routeRes.ok, true);
      assert.equal(routeRes.status, "routed");
      assert.equal(routeRes.project?.id, "renamed-proj");

      // 4. Explicit projectId belonging to a different repo fails closed with zero files written
      const thirdRepoDir = resolve(tmpRoot, "third-repo");
      mkdirSync(thirdRepoDir, { recursive: true });
      const collideRes = initializeProjectTeam({
        repoRoot: thirdRepoDir,
        urworkHome: homeDir,
        projectId: "other-proj",
      });
      assert.equal(collideRes.ok, false);
      assert.equal(collideRes.registryUpdated, false);
      assert.ok(collideRes.errors.some((e) => e.includes("different repository")));
      assert.equal(existsSync(resolve(thirdRepoDir, PROJECT_TEAM_REL_PATH)), false);
      assert.equal(existsSync(resolve(thirdRepoDir, "AGENTS.md")), false);

      // 5. Malformed or non-array projects.json fails closed cleanly with zero files written
      const badHomeMalformed = resolve(tmpRoot, "home-malformed");
      mkdirSync(badHomeMalformed, { recursive: true });
      writeFileSync(resolve(badHomeMalformed, "projects.json"), "{ invalid-json", "utf8");
      const malformedRes = initializeProjectTeam({
        repoRoot: thirdRepoDir,
        urworkHome: badHomeMalformed,
      });
      assert.equal(malformedRes.ok, false);
      assert.equal(malformedRes.registryUpdated, false);
      assert.ok(malformedRes.errors.length > 0);
      assert.equal(existsSync(resolve(thirdRepoDir, PROJECT_TEAM_REL_PATH)), false);
      assert.equal(existsSync(resolve(thirdRepoDir, "AGENTS.md")), false);

      const badHomeObject = resolve(tmpRoot, "home-non-array");
      mkdirSync(badHomeObject, { recursive: true });
      writeFileSync(resolve(badHomeObject, "projects.json"), JSON.stringify({ not: "an-array" }), "utf8");
      const nonArrayRes = initializeProjectTeam({
        repoRoot: thirdRepoDir,
        urworkHome: badHomeObject,
      });
      assert.equal(nonArrayRes.ok, false);
      assert.equal(nonArrayRes.registryUpdated, false);
      assert.ok(nonArrayRes.errors.some((e) => e.includes("array")));
      assert.equal(existsSync(resolve(thirdRepoDir, PROJECT_TEAM_REL_PATH)), false);
      assert.equal(existsSync(resolve(thirdRepoDir, "AGENTS.md")), false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
