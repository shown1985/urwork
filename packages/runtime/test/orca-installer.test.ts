import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  createDefaultGlobalConfig,
  createDefaultProjectorRegistry,
} from "@urwork/core";
import {
  installProjectionToOrca,
  loadGlobalConfig,
  loadProjectRegistry,
  saveGlobalConfig,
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
      assert.equal(loaded?.bots.advisor.name, "urwork-advisor");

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

  it("installs projections safely, preserves existing MEMORY.md, binds live bots, and respects dryRun", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-install-"));
    const botsDir = resolve(tmpRoot, "orca-bots");
    try {
      const existingLeadDir = resolve(botsDir, "urwork-lead");
      mkdirSync(existingLeadDir, { recursive: true });
      writeFileSync(resolve(existingLeadDir, "MEMORY.md"), "# User Orca Memory\n", "utf8");

      const config = createDefaultGlobalConfig({ host: { orcaBotsDir: botsDir } });
      const output = createDefaultProjectorRegistry().compile(
        [
          { role: "advisor", soulContent: "# Advisor" },
          { role: "lead", soulContent: "# Lead" },
          { role: "pmo", soulContent: "# PMO" },
        ],
        { target: "orca", version: "1.4.311", repoRootHint: "/tmp/urwork" },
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
                bots: [{ id: "b-lead", name: "urwork-lead", agent: "antigravity" }],
              },
            }),
          };
        }
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
      };

      const dryRes = await installProjectionToOrca({
        repoRoot: "/tmp/urwork",
        config,
        output,
        orcaBotsDir: botsDir,
        bindMcpTools: true,
        applyBotModels: true,
        dryRun: true,
        orcaBin: "/mock/orca",
        runner: mockRunner,
      });
      assert.equal(dryRes.dryRun, true);
      assert.equal(existsSync(resolve(botsDir, "urwork-advisor/SOUL.md")), false);
      assert.equal(
        runnerCalls.some((c) => c.args.includes("add") || c.args.includes("set")),
        false,
      );

      runnerCalls.length = 0;
      const res = await installProjectionToOrca({
        repoRoot: "/tmp/urwork",
        config,
        output,
        orcaBotsDir: botsDir,
        bindMcpTools: true,
        applyBotModels: true,
        dryRun: false,
        orcaBin: "/mock/orca",
        runner: mockRunner,
      });

      assert.equal(res.dryRun, false);
      assert.equal(res.bots.length, 3);
      assert.equal(existsSync(resolve(botsDir, "urwork-advisor/SOUL.md")), true);
      assert.equal(existsSync(resolve(botsDir, "urwork-advisor/MEMORY.md")), true);
      assert.equal(existsSync(resolve(botsDir, "urwork-lead/.urwork-projection.json")), true);

      // Existing MEMORY.md preserved untouched!
      assert.equal(
        readFileSync(resolve(existingLeadDir, "MEMORY.md"), "utf8"),
        "# User Orca Memory\n",
      );
      assert.equal(
        existsSync(resolve(existingLeadDir, "MEMORY.urwork-projected.md")),
        true,
      );

      const leadReport = res.bots.find((b) => b.role === "lead");
      assert.equal(leadReport?.memoryAction, "preserved_existing");
      assert.equal(leadReport?.registeredInOrca, true);
      assert.equal(leadReport?.mcpBound, true);
      assert.equal(leadReport?.modelApplied, true);

      // Advisor & PMO are not registered in Orca yet -> actionable nextCommands emitted
      assert.equal(res.nextCommands.length, 2);
      assert.ok(res.nextCommands.every((cmd) => cmd.includes("bot tools add")));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
