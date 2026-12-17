import { execFileSync } from "node:child_process";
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
  assertSafeUrworkHome,
  isLocalDockerEndpoint,
  isLoopbackGiteaUrl,
  resolveOrcaBotFolder,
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

function createLocalDockerRunner(
  calls: { bin: string; args: readonly string[] }[],
  opts: {
    readonly contextLine?: string;
    readonly contextExitCode?: number;
    readonly infoExitCode?: number;
    readonly downExitCode?: number;
  } = {},
): BuiltinGiteaCommandRunner {
  const ctxLine =
    opts.contextLine ?? "orbstack\tunix:///Users/test/.orbstack/run/docker.sock\n";
  return async (bin, args) => {
    calls.push({ bin, args });
    if (args[0] === "context") {
      const code = opts.contextExitCode ?? 0;
      return {
        exitCode: code,
        stdout: code === 0 ? ctxLine : "",
        stderr: code === 0 ? "" : "context inspect failed",
      };
    }
    const stripped =
      args[0] === "--context" && args.length >= 2 ? args.slice(2) : args;
    if (stripped[0] === "info") {
      const code = opts.infoExitCode ?? 0;
      return {
        exitCode: code,
        stdout: code === 0 ? "ok" : "",
        stderr: code === 0 ? "" : "Cannot connect to Docker daemon",
      };
    }
    if (stripped[0] === "compose") {
      const code = opts.downExitCode ?? 0;
      return {
        exitCode: code,
        stdout: code === 0 ? "ok" : "",
        stderr: code === 0 ? "" : "compose down failed",
      };
    }
    return { exitCode: 0, stdout: "ok", stderr: "" };
  };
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

  it("validates local Docker daemon endpoints strictly and rejects remote or credentialed endpoints", () => {
    assert.equal(isLocalDockerEndpoint("unix:///var/run/docker.sock"), true);
    assert.equal(
      isLocalDockerEndpoint("unix:///Users/shawn/.orbstack/run/docker.sock"),
      true,
    );
    assert.equal(isLocalDockerEndpoint("npipe:////./pipe/docker_engine"), true);
    assert.equal(isLocalDockerEndpoint("npipe:///pipe/docker_engine"), true);
    assert.equal(isLocalDockerEndpoint("tcp://localhost:2375"), true);
    assert.equal(isLocalDockerEndpoint("tcp://127.0.0.1:2375"), true);
    assert.equal(isLocalDockerEndpoint("http://[::1]:2375"), true);
    assert.equal(isLocalDockerEndpoint("https://LOCALHOST:2376"), true);

    assert.equal(isLocalDockerEndpoint(""), false);
    assert.equal(isLocalDockerEndpoint("   "), false);
    assert.equal(isLocalDockerEndpoint("unix://"), false);
    assert.equal(isLocalDockerEndpoint("unix://   "), false);
    assert.equal(isLocalDockerEndpoint("ssh://audit.invalid"), false);
    assert.equal(isLocalDockerEndpoint("ssh://user@localhost"), false);
    assert.equal(isLocalDockerEndpoint("tcp://192.168.0.86:2375"), false);
    assert.equal(isLocalDockerEndpoint("tcp://localhost.evil.com:2375"), false);
    assert.equal(isLocalDockerEndpoint("tcp://user:pass@localhost:2375"), false);
    assert.equal(isLocalDockerEndpoint("http://user@127.0.0.1:2375"), false);
    assert.equal(isLocalDockerEndpoint("not-an-endpoint"), false);
  });

  it("handles local-docker Gitea teardown: pins verified local context, preserves volumes by default, purges only when confirmed, and skips cleanly when docker is unavailable", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-uninst-gitea-"));
    try {
      const repoDir = resolve(tmpRoot, "repo");
      const composePath = setupLocalComposeRepo(repoDir);
      const botsDir = resolve(tmpRoot, "bots");

      // 1. Default local-docker: inspects context, pins --context orbstack, runs `down` (NO -v)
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
      const rep1 = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: home1,
        orcaBotsDir: botsDir,
        env: {},
        orcaRunner: createUnreachableOrcaRunner(),
        dockerRunner: createLocalDockerRunner(dockerCalls1),
      });
      assert.equal(rep1.ok, true);
      assert.equal(rep1.gitea.action, "down_volumes_preserved");
      assert.equal(rep1.gitea.volumesPurged, false);
      assert.deepEqual(dockerCalls1, [
        {
          bin: "docker",
          args: [
            "context",
            "inspect",
            "--format",
            "{{.Name}}\t{{.Endpoints.docker.Host}}",
          ],
        },
        { bin: "docker", args: ["--context", "orbstack", "info"] },
        {
          bin: "docker",
          args: [
            "--context",
            "orbstack",
            "compose",
            "-f",
            composePath,
            "down",
          ],
        },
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
        env: {},
        purgeGiteaData: true,
        orcaRunner: createUnreachableOrcaRunner(),
        dockerRunner: createLocalDockerRunner(dockerCalls2),
      });
      assert.equal(rep2.ok, true);
      assert.equal(rep2.gitea.action, "down_volumes_purged");
      assert.equal(rep2.gitea.volumesPurged, true);
      assert.deepEqual(dockerCalls2, [
        {
          bin: "docker",
          args: [
            "context",
            "inspect",
            "--format",
            "{{.Name}}\t{{.Endpoints.docker.Host}}",
          ],
        },
        { bin: "docker", args: ["--context", "orbstack", "info"] },
        {
          bin: "docker",
          args: [
            "--context",
            "orbstack",
            "compose",
            "-f",
            composePath,
            "down",
            "-v",
          ],
        },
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
          env: {},
          confirmPurgeGiteaData: async (info) => {
            receivedInfo = info;
            return confirmed;
          },
          orcaRunner: createUnreachableOrcaRunner(),
          dockerRunner: createLocalDockerRunner(dockerCallsC),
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
        const composeCall = dockerCallsC.find((c) => c.args.includes("compose"));
        assert.equal(composeCall?.args.includes("-v"), confirmed);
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
        env: {},
        orcaRunner: createUnreachableOrcaRunner(),
        dockerRunner: createLocalDockerRunner(dockerCallsDown, {
          infoExitCode: 1,
        }),
      });
      assert.equal(repDown.ok, true);
      assert.equal(repDown.gitea.action, "skipped_docker_unavailable");
      assert.equal(dockerCallsDown.length, 2);
      assert.equal(dockerCallsDown[0]?.bin, "docker");
      assert.equal(
        dockerCallsDown.some((c) => c.bin === "orb" || c.bin === "open"),
        false,
      );
      assert.equal(
        dockerCallsDown.some((c) => c.args.includes("compose")),
        false,
      );
      assert.ok(repDown.warnings.some((w) => w.includes("Docker daemon unavailable")));

      // 5. Remote DOCKER_HOST rejected with ZERO Docker calls even when purgeGiteaData=true
      const homeRemoteHost = resolve(tmpRoot, "home-remote-docker-host");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: {
            provider: "gitea",
            mode: "local-docker",
            baseUrl: "http://localhost:13000",
          },
        }),
        homeRemoteHost,
      );
      const dockerCallsRemoteHost: { bin: string; args: readonly string[] }[] = [];
      const repRemoteHost = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: homeRemoteHost,
        orcaBotsDir: botsDir,
        purgeGiteaData: true,
        env: { DOCKER_HOST: "ssh://audit.invalid" },
        orcaRunner: createUnreachableOrcaRunner(),
        dockerRunner: createLocalDockerRunner(dockerCallsRemoteHost),
      });
      assert.equal(repRemoteHost.ok, true);
      assert.equal(repRemoteHost.gitea.action, "skipped_remote");
      assert.equal(repRemoteHost.gitea.volumesPurged, false);
      assert.equal(dockerCallsRemoteHost.length, 0);
      assert.ok(repRemoteHost.warnings.some((w) => w.includes("DOCKER_HOST")));

      // 6. Remote Docker context rejected without running info or compose down
      const homeRemoteCtx = resolve(tmpRoot, "home-remote-docker-ctx");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: {
            provider: "gitea",
            mode: "local-docker",
            baseUrl: "http://localhost:13000",
          },
        }),
        homeRemoteCtx,
      );
      const dockerCallsRemoteCtx: { bin: string; args: readonly string[] }[] = [];
      const repRemoteCtx = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: homeRemoteCtx,
        orcaBotsDir: botsDir,
        purgeGiteaData: true,
        env: {},
        orcaRunner: createUnreachableOrcaRunner(),
        dockerRunner: createLocalDockerRunner(dockerCallsRemoteCtx, {
          contextLine: "my-remote\tssh://remote.host\n",
        }),
      });
      assert.equal(repRemoteCtx.ok, true);
      assert.equal(repRemoteCtx.gitea.action, "skipped_remote");
      assert.equal(repRemoteCtx.gitea.volumesPurged, false);
      assert.equal(dockerCallsRemoteCtx.length, 1);
      assert.equal(dockerCallsRemoteCtx[0]?.args[0], "context");
      assert.ok(
        repRemoteCtx.warnings.some(
          (w) => w.includes("my-remote") && w.includes("ssh://remote.host"),
        ),
      );

      // 7. Local DOCKER_HOST unix socket succeeds without --context
      const homeLocalHost = resolve(tmpRoot, "home-local-docker-host");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: {
            provider: "gitea",
            mode: "local-docker",
            baseUrl: "http://localhost:13000",
          },
        }),
        homeLocalHost,
      );
      const dockerCallsLocalHost: { bin: string; args: readonly string[] }[] = [];
      const repLocalHost = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: homeLocalHost,
        orcaBotsDir: botsDir,
        env: { DOCKER_HOST: "unix:///var/run/docker.sock" },
        orcaRunner: createUnreachableOrcaRunner(),
        dockerRunner: createLocalDockerRunner(dockerCallsLocalHost),
      });
      assert.equal(repLocalHost.ok, true);
      assert.equal(repLocalHost.gitea.action, "down_volumes_preserved");
      assert.deepEqual(dockerCallsLocalHost, [
        { bin: "docker", args: ["info"] },
        { bin: "docker", args: ["compose", "-f", composePath, "down"] },
      ]);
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
          label: "forge.provider=none even with local-docker mode",
          writeCfg: (home) => {
            mkdirSync(home, { recursive: true });
            writeFileSync(
              resolve(home, "config.json"),
              JSON.stringify({
                host: { orcaBotsDir: botsDir },
                forge: {
                  provider: "none",
                  mode: "local-docker",
                  baseUrl: "http://localhost:13000",
                },
              }),
              "utf8",
            );
          },
          expectedAction: "skipped_disabled",
        },
        {
          label: "forge.provider missing or unsupported",
          writeCfg: (home) => {
            mkdirSync(home, { recursive: true });
            writeFileSync(
              resolve(home, "config.json"),
              JSON.stringify({
                host: { orcaBotsDir: botsDir },
                forge: {
                  provider: "github",
                  mode: "local-docker",
                  baseUrl: "http://localhost:13000",
                },
              }),
              "utf8",
            );
          },
          expectedAction: "skipped_invalid_config",
        },
        {
          label: "local-docker with absent baseUrl",
          writeCfg: (home) => {
            mkdirSync(home, { recursive: true });
            writeFileSync(
              resolve(home, "config.json"),
              JSON.stringify({
                host: { orcaBotsDir: botsDir },
                forge: {
                  provider: "gitea",
                  mode: "local-docker",
                },
              }),
              "utf8",
            );
          },
          expectedAction: "skipped_invalid_config",
        },
        {
          label: "local-docker with blank baseUrl",
          writeCfg: (home) => {
            mkdirSync(home, { recursive: true });
            writeFileSync(
              resolve(home, "config.json"),
              JSON.stringify({
                host: { orcaBotsDir: botsDir },
                forge: {
                  provider: "gitea",
                  mode: "local-docker",
                  baseUrl: "   ",
                },
              }),
              "utf8",
            );
          },
          expectedAction: "skipped_invalid_config",
        },
        {
          label: "local-docker with non-string baseUrl",
          writeCfg: (home) => {
            mkdirSync(home, { recursive: true });
            writeFileSync(
              resolve(home, "config.json"),
              JSON.stringify({
                host: { orcaBotsDir: botsDir },
                forge: {
                  provider: "gitea",
                  mode: "local-docker",
                  baseUrl: 13000,
                },
              }),
              "utf8",
            );
          },
          expectedAction: "skipped_invalid_config",
        },
        {
          label: "unknown forge.mode",
          writeCfg: (home) => {
            mkdirSync(home, { recursive: true });
            writeFileSync(
              resolve(home, "config.json"),
              JSON.stringify({
                host: { orcaBotsDir: botsDir },
                forge: {
                  provider: "gitea",
                  mode: "hybrid",
                  baseUrl: "http://localhost:13000",
                },
              }),
              "utf8",
            );
          },
          expectedAction: "skipped_invalid_config",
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

      // 4. Filesystem-identity / case-variant home-directory guard (even in dryRun)
      const mockUserHome = resolve(tmpRoot, "FakeUserHome");
      mkdirSync(mockUserHome, { recursive: true });
      assert.throws(
        () => assertSafeUrworkHome(mockUserHome, mockUserHome),
        /Refusing to uninstall/,
      );
      if (process.platform === "darwin" || process.platform === "win32") {
        const flippedMockHome = resolve(tmpRoot, "fakeuserhome");
        assert.throws(
          () => assertSafeUrworkHome(flippedMockHome, mockUserHome),
          /Refusing to uninstall/,
        );
        const flippedRealHome = homedir().replace(/[a-zA-Z]/g, (ch) =>
          ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(),
        );
        if (flippedRealHome !== homedir()) {
          await assert.rejects(
            () =>
              uninstallUrwork({
                repoRoot: repoDir,
                urworkHome: flippedRealHome,
                dryRun: true,
                orcaRunner: createUnreachableOrcaRunner(),
              }),
            /Refusing to uninstall/,
          );
        }
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("enforces strict botsDir containment and symlink guards without reading or deleting outside files", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-uninst-botcontain-"));
    try {
      const homeDir = resolve(tmpRoot, "home");
      const botsDir = resolve(tmpRoot, "bots");
      const repoDir = resolve(tmpRoot, "repo");
      const outsideDir = resolve(tmpRoot, "outside");
      const outsideAliasTarget = resolve(tmpRoot, "outside-alias");
      const outsideBotJson = resolve(tmpRoot, "outside-secret-bot.json");
      mkdirSync(botsDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(resolve(outsideAliasTarget, "CEO"), { recursive: true });

      // Outside directory targeted by `../outside`
      writeFileSync(
        resolve(outsideDir, "bot.json"),
        JSON.stringify({ id: "outside-id", name: "Outside" }),
        "utf8",
      );
      writeFileSync(
        resolve(outsideDir, ".urwork-projection.json"),
        JSON.stringify({ botName: "Outside", role: "advisor" }),
        "utf8",
      );
      writeFileSync(resolve(outsideDir, "SOUL.md"), "# Outside Soul\n", "utf8");
      writeFileSync(
        resolve(outsideDir, "MEMORY.urwork-projected.md"),
        "# Outside Proj\n",
        "utf8",
      );

      // Outside directory targeted via symlinked parent `alias/CEO`
      symlinkSync(outsideAliasTarget, resolve(botsDir, "alias"));
      writeFileSync(
        resolve(outsideAliasTarget, "CEO/bot.json"),
        JSON.stringify({ id: "alias-id", name: "CEO" }),
        "utf8",
      );
      writeFileSync(
        resolve(outsideAliasTarget, "CEO/.urwork-projection.json"),
        JSON.stringify({ botName: "CEO", role: "lead" }),
        "utf8",
      );
      writeFileSync(
        resolve(outsideAliasTarget, "CEO/SOUL.md"),
        "# Alias Soul\n",
        "utf8",
      );
      writeFileSync(
        resolve(outsideAliasTarget, "CEO/MEMORY.urwork-projected.md"),
        "# Alias Proj\n",
        "utf8",
      );

      // Symlinked bot.json inside a normal bot folder
      writeFileSync(
        outsideBotJson,
        JSON.stringify({ id: "secret-id", name: "SecretBot" }),
        "utf8",
      );
      const symBotJsonDir = resolve(botsDir, "sym-bot-json");
      mkdirSync(symBotJsonDir, { recursive: true });
      symlinkSync(outsideBotJson, resolve(symBotJsonDir, "bot.json"));
      writeFileSync(
        resolve(symBotJsonDir, ".urwork-projection.json"),
        JSON.stringify({ botName: "SymBot", role: "pmo" }),
        "utf8",
      );

      // resolveOrcaBotFolder must ignore symlinked dirs & symlinked bot.json
      assert.equal(
        resolveOrcaBotFolder(botsDir, "SecretBot"),
        resolve(botsDir, "SecretBot"),
      );
      assert.equal(
        resolveOrcaBotFolder(botsDir, "CEO"),
        resolve(botsDir, "CEO"),
      );

      // Write tampered config.json directly (bypassing saveGlobalConfig validation)
      mkdirSync(homeDir, { recursive: true });
      writeFileSync(
        resolve(homeDir, "config.json"),
        JSON.stringify({
          host: { orcaBotsDir: botsDir },
          forge: { provider: "none", mode: "disabled" },
          bots: {
            advisor: { enabled: true, name: "../outside" },
            lead: { enabled: true, name: "alias/CEO" },
            pmo: { enabled: false },
          },
        }),
        "utf8",
      );

      const orcaCalls: (readonly string[])[] = [];
      const report = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: homeDir,
        orcaBotsDir: botsDir,
        orcaBin: "/mock/orca",
        orcaRunner: async (_bin, args) => {
          orcaCalls.push(args);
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
          if (args.slice(0, 2).join(" ") === "bot list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: {
                  bots: [
                    { id: "outside-id", name: "Outside", agent: "antigravity" },
                    { id: "alias-id", name: "CEO", agent: "antigravity" },
                    { id: "secret-id", name: "SecretBot", agent: "antigravity" },
                  ],
                },
              }),
            };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { automations: [] } }) };
        },
      });

      assert.equal(report.ok, true);
      const outsideRep = report.orca.bots.find((b) => b.role === "advisor");
      assert.equal(outsideRep?.folderAction, "skipped_unsafe_path");
      assert.equal(outsideRep?.mcpAction, "skipped_not_registered");
      assert.equal(outsideRep?.hasBotJson, false);

      const aliasRep = report.orca.bots.find((b) => b.role === "lead");
      assert.equal(aliasRep?.folderAction, "skipped_symlink");
      assert.equal(aliasRep?.mcpAction, "skipped_not_registered");
      assert.equal(aliasRep?.hasBotJson, false);

      const symJsonRep = report.orca.bots.find((b) => b.botDir === symBotJsonDir);
      assert.equal(symJsonRep?.folderAction, "preserved_live_bot");
      assert.equal(symJsonRep?.mcpAction, "skipped_not_registered");

      // ZERO files outside botsDir were deleted and ZERO tools rm calls targeted leaked IDs
      assert.equal(
        orcaCalls.some((a) => a.slice(0, 3).join(" ") === "bot tools rm"),
        false,
      );
      assert.equal(existsSync(resolve(outsideDir, ".urwork-projection.json")), true);
      assert.equal(existsSync(resolve(outsideDir, "MEMORY.urwork-projected.md")), true);
      assert.equal(existsSync(resolve(outsideDir, "SOUL.md")), true);
      assert.equal(existsSync(resolve(outsideAliasTarget, "CEO/.urwork-projection.json")), true);
      assert.equal(existsSync(resolve(outsideAliasTarget, "CEO/MEMORY.urwork-projected.md")), true);
      assert.equal(existsSync(resolve(outsideAliasTarget, "CEO/SOUL.md")), true);
      assert.equal(existsSync(outsideBotJson), true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("protects repo cleanup targets containing active or secondary git worktrees", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-uninst-nested-wt-"));
    try {
      const homeDir = resolve(tmpRoot, "home");
      const botsDir = resolve(tmpRoot, "bots");
      const repoDir = resolve(tmpRoot, "repo");
      mkdirSync(repoDir, { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "t@urwork.local"], { cwd: repoDir, stdio: "pipe" });
      writeFileSync(resolve(repoDir, "README.md"), "# repo\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });

      const nestedWt = resolve(repoDir, ".urwork/runtime/wt-active");
      mkdirSync(resolve(repoDir, ".urwork/runtime"), { recursive: true });
      execFileSync(
        "git",
        ["worktree", "add", "-b", "feat/nested-wt", nestedWt],
        { cwd: repoDir, stdio: "pipe" },
      );
      const untrackedInWt = resolve(nestedWt, "untracked-wip.txt");
      writeFileSync(untrackedInWt, "do not lose me\n", "utf8");

      upsertLeaseRecord(repoDir, {
        leaseId: "lease-nested-1",
        roleId: "software-builder",
        worktreePath: nestedWt,
        branch: "feat/nested-wt",
        driver: "orca",
        startedAt: new Date().toISOString(),
        status: "running",
      });

      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: { provider: "none", mode: "disabled" },
        }),
        homeDir,
      );

      // Dry-run must NOT plan deleting .urwork/runtime or .urwork
      const dryRep = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: homeDir,
        orcaBotsDir: botsDir,
        dryRun: true,
        orcaRunner: createUnreachableOrcaRunner(),
      });
      assert.equal(dryRep.ok, true);
      const dryRepoRep = dryRep.repos[0];
      assert.ok(dryRepoRep?.skippedPaths.some((p) => p.endsWith(".urwork/runtime")));
      assert.equal(
        dryRepoRep?.plannedPaths.some((p) => p.endsWith(".urwork/runtime") || p.endsWith(".urwork")),
        false,
      );

      // Real run must keep .urwork/runtime and nested worktree + untracked file intact
      const realRep = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: homeDir,
        orcaBotsDir: botsDir,
        orcaRunner: createUnreachableOrcaRunner(),
      });
      assert.equal(realRep.ok, true);
      const realRepoRep = realRep.repos[0];
      assert.ok(realRepoRep?.skippedPaths.some((p) => p.endsWith(".urwork/runtime")));
      assert.ok(
        realRep.warnings.some((w) => w.includes("contains active or secondary worktree")),
      );
      assert.equal(existsSync(resolve(repoDir, ".urwork/runtime")), true);
      assert.equal(readFileSync(untrackedInWt, "utf8"), "do not lose me\n");
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("uses two-pass stable-ID matching so renamed bots unbind accurately and unrelated same-name bots are never touched", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-uninst-idmatch-"));
    try {
      const repoDir = resolve(tmpRoot, "repo");
      mkdirSync(repoDir, { recursive: true });

      // Case 1: Unrelated bot { id: "other-id", name: "CEO" } listed BEFORE real owner { id: "real-ceo-id", name: "Advisor-Renamed" }
      const home1 = resolve(tmpRoot, "home-1");
      const botsDir1 = resolve(tmpRoot, "bots-1");
      const ceoSlugDir1 = resolve(botsDir1, "ceo-slug");
      mkdirSync(ceoSlugDir1, { recursive: true });
      writeFileSync(
        resolve(ceoSlugDir1, "bot.json"),
        JSON.stringify({ id: "real-ceo-id", name: "Advisor-Renamed" }),
        "utf8",
      );
      writeFileSync(
        resolve(ceoSlugDir1, ".urwork-projection.json"),
        JSON.stringify({ botName: "CEO", role: "advisor" }),
        "utf8",
      );
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir1 },
          forge: { provider: "none", mode: "disabled" },
          bots: {
            advisor: { enabled: true, name: "CEO" },
            coordinator: { enabled: false },
            lead: { enabled: false },
            pmo: { enabled: false },
          },
        }),
        home1,
      );

      const rmTargets1: string[] = [];
      const rep1 = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: home1,
        orcaBotsDir: botsDir1,
        orcaBin: "/mock/orca",
        orcaRunner: async (_bin, args) => {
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
          if (args.slice(0, 2).join(" ") === "bot list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: {
                  bots: [
                    { id: "other-id", name: "CEO", agent: "antigravity" },
                    { id: "real-ceo-id", name: "Advisor-Renamed", agent: "antigravity" },
                  ],
                },
              }),
            };
          }
          if (args.slice(0, 3).join(" ") === "bot tools rm") {
            const idx = args.indexOf("--bot");
            if (idx !== -1 && args[idx + 1]) rmTargets1.push(args[idx + 1]!);
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { automations: [] } }) };
        },
      });
      assert.equal(rep1.ok, true);
      assert.deepEqual(rmTargets1, ["Advisor-Renamed"]);
      assert.equal(rmTargets1.includes("CEO"), false);

      // Case 2: real-ceo-id is absent from live bots while unrelated { id: "other-id", name: "CEO" } exists -> MUST NOT fall back to name
      const home2 = resolve(tmpRoot, "home-2");
      const botsDir2 = resolve(tmpRoot, "bots-2");
      const ceoSlugDir2 = resolve(botsDir2, "ceo-slug");
      mkdirSync(ceoSlugDir2, { recursive: true });
      writeFileSync(
        resolve(ceoSlugDir2, "bot.json"),
        JSON.stringify({ id: "real-ceo-id", name: "CEO" }),
        "utf8",
      );
      writeFileSync(
        resolve(ceoSlugDir2, ".urwork-projection.json"),
        JSON.stringify({ botName: "CEO", role: "advisor" }),
        "utf8",
      );
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir2 },
          forge: { provider: "none", mode: "disabled" },
          bots: {
            advisor: { enabled: true, name: "CEO" },
            coordinator: { enabled: false },
            lead: { enabled: false },
            pmo: { enabled: false },
          },
        }),
        home2,
      );

      const rmTargets2: string[] = [];
      const rep2 = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: home2,
        orcaBotsDir: botsDir2,
        orcaBin: "/mock/orca",
        orcaRunner: async (_bin, args) => {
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
          if (args.slice(0, 2).join(" ") === "bot list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: {
                  bots: [{ id: "other-id", name: "CEO", agent: "antigravity" }],
                },
              }),
            };
          }
          if (args.slice(0, 3).join(" ") === "bot tools rm") {
            const idx = args.indexOf("--bot");
            if (idx !== -1 && args[idx + 1]) rmTargets2.push(args[idx + 1]!);
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { automations: [] } }) };
        },
      });
      assert.equal(rep2.ok, true);
      assert.deepEqual(rmTargets2, []);
      const ceoRep2 = rep2.orca.bots.find((b) => b.botDir === ceoSlugDir2);
      assert.equal(ceoRep2?.mcpAction, "skipped_not_registered");

      // Case 3: Distinct existing directories sharing a display name are both retained in candidates
      const home3 = resolve(tmpRoot, "home-3");
      const botsDir3 = resolve(tmpRoot, "bots-3");
      const dirA = resolve(botsDir3, "ceo-a");
      const dirB = resolve(botsDir3, "ceo-b");
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      writeFileSync(
        resolve(dirA, "bot.json"),
        JSON.stringify({ id: "id-a", name: "CEO" }),
        "utf8",
      );
      writeFileSync(
        resolve(dirA, ".urwork-projection.json"),
        JSON.stringify({ botName: "CEO", role: "advisor" }),
        "utf8",
      );
      writeFileSync(
        resolve(dirB, ".urwork-projection.json"),
        JSON.stringify({ botName: "CEO", role: "advisor" }),
        "utf8",
      );
      writeFileSync(resolve(dirB, "SOUL.md"), "# Stale pre-staged\n", "utf8");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir3 },
          forge: { provider: "none", mode: "disabled" },
          bots: {
            advisor: { enabled: false },
            coordinator: { enabled: false },
            lead: { enabled: false },
            pmo: { enabled: false },
          },
        }),
        home3,
      );
      const rep3 = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: home3,
        orcaBotsDir: botsDir3,
        orcaRunner: createUnreachableOrcaRunner(),
      });
      assert.equal(rep3.ok, true);
      assert.equal(rep3.orca.bots.length, 2);
      assert.equal(
        rep3.orca.bots.find((b) => b.botDir === dirA)?.folderAction,
        "preserved_live_bot",
      );
      assert.equal(
        rep3.orca.bots.find((b) => b.botDir === dirB)?.folderAction,
        "removed_prestaged_dir",
      );
      assert.equal(existsSync(dirA), true);
      assert.equal(existsSync(dirB), false);

      // Case 4: Enabled coordinator (COO) bot is discovered, unbound via Orca, and preserved as live bot
      const home4 = resolve(tmpRoot, "home-4");
      const botsDir4 = resolve(tmpRoot, "bots-4");
      const cooDir4 = resolve(botsDir4, "coo-slug");
      mkdirSync(cooDir4, { recursive: true });
      writeFileSync(
        resolve(cooDir4, "bot.json"),
        JSON.stringify({ id: "live-coo-id", name: "COO" }),
        "utf8",
      );
      writeFileSync(
        resolve(cooDir4, ".urwork-projection.json"),
        JSON.stringify({ botName: "COO", role: "coordinator" }),
        "utf8",
      );
      writeFileSync(
        resolve(cooDir4, "MEMORY.urwork-projected.md"),
        "# Projected\n",
        "utf8",
      );
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir4 },
          forge: { provider: "none", mode: "disabled" },
          bots: {
            advisor: { enabled: false },
            coordinator: { enabled: true, name: "COO" },
            lead: { enabled: false },
            pmo: { enabled: false },
          },
        }),
        home4,
      );
      const rmTargets4: string[] = [];
      const rep4 = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: home4,
        orcaBotsDir: botsDir4,
        orcaBin: "/mock/orca",
        orcaRunner: async (_bin, args) => {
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
          if (args.slice(0, 2).join(" ") === "bot list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: {
                  bots: [{ id: "live-coo-id", name: "COO", agent: "antigravity" }],
                },
              }),
            };
          }
          if (args.slice(0, 3).join(" ") === "bot tools rm") {
            const idx = args.indexOf("--bot");
            if (idx !== -1 && args[idx + 1]) rmTargets4.push(args[idx + 1]!);
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { automations: [] } }) };
        },
      });
      assert.equal(rep4.ok, true);
      assert.deepEqual(rmTargets4, ["COO"]);
      const cooRep4 = rep4.orca.bots.find((b) => b.role === "coordinator");
      assert.equal(cooRep4?.botName, "COO");
      assert.equal(cooRep4?.mcpAction, "unbound");
      assert.equal(cooRep4?.folderAction, "preserved_live_bot");
      assert.equal(existsSync(resolve(cooDir4, "bot.json")), true);
      assert.equal(existsSync(resolve(cooDir4, ".urwork-projection.json")), false);
      assert.equal(existsSync(resolve(cooDir4, "MEMORY.urwork-projected.md")), false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("preserves $URWORK_HOME configuration when an earlier teardown step fails and completes cleanup on retry", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-uninst-retry-"));
    try {
      const homeDir = resolve(tmpRoot, "home");
      const botsDir = resolve(tmpRoot, "bots");
      const repoDir = resolve(tmpRoot, "repo");
      setupLocalComposeRepo(repoDir);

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

      // Run 1: docker compose down fails -> ok=false, config.json preserved & in skippedPaths
      const callsRun1: { bin: string; args: readonly string[] }[] = [];
      const rep1 = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: homeDir,
        orcaBotsDir: botsDir,
        env: {},
        orcaRunner: createUnreachableOrcaRunner(),
        dockerRunner: createLocalDockerRunner(callsRun1, { downExitCode: 1 }),
      });
      assert.equal(rep1.ok, false);
      assert.equal(rep1.gitea.action, "failed");
      assert.equal(existsSync(resolve(homeDir, "config.json")), true);
      assert.ok(
        rep1.homeCleanup.skippedPaths.includes(resolve(homeDir, "config.json")),
      );
      assert.equal(rep1.homeCleanup.removedPaths.length, 0);
      assert.ok(rep1.warnings.some((w) => w.includes("Preserved URWORK_HOME")));
      assert.ok(rep1.manualActions.some((m) => m.includes("urwork uninstall")));

      // Run 2: Docker recovers -> Docker is invoked again, ok=true, config.json and homeDir removed
      const callsRun2: { bin: string; args: readonly string[] }[] = [];
      const rep2 = await uninstallUrwork({
        repoRoot: repoDir,
        urworkHome: homeDir,
        orcaBotsDir: botsDir,
        env: {},
        orcaRunner: createUnreachableOrcaRunner(),
        dockerRunner: createLocalDockerRunner(callsRun2, { downExitCode: 0 }),
      });
      assert.equal(rep2.ok, true);
      assert.equal(rep2.gitea.action, "down_volumes_preserved");
      assert.ok(callsRun2.some((c) => c.args.includes("compose")));
      assert.equal(existsSync(resolve(homeDir, "config.json")), false);
      assert.equal(existsSync(homeDir), false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
