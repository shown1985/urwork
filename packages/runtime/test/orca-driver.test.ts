import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  OrcaDriver,
  extractWorkerTail,
  inspectOrcaEnvironment,
  listOrcaAgentModels,
  listOrcaEnvironments,
  readLeaseState,
  resolveOrcaBinary,
  type OrcaCommandRunner,
} from "@urwork/runtime";
import type { CompiledBotBundle } from "@urwork/core";

const baseBundle: CompiledBotBundle = {
  leaseId: "orca-lease-1",
  roleId: "software-builder",
  hierarchyLevel: "builder",
  modelTier: "tier-3",
  principal: {
    id: "urwork-builder",
    gitName: "urwork-builder",
    gitEmail: "builder@urwork.local",
  },
  systemPrompt: "# Builder SOUL",
  taskPrompt: "# Implement Track 1 fix",
  writeAllowlist: ["src/**"],
  readonlyPaths: ["AGENTS.md"],
};

describe("@urwork/runtime OrcaDriver & environment doctor", () => {
  it("resolves Orca binary honoring explicit override and env vars", () => {
    assert.equal(resolveOrcaBinary("/custom/bin/orca"), "/custom/bin/orca");
    const resolvedDefault = resolveOrcaBinary();
    assert.ok(resolvedDefault.length > 0);
  });

  it("prepares worktree with readonly symlinks, runs lease to succeeded, gates --effort on --model, activates & cleans up", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-orca-"));
    const repoRoot = resolve(tmpRoot, "repo");
    const wtPath = resolve(tmpRoot, "wt-fix");
    try {
      mkdirSync(resolve(repoRoot, "data/raw"), { recursive: true });
      mkdirSync(wtPath, { recursive: true });
      writeFileSync(resolve(repoRoot, "data/raw/dataset.csv"), "id\n1\n", "utf8");

      const calls: { bin: string; args: readonly string[] }[] = [];
      let showPolls = 0;
      const runner: OrcaCommandRunner = async (bin, args) => {
        calls.push({ bin, args });
        const cmd = args.slice(0, 2).join(" ");
        if (cmd === "worktree create") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({ ok: true, result: { path: wtPath } }),
          };
        }
        if (cmd === "orchestration run-create") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({ ok: true, result: { runId: "run_test_1" } }),
          };
        }
        if (cmd === "orchestration worker-start") {
          mkdirSync(resolve(wtPath, ".urwork"), { recursive: true });
          writeFileSync(
            resolve(wtPath, ".urwork/receipt.json"),
            JSON.stringify({ status: "ready_for_review" }),
            "utf8",
          );
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_1" } }),
          };
        }
        if (cmd === "orchestration worker-show") {
          showPolls += 1;
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              ok: true,
              result: { state: showPolls >= 2 ? "succeeded" : "ready" },
            }),
          };
        }
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
      };

      const driver = new OrcaDriver({
        orcaBin: "/mock/orca",
        environment: "local",
        agent: "antigravity",
        model: "claude-opus-5-5",
        effort: "high",
        onServer: "shawn-office",
        keepOpen: true,
        pollIntervalMs: 10,
        runner,
      });

      const ws = await driver.prepareWorkspace({
        repoRoot,
        baseRef: "main",
        branch: "fix/orca-1",
        readonlyLinks: ["data/raw"],
      });
      assert.equal(ws.worktreePath, wtPath);
      assert.equal(existsSync(resolve(wtPath, "data/raw/dataset.csv")), true);

      await driver.attachReferences(ws, ["http://127.0.0.1:13000/owner/repo/issues/1"]);

      const leaseRes = await driver.runLease(ws, baseBundle, {
        maxAttemptsPerGate: 2,
        maxWallClockSec: 10,
      });
      assert.equal(leaseRes.exitCode, 0);
      assert.equal(leaseRes.timedOut, false);
      assert.equal(leaseRes.aborted, false);
      assert.ok(leaseRes.receiptPath);
      assert.equal(readLeaseState(repoRoot).leases["orca-lease-1"]?.status, "completed");

      const startCall = calls.find((c) => c.args.includes("worker-start"));
      assert.ok(startCall);
      assert.ok(startCall.args.includes("--model"));
      assert.ok(startCall.args.includes("--effort"));
      assert.ok(startCall.args.includes("--on"));
      assert.ok(startCall.args.includes("shawn-office"));
      assert.ok(startCall.args.includes("--keep-open"));
      const refCall = calls.find((c) => c.args.slice(0, 2).join(" ") === "reference add");
      assert.ok(refCall && refCall.args.includes("http://127.0.0.1:13000/owner/repo/issues/1"));
      const setCalls = calls.filter((c) => c.args.slice(0, 2).join(" ") === "worktree set");
      assert.ok(setCalls.some((c) => c.args.includes("in-progress")));
      assert.ok(setCalls.some((c) => c.args.includes("in-review")));
      const specIdx = startCall.args.indexOf("--spec-file");
      const specContent = readFileSync(startCall.args[specIdx + 1]!, "utf8");
      assert.ok(specContent.includes("Placement: this machine (local), OrcaDriver lease."));

      // Verify --effort is NOT passed when model is absent
      const noModelCalls: { args: readonly string[] }[] = [];
      const noModelDriver = new OrcaDriver({
        orcaBin: "/mock/orca",
        agent: "codex",
        effort: "high",
        runId: "run_existing",
        pollIntervalMs: 10,
        runner: async (_bin, args) => {
          noModelCalls.push({ args });
          if (args.includes("worker-start")) {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_2" } }) };
          }
          if (args.includes("worker-show")) {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { state: "succeeded" } }) };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
        },
      });
      await noModelDriver.runLease(
        ws,
        { ...baseBundle, leaseId: "orca-lease-nomodel" },
        { maxAttemptsPerGate: 2, maxWallClockSec: 10 },
      );
      const nmStart = noModelCalls.find((c) => c.args.includes("worker-start"));
      assert.ok(nmStart);
      assert.equal(nmStart.args.includes("--effort"), false);
      assert.equal(nmStart.args.includes("--model"), false);

      await driver.attachHuman(ws);
      assert.ok(calls.some((c) => c.args.includes("activate")));

      await driver.cleanupWorkspace(ws);
      const rmCall = calls.find((c) => c.args.includes("rm"));
      assert.ok(rmCall && rmCall.args.includes("--force"));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("handles worker failure with worker-read tail, wall-clock timeout, and abortLease", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-orca-fail-"));
    const repoRoot = resolve(tmpRoot, "repo");
    const wtPath = resolve(tmpRoot, "wt-fail");
    try {
      mkdirSync(repoRoot, { recursive: true });
      mkdirSync(wtPath, { recursive: true });
      const ws = {
        id: "fix/fail",
        repoRoot,
        worktreePath: wtPath,
        branch: "fix/fail",
        baseRef: "main",
        readonlyLinks: [],
      };

      const failDriver = new OrcaDriver({
        orcaBin: "/mock/orca",
        runId: "run_f",
        pollIntervalMs: 10,
        runner: async (_bin, args) => {
          if (args.includes("worker-start")) {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_f" } }) };
          }
          if (args.includes("worker-show")) {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { state: "failed" } }) };
          }
          if (args.includes("worker-read")) {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { output: "line1\nAssertionError: broken" } }) };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
        },
      });
      const failRes = await failDriver.runLease(
        ws,
        { ...baseBundle, leaseId: "lease-fail" },
        { maxAttemptsPerGate: 2, maxWallClockSec: 10 },
      );
      assert.equal(failRes.exitCode, 1);
      assert.ok(failRes.stderrTail?.includes("AssertionError: broken"));

      let stoppedOnTimeout = false;
      const timeoutDriver = new OrcaDriver({
        orcaBin: "/mock/orca",
        runId: "run_t",
        pollIntervalMs: 25,
        runner: async (_bin, args) => {
          if (args.includes("worker-start")) {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_t" } }) };
          }
          if (args.includes("worker-stop")) {
            stoppedOnTimeout = true;
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { state: "ready" } }) };
        },
      });
      const timeoutRes = await timeoutDriver.runLease(
        ws,
        { ...baseBundle, leaseId: "lease-timeout" },
        { maxAttemptsPerGate: 2, maxWallClockSec: 0.08 },
      );
      assert.equal(timeoutRes.timedOut, true);
      assert.equal(timeoutRes.exitCode, 124);
      assert.equal(stoppedOnTimeout, true);

      let stoppedOnAbort = false;
      const abortDriver = new OrcaDriver({
        orcaBin: "/mock/orca",
        runId: "run_a",
        pollIntervalMs: 50,
        runner: async (_bin, args) => {
          if (args.includes("worker-start")) {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_a" } }) };
          }
          if (args.includes("worker-stop")) {
            stoppedOnAbort = true;
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { state: "ready" } }) };
        },
      });
      const abortPromise = abortDriver.runLease(
        ws,
        { ...baseBundle, leaseId: "lease-abort" },
        { maxAttemptsPerGate: 2, maxWallClockSec: 10 },
      );
      setTimeout(() => {
        void abortDriver.abortLease("lease-abort");
      }, 20);
      const abortRes = await abortPromise;
      assert.equal(abortRes.aborted, true);
      assert.equal(abortRes.exitCode, 130);
      assert.equal(stoppedOnAbort, true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("inspects Orca environment via read-only doctor queries", async () => {
    const report = await inspectOrcaEnvironment({
      orcaBin: "/mock/orca",
      environment: "local",
      runner: async (_bin, args) => {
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
                  capabilities: [
                    "bots.create.v1",
                    "orchestration.worker-auto-release.v1",
                    "bots.create.v1",
                    "browser.page-zoom.v1",
                    "emulator.opening-preferences.v1",
                  ],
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
              result: { agents: [{ id: "antigravity", name: "Antigravity", default: false }] },
            }),
          };
        }
        if (key === "mcp list") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({ ok: true, result: { servers: [{ name: "urwork" }] } }),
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
                  { id: "b1", name: "urwork-lead", agent: "antigravity", server: { name: "local" } },
                  {
                    id: "b2",
                    name: "CEO - 贾维斯",
                    agent: "antigravity",
                    server: { name: "shawn-office", on: "shawn-office" },
                  },
                ],
              },
            }),
          };
        }
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    assert.equal(report.reachable, true);
    assert.equal(report.appVersion, "1.4.311");
    assert.deepEqual(report.capabilities, [
      "bots.create.v1",
      "browser.page-zoom.v1",
      "orchestration.worker-auto-release.v1",
    ]);
    assert.equal(report.installedAgents[0]?.id, "antigravity");
    assert.equal(report.mcpServers.length, 1);
    assert.equal(report.bots.length, 2);
    assert.equal(report.bots[0]?.name, "urwork-lead");
    assert.equal(report.bots[0]?.isLocalToEnvironment, true);
    assert.equal(report.bots[1]?.name, "CEO - 贾维斯");
    assert.equal(report.bots[1]?.serverName, "shawn-office");
    assert.equal(report.bots[1]?.isLocalToEnvironment, false);
    assert.equal(report.errors.length, 0);
  });

  it("discovers live, signed-out probe, and unsupported agent model catalogs plus saved environments", async () => {
    const liveCatalog = await listOrcaAgentModels({
      agent: "antigravity",
      orcaBin: "/mock/orca",
      environment: "local",
      runner: async (_bin, args) => {
        assert.deepEqual(args, [
          "agent",
          "models",
          "--agent",
          "antigravity",
          "--environment",
          "local",
          "--json",
        ]);
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            ok: true,
            result: {
              agent: "antigravity",
              origin: "live-session",
              models: [
                {
                  id: "gemini-4-neon",
                  label: "Gemini 4 Neon",
                  isDefault: true,
                  declaredDefaultEffort: "medium",
                  efforts: [{ value: "low", label: "Low" }, { value: "high", label: "High" }],
                },
                {
                  id: "claude-opus-5-5",
                  label: "Claude Opus 5.5",
                  isDefault: false,
                  defaultEffort: "high",
                  efforts: [{ value: "high", label: "High" }],
                },
              ],
            },
          }),
        };
      },
    });
    assert.equal(liveCatalog.available, true);
    assert.equal(liveCatalog.origin, "live-session");
    assert.equal(liveCatalog.models.length, 2);
    assert.equal(liveCatalog.models[0]?.source, "orca-live");
    assert.equal(liveCatalog.models[0]?.family, "google");
    assert.equal(liveCatalog.models[0]?.defaultEffort, "medium");
    assert.equal(liveCatalog.models[1]?.family, "anthropic");

    const probeCatalog = await listOrcaAgentModels({
      agent: "claude",
      orcaBin: "/mock/orca",
      runner: async () => ({
        exitCode: 1,
        stderr: "",
        stdout: JSON.stringify({
          ok: false,
          error: {
            code: "model_catalog_unavailable",
            message: "claude: The provider account is signed out.",
            data: {
              agent: "claude",
              origin: "probe",
              models: [
                {
                  id: "claude-fable-5-1",
                  label: "Fable 5.1",
                  description: "Longest-running tasks",
                  efforts: [{ value: "high", label: "High" }],
                },
              ],
            },
          },
        }),
      }),
    });
    assert.equal(probeCatalog.available, false);
    assert.equal(probeCatalog.origin, "probe");
    assert.ok(probeCatalog.warning?.includes("signed out"));
    assert.equal(probeCatalog.models.length, 1);
    assert.equal(probeCatalog.models[0]?.source, "orca-probe");
    assert.equal(probeCatalog.models[0]?.id, "claude-fable-5-1");

    const unsupportedCatalog = await listOrcaAgentModels({
      agent: "opencode2",
      orcaBin: "/mock/orca",
      runner: async () => ({
        exitCode: 1,
        stderr: "",
        stdout: JSON.stringify({
          ok: false,
          error: {
            code: "capability_unsupported",
            message: "Agent opencode2 does not support --model at launch.",
          },
        }),
      }),
    });
    assert.equal(unsupportedCatalog.available, false);
    assert.equal(unsupportedCatalog.models.length, 0);
    assert.ok(unsupportedCatalog.warning?.includes("--model"));

    const envs = await listOrcaEnvironments({
      orcaBin: "/mock/orca",
      runner: async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          result: {
            environments: [
              { id: "env-1", name: "Office-Laptop" },
              { id: "env-2", name: "shawn-office" },
            ],
          },
        }),
      }),
    });
    assert.deepEqual(envs, [
      { id: "env-1", name: "Office-Laptop" },
      { id: "env-2", name: "shawn-office" },
    ]);

    const emptyEnvs = await listOrcaEnvironments({
      orcaBin: "/mock/orca",
      runner: async () => {
        throw new Error("orca down");
      },
    });
    assert.deepEqual(emptyEnvs, []);
  });

  it("registers detached reviewer workspace via orca worktree create and preserves 240-line JSON receipts", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-orca-rev-"));
    const repoRoot = resolve(tmpRoot, "repo");
    const wtPath = resolve(tmpRoot, "wt-rev");
    try {
      mkdirSync(repoRoot, { recursive: true });
      mkdirSync(wtPath, { recursive: true });

      const calls: { args: readonly string[] }[] = [];
      const longLines = Array.from({ length: 120 }, (_, i) => `log line ${i + 1}`);
      longLines.push("```json");
      longLines.push(
        JSON.stringify(
          {
            verdict: "PASS",
            headSha: "abcdef1234567",
            findings: [],
            witness: [{ file: "src/a.ts", line: 1, quote: "export const a = 1;" }],
          },
          null,
          2,
        ),
      );
      longLines.push("```");
      const fullTranscript = longLines.join("\n");

      const extracted240 = extractWorkerTail(
        JSON.stringify({ ok: true, result: { entries: [{ text: fullTranscript }] } }),
        240,
      );
      assert.ok(extracted240.includes('"verdict": "PASS"'));
      assert.ok(extracted240.includes("log line 1"));

      let createAttempts = 0;
      const driver = new OrcaDriver({
        orcaBin: "/mock/orca",
        runId: "run_rev",
        pollIntervalMs: 10,
        runner: async (_bin, args) => {
          calls.push({ args });
          const cmd = args.slice(0, 2).join(" ");
          if (cmd === "worktree create") {
            createAttempts += 1;
            if (createAttempts === 1) {
              return {
                exitCode: 1,
                stderr: "",
                stdout: JSON.stringify({
                  ok: false,
                  error: { code: "repo_not_found", message: "repo_not_found" },
                }),
              };
            }
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ ok: true, result: { path: wtPath } }),
            };
          }
          if (cmd === "repo add") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ ok: true, result: { added: true } }),
            };
          }
          if (cmd === "orchestration worker-start") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_rev" } }),
            };
          }
          if (cmd === "orchestration worker-show") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ ok: true, result: { state: "succeeded" } }),
            };
          }
          if (cmd === "orchestration worker-read") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                result: { entries: [{ text: fullTranscript }] },
              }),
            };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
        },
      });

      const ws = await driver.prepareWorkspace({
        repoRoot,
        baseRef: "main",
        branch: "review-1",
        checkoutRef: "abcdef1234567",
        detach: true,
      });
      assert.equal(ws.branch, "detached:abcdef1234567");
      assert.ok(calls.some((c) => c.args.slice(0, 2).join(" ") === "worktree create"));

      const reviewerBundle: CompiledBotBundle = {
        ...baseBundle,
        leaseId: "orca-rev-lease-1",
        roleId: "software-reviewer",
        hierarchyLevel: "adversarial-reviewer",
        modelTier: "tier-2",
      };
      const res = await driver.runLease(ws, reviewerBundle, {
        maxAttemptsPerGate: 2,
        maxWallClockSec: 10,
      });
      assert.equal(res.exitCode, 0);
      assert.ok(res.stdoutTail?.includes('"verdict": "PASS"'));

      const readCall = calls.find((c) => c.args.includes("worker-read"));
      assert.ok(readCall && readCall.args.includes("240"));

      await driver.cleanupWorkspace(ws);
      assert.ok(calls.some((c) => c.args.slice(0, 2).join(" ") === "worktree rm"));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
