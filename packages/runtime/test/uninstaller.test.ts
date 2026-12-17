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
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { createDefaultGlobalConfig } from "@urwork/core";
import {
  URWORK_GITEA_PURGE_CONFIRM_PHRASE,
  isLoopbackGiteaUrl,
  saveGlobalConfig,
  saveSecretEnvVar,
  uninstallUrwork,
  upsertLeaseRecord,
  upsertProjectRegistryEntry,
  type BuiltinGiteaCommandRunner,
  type OrcaCommandRunner,
} from "@urwork/runtime";

function createUnreachableOrcaRunner(
  calls?: { bin: string; args: readonly string[] }[],
): OrcaCommandRunner {
  return async (bin, args) => {
    calls?.push({ bin, args });
    return { exitCode: 1, stdout: "", stderr: "orca unavailable" };
  };
}

function setupLocalComposeRepo(repoDir: string): string {
  const composeDir = resolve(repoDir, "infra/gitea");
  mkdirSync(composeDir, { recursive: true });
  const composePath = resolve(composeDir, "docker-compose.yml");
  writeFileSync(composePath, "services:\n  gitea: {}\n", "utf8");
  return composePath;
}

describe("@urwork/runtime safe uninstaller", () => {
  it("validates loopback Gitea URLs strictly and rejects non-loopback or malformed URLs", () => {
    assert.equal(URWORK_GITEA_PURGE_CONFIRM_PHRASE, "DELETE-GITEA-DATA");
    assert.equal(isLoopbackGiteaUrl("http://localhost:13000"), true);
    assert.equal(isLoopbackGiteaUrl("https://127.0.0.1:8443/gitea"), true);
    assert.equal(isLoopbackGiteaUrl("http://[::1]:13000"), true);
    assert.equal(isLoopbackGiteaUrl("  http://LOCALHOST:13000/ "), true);

    assert.equal(isLoopbackGiteaUrl("http://192.168.0.86:13000"), false);
    assert.equal(isLoopbackGiteaUrl("http://localhost.evil.com:13000"), false);
    assert.equal(isLoopbackGiteaUrl("https://git.example.com"), false);
    assert.equal(isLoopbackGiteaUrl("ftp://localhost:13000"), false);
    assert.equal(isLoopbackGiteaUrl("not-a-url"), false);
    assert.equal(isLoopbackGiteaUrl(""), false);
  });

  it("handles local-docker Gitea teardown: preserves volumes by default, purges only when confirmed, and skips cleanly when docker is unavailable", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-uninst-gitea-"));
    try {
      const repoDir = resolve(tmpRoot, "repo");
      const composePath = setupLocalComposeRepo(repoDir);
      const botsDir = resolve(tmpRoot, "bots");

      // 1. Default local-docker: runs `docker compose -f ... down` (NO -v)
      const home1 = resolve(tmpRoot, "home-1");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: {
            provider: "gitea",
            mode: "local-docker",
            baseUrl: "http://localhost:13000",
          },
        }),
        home1,
      );
      const dockerCalls1: { bin: string; args: readonly string[] }[] = [];
      const dockerRunner1: BuiltinGiteaCommandRunner = async (bin, args) => {
        dockerCalls1.push({ bin, args });
        return { exitCode: 0, stdout: "ok", stderr: "" };
      };
      const rep1 = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: home1,
        orcaBotsDir: botsDir,
        orcaRunner: createUnreachableOrcaRunner(),
        dockerRunner: dockerRunner1,
      });
      assert.equal(rep1.ok, true);
      assert.equal(rep1.gitea.action, "down_volumes_preserved");
      assert.equal(rep1.gitea.volumesPurged, false);
      assert.deepEqual(dockerCalls1, [
        { bin: "docker", args: ["info"] },
        { bin: "docker", args: ["compose", "-f", composePath, "down"] },
      ]);

      // 2. Non-interactive purgeGiteaData: true runs `down -v`
      const home2 = resolve(tmpRoot, "home-2");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: {
            provider: "gitea",
            mode: "local-docker",
            baseUrl: "http://127.0.0.1:13000",
          },
        }),
        home2,
      );
      const dockerCalls2: { bin: string; args: readonly string[] }[] = [];
      const rep2 = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: home2,
        orcaBotsDir: botsDir,
        purgeGiteaData: true,
        orcaRunner: createUnreachableOrcaRunner(),
        dockerRunner: async (bin, args) => {
          dockerCalls2.push({ bin, args });
          return { exitCode: 0, stdout: "ok", stderr: "" };
        },
      });
      assert.equal(rep2.ok, true);
      assert.equal(rep2.gitea.action, "down_volumes_purged");
      assert.equal(rep2.gitea.volumesPurged, true);
      assert.deepEqual(dockerCalls2, [
        { bin: "docker", args: ["info"] },
        { bin: "docker", args: ["compose", "-f", composePath, "down", "-v"] },
      ]);

      // 3. confirmPurgeGiteaData returning false vs true controls `-v`
      for (const confirmed of [false, true]) {
        const homeC = resolve(tmpRoot, `home-confirm-${String(confirmed)}`);
        saveGlobalConfig(
          createDefaultGlobalConfig({
            host: { orcaBotsDir: botsDir },
            forge: {
              provider: "gitea",
              mode: "local-docker",
              baseUrl: "http://[::1]:13000",
            },
          }),
          homeC,
        );
        const dockerCallsC: { bin: string; args: readonly string[] }[] = [];
        let receivedInfo: { containerName: string; volumes: readonly string[] } | undefined;
        const repC = await uninstallUrwork({
          repoRoot: repoDir,
          urworkHome: homeC,
          orcaBotsDir: botsDir,
          confirmPurgeGiteaData: async (info) => {
            receivedInfo = info;
            return confirmed;
          },
          orcaRunner: createUnreachableOrcaRunner(),
          dockerRunner: async (bin, args) => {
            dockerCallsC.push({ bin, args });
            return { exitCode: 0, stdout: "ok", stderr: "" };
          },
        });
        assert.equal(receivedInfo?.containerName, "urwork-gitea");
        assert.deepEqual(receivedInfo?.volumes, [
          "urwork_gitea_data",
          "urwork_gitea_config",
        ]);
        assert.equal(repC.gitea.volumesPurged, confirmed);
        assert.equal(
          repC.gitea.action,
          confirmed ? "down_volumes_purged" : "down_volumes_preserved",
        );
        assert.equal(dockerCallsC[1]?.args.includes("-v"), confirmed);
      }

      // 4. Docker daemon unavailable: warns and skips cleanly without calling orb/open
      const homeDown = resolve(tmpRoot, "home-docker-down");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: {
            provider: "gitea",
            mode: "local-docker",
            baseUrl: "http://localhost:13000",
          },
        }),
        homeDown,
      );
      const dockerCallsDown: { bin: string; args: readonly string[] }[] = [];
      const repDown = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: homeDown,
        orcaBotsDir: botsDir,
        orcaRunner: createUnreachableOrcaRunner(),
        dockerRunner: async (bin, args) => {
          dockerCallsDown.push({ bin, args });
          return { exitCode: 1, stdout: "", stderr: "Cannot connect to Docker daemon" };
        },
      });
      assert.equal(repDown.ok, true);
      assert.equal(repDown.gitea.action, "skipped_docker_unavailable");
      assert.equal(dockerCallsDown.length, 1);
      assert.equal(dockerCallsDown[0]?.bin, "docker");
      assert.equal(
        dockerCallsDown.some((c) => c.bin === "orb" || c.bin === "open"),
        false,
      );
      assert.ok(repDown.warnings.some((w) => w.includes("Docker daemon unavailable")));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("never calls Docker for remote, non-loopback local-docker, disabled, or malformed configs even when purgeGiteaData=true", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-uninst-remote-"));
    try {
      const repoDir = resolve(tmpRoot, "repo");
      setupLocalComposeRepo(repoDir);
      const botsDir = resolve(tmpRoot, "bots");

      const cases: readonly {
        readonly label: string;
        readonly writeCfg: (home: string) => void;
        readonly expectedAction: string;
      }[] = [
        {
          label: "forge.mode=remote",
          writeCfg: (home) =>
            saveGlobalConfig(
              createDefaultGlobalConfig({
                host: { orcaBotsDir: botsDir },
                forge: {
                  provider: "gitea",
                  mode: "remote",
                  baseUrl: "https://git.corp.example",
                },
              }),
              home,
            ),
          expectedAction: "skipped_remote",
        },
        {
          label: "local-docker with LAN IP 192.168.0.86",
          writeCfg: (home) =>
            saveGlobalConfig(
              createDefaultGlobalConfig({
                host: { orcaBotsDir: botsDir },
                forge: {
                  provider: "gitea",
                  mode: "local-docker",
                  baseUrl: "http://192.168.0.86:13000",
                },
              }),
              home,
            ),
          expectedAction: "skipped_remote",
        },
        {
          label: "local-docker with spoofed localhost.evil.com",
          writeCfg: (home) =>
            saveGlobalConfig(
              createDefaultGlobalConfig({
                host: { orcaBotsDir: botsDir },
                forge: {
                  provider: "gitea",
                  mode: "local-docker",
                  baseUrl: "http://localhost.evil.com:13000",
                },
              }),
              home,
            ),
          expectedAction: "skipped_remote",
        },
        {
          label: "forge.mode=disabled",
          writeCfg: (home) =>
            saveGlobalConfig(
              createDefaultGlobalConfig({
                host: { orcaBotsDir: botsDir },
                forge: {
                  provider: "none",
                  mode: "disabled",
                },
              }),
              home,
            ),
          expectedAction: "skipped_disabled",
        },
        {
          label: "malformed config.json",
          writeCfg: (home) => {
            mkdirSync(home, { recursive: true });
            writeFileSync(resolve(home, "config.json"), "{ invalid json", "utf8");
          },
          expectedAction: "skipped_invalid_config",
        },
      ];

      for (const tc of cases) {
        const home = resolve(tmpRoot, `home-${tc.label.replaceAll(/[^a-z0-9]/gi, "-")}`);
        tc.writeCfg(home);
        let dockerInvoked = false;
        const rep = await uninstallUrwork({
          repoRoot: repoDir,
          urworkHome: home,
          orcaBotsDir: botsDir,
          purgeGiteaData: true,
          orcaRunner: createUnreachableOrcaRunner(),
          dockerRunner: async () => {
            dockerInvoked = true;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        });
        assert.equal(dockerInvoked, false, `${tc.label}: docker must NOT be invoked`);
        assert.equal(rep.gitea.action, tc.expectedAction, tc.label);
        assert.equal(rep.gitea.volumesPurged, false, tc.label);
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("performs complete dryRun report with zero filesystem mutations, zero docker calls, and zero Orca mutating calls", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-uninst-dryrun-"));
    try {
      const homeDir = resolve(tmpRoot, "home");
      const botsDir = resolve(tmpRoot, "bots");
      const repoDir = resolve(tmpRoot, "repo");
      setupLocalComposeRepo(repoDir);

      // Setup home files
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: {
            provider: "gitea",
            mode: "local-docker",
            baseUrl: "http://localhost:13000",
          },
        }),
        homeDir,
      );
      saveSecretEnvVar("URWORK_GITEA_TOKEN", "tok", homeDir);
      mkdirSync(resolve(homeDir, "memory/advisor"), { recursive: true });
      writeFileSync(resolve(homeDir, "memory/advisor/notes.md"), "hi\n", "utf8");

      // Setup live bot + pre-staged bot
      const ceoDir = resolve(botsDir, "CEO");
      mkdirSync(ceoDir, { recursive: true });
      writeFileSync(resolve(ceoDir, "bot.json"), JSON.stringify({ id: "b-ceo", name: "CEO" }), "utf8");
      writeFileSync(resolve(ceoDir, ".urwork-projection.json"), JSON.stringify({ botName: "CEO", role: "advisor" }), "utf8");
      writeFileSync(resolve(ceoDir, "MEMORY.urwork-projected.md"), "# proj\n", "utf8");

      const pmoDir = resolve(botsDir, "PMO");
      mkdirSync(pmoDir, { recursive: true });
      writeFileSync(resolve(pmoDir, ".urwork-projection.json"), JSON.stringify({ botName: "PMO", role: "pmo" }), "utf8");
      writeFileSync(resolve(pmoDir, "SOUL.md"), "# pmo\n", "utf8");

      // Setup repo generated files
      mkdirSync(resolve(repoDir, "dist/orca"), { recursive: true });
      writeFileSync(resolve(repoDir, "dist/orca/a.txt"), "1\n", "utf8");
      mkdirSync(resolve(repoDir, ".urwork/runtime"), { recursive: true });
      writeFileSync(resolve(repoDir, ".urwork/lead-charter.md"), "# lead\n", "utf8");

      const orcaCalls: (readonly string[])[] = [];
      let dockerCalls = 0;
      const report = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: homeDir,
        orcaBotsDir: botsDir,
        dryRun: true,
        orcaBin: "/mock/orca",
        dockerRunner: async () => {
          dockerCalls += 1;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        orcaRunner: async (_bin, args) => {
          orcaCalls.push(args);
          const key = args.slice(0, 2).join(" ");
          if (key === "status --json" || args[0] === "status") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: { runtime: { reachable: true, appVersion: "1.4.312", capabilities: [] } },
              }),
            };
          }
          if (key === "bot list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: { bots: [{ id: "b-ceo", name: "CEO", agent: "antigravity" }] },
              }),
            };
          }
          if (key === "automations list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: {
                  automations: [
                    { id: "auto-1", name: "urwork-pmo-audit" },
                    { id: "auto-2", name: "user-daily-digest" },
                  ],
                },
              }),
            };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
        },
      });

      assert.equal(report.ok, true);
      assert.equal(report.dryRun, true);
      assert.equal(dockerCalls, 0);
      assert.equal(report.gitea.action, "dry_run_down");
      assert.equal(
        orcaCalls.some((a) => a.includes("rm") || a.includes("remove")),
        false,
        "dryRun must never invoke Orca mutating commands",
      );
      assert.equal(report.orca.automations.length, 1);
      assert.equal(report.orca.automations[0]?.action, "planned_remove");
      assert.equal(
        report.orca.bots.find((b) => b.botName === "CEO")?.mcpAction,
        "planned_unbind",
      );
      assert.equal(
        report.orca.bots.find((b) => b.botName === "PMO")?.folderAction,
        "planned_remove_prestaged_dir",
      );
      assert.ok(report.homeCleanup.homeDirPlannedRemove);
      assert.equal(report.homeCleanup.homeDirRemoved, false);

      // Zero filesystem mutations
      assert.equal(existsSync(resolve(homeDir, "config.json")), true);
      assert.equal(existsSync(resolve(homeDir, "secrets.env")), true);
      assert.equal(existsSync(resolve(ceoDir, ".urwork-projection.json")), true);
      assert.equal(existsSync(pmoDir), true);
      assert.equal(existsSync(resolve(repoDir, "dist/orca/a.txt")), true);
      assert.equal(existsSync(resolve(repoDir, ".urwork/lead-charter.md")), true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("cleans bots & automations safely: unbinds MCP (idempotently), removes only urwork-* automations, protects live bots, removes pure pre-staged dirs, preserves unexpected files", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-uninst-bots-"));
    try {
      const homeDir = resolve(tmpRoot, "home");
      const botsDir = resolve(tmpRoot, "bots");
      const repoDir = resolve(tmpRoot, "repo");
      mkdirSync(repoDir, { recursive: true });
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: { provider: "none", mode: "disabled" },
        }),
        homeDir,
      );

      // 1. Live bot CEO (registered + bot.json + protected Orca files)
      const ceoDir = resolve(botsDir, "ceo-slug");
      mkdirSync(ceoDir, { recursive: true });
      writeFileSync(resolve(ceoDir, "bot.json"), JSON.stringify({ id: "live-ceo", name: "CEO" }), "utf8");
      writeFileSync(resolve(ceoDir, "AGENTS.md"), "# Orca Agents\n", "utf8");
      writeFileSync(resolve(ceoDir, "CLAUDE.md"), "# Orca Claude\n", "utf8");
      writeFileSync(resolve(ceoDir, "MEMORY.md"), "# Live Memory\n", "utf8");
      writeFileSync(resolve(ceoDir, "SOUL.md"), "# Live Soul\n", "utf8");
      writeFileSync(resolve(ceoDir, ".urwork-projection.json"), JSON.stringify({ botName: "CEO", role: "advisor" }), "utf8");
      writeFileSync(resolve(ceoDir, "MEMORY.urwork-projected.md"), "# Projected\n", "utf8");

      // 2. Live bot PMO (registered, tool already unbound -> idempotent, NO warning)
      const pmoDir = resolve(botsDir, "PMO");
      mkdirSync(pmoDir, { recursive: true });
      writeFileSync(resolve(pmoDir, "bot.json"), JSON.stringify({ id: "live-pmo", name: "PMO" }), "utf8");
      writeFileSync(resolve(pmoDir, ".urwork-projection.json"), JSON.stringify({ botName: "PMO", role: "pmo" }), "utf8");

      // 3. Pure pre-staged bot (no bot.json, only projection files) -> whole dir removed
      const pureStagedDir = resolve(botsDir, "urwork-lead");
      mkdirSync(pureStagedDir, { recursive: true });
      writeFileSync(
        resolve(pureStagedDir, ".urwork-projection.json"),
        JSON.stringify({ botName: "urwork-lead", role: "lead", files: ["SOUL.md", "MEMORY.urwork-projected.md"] }),
        "utf8",
      );
      writeFileSync(resolve(pureStagedDir, "SOUL.md"), "# Staged Lead\n", "utf8");
      writeFileSync(resolve(pureStagedDir, "MEMORY.urwork-projected.md"), "# Staged Mem\n", "utf8");

      // 4. Pre-staged bot with unexpected user file -> preserve folder & extra file, clean only projection metadata/memory + warn
      const mixedStagedDir = resolve(botsDir, "urwork-mixed");
      mkdirSync(mixedStagedDir, { recursive: true });
      writeFileSync(resolve(mixedStagedDir, ".urwork-projection.json"), JSON.stringify({ botName: "urwork-mixed" }), "utf8");
      writeFileSync(resolve(mixedStagedDir, "MEMORY.urwork-projected.md"), "# Staged\n", "utf8");
      writeFileSync(resolve(mixedStagedDir, "user-notes.txt"), "keep me\n", "utf8");

      // 5. Unrelated user bot (no .urwork-projection.json) -> completely untouched
      const userBotDir = resolve(botsDir, "my-personal-bot");
      mkdirSync(userBotDir, { recursive: true });
      writeFileSync(resolve(userBotDir, "bot.json"), JSON.stringify({ id: "user-1", name: "Personal" }), "utf8");

      const orcaCalls: (readonly string[])[] = [];
      const report = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: homeDir,
        orcaBotsDir: botsDir,
        orcaBin: "/mock/orca",
        orcaRunner: async (_bin, args) => {
          orcaCalls.push(args);
          const key = args.slice(0, 2).join(" ");
          if (args[0] === "status") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: { runtime: { reachable: true, appVersion: "1.4.312", capabilities: [] } },
              }),
            };
          }
          if (key === "bot list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: {
                  bots: [
                    { id: "live-ceo", name: "CEO", agent: "antigravity" },
                    { id: "live-pmo", name: "PMO", agent: "antigravity" },
                    { id: "user-1", name: "Personal", agent: "antigravity" },
                  ],
                },
              }),
            };
          }
          if (args.slice(0, 3).join(" ") === "bot tools rm") {
            const botIdx = args.indexOf("--bot");
            const botName = botIdx !== -1 ? args[botIdx + 1] : "";
            if (botName === "PMO") {
              return {
                exitCode: 1,
                stdout: JSON.stringify({
                  ok: false,
                  error: { code: "toolNotFound", message: "Bot does not have tool urwork" },
                }),
                stderr: "",
              };
            }
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
          }
          if (key === "automations list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: {
                  automations: [
                    { id: "a-urwork-1", name: "urwork-pmo-weekly" },
                    { id: "a-urwork-2", title: "URWORK-nightly-check" },
                    { id: "a-user-1", name: "my-backup-job" },
                  ],
                },
              }),
            };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
        },
      });

      assert.equal(report.ok, true);
      // CEO live bot: unbound, preserved protected files, removed only projection files, listed in manualActions
      const ceoRep = report.orca.bots.find((b) => b.botName === "CEO");
      assert.equal(ceoRep?.mcpAction, "unbound");
      assert.equal(ceoRep?.folderAction, "preserved_live_bot");
      assert.equal(existsSync(ceoDir), true);
      assert.equal(existsSync(resolve(ceoDir, ".urwork-projection.json")), false);
      assert.equal(existsSync(resolve(ceoDir, "MEMORY.urwork-projected.md")), false);
      assert.equal(readFileSync(resolve(ceoDir, "AGENTS.md"), "utf8"), "# Orca Agents\n");
      assert.equal(readFileSync(resolve(ceoDir, "CLAUDE.md"), "utf8"), "# Orca Claude\n");
      assert.equal(readFileSync(resolve(ceoDir, "MEMORY.md"), "utf8"), "# Live Memory\n");
      assert.equal(readFileSync(resolve(ceoDir, "SOUL.md"), "utf8"), "# Live Soul\n");
      assert.equal(existsSync(resolve(ceoDir, "bot.json")), true);
      assert.ok(report.manualActions.some((m) => m.includes("CEO")));

      // PMO live bot: already_unbound without warning
      const pmoRep = report.orca.bots.find((b) => b.botName === "PMO");
      assert.equal(pmoRep?.mcpAction, "already_unbound");
      assert.equal(
        report.warnings.some((w) => w.includes("PMO")),
        false,
        "already_unbound must not emit warning",
      );

      // Pure pre-staged dir deleted
      assert.equal(existsSync(pureStagedDir), false);
      assert.equal(
        report.orca.bots.find((b) => b.botName === "urwork-lead")?.folderAction,
        "removed_prestaged_dir",
      );

      // Mixed pre-staged dir preserved with extra user file + warning
      assert.equal(existsSync(mixedStagedDir), true);
      assert.equal(readFileSync(resolve(mixedStagedDir, "user-notes.txt"), "utf8"), "keep me\n");
      assert.equal(existsSync(resolve(mixedStagedDir, ".urwork-projection.json")), false);
      assert.equal(existsSync(resolve(mixedStagedDir, "MEMORY.urwork-projected.md")), false);
      assert.ok(report.warnings.some((w) => w.includes("urwork-mixed")));

      // Unrelated user bot never touched
      assert.equal(report.orca.bots.some((b) => b.botName === "Personal"), false);
      assert.equal(existsSync(resolve(userBotDir, "bot.json")), true);

      // Automations: ONLY urwork-* removed
      assert.deepEqual(
        report.orca.automations.map((a) => ({ id: a.id, action: a.action })),
        [
          { id: "a-urwork-1", action: "removed" },
          { id: "a-urwork-2", action: "removed" },
        ],
      );
      assert.equal(
        orcaCalls.some((a) => a.includes("a-user-1")),
        false,
        "User automation must never be removed",
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("checks active running leases before removing .urwork/state, cleans repo artifacts safely, preserves source/specs, and skips symlinks", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-uninst-repo-"));
    try {
      const homeDir = resolve(tmpRoot, "home");
      const botsDir = resolve(tmpRoot, "bots");
      const repo1 = resolve(tmpRoot, "repo-with-lease");
      const repo2 = resolve(tmpRoot, "repo-with-specs");
      const repo3 = resolve(tmpRoot, "repo-with-symlinks");
      const outsideTarget = resolve(tmpRoot, "outside-precious");
      mkdirSync(repo1, { recursive: true });
      mkdirSync(repo2, { recursive: true });
      mkdirSync(repo3, { recursive: true });
      mkdirSync(outsideTarget, { recursive: true });
      writeFileSync(resolve(outsideTarget, "secret.txt"), "do not delete\n", "utf8");

      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: { provider: "none", mode: "disabled" },
        }),
        homeDir,
      );
      upsertProjectRegistryEntry(
        {
          id: "r2",
          name: "Repo 2",
          aliases: [],
          repoPath: repo2,
          domain: "software",
          defaultBranch: "main",
          summary: "r2",
        },
        homeDir,
      );
      upsertProjectRegistryEntry(
        {
          id: "r3",
          name: "Repo 3",
          aliases: [],
          repoPath: repo3,
          domain: "software",
          defaultBranch: "main",
          summary: "r3",
        },
        homeDir,
      );

      // Repo 1: running lease + dist/orca + dist/keep.js + .urwork/runtime + .urwork/lead-charter.md + AGENTS.md
      upsertLeaseRecord(repo1, {
        leaseId: "lease-active-1",
        roleId: "software-builder",
        worktreePath: resolve(tmpRoot, "active-wt"),
        branch: "feat/in-flight",
        driver: "orca",
        dispatchId: "ctx_live_99",
        startedAt: new Date().toISOString(),
        status: "running",
      });
      mkdirSync(resolve(repo1, "dist/orca"), { recursive: true });
      writeFileSync(resolve(repo1, "dist/orca/out.md"), "gen\n", "utf8");
      writeFileSync(resolve(repo1, "dist/keep.js"), "export const keep = 1;\n", "utf8");
      mkdirSync(resolve(repo1, ".urwork/runtime"), { recursive: true });
      writeFileSync(resolve(repo1, ".urwork/lead-charter.md"), "# lead\n", "utf8");
      writeFileSync(resolve(repo1, "AGENTS.md"), "# Charter\n", "utf8");

      // Repo 2: has .urwork/specs/spec.md -> .urwork/ directory must NOT be removed
      mkdirSync(resolve(repo2, ".urwork/specs"), { recursive: true });
      writeFileSync(resolve(repo2, ".urwork/specs/spec.md"), "# Frozen Spec\n", "utf8");
      mkdirSync(resolve(repo2, ".urwork/runtime"), { recursive: true });

      // Repo 3: symlink .urwork and symlink dist/orca -> must skip and never touch outsideTarget
      symlinkSync(outsideTarget, resolve(repo3, ".urwork"));
      mkdirSync(resolve(repo3, "dist"), { recursive: true });
      symlinkSync(outsideTarget, resolve(repo3, "dist/orca"));

      const report = await uninstallUrwork({
        repoRoot: repo1,
        urworkHome: homeDir,
        orcaBotsDir: botsDir,
        orcaRunner: createUnreachableOrcaRunner(),
      });

      assert.equal(report.ok, true);

      // Repo 1: active lease detected BEFORE .urwork/state deletion; .urwork/ emptied & removed; dist/ preserved
      const r1Rep = report.repos.find((r) => r.repoRoot.endsWith("repo-with-lease"));
      assert.equal(r1Rep?.activeLeases.length, 1);
      assert.equal(r1Rep?.activeLeases[0]?.leaseId, "lease-active-1");
      assert.equal(r1Rep?.activeLeases[0]?.dispatchId, "ctx_live_99");
      assert.ok(report.warnings.some((w) => w.includes("lease-active-1")));
      assert.ok(report.manualActions.some((m) => m.includes("lease-active-1")));
      assert.equal(existsSync(resolve(repo1, "dist/orca")), false);
      assert.equal(existsSync(resolve(repo1, "dist/keep.js")), true);
      assert.equal(existsSync(resolve(repo1, ".urwork")), false);
      assert.equal(readFileSync(resolve(repo1, "AGENTS.md"), "utf8"), "# Charter\n");

      // Repo 2: .urwork/specs/ preserved, .urwork/runtime removed
      assert.equal(existsSync(resolve(repo2, ".urwork/runtime")), false);
      assert.equal(readFileSync(resolve(repo2, ".urwork/specs/spec.md"), "utf8"), "# Frozen Spec\n");

      // Repo 3: symlinks skipped, outsideTarget completely untouched
      const r3Rep = report.repos.find((r) => r.repoRoot.endsWith("repo-with-symlinks"));
      assert.ok((r3Rep?.skippedPaths.length ?? 0) >= 2);
      assert.equal(
        readFileSync(resolve(outsideTarget, "secret.txt"), "utf8"),
        "do not delete\n",
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("cleans only urwork-owned files in $URWORK_HOME and fails closed on /, homedir(), or symlink URWORK_HOME", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-uninst-home-"));
    try {
      const repoDir = resolve(tmpRoot, "repo");
      mkdirSync(repoDir, { recursive: true });
      const botsDir = resolve(tmpRoot, "bots");

      // 1. Safe home with ONLY urwork-owned files -> removes files, memory/, and homeDir itself
      const cleanHome = resolve(tmpRoot, "clean-home");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: { provider: "none", mode: "disabled" },
        }),
        cleanHome,
      );
      saveSecretEnvVar("URWORK_GITEA_TOKEN", "secret", cleanHome);
      upsertProjectRegistryEntry(
        {
          id: "p1",
          name: "P1",
          aliases: [],
          repoPath: repoDir,
          domain: "software",
          defaultBranch: "main",
          summary: "p1",
        },
        cleanHome,
      );
      mkdirSync(resolve(cleanHome, "memory/advisor"), { recursive: true });
      writeFileSync(resolve(cleanHome, "memory/advisor/log.md"), "memo\n", "utf8");

      const cleanRep = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: cleanHome,
        orcaBotsDir: botsDir,
        orcaRunner: createUnreachableOrcaRunner(),
      });
      assert.equal(cleanRep.ok, true);
      assert.equal(cleanRep.homeCleanup.homeDirRemoved, true);
      assert.equal(existsSync(cleanHome), false);

      // 2. Home with extra user file -> removes owned files but preserves extra file & homeDir
      const mixedHome = resolve(tmpRoot, "mixed-home");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: { provider: "none", mode: "disabled" },
        }),
        mixedHome,
      );
      writeFileSync(resolve(mixedHome, "custom-user-file.txt"), "keep\n", "utf8");
      const mixedRep = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: mixedHome,
        orcaBotsDir: botsDir,
        orcaRunner: createUnreachableOrcaRunner(),
      });
      assert.equal(mixedRep.ok, true);
      assert.equal(mixedRep.homeCleanup.homeDirRemoved, false);
      assert.equal(existsSync(resolve(mixedHome, "config.json")), false);
      assert.equal(readFileSync(resolve(mixedHome, "custom-user-file.txt"), "utf8"), "keep\n");

      // 3. Fail-closed guards: /, homedir(), and symlink URWORK_HOME (even with dryRun: true)
      const realTarget = resolve(tmpRoot, "real-home-target");
      const symlinkHome = resolve(tmpRoot, "symlink-home");
      mkdirSync(realTarget, { recursive: true });
      symlinkSync(realTarget, symlinkHome);

      for (const dangerousHome of ["/", homedir(), symlinkHome]) {
        await assert.rejects(
          () =>
            uninstallUrwork({
              repoRoot: repoDir,
              urworkHome: dangerousHome,
              dryRun: true,
              orcaRunner: createUnreachableOrcaRunner(),
            }),
          /Refusing to uninstall/,
          `Expected fail-closed rejection for URWORK_HOME=${dangerousHome}`,
        );
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
