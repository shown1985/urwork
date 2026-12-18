import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  URWORK_FORGE_ROLE_PRINCIPALS,
  createDefaultGlobalConfig,
  createDefaultProjectTeamConfig,
  createDefaultProjectorRegistry,
  validateGlobalConfig,
} from "@urwork/core";
import {
  STANDARD_URWORK_LABELS,
  buildUrworkMcpCommand,
  ensureBuiltinGitea,
  installProjectionToOrca,
  loadGlobalConfig,
  loadProjectRegistry,
  loadSecretEnvVars,
  resolveOrcaBotFolder,
  saveGlobalConfig,
  saveProjectTeamConfig,
  saveSecretEnvVar,
  upsertProjectRegistryEntry,
  type OrcaCommandRunner,
} from "@urwork/runtime";

describe("@urwork/runtime global home store & safe Orca installer", () => {
  it("persists config, project registry, and 0600 secrets inside URWORK_HOME", () => {
    const homeDir = mkdtempSync(resolve(tmpdir(), "urwork-home-"));
    try {
      const cfg = createDefaultGlobalConfig();
      const savedPath = saveGlobalConfig(cfg, homeDir);
      assert.equal(existsSync(savedPath), true);
      const loaded = loadGlobalConfig(homeDir);
      assert.equal(loaded?.bots.advisor.name, "CEO");
      assert.equal(loaded?.bots.coordinator.name, "COO");
      assert.equal(loaded?.bots.coordinator.enabled, true);
      assert.equal(loaded?.bots.pmo.name, "PMO");
      assert.equal(loaded?.bots.lead.enabled, false);

      // Backward compatibility for legacy config.json missing bots.coordinator:
      // 1) non-colliding -> auto-fills COO
      const legacyHome1 = resolve(homeDir, "legacy-1");
      mkdirSync(legacyHome1, { recursive: true });
      const { coordinator: _omitCoord, ...legacyBots } = cfg.bots;
      writeFileSync(
        resolve(legacyHome1, "config.json"),
        JSON.stringify({ ...cfg, bots: legacyBots }, null, 2),
        "utf8",
      );
      const legacyLoaded1 = loadGlobalConfig(legacyHome1);
      assert.ok(legacyLoaded1);
      assert.equal(legacyLoaded1.bots.coordinator.name, "COO");
      assert.equal(legacyLoaded1.bots.coordinator.enabled, true);
      assert.equal(validateGlobalConfig(legacyLoaded1).valid, true);

      // 2) collision with legacy advisor.name === "COO" (case-insensitive) -> falls back to "urwork-coordinator"
      const legacyHome2 = resolve(homeDir, "legacy-2");
      mkdirSync(legacyHome2, { recursive: true });
      writeFileSync(
        resolve(legacyHome2, "config.json"),
        JSON.stringify(
          {
            ...cfg,
            bots: {
              ...legacyBots,
              advisor: { ...legacyBots.advisor, name: "coo" },
            },
          },
          null,
          2,
        ),
        "utf8",
      );
      const legacyLoaded2 = loadGlobalConfig(legacyHome2);
      assert.ok(legacyLoaded2);
      assert.equal(legacyLoaded2.bots.coordinator.name, "urwork-coordinator");
      assert.equal(validateGlobalConfig(legacyLoaded2).valid, true);

      // 3) round-trip idempotency for coordinator explicitly stored without effort
      const noEffortHome = resolve(homeDir, "no-effort");
      mkdirSync(noEffortHome, { recursive: true });
      const { effort: _omitEffort, ...coordNoEffort } = cfg.bots.coordinator;
      writeFileSync(
        resolve(noEffortHome, "config.json"),
        JSON.stringify(
          { ...cfg, bots: { ...cfg.bots, coordinator: coordNoEffort } },
          null,
          2,
        ),
        "utf8",
      );
      const noEffortLoaded = loadGlobalConfig(noEffortHome);
      assert.equal(noEffortLoaded?.bots.coordinator.effort, undefined);

      upsertProjectRegistryEntry(
        {
          id: "demo",
          name: "Demo",
          aliases: ["演示"],
          repoPath: "/tmp/demo",
          domain: "software",
          defaultBranch: "main",
          summary: "demo repo",
        },
        homeDir,
      );
      const reg = loadProjectRegistry(resolve(homeDir, "projects.json"));
      assert.equal(reg.length, 1);
      assert.equal(reg[0]?.id, "demo");

      const secretPath = saveSecretEnvVar("URWORK_GITEA_TOKEN", "secret-val", homeDir);
      const mode = statSync(secretPath).mode & 0o777;
      assert.equal(mode, 0o600);
      assert.ok(readFileSync(secretPath, "utf8").includes("URWORK_GITEA_TOKEN=secret-val"));
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("installs 3-bot projections (CEO/COO/PMO) safely, never writes Bot AGENTS/CLAUDE/MEMORY, binds role-scoped MCP, and optionally writes .urwork/lead-charter.md", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-install-"));
    const botsDir = resolve(tmpRoot, "orca-bots");
    const repoDir = resolve(tmpRoot, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(resolve(repoDir, "AGENTS.md"), "# Business Repo Charter\n", "utf8");
    try {
      const existingAdvisorDir = resolve(botsDir, "CEO");
      mkdirSync(existingAdvisorDir, { recursive: true });
      writeFileSync(resolve(existingAdvisorDir, "MEMORY.md"), "# User Orca Memory\n", "utf8");

      const config = createDefaultGlobalConfig({ host: { orcaBotsDir: botsDir } });
      const output = createDefaultProjectorRegistry().compile(
        [
          { role: "advisor", soulContent: "# Advisor" },
          { role: "coordinator", soulContent: "# Coordinator" },
          { role: "lead", soulContent: "# Lead" },
          { role: "pmo", soulContent: "# PMO" },
        ],
        { target: "orca", version: "1.4.311", repoRootHint: repoDir },
      );

      const runnerCalls: { args: readonly string[] }[] = [];
      const mockRunner: OrcaCommandRunner = async (_bin, args) => {
        runnerCalls.push({ args });
        const cmd = args.slice(0, 2).join(" ");
        if (cmd.startsWith("status")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              ok: true,
              result: { runtime: { reachable: true, appVersion: "1.4.311", capabilities: [] } },
            }),
          };
        }
        if (cmd === "agent installed") {
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { agents: [] } }) };
        }
        if (cmd === "mcp list") {
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { servers: [] } }) };
        }
        if (cmd === "bot list") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              ok: true,
              result: {
                bots: [
                  { id: "b-ceo", name: "CEO", agent: "antigravity" },
                  { id: "b-coo", name: "COO", agent: "antigravity" },
                ],
              },
            }),
          };
        }
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
      };

      const dryRes = await installProjectionToOrca({
        repoRoot: repoDir,
        config,
        output,
        orcaBotsDir: botsDir,
        bindMcpTools: true,
        applyBotModels: true,
        writeProjectLeadCharter: true,
        dryRun: true,
        orcaBin: "/mock/orca",
        runner: mockRunner,
      });
      assert.equal(dryRes.dryRun, true);
      assert.equal(existsSync(resolve(botsDir, "COO/SOUL.md")), false);
      assert.equal(existsSync(resolve(botsDir, "PMO/SOUL.md")), false);
      assert.equal(existsSync(resolve(repoDir, ".urwork/lead-charter.md")), false);
      assert.equal(dryRes.projectLeadCharterPath, undefined);
      assert.equal(
        runnerCalls.some((c) => c.args.includes("add") || c.args.includes("set")),
        false,
      );

      runnerCalls.length = 0;
      const res = await installProjectionToOrca({
        repoRoot: repoDir,
        config,
        output,
        orcaBotsDir: botsDir,
        bindMcpTools: true,
        applyBotModels: true,
        writeProjectLeadCharter: true,
        dryRun: false,
        orcaBin: "/mock/orca",
        runner: mockRunner,
      });

      assert.equal(res.dryRun, false);
      // 3 global bots (CEO + COO + PMO); Lead bot is NOT created by default
      assert.equal(res.bots.length, 3);
      assert.deepEqual(
        res.bots.map((b) => b.role),
        ["advisor", "coordinator", "pmo"],
      );
      assert.equal(existsSync(resolve(botsDir, "urwork-lead")), false);

      // Bot folders only receive SOUL.md + MEMORY.urwork-projected.md + .urwork-projection.json
      for (const botName of ["CEO", "COO", "PMO"]) {
        assert.equal(existsSync(resolve(botsDir, `${botName}/SOUL.md`)), true);
        assert.equal(existsSync(resolve(botsDir, `${botName}/MEMORY.urwork-projected.md`)), true);
        assert.equal(existsSync(resolve(botsDir, `${botName}/AGENTS.md`)), false);
        assert.equal(existsSync(resolve(botsDir, `${botName}/CLAUDE.md`)), false);
      }
      assert.equal(existsSync(resolve(botsDir, "COO/MEMORY.md")), false);
      assert.equal(existsSync(resolve(botsDir, "PMO/MEMORY.md")), false);

      // Existing MEMORY.md preserved untouched!
      assert.equal(
        readFileSync(resolve(existingAdvisorDir, "MEMORY.md"), "utf8"),
        "# User Orca Memory\n",
      );

      const advisorReport = res.bots.find((b) => b.role === "advisor");
      assert.equal(advisorReport?.memoryAction, "preserved_existing");
      assert.equal(advisorReport?.registeredInOrca, true);
      assert.equal(advisorReport?.mcpBound, true);
      assert.equal(advisorReport?.modelApplied, true);

      const coordinatorReport = res.bots.find((b) => b.role === "coordinator");
      assert.equal(coordinatorReport?.registeredInOrca, true);
      assert.equal(coordinatorReport?.mcpBound, true);
      assert.equal(coordinatorReport?.modelApplied, true);

      // Role-scoped MCP binding (--role advisor for CEO, --role coordinator for COO, --role pmo in nextCommands for PMO)
      const addCalls = runnerCalls.filter(
        (c) => c.args.slice(0, 3).join(" ") === "bot tools add",
      );
      assert.equal(addCalls.length, 2);
      assert.ok(addCalls.some((c) => c.args[3]?.endsWith(" --role advisor") && c.args.includes("CEO")));
      assert.ok(addCalls.some((c) => c.args[3]?.endsWith(" --role coordinator") && c.args.includes("COO")));

      // Only PMO is unregistered -> 1 nextCommand with --role pmo, NO Lead bot offer
      assert.equal(res.nextCommands.length, 1);
      assert.ok(res.nextCommands[0]?.includes("--role pmo"));
      assert.ok(res.nextCommands[0]?.includes("bot create --offer"));
      assert.equal(res.nextCommands.some((cmd) => cmd.includes("urwork-lead")), false);

      // Optional .urwork/lead-charter.md written without touching business repo AGENTS.md
      assert.equal(res.projectLeadCharterPath, resolve(repoDir, ".urwork/lead-charter.md"));
      assert.equal(existsSync(resolve(repoDir, ".urwork/lead-charter.md")), true);
      assert.equal(
        readFileSync(resolve(repoDir, "AGENTS.md"), "utf8"),
        "# Business Repo Charter\n",
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("matches existing Orca bot folders via bot.json display name and provisions built-in Gitea with 7 role tokens and 17 labels", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-builtin-gitea-"));
    const botsDir = resolve(tmpRoot, "bots");
    const homeDir = resolve(tmpRoot, "home");
    const repoDir = resolve(tmpRoot, "repo");
    mkdirSync(resolve(repoDir, "infra/gitea"), { recursive: true });
    writeFileSync(resolve(repoDir, "infra/gitea/docker-compose.yml"), "services: {}\n", "utf8");

    mkdirSync(resolve(botsDir, "new-bot"), { recursive: true });
    writeFileSync(
      resolve(botsDir, "new-bot/bot.json"),
      JSON.stringify({ id: "1", name: "CEO - 贾维斯", agent: "antigravity" }),
      "utf8",
    );
    assert.equal(resolveOrcaBotFolder(botsDir, "CEO - 贾维斯"), resolve(botsDir, "new-bot"));
    assert.equal(resolveOrcaBotFolder(botsDir, "urwork-lead"), resolve(botsDir, "urwork-lead"));

    let giteaUp = false;
    const users = new Set<string>();
    const tokenToUser = new Map<string, string>();
    const collaborators = new Map<string, string>();
    let repoCreated = false;

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyRaw = Buffer.concat(chunks).toString("utf8");
        res.setHeader("Content-Type", "application/json");
        const url = req.url ?? "";

        if (url === "/api/v1/version") {
          if (!giteaUp) {
            res.statusCode = 503;
            res.end(JSON.stringify({ error: "starting" }));
            return;
          }
          res.end(JSON.stringify({ version: "1.22.6" }));
          return;
        }

        if (url === "/api/v1/user") {
          const auth = req.headers.authorization ?? "";
          const tok = auth.replace(/^token\s+/i, "").trim();
          const login = tokenToUser.get(tok);
          if (!login) {
            res.statusCode = 401;
            res.end(JSON.stringify({ message: "unauthorized" }));
            return;
          }
          res.end(JSON.stringify({ login, is_admin: login === "urwork" }));
          return;
        }

        const tokMatch = url.match(/^\/api\/v1\/users\/([^/]+)\/tokens$/);
        if (tokMatch?.[1]) {
          const username = decodeURIComponent(tokMatch[1]);
          if (req.method === "GET") {
            res.end(JSON.stringify([]));
            return;
          }
          if (req.method === "POST") {
            const sha1 = `tok_${username}_sha1`;
            tokenToUser.set(sha1, username);
            res.end(JSON.stringify({ id: 1, name: "urwork-phase1", sha1 }));
            return;
          }
        }

        if (url === "/api/v1/repos/urwork/demo-proj" && req.method === "GET") {
          if (!repoCreated) {
            res.statusCode = 404;
            res.end(JSON.stringify({ message: "not found" }));
            return;
          }
          res.end(
            JSON.stringify({
              name: "demo-proj",
              html_url: "http://localhost:13000/urwork/demo-proj",
              clone_url: "http://localhost:13000/urwork/demo-proj.git",
              owner: { login: "urwork" },
            }),
          );
          return;
        }

        if (url === "/api/v1/user/repos" && req.method === "POST") {
          repoCreated = true;
          res.end(
            JSON.stringify({
              name: "demo-proj",
              html_url: "http://localhost:13000/urwork/demo-proj",
              clone_url: "http://localhost:13000/urwork/demo-proj.git",
              owner: { login: "urwork" },
            }),
          );
          return;
        }

        const collabMatch = url.match(/^\/api\/v1\/repos\/urwork\/demo-proj\/collaborators\/([^/]+)$/);
        if (collabMatch?.[1] && req.method === "PUT") {
          const parsed = JSON.parse(bodyRaw || "{}") as { permission?: string };
          collaborators.set(decodeURIComponent(collabMatch[1]), parsed.permission ?? "write");
          res.statusCode = 204;
          res.end();
          return;
        }

        if (url.includes("/labels") && req.method === "GET") {
          res.end(JSON.stringify([]));
          return;
        }
        if (url.includes("/milestones") && req.method === "GET") {
          res.end(JSON.stringify([]));
          return;
        }
        if (url.includes("/milestones") && req.method === "POST") {
          const parsed = JSON.parse(bodyRaw) as { title: string };
          res.end(JSON.stringify({ id: Math.floor(Math.random() * 1000) + 1, title: parsed.title }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const mockUrl = `http://127.0.0.1:${addr.port}`;

    let dockerReady = false;
    const runnerCmds: string[] = [];
    const mockGiteaRunner = async (bin: string, args: readonly string[]) => {
      const cmdLine = `${bin} ${args.join(" ")}`;
      runnerCmds.push(cmdLine);
      if (bin === "docker" && args[0] === "info") {
        return dockerReady
          ? { exitCode: 0, stdout: "ok", stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "daemon down" };
      }
      if (bin === "orb" && args[0] === "start") {
        dockerReady = true;
        return { exitCode: 0, stdout: "started", stderr: "" };
      }
      if (bin === "docker" && args[0] === "compose") {
        giteaUp = true;
        return { exitCode: 0, stdout: "up", stderr: "" };
      }
      if (bin === "docker" && args.includes("list")) {
        return {
          exitCode: 0,
          stdout: Array.from(users)
            .map((u, idx) => `${idx + 1}   ${u}   ${u}@urwork.local`)
            .join("\n"),
          stderr: "",
        };
      }
      if (bin === "docker" && args.includes("create")) {
        const uIdx = args.indexOf("--username");
        if (uIdx !== -1 && args[uIdx + 1]) users.add(args[uIdx + 1]!);
        return { exitCode: 0, stdout: "created", stderr: "" };
      }
      return { exitCode: 0, stdout: "ok", stderr: "" };
    };

    try {
      dockerReady = process.platform !== "darwin";
      const boot1 = await ensureBuiltinGitea({
        repoRoot: repoDir,
        urworkHome: homeDir,
        baseUrl: mockUrl,
        projectRepo: "demo-proj",
        writeRepoEnvFile: true,
        pollIntervalMs: 10,
        runner: mockGiteaRunner,
      });

      assert.equal(boot1.ok, true);
      assert.equal(boot1.adminUser, "urwork");
      assert.equal(boot1.adminPasswordHint, "urwork");
      assert.equal(boot1.containerStarted, true);
      assert.equal(boot1.tokensReused, false);
      assert.equal(boot1.rolePrincipals.length, URWORK_FORGE_ROLE_PRINCIPALS.length);
      assert.equal(URWORK_FORGE_ROLE_PRINCIPALS.length, 7);
      assert.equal(STANDARD_URWORK_LABELS.length, 17);
      assert.equal(boot1.initializedRepo?.created, true);
      assert.equal(boot1.initializedRepo?.collaboratorsGranted, 7);
      assert.equal(boot1.initializedRepo?.labelsEnsured, 17);
      assert.equal(collaborators.get("urwork-advisor"), "read");
      assert.equal(collaborators.get("urwork-coordinator"), "read");
      assert.equal(collaborators.get("urwork-po"), "write");
      assert.equal(collaborators.get("urwork-reviewer"), "write");
      assert.equal(collaborators.get("urwork-builder"), "write");

      const loadedSecrets = loadSecretEnvVars({
        urworkHome: homeDir,
        repoRoot: repoDir,
        includeProcessEnv: false,
      });
      assert.equal(loadedSecrets.URWORK_GITEA_TOKEN, "tok_urwork_sha1");
      assert.equal(loadedSecrets.URWORK_GITEA_COORDINATOR_TOKEN, "tok_urwork-coordinator_sha1");
      assert.equal(loadedSecrets.URWORK_GITEA_PO_TOKEN, "tok_urwork-po_sha1");
      assert.equal(loadedSecrets.URWORK_GITEA_REVIEWER_TOKEN, "tok_urwork-reviewer_sha1");

      // Second call reuses existing valid tokens without rotating
      const boot2 = await ensureBuiltinGitea({
        repoRoot: repoDir,
        urworkHome: homeDir,
        baseUrl: mockUrl,
        pollIntervalMs: 10,
        runner: mockGiteaRunner,
      });
      assert.equal(boot2.tokensReused, true);
      assert.equal(boot2.containerStarted, false);

      // When .urwork/team.json disables PO, repo collaborator derivation grants 6 roles
      collaborators.clear();
      const swTeam = createDefaultProjectTeamConfig({
        projectId: "demo-proj",
        domain: "software",
      });
      saveProjectTeamConfig(repoDir, {
        ...swTeam,
        roles: swTeam.roles.map((r) => (r.id === "po" ? { ...r, enabled: false } : r)),
      });
      const boot3 = await ensureBuiltinGitea({
        repoRoot: repoDir,
        urworkHome: homeDir,
        baseUrl: mockUrl,
        projectRepo: "demo-proj",
        pollIntervalMs: 10,
        runner: mockGiteaRunner,
      });
      assert.equal(boot3.initializedRepo?.collaboratorsGranted, 6);
      assert.equal(collaborators.has("urwork-po"), false);
      assert.equal(collaborators.get("urwork-coordinator"), "read");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("preserves legacy lead.agent fallback, omitted optional efforts, and opencode2 bot flags", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-cfg-compat-"));
    const homeDir = resolve(tmpRoot, "home");
    const botsDir = resolve(tmpRoot, "bots");
    mkdirSync(homeDir, { recursive: true });
    try {
      // 1. Legacy config without builderAgent/reviewerAgent falls back to bots.lead.agent ("codex")
      writeFileSync(
        resolve(homeDir, "config.json"),
        JSON.stringify({
          schemaVersion: "0.1",
          updatedAt: "2026-12-17T00:00:00.000Z",
          host: { target: "orca", version: "auto", environment: "local" },
          bots: {
            advisor: { name: "a", agent: "antigravity", model: "claude-opus-5-5", enabled: true },
            lead: { name: "l", agent: "codex", model: "gpt-6-astra", enabled: true },
            pmo: { name: "p", agent: "antigravity", model: "gemini-4-carbon", enabled: true },
          },
          execution: {
            builderModel: "gpt-6-astra",
            reviewerModel: "gemini-4-carbon",
          },
          forge: { provider: "none", mode: "disabled", tokenEnvVar: "URWORK_GITEA_TOKEN" },
        }),
        "utf8",
      );

      const legacyLoaded = loadGlobalConfig(homeDir);
      assert.equal(legacyLoaded?.execution.builderAgent, "codex");
      assert.equal(legacyLoaded?.execution.reviewerAgent, "codex");
      assert.equal(legacyLoaded?.bots.advisor.effort, undefined);
      assert.equal(legacyLoaded?.execution.builderEffort, undefined);
      assert.equal(legacyLoaded?.forge.baseUrl, undefined);

      // 2. Round-trip saveGlobalConfig -> loadGlobalConfig keeps omitted effort undefined
      const noEffortConfig = {
        ...legacyLoaded!,
        bots: {
          ...legacyLoaded!.bots,
          lead: {
            name: "urwork-lead",
            agent: "opencode2",
            model: "gpt-6-astra",
            enabled: true,
          },
        },
        execution: {
          builderAgent: "opencode2",
          builderModel: "gpt-6-astra",
          reviewerAgent: "antigravity",
          reviewerModel: "gemini-4-carbon",
        },
      };
      saveGlobalConfig(noEffortConfig, homeDir);
      const reloaded = loadGlobalConfig(homeDir);
      assert.deepEqual(reloaded, noEffortConfig);

      // 3. Installer skips `orca bot set --model` and omits `--model` in `bot create --offer` for opencode2
      const output = createDefaultProjectorRegistry().compile(
        [
          { role: "advisor", soulContent: "# Advisor" },
          { role: "coordinator", soulContent: "# Coordinator" },
          { role: "lead", soulContent: "# Lead" },
          { role: "pmo", soulContent: "# PMO" },
        ],
        { target: "orca", version: "1.4.312" },
      );
      const calls: (readonly string[])[] = [];
      const report = await installProjectionToOrca({
        repoRoot: "/tmp/urwork",
        config: noEffortConfig,
        output,
        orcaBotsDir: botsDir,
        bindMcpTools: false,
        applyBotModels: true,
        orcaBin: "/mock/orca",
        runner: async (_bin, args) => {
          calls.push(args);
          if (args.slice(0, 2).join(" ") === "bot list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: { bots: [{ id: "1", name: "urwork-lead", agent: "opencode2" }] },
              }),
            };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
        },
      });
      assert.equal(calls.some((a) => a.slice(0, 2).join(" ") === "bot set"), false);
      assert.equal(report.bots.find((b) => b.role === "lead")?.modelApplied, false);

      // 4. Superseded pre-staged folder (without bot.json) is cleaned up once Orca creates <slug>-2 with bot.json
      assert.equal(existsSync(resolve(botsDir, "urwork-lead/.urwork-projection.json")), true);
      mkdirSync(resolve(botsDir, "urwork-lead-2"), { recursive: true });
      writeFileSync(
        resolve(botsDir, "urwork-lead-2/bot.json"),
        JSON.stringify({ id: "real-id", name: "urwork-lead", agent: "opencode2" }),
        "utf8",
      );
      await installProjectionToOrca({
        repoRoot: "/tmp/urwork",
        config: noEffortConfig,
        output,
        orcaBotsDir: botsDir,
        bindMcpTools: false,
        applyBotModels: false,
        orcaBin: "/mock/orca",
        runner: async () => ({
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({ ok: true, result: { bots: [] } }),
        }),
      });
      assert.equal(existsSync(resolve(botsDir, "urwork-lead-2/SOUL.md")), true);
      assert.equal(existsSync(resolve(botsDir, "urwork-lead")), false);

      // 4b. Pre-staged folder containing user/Orca MEMORY.md or AGENTS.md must NOT be deleted when <slug>-2 appears
      const memProtectedDir = resolve(botsDir, "CEO");
      mkdirSync(memProtectedDir, { recursive: true });
      writeFileSync(resolve(memProtectedDir, ".urwork-projection.json"), "{}\n", "utf8");
      writeFileSync(resolve(memProtectedDir, "SOUL.md"), "# staged\n", "utf8");
      writeFileSync(resolve(memProtectedDir, "MEMORY.md"), "# User Orca Memory\n", "utf8");
      mkdirSync(resolve(botsDir, "CEO-2"), { recursive: true });
      writeFileSync(
        resolve(botsDir, "CEO-2/bot.json"),
        JSON.stringify({ id: "live-ceo-2", name: "CEO", agent: "antigravity" }),
        "utf8",
      );

      const agentsProtectedDir = resolve(botsDir, "PMO");
      mkdirSync(agentsProtectedDir, { recursive: true });
      writeFileSync(resolve(agentsProtectedDir, ".urwork-projection.json"), "{}\n", "utf8");
      writeFileSync(resolve(agentsProtectedDir, "AGENTS.md"), "# Custom Agents\n", "utf8");
      mkdirSync(resolve(botsDir, "PMO-2"), { recursive: true });
      writeFileSync(
        resolve(botsDir, "PMO-2/bot.json"),
        JSON.stringify({ id: "live-pmo-2", name: "PMO", agent: "antigravity" }),
        "utf8",
      );

      const twoBotCfg = createDefaultGlobalConfig({ host: { orcaBotsDir: botsDir } });
      await installProjectionToOrca({
        repoRoot: "/tmp/urwork",
        config: twoBotCfg,
        output,
        orcaBotsDir: botsDir,
        bindMcpTools: false,
        applyBotModels: false,
        orcaBin: "/mock/orca",
        runner: async () => ({
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({ ok: true, result: { bots: [] } }),
        }),
      });
      assert.equal(existsSync(resolve(botsDir, "CEO-2/SOUL.md")), true);
      assert.equal(existsSync(resolve(botsDir, "CEO/MEMORY.md")), true);
      assert.equal(
        readFileSync(resolve(botsDir, "CEO/MEMORY.md"), "utf8"),
        "# User Orca Memory\n",
      );
      assert.equal(existsSync(resolve(botsDir, "PMO-2/SOUL.md")), true);
      assert.equal(existsSync(resolve(botsDir, "PMO/AGENTS.md")), true);
      assert.equal(
        readFileSync(resolve(botsDir, "PMO/AGENTS.md"), "utf8"),
        "# Custom Agents\n",
      );

      // Pure urwork-only pre-staged folder (.urwork-projection.json + SOUL.md + MEMORY.urwork-projected.md) IS cleaned up
      rmSync(resolve(memProtectedDir, "MEMORY.md"));
      writeFileSync(resolve(memProtectedDir, "MEMORY.urwork-projected.md"), "# projected\n", "utf8");
      await installProjectionToOrca({
        repoRoot: "/tmp/urwork",
        config: twoBotCfg,
        output,
        orcaBotsDir: botsDir,
        bindMcpTools: false,
        applyBotModels: false,
        orcaBin: "/mock/orca",
        runner: async () => ({
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({ ok: true, result: { bots: [] } }),
        }),
      });
      assert.equal(existsSync(memProtectedDir), false);

      // 5. Prefers the folder whose bot.json id matches live Orca bot id when deleted duplicate folders exist
      mkdirSync(resolve(botsDir, "urwork-lead-3"), { recursive: true });
      writeFileSync(
        resolve(botsDir, "urwork-lead-3/bot.json"),
        JSON.stringify({ id: "live-id-3", name: "urwork-lead", agent: "antigravity" }),
        "utf8",
      );
      assert.equal(
        resolveOrcaBotFolder(botsDir, "urwork-lead", new Set(["live-id-3"])),
        resolve(botsDir, "urwork-lead-3"),
      );
      assert.equal(
        resolveOrcaBotFolder(botsDir, "urwork-lead", new Set(["real-id"])),
        resolve(botsDir, "urwork-lead-2"),
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("pins process.execPath for local Orca MCP binding, quotes whitespace, and falls back to node for remote environments", async () => {
    const defaultCmd = buildUrworkMcpCommand("/tmp/urwork");
    assert.ok(defaultCmd.includes(process.execPath));
    assert.ok(
      defaultCmd.endsWith(resolve("/tmp/urwork", "packages/cli/src/mcp-stdio.ts")),
    );

    const quotedCmd = buildUrworkMcpCommand(
      "/tmp/my urwork",
      "/opt/my node/bin/node",
      "advisor",
    );
    assert.equal(
      quotedCmd,
      `'/opt/my node/bin/node' '${resolve("/tmp/my urwork", "packages/cli/src/mcp-stdio.ts")}' --role advisor`,
    );

    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-execpath-"));
    const botsDir = resolve(tmpRoot, "bots");
    try {
      const output = createDefaultProjectorRegistry().compile(
        [
          { role: "advisor", soulContent: "# Advisor" },
          { role: "coordinator", soulContent: "# Coordinator" },
          { role: "lead", soulContent: "# Lead" },
          { role: "pmo", soulContent: "# PMO" },
        ],
        { target: "orca", version: "1.4.312" },
      );

      const mockRunnerFor =
        (sink: (readonly string[])[]): OrcaCommandRunner =>
        async (_bin, args) => {
          sink.push(args);
          if (args.slice(0, 2).join(" ") === "bot list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: {
                  bots: [{ id: "1", name: "CEO", agent: "antigravity" }],
                },
              }),
            };
          }
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({ ok: true, result: {} }),
          };
        };

      const localCalls: (readonly string[])[] = [];
      const localCfg = createDefaultGlobalConfig({
        host: { environment: "local", orcaBotsDir: botsDir },
      });
      const localRes = await installProjectionToOrca({
        repoRoot: "/tmp/urwork",
        config: localCfg,
        output,
        orcaBotsDir: botsDir,
        bindMcpTools: true,
        orcaBin: "/mock/orca",
        runner: mockRunnerFor(localCalls),
      });
      const localAddCall = localCalls.find(
        (a) => a.slice(0, 3).join(" ") === "bot tools add",
      );
      assert.equal(
        localAddCall?.[3],
        buildUrworkMcpCommand("/tmp/urwork", undefined, "advisor"),
      );
      assert.equal(localRes.nextCommands.length, 2);
      assert.ok(
        localRes.nextCommands.some((cmd) =>
          cmd.includes(buildUrworkMcpCommand("/tmp/urwork", undefined, "coordinator")),
        ),
      );
      assert.ok(
        localRes.nextCommands.some((cmd) =>
          cmd.includes(buildUrworkMcpCommand("/tmp/urwork", undefined, "pmo")),
        ),
      );

      const remoteCalls: (readonly string[])[] = [];
      const remoteCfg = createDefaultGlobalConfig({
        host: { environment: "remote-box", orcaBotsDir: botsDir },
      });
      const remoteRes = await installProjectionToOrca({
        repoRoot: "/tmp/urwork",
        config: remoteCfg,
        output,
        orcaBotsDir: botsDir,
        bindMcpTools: true,
        orcaBin: "/mock/orca",
        runner: mockRunnerFor(remoteCalls),
      });
      const remoteAddCall = remoteCalls.find(
        (a) => a.slice(0, 3).join(" ") === "bot tools add",
      );
      assert.equal(
        remoteAddCall?.[3],
        buildUrworkMcpCommand("/tmp/urwork", "node", "advisor"),
      );
      assert.equal(remoteRes.nextCommands.length, 2);
      assert.ok(
        remoteRes.nextCommands.some((cmd) =>
          cmd.includes(buildUrworkMcpCommand("/tmp/urwork", "node", "coordinator")),
        ),
      );
      assert.ok(
        remoteRes.nextCommands.some((cmd) =>
          cmd.includes(buildUrworkMcpCommand("/tmp/urwork", "node", "pmo")),
        ),
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("unconditionally protects Orca bot AGENTS/CLAUDE/bot.json/MEMORY.md even on generic fallback or forceMemory, and rejects symlink .urwork/lead-charter.md", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-install-protect-"));
    const botsDir = resolve(tmpRoot, "orca-bots");
    const repoDir = resolve(tmpRoot, "repo");
    const advisorDir = resolve(botsDir, "CEO");
    mkdirSync(advisorDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(resolve(advisorDir, "MEMORY.md"), "# Precious Orca Live Memory\n", "utf8");
    writeFileSync(resolve(advisorDir, "bot.json"), JSON.stringify({ id: "b1", name: "CEO" }), "utf8");
    writeFileSync(resolve(repoDir, "AGENTS.md"), "# Original Business Repo AGENTS.md\n", "utf8");

    try {
      const config = createDefaultGlobalConfig({ host: { orcaBotsDir: botsDir } });
      // Compile with generic@default fallback (emits AGENTS.md + MEMORY.md)
      const genericOut = createDefaultProjectorRegistry().compile(
        [
          { role: "advisor", soulContent: "# Advisor Generic" },
          { role: "lead", soulContent: "# Lead Generic" },
          { role: "pmo", soulContent: "# PMO Generic" },
        ],
        { target: "generic" },
      );
      assert.equal(genericOut.manifest.projectorId, "generic@default");

      const noopRunner: OrcaCommandRunner = async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({ ok: true, result: { bots: [] } }),
      });

      // 1 & 2. Generic fallback + forceMemory:true must NOT write AGENTS.md, CLAUDE.md, bot.json, or overwrite MEMORY.md
      const res = await installProjectionToOrca({
        repoRoot: repoDir,
        config,
        output: genericOut,
        orcaBotsDir: botsDir,
        bindMcpTools: false,
        forceMemory: true,
        orcaBin: "/mock/orca",
        runner: noopRunner,
      });

      assert.equal(existsSync(resolve(advisorDir, "SOUL.md")), true);
      assert.equal(existsSync(resolve(advisorDir, "MEMORY.urwork-projected.md")), true);
      assert.equal(existsSync(resolve(advisorDir, "AGENTS.md")), false);
      assert.equal(existsSync(resolve(advisorDir, "CLAUDE.md")), false);
      assert.equal(
        readFileSync(resolve(advisorDir, "MEMORY.md"), "utf8"),
        "# Precious Orca Live Memory\n",
      );
      assert.equal(
        readFileSync(resolve(advisorDir, "bot.json"), "utf8"),
        JSON.stringify({ id: "b1", name: "CEO" }),
      );
      const advisorRep = res.bots.find((b) => b.role === "advisor");
      assert.equal(advisorRep?.memoryAction, "preserved_existing");
      assert.ok(advisorRep?.warnings.some((w) => w.includes("forceMemory=true is ignored")));

      // 3. Symlink at .urwork/lead-charter.md -> ../AGENTS.md fails closed without modifying AGENTS.md
      mkdirSync(resolve(repoDir, ".urwork"), { recursive: true });
      symlinkSync(resolve(repoDir, "AGENTS.md"), resolve(repoDir, ".urwork/lead-charter.md"));
      await assert.rejects(
        () =>
          installProjectionToOrca({
            repoRoot: repoDir,
            config,
            output: genericOut,
            orcaBotsDir: botsDir,
            bindMcpTools: false,
            writeProjectLeadCharter: true,
            orcaBin: "/mock/orca",
            runner: noopRunner,
          }),
        /symbolic link/,
      );
      assert.equal(
        readFileSync(resolve(repoDir, "AGENTS.md"), "utf8"),
        "# Original Business Repo AGENTS.md\n",
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("idempotently rebinds MCP tools when Orca reports toolNameTaken or 'already has a tool named', and warns cleanly if rm fails", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-rebind-"));
    const botsDir = resolve(tmpRoot, "bots");
    const repoDir = resolve(tmpRoot, "repo");
    mkdirSync(repoDir, { recursive: true });
    try {
      const config = createDefaultGlobalConfig({ host: { orcaBotsDir: botsDir } });
      const output = createDefaultProjectorRegistry().compile(
        [
          { role: "advisor", soulContent: "# Advisor" },
          { role: "lead", soulContent: "# Lead" },
          { role: "pmo", soulContent: "# PMO" },
        ],
        { target: "orca", version: "1.4.312", repoRootHint: repoDir },
      );

      // Case 1: CEO fails with JSON error.code=toolNameTaken, PMO fails with stderr "already has a tool named"
      const calls: (readonly string[])[] = [];
      const addAttempts = new Map<string, number>();
      const runner: OrcaCommandRunner = async (_bin, args) => {
        calls.push(args);
        const cmd = args.slice(0, 3).join(" ");
        if (args.slice(0, 2).join(" ") === "bot list") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              ok: true,
              result: {
                bots: [
                  { id: "b-ceo", name: "CEO", agent: "antigravity" },
                  { id: "b-pmo", name: "PMO", agent: "antigravity" },
                ],
              },
            }),
          };
        }
        if (cmd === "bot tools add") {
          const botIdx = args.indexOf("--bot");
          const botName = botIdx !== -1 ? args[botIdx + 1] ?? "" : "";
          const attempt = (addAttempts.get(botName) ?? 0) + 1;
          addAttempts.set(botName, attempt);
          if (attempt === 1 && botName === "CEO") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: false,
                error: { code: "toolNameTaken", message: "Tool already exists" },
              }),
            };
          }
          if (attempt === 1 && botName === "PMO") {
            return {
              exitCode: 1,
              stdout: "",
              stderr: "Error: Bot 'PMO' already has a tool named 'urwork'",
            };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
        }
        if (cmd === "bot tools rm") {
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
        }
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
      };

      const res = await installProjectionToOrca({
        repoRoot: repoDir,
        config,
        output,
        orcaBotsDir: botsDir,
        bindMcpTools: true,
        orcaBin: "/mock/orca",
        runner,
      });

      const ceo = res.bots.find((b) => b.role === "advisor");
      const pmo = res.bots.find((b) => b.role === "pmo");
      assert.equal(ceo?.mcpBound, true);
      assert.equal(ceo?.warnings.length, 0);
      assert.equal(pmo?.mcpBound, true);
      assert.equal(pmo?.warnings.length, 0);
      assert.equal(addAttempts.get("CEO"), 2);
      assert.equal(addAttempts.get("PMO"), 2);
      assert.equal(
        calls.filter((c) => c.slice(0, 4).join(" ") === "bot tools rm urwork").length,
        2,
      );

      // Case 2: If bot tools rm fails, skip retry, leave mcpBound=false, push warning
      const failRmCalls: (readonly string[])[] = [];
      const failRmRes = await installProjectionToOrca({
        repoRoot: repoDir,
        config,
        output,
        orcaBotsDir: botsDir,
        bindMcpTools: true,
        orcaBin: "/mock/orca",
        runner: async (_bin, args) => {
          failRmCalls.push(args);
          const cmd = args.slice(0, 3).join(" ");
          if (args.slice(0, 2).join(" ") === "bot list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: { bots: [{ id: "b-ceo", name: "CEO", agent: "antigravity" }] },
              }),
            };
          }
          if (cmd === "bot tools add") {
            return {
              exitCode: 1,
              stdout: JSON.stringify({
                ok: false,
                error: { code: "toolNameTaken", message: "taken" },
              }),
              stderr: "",
            };
          }
          if (cmd === "bot tools rm") {
            return { exitCode: 1, stdout: "", stderr: "permission denied" };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
        },
      });

      const failCeo = failRmRes.bots.find((b) => b.role === "advisor");
      assert.equal(failCeo?.mcpBound, false);
      assert.equal(failCeo?.warnings.length, 1);
      assert.ok(failCeo?.warnings[0]?.includes("orca bot tools rm urwork failed"));
      assert.equal(
        failRmCalls.filter((c) => c.slice(0, 3).join(" ") === "bot tools add").length,
        1,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
