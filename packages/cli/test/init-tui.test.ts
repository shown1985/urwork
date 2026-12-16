import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { loadGlobalConfig, loadProjectRegistry, type OrcaCommandRunner } from "@urwork/runtime";
import { runCliCommand } from "../src/commands.ts";
import { runInitWizard } from "../src/init-tui.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const roleHubDir = resolve(repoRoot, "role-hub");

const mockOrcaRunner: OrcaCommandRunner = async (_bin, args) => {
  const key = args.slice(0, 2).join(" ");
  if (key.startsWith("status")) {
    return {
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        ok: true,
        result: {
          runtime: {
            reachable: true,
            appVersion: "1.4.311",
            capabilities: ["bots.project-binding.v1"],
          },
        },
      }),
    };
  }
  if (key === "agent installed") {
    return {
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        ok: true,
        result: { agents: [{ id: "antigravity", name: "Antigravity", default: true }] },
      }),
    };
  }
  if (key === "mcp list") {
    return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { servers: [] } }) };
  }
  if (key === "bot list") {
    return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { bots: [] } }) };
  }
  return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
};

describe("@urwork/cli init TUI wizard & install command", () => {
  it("runs interactive TUI session enforcing cross-family re-prompt and writes config/registry/secrets/projections", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-tui-"));
    const homeDir = resolve(tmpRoot, "home");
    const botsDir = resolve(tmpRoot, "orca-bots");
    const outDir = resolve(tmpRoot, "dist-orca");

    try {
      const input = new PassThrough();
      const output = new PassThrough();
      let rendered = "";
      output.on("data", (chunk: Buffer) => {
        rendered += chunk.toString("utf8");
      });

      const answers = [
        "", // target (orca)
        "", // version (auto)
        "", // env (local)
        "my-advisor",
        "", // advisor agent
        "", // advisor model (claude-opus-5-5)
        "", // advisor effort
        "my-lead",
        "", // lead agent
        "", // lead model
        "", // lead effort
        "my-pmo",
        "", // pmo agent
        "claude-sonnet-5-5", // INTENTIONAL same-family violation vs claude-opus-5-5
        "gemini-4-carbon", // valid cross-family recovery
        "", // pmo effort
        "", // builderModel
        "", // reviewerModel
        "remote", // gitea mode
        "http://127.0.0.1:13000",
        "shown1985",
        "tok-test-123",
        "y", // register project
        "urwork-demo",
        "urwork demo",
        "urwork,治理框架",
        "y", // install to local orca
        "y", // bind MCP
        "n", // apply models
        "y", // final confirm
      ];

      input.end(`${answers.join("\n")}\n`);

      const res = await runInitWizard({
        repoRoot,
        roleHubDir,
        urworkHome: homeDir,
        orcaBotsDir: botsDir,
        outDir,
        orcaBin: "/mock/orca",
        orcaRunner: mockOrcaRunner,
        isInteractive: true,
        input,
        output,
      });

      assert.equal(res.ok, true);
      assert.equal(res.cancelled, false);
      assert.equal(res.projectorId, "orca@1.4");
      assert.ok(rendered.includes("跨家族校验未通过"));

      const loadedCfg = loadGlobalConfig(homeDir);
      assert.equal(loadedCfg?.bots.advisor.name, "my-advisor");
      assert.equal(loadedCfg?.bots.pmo.model, "gemini-4-carbon");
      assert.equal(loadedCfg?.forge.mode, "remote");

      const reg = loadProjectRegistry(resolve(homeDir, "projects.json"));
      assert.equal(reg[0]?.id, "urwork-demo");
      assert.deepEqual(reg[0]?.aliases, ["urwork", "治理框架"]);

      const secretsPath = resolve(homeDir, "secrets.env");
      assert.equal(statSync(secretsPath).mode & 0o777, 0o600);
      assert.ok(readFileSync(secretsPath, "utf8").includes("URWORK_GITEA_TOKEN=tok-test-123"));

      assert.equal(existsSync(resolve(outDir, "projection.manifest.json")), true);
      assert.equal(existsSync(resolve(botsDir, "my-advisor/SOUL.md")), true);
      assert.equal(existsSync(resolve(botsDir, "my-lead/AGENTS.md")), true);
      assert.equal(existsSync(resolve(botsDir, "my-pmo/CLAUDE.md")), true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("supports --yes non-interactive init, rejects cross-family violations, and runs install --dry-run", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-init-yes-"));
    const homeDir = resolve(tmpRoot, "home");
    const botsDir = resolve(tmpRoot, "orca-bots");
    const outDir = resolve(tmpRoot, "dist-orca");

    try {
      const badLogs: string[] = [];
      const badExit = await runCliCommand(
        [
          "init",
          "--yes",
          "--home",
          homeDir,
          "--advisor-model",
          "claude-opus-5-5",
          "--pmo-model",
          "claude-sonnet-5-5",
        ],
        {
          repoRoot,
          roleHubDir,
          stdout: (l) => badLogs.push(l),
          stderr: (l) => badLogs.push(l),
        },
      );
      assert.equal(badExit, 1);

      const okLogs: string[] = [];
      const okExit = await runCliCommand(
        [
          "init",
          "--yes",
          "--home",
          homeDir,
          "--bots-dir",
          botsDir,
          "--out",
          outDir,
          "--install-orca",
          "--no-bind-mcp",
        ],
        {
          repoRoot,
          roleHubDir,
          stdout: (l) => okLogs.push(l),
          stderr: (l) => okLogs.push(l),
        },
      );
      assert.equal(okExit, 0);
      assert.equal(existsSync(resolve(homeDir, "config.json")), true);
      assert.equal(existsSync(resolve(botsDir, "urwork-lead/SOUL.md")), true);

      const installLogs: string[] = [];
      const dryInstallExit = await runCliCommand(
        [
          "install",
          "--target",
          "orca",
          "--home",
          homeDir,
          "--bots-dir",
          resolve(tmpRoot, "dry-bots"),
          "--out",
          resolve(tmpRoot, "dry-out"),
          "--dry-run",
        ],
        {
          repoRoot,
          roleHubDir,
          stdout: (l) => installLogs.push(l),
          stderr: (l) => installLogs.push(l),
        },
      );
      assert.equal(dryInstallExit, 0);
      const parsed = JSON.parse(installLogs.join("\n")) as {
        ok: boolean;
        dryRun: boolean;
        bots: unknown[];
      };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.bots.length, 3);
      assert.equal(existsSync(resolve(tmpRoot, "dry-bots")), false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
