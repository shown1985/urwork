import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  OrcaDriver,
  agentSupportsOrcaModelFlag,
  createBoundedOrcaRunner,
  extractWorkerTail,
  inspectOrcaEnvironment,
  listOrcaAgentModels,
  listOrcaEnvironments,
  readLeaseState,
  reconcileOrphanLeases,
  resolveOrcaBinary,
  resolveProjectLeadTarget,
  upsertProjectRegistryEntry,
  verifyWorkspaceReview,
  type OrcaCommandRunner,
} from "@urwork/runtime";
import { normalizeModelFamily, type CompiledBotBundle } from "@urwork/core";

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
    assert.equal(resolveOrcaBinary(undefined, {}, "linux"), "orca-ide");
    assert.equal(
      resolveOrcaBinary(undefined, { ORCA_TERMINAL_HANDLE: "term-1" }, "linux"),
      "orca",
    );
    assert.equal(
      resolveOrcaBinary(undefined, { ORCA_CLI_COMMAND: "/opt/orca/bin/orca" }, "linux"),
      "/opt/orca/bin/orca",
    );
    assert.equal(
      resolveOrcaBinary(undefined, { ORCA_DEV_REPO_ROOT: "/repo" }, "linux"),
      "orca-dev",
    );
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
      assert.equal(readLeaseState(repoRoot).leases["orca-lease-1"]?.ownershipMode, "supervised");
      assert.equal(readLeaseState(repoRoot).leases["orca-lease-1"]?.ownerPid, process.pid);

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

  it("parses Orca 1.4.312 worker-read transcript.messages blocks and omits --model/--effort for opencode2", async () => {
    const receiptMarkdown = [
      "Review complete.",
      "```json",
      JSON.stringify(
        {
          verdict: "PASS",
          headSha: "1234567890abcdef",
          findings: [],
          witness: [{ file: "src/x.ts", line: 1, quote: "export const x = 1;" }],
        },
        null,
        2,
      ),
      "```",
    ].join("\n");

    const orca14312TranscriptJson = JSON.stringify({
      ok: true,
      result: {
        dispatchId: "ctx_t1",
        source: "transcript",
        transcript: {
          messages: [
            {
              role: "user",
              blocks: [{ type: "text", text: "Please review diff" }],
            },
            {
              role: "assistant",
              blocks: [
                { type: "tool_use", text: '{"fake":"ignored"}' },
                { type: "text", text: receiptMarkdown },
              ],
            },
          ],
        },
      },
    });
    const parsedTail = extractWorkerTail(orca14312TranscriptJson, 240);
    assert.ok(parsedTail.includes('"verdict": "PASS"'));
    assert.equal(parsedTail.includes("tool_use"), false);
    assert.equal(parsedTail.includes("Please review diff"), false);

    // Empty Orca JSON envelope returns "" rather than leaking raw {"ok":true,...} envelope
    const emptyEnvelope = JSON.stringify({
      ok: true,
      result: { dispatchId: "ctx_t2", source: "transcript", transcript: { messages: [] } },
    });
    assert.equal(extractWorkerTail(emptyEnvelope, 240), "");

    // Even if a non-receipt JSON object reaches verifyWorkspaceReview as rawReceiptText,
    // it falls back to receiptFilePath instead of failing with malformed_receipt
    const revRepo = mkdtempSync(resolve(tmpdir(), "urwork-rev-fallback-"));
    try {
      const { execFileSync } = await import("node:child_process");
      execFileSync("git", ["init", "-b", "main"], { cwd: revRepo, stdio: "pipe" });
      execFileSync("git", ["config", "user.name", "T"], { cwd: revRepo, stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "t@u.local"], { cwd: revRepo, stdio: "pipe" });
      writeFileSync(resolve(revRepo, "a.ts"), "export const a = 1;\n", "utf8");
      execFileSync("git", ["add", "a.ts"], { cwd: revRepo, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "base"], { cwd: revRepo, stdio: "pipe" });
      execFileSync("git", ["checkout", "-b", "feat/x"], { cwd: revRepo, stdio: "pipe" });
      writeFileSync(resolve(revRepo, "a.ts"), "export const a = 2;\n", "utf8");
      execFileSync("git", ["add", "a.ts"], { cwd: revRepo, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "change"], { cwd: revRepo, stdio: "pipe" });
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: revRepo,
        encoding: "utf8",
      }).trim();
      const receiptFile = resolve(revRepo, ".urwork/reviews/receipt.json");
      mkdirSync(resolve(revRepo, ".urwork/reviews"), { recursive: true });
      writeFileSync(
        receiptFile,
        JSON.stringify({
          verdict: "PASS",
          headSha,
          findings: [],
          witness: [{ file: "a.ts", line: 1, quote: "export const a = 2;" }],
        }),
        "utf8",
      );
      const fallbackVerify = verifyWorkspaceReview({
        worktreePath: revRepo,
        baseRef: "main",
        level: "L1",
        rawReceiptText: '{"ok":true,"result":{"unrelated":1}}',
        receiptFilePath: receiptFile,
        authorModel: "claude-sonnet-5-5",
        reviewerModel: "gemini-4-carbon",
      });
      assert.equal(fallbackVerify.verification.outcome, "approved");
    } finally {
      rmSync(revRepo, { recursive: true, force: true });
    }

    const opencode2Cat = await listOrcaAgentModels({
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
    assert.equal(opencode2Cat.available, false);
    assert.equal(opencode2Cat.supportsModelFlag, false);
    assert.equal(agentSupportsOrcaModelFlag("opencode2", opencode2Cat), false);
    assert.equal(agentSupportsOrcaModelFlag("opencode2"), false);
    assert.equal(agentSupportsOrcaModelFlag("zcode"), false);
    assert.equal(agentSupportsOrcaModelFlag("opencode"), false);
    assert.equal(agentSupportsOrcaModelFlag("unknown-agent"), false);
    assert.equal(agentSupportsOrcaModelFlag("codex"), true);
    assert.equal(agentSupportsOrcaModelFlag("antigravity"), true);

    const unknownAgentCat = await listOrcaAgentModels({
      agent: "unknown-agent",
      orcaBin: "/mock/orca",
      runner: async () => ({
        exitCode: 1,
        stderr: "",
        stdout: JSON.stringify({
          ok: false,
          error: {
            code: "invalid_argument",
            message: "Unknown agent",
          },
        }),
      }),
    });
    assert.equal(unknownAgentCat.available, false);
    assert.equal(unknownAgentCat.supportsModelFlag, false);
    assert.equal(agentSupportsOrcaModelFlag("unknown-agent", unknownAgentCat), false);

    // Local opencode2 CLI discovery populates the full multi-vendor model catalog
    const opencode2WithCli = await listOrcaAgentModels({
      agent: "opencode2",
      orcaBin: "/mock/orca",
      environment: "local",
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
      cliRunner: async (bin, args) => {
        assert.equal(bin, "opencode2");
        assert.deepEqual(args, ["models"]);
        return {
          exitCode: 0,
          stderr: "",
          stdout: [
            "google-ai-plan/gemini-4-carbon",
            "magpie/asm-litellm/gpt-6-astra@openai",
            "opencode-go/kimi-k3.1-pro",
            "opencode-go/minimax-m4",
            "opencode-go/grok-4.7",
            "opencode-go/muse-ember-1.1",
            "opencode/muse-ember-1.1-free",
          ].join("\n"),
        };
      },
    });
    assert.equal(opencode2WithCli.available, true);
    assert.equal(opencode2WithCli.origin, "local-cli");
    assert.equal(opencode2WithCli.supportsModelFlag, false);
    assert.equal(opencode2WithCli.models.length, 7);
    assert.equal(opencode2WithCli.models[0]?.family, "google");
    assert.equal(opencode2WithCli.models[1]?.family, "openai");
    assert.equal(opencode2WithCli.models[2]?.family, "moonshot");
    assert.equal(opencode2WithCli.models[3]?.family, "minimax");
    assert.equal(opencode2WithCli.models[4]?.family, "xai");
    assert.equal(
      normalizeModelFamily("opencode-go/muse-ember-1.1"),
      normalizeModelFamily("opencode/muse-ember-1.1-free"),
    );

    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-opencode2-"));
    const repoRoot = resolve(tmpRoot, "repo");
    const wtPath = resolve(tmpRoot, "wt");
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(wtPath, { recursive: true });
    try {
      let capturedStartArgs: readonly string[] = [];
      const driver = new OrcaDriver({
        orcaBin: "/mock/orca",
        runId: "run_oc2",
        agent: "opencode2",
        model: "claude-sonnet-5-5",
        effort: "medium",
        pollIntervalMs: 10,
        runner: async (_bin, args) => {
          const cmd = args.slice(0, 2).join(" ");
          if (cmd === "orchestration worker-start") {
            capturedStartArgs = args;
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_oc2" } }),
            };
          }
          if (cmd === "orchestration worker-show") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ ok: true, result: { state: "succeeded" } }),
            };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
        },
      });
      const res = await driver.runLease(
        {
          id: "b-oc2",
          repoRoot,
          worktreePath: wtPath,
          branch: "feat/oc2",
          baseRef: "main",
          readonlyLinks: [],
        },
        baseBundle,
        { maxAttemptsPerGate: 2, maxWallClockSec: 5 },
      );
      assert.equal(res.exitCode, 0);
      assert.equal(capturedStartArgs.includes("--agent"), true);
      assert.equal(capturedStartArgs.includes("opencode2"), true);
      assert.equal(capturedStartArgs.includes("--model"), false);
      assert.equal(capturedStartArgs.includes("--effort"), false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("terminates hanging Orca probes via bounded runner and short-circuits inspectOrcaEnvironment when status fails", async () => {
    const bounded = createBoundedOrcaRunner(200);
    const timedOut = await bounded(process.execPath, [
      "-e",
      "setTimeout(() => {}, 10000)",
    ]);
    assert.equal(timedOut.exitCode, 124);
    assert.ok(timedOut.stderr.includes("Timed out"));

    const missing = await bounded("urwork-nonexistent-orca-binary-xyz", ["status"]);
    assert.notEqual(missing.exitCode, 0);
    assert.ok(missing.stderr.length > 0);

    const statusFailCalls: (readonly string[])[] = [];
    const failReport = await inspectOrcaEnvironment({
      orcaBin: "/mock/orca",
      environment: "local",
      runner: async (_bin, args) => {
        statusFailCalls.push(args);
        return { exitCode: 1, stdout: "", stderr: "connection refused" };
      },
    });
    assert.equal(failReport.reachable, false);
    assert.equal(statusFailCalls.length, 1);
    assert.equal(statusFailCalls[0]?.[0], "status");
    assert.ok(failReport.errors.some((e) => e.includes("connection refused")));

    const invalidJsonCalls: (readonly string[])[] = [];
    const nonJsonReport = await inspectOrcaEnvironment({
      orcaBin: "/mock/orca",
      environment: "local",
      runner: async (_bin, args) => {
        invalidJsonCalls.push(args);
        return { exitCode: 0, stdout: "not json", stderr: "" };
      },
    });
    assert.equal(nonJsonReport.reachable, false);
    assert.equal(invalidJsonCalls.length, 1);
  });

  it("routes projects deterministically to newest top-level main worktree session, excluding child worktrees and sub-panes", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-route-"));
    const homeDir = resolve(tmpRoot, "home");
    const repoAlpha = resolve(tmpRoot, "alpha");
    const repoAlphaChild = resolve(tmpRoot, "alpha-child");
    const repoBeta = resolve(tmpRoot, "beta");
    mkdirSync(repoAlpha, { recursive: true });
    mkdirSync(repoAlphaChild, { recursive: true });
    mkdirSync(repoBeta, { recursive: true });

    try {
      upsertProjectRegistryEntry(
        {
          id: "alpha",
          name: "Alpha Core",
          aliases: ["阿尔法", "shared-alias"],
          repoPath: repoAlpha,
          domain: "software",
          defaultBranch: "main",
          summary: "Alpha repo",
        },
        homeDir,
      );
      upsertProjectRegistryEntry(
        {
          id: "beta",
          name: "Beta Service",
          aliases: ["贝塔", "shared-alias"],
          repoPath: repoBeta,
          domain: "software",
          defaultBranch: "main",
          summary: "Beta repo",
        },
        homeDir,
      );

      const psFixture = {
        ok: true,
        result: {
          worktrees: [
            {
              workspaceKind: "git",
              worktreeId: "wt-child",
              path: repoAlphaChild,
              branch: "refs/heads/feat/child",
              isMainWorktree: false,
              agents: [
                {
                  address: "orca_session_id:child-should-be-ignored",
                  orcaSessionId: "child-should-be-ignored",
                  parentPaneKey: null,
                  agent: "claude",
                  state: "working",
                  updatedAt: 9_999_999_999_999,
                },
              ],
            },
            {
              workspaceKind: "git",
              worktreeId: "wt-alpha-main",
              path: repoAlpha,
              branch: "refs/heads/main",
              isMainWorktree: true,
              workspaceStatus: "in-progress",
              agents: [
                {
                  address: "orca_session_id:subpane-ignored",
                  orcaSessionId: "subpane-ignored",
                  parentPaneKey: "pane-root-1",
                  paneKey: "pane-sub-1",
                  agent: "codex",
                  state: "working",
                  updatedAt: 9_000_000_000_000,
                },
                {
                  address: "orca_session_id:older-main",
                  orcaSessionId: "older-main",
                  parentPaneKey: null,
                  paneKey: "pane-root-old",
                  agent: "claude",
                  state: "working",
                  updatedAt: 1_700_000_001_000,
                },
                {
                  address: "orca_session_id:newest-done-tie",
                  orcaSessionId: "newest-done-tie",
                  parentPaneKey: null,
                  paneKey: "pane-root-done",
                  agent: "antigravity",
                  state: "done",
                  updatedAt: 1_700_000_005_000,
                },
                {
                  address: "orca_session_id:newest-idle-winner",
                  orcaSessionId: "newest-idle-winner",
                  parentPaneKey: null,
                  paneKey: "pane-root-winner",
                  agent: "antigravity",
                  model: "gemini-4-neon",
                  state: "idle",
                  updatedAt: 1_700_000_005_000,
                },
              ],
            },
            {
              workspaceKind: "git",
              worktreeId: "wt-beta-main",
              path: repoBeta,
              branch: "refs/heads/main",
              isMainWorktree: true,
              agents: [
                {
                  address: "orca_session_id:beta-subpane-only",
                  parentPaneKey: "parent-pane",
                  state: "working",
                  updatedAt: 1_700_000_009_000,
                },
              ],
            },
          ],
        },
      };

      const psRunner: OrcaCommandRunner = async (_bin, args) => {
        assert.deepEqual(args.slice(0, 4), ["worktree", "ps", "--since", "7d"]);
        return { exitCode: 0, stdout: JSON.stringify(psFixture), stderr: "" };
      };

      // 1. Exact ID match selects newest active top-level session (tie-breaking idle > done, ignoring sub-panes & child worktrees)
      const byId = await resolveProjectLeadTarget({
        projectQuery: "alpha",
        urworkHome: homeDir,
        orcaBin: "/mock/orca",
        runner: psRunner,
      });
      assert.equal(byId.ok, true);
      assert.equal(byId.ready, true);
      assert.equal(byId.status, "routed");
      assert.equal(byId.project?.id, "alpha");
      assert.equal(byId.target?.address, "orca_session_id:newest-idle-winner");
      assert.ok(
        byId.delegateCommandTemplate?.includes(
          'orchestration send --to "orca_session_id:newest-idle-winner"',
        ),
      );
      assert.ok(byId.delegateCommandTemplate?.includes("--type question"));
      assert.ok(byId.reportingProtocol?.includes("handoff"));
      assert.ok(byId.reportingProtocol?.includes("Coordinator（COO）"));
      assert.ok(byId.reportingProtocol?.includes("orca orchestration reply"));

      // 2. Exact alias and path match work identically
      const byAlias = await resolveProjectLeadTarget({
        projectQuery: "阿尔法",
        urworkHome: homeDir,
        orcaBin: "/mock/orca",
        runner: psRunner,
      });
      assert.equal(byAlias.status, "routed");
      assert.equal(byAlias.target?.address, "orca_session_id:newest-idle-winner");

      const byPath = await resolveProjectLeadTarget({
        projectQuery: repoAlpha,
        urworkHome: homeDir,
        orcaBin: "/mock/orca",
        runner: psRunner,
      });
      assert.equal(byPath.status, "routed");
      assert.equal(byPath.project?.id, "alpha");

      // 3. Worktree with only sub-panes returns no_active_session with recommendedStartCommand
      const noSession = await resolveProjectLeadTarget({
        projectQuery: "beta",
        urworkHome: homeDir,
        orcaBin: "/mock/orca",
        runner: psRunner,
      });
      assert.equal(noSession.ok, true);
      assert.equal(noSession.ready, false);
      assert.equal(noSession.status, "no_active_session");
      assert.equal(noSession.worktree?.path, repoBeta);
      assert.ok(noSession.recommendedStartCommand?.includes(repoBeta));

      // 4. Ambiguous alias and unknown project fail closed without calling Orca
      let calledOnInvalid = false;
      const neverRunner: OrcaCommandRunner = async () => {
        calledOnInvalid = true;
        return { exitCode: 0, stdout: "{}", stderr: "" };
      };
      const ambiguous = await resolveProjectLeadTarget({
        projectQuery: "shared-alias",
        urworkHome: homeDir,
        orcaBin: "/mock/orca",
        runner: neverRunner,
      });
      assert.equal(ambiguous.ok, false);
      assert.equal(ambiguous.status, "ambiguous");
      assert.equal(ambiguous.candidates?.length, 2);

      const notFound = await resolveProjectLeadTarget({
        projectQuery: "nonexistent-proj",
        urworkHome: homeDir,
        orcaBin: "/mock/orca",
        runner: neverRunner,
      });
      assert.equal(notFound.ok, false);
      assert.equal(notFound.status, "not_found");
      assert.equal(calledOnInvalid, false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("starts async Orca leases without polling worker-show and reports honest opencode2 modelApplied=false warnings", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-async-lease-"));
    const wtDir = resolve(tmpRoot, "wt-async");
    mkdirSync(wtDir, { recursive: true });
    try {
      const calls: (readonly string[])[] = [];
      const mockRunner: OrcaCommandRunner = async (_bin, args) => {
        calls.push(args);
        const key = args.slice(0, 2).join(" ");
        if (key === "orchestration run-create") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({ ok: true, result: { runId: "run_async_1" } }),
          };
        }
        if (key === "orchestration worker-start") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({ ok: true, result: { dispatchId: "ctx_async_1" } }),
          };
        }
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
      };

      const driver = new OrcaDriver({
        orcaBin: "/mock/orca",
        environment: "local",
        agent: "opencode2",
        model: "gpt-6-astra",
        effort: "high",
        runner: mockRunner,
      });

      const started = await driver.startLeaseAsync(
        {
          id: "feat/async-test",
          repoRoot: tmpRoot,
          worktreePath: wtDir,
          branch: "feat/async-test",
          baseRef: "main",
          readonlyLinks: [],
        },
        baseBundle,
        { maxAttemptsPerGate: 2, maxWallClockSec: 300 },
      );

      assert.equal(started.leaseId, baseBundle.leaseId);
      assert.equal(started.dispatchId, "ctx_async_1");
      assert.equal(started.runId, "run_async_1");
      assert.equal(started.agent, "opencode2");
      assert.equal(started.requestedModel, "gpt-6-astra");
      assert.equal(started.modelApplied, false);
      assert.equal(started.warnings.length, 1);
      assert.ok(started.effectiveModelNote.includes("opencode2"));

      // Must NOT poll worker-show or release in async mode
      assert.equal(
        calls.some((a) => a.includes("worker-show") || a.includes("worker-release")),
        false,
      );
      const startCall = calls.find((a) => a.includes("worker-start"));
      assert.ok(startCall);
      assert.equal(startCall.includes("--model"), false);
      assert.equal(startCall.includes("--effort"), false);

      const persisted = readLeaseState(tmpRoot).leases[baseBundle.leaseId];
      assert.equal(persisted?.status, "running");
      assert.equal(persisted?.dispatchId, "ctx_async_1");
      assert.equal(persisted?.ownershipMode, "detached");
      assert.equal(persisted?.ownerPid, undefined);
      assert.equal(persisted?.ownerFingerprint, undefined);

      // Detached lease with future deadline remains running under reconcileOrphanLeases
      const rec = reconcileOrphanLeases(tmpRoot, { terminateOrphans: false });
      assert.equal(rec.markedOwnerLost.length, 0);
      assert.equal(readLeaseState(tmpRoot).leases[baseBundle.leaseId]?.status, "running");
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("handles canonical symlink ambiguity, non-main primary checkout, non-routable sessions, and malformed projects.json", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-route-hardening-"));
    const homeDir = resolve(tmpRoot, "home");
    const realRepo = resolve(tmpRoot, "real-repo");
    const linkRepo = resolve(tmpRoot, "link-repo");
    const featRepo = resolve(tmpRoot, "feat-repo");
    const stateRepo = resolve(tmpRoot, "state-repo");
    mkdirSync(realRepo, { recursive: true });
    mkdirSync(featRepo, { recursive: true });
    mkdirSync(stateRepo, { recursive: true });
    symlinkSync(realRepo, linkRepo);

    try {
      // 1. Two registered projects pointing to the same canonical repo via symlink -> ambiguous
      upsertProjectRegistryEntry(
        {
          id: "dup-real",
          name: "Dup Real",
          aliases: ["dup-real-alias"],
          repoPath: realRepo,
          domain: "software",
          defaultBranch: "main",
          summary: "real",
        },
        homeDir,
      );
      upsertProjectRegistryEntry(
        {
          id: "dup-link",
          name: "Dup Link",
          aliases: [],
          repoPath: linkRepo,
          domain: "software",
          defaultBranch: "main",
          summary: "link",
        },
        homeDir,
      );
      upsertProjectRegistryEntry(
        {
          id: "feat-only",
          name: "Feat Only",
          aliases: [],
          repoPath: featRepo,
          domain: "software",
          defaultBranch: "main",
          summary: "feat",
        },
        homeDir,
      );
      upsertProjectRegistryEntry(
        {
          id: "state-check",
          name: "State Check",
          aliases: [],
          repoPath: stateRepo,
          domain: "software",
          defaultBranch: "main",
          summary: "state",
        },
        homeDir,
      );

      const ambByPath = await resolveProjectLeadTarget({
        projectQuery: linkRepo,
        urworkHome: homeDir,
        orcaBin: "/mock/orca",
        runner: async () => {
          throw new Error("should not call Orca on canonical ambiguity");
        },
      });
      assert.equal(ambByPath.ok, false);
      assert.equal(ambByPath.status, "ambiguous");
      assert.equal(ambByPath.candidates?.length, 2);

      const ambByCwd = await resolveProjectLeadTarget({
        cwd: realRepo,
        urworkHome: homeDir,
        orcaBin: "/mock/orca",
        runner: async () => {
          throw new Error("should not call Orca on canonical cwd ambiguity");
        },
      });
      assert.equal(ambByCwd.ok, false);
      assert.equal(ambByCwd.status, "ambiguous");
      assert.equal(ambByCwd.candidates?.length, 2);

      // 1b. Exact ID and exact alias queries against entries sharing a canonical path -> ambiguous
      const ambByExactId = await resolveProjectLeadTarget({
        projectQuery: "dup-real",
        urworkHome: homeDir,
        orcaBin: "/mock/orca",
        runner: async () => {
          throw new Error("should not call Orca on canonical exact-id ambiguity");
        },
      });
      assert.equal(ambByExactId.ok, false);
      assert.equal(ambByExactId.status, "ambiguous");
      assert.equal(ambByExactId.candidates?.length, 2);

      const ambByExactAlias = await resolveProjectLeadTarget({
        projectQuery: "dup-real-alias",
        urworkHome: homeDir,
        orcaBin: "/mock/orca",
        runner: async () => {
          throw new Error("should not call Orca on canonical exact-alias ambiguity");
        },
      });
      assert.equal(ambByExactAlias.ok, false);
      assert.equal(ambByExactAlias.status, "ambiguous");
      assert.equal(ambByExactAlias.candidates?.length, 2);

      // 2. Primary checkout currently switched to a feature branch must NOT be routed -> no_active_session
      const featRunner: OrcaCommandRunner = async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              {
                workspaceKind: "git",
                path: featRepo,
                branch: "refs/heads/feat/other",
                isMainWorktree: true,
                agents: [
                  {
                    address: "orca_session_id:feat-session",
                    parentPaneKey: null,
                    state: "working",
                    updatedAt: 1_700_000_009_000,
                  },
                ],
              },
            ],
          },
        }),
      });
      const featRes = await resolveProjectLeadTarget({
        projectQuery: "feat-only",
        urworkHome: homeDir,
        orcaBin: "/mock/orca",
        runner: featRunner,
      });
      assert.equal(featRes.ok, true);
      assert.equal(featRes.ready, false);
      assert.equal(featRes.status, "no_active_session");

      // 2b. Primary worktree row with omitted/null branch must NOT be matched even when isMainWorktree === true
      for (const branchField of [{}, { branch: null }, { branch: "" }] as const) {
        const branchlessRunner: OrcaCommandRunner = async () => ({
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                {
                  workspaceKind: "git",
                  path: featRepo,
                  ...branchField,
                  isMainWorktree: true,
                  agents: [
                    {
                      address: "orca_session_id:branchless-session",
                      parentPaneKey: null,
                      state: "working",
                      updatedAt: 1_700_000_009_000,
                    },
                  ],
                },
              ],
            },
          }),
        });
        const branchlessRes = await resolveProjectLeadTarget({
          projectQuery: "feat-only",
          urworkHome: homeDir,
          orcaBin: "/mock/orca",
          runner: branchlessRunner,
        });
        assert.equal(branchlessRes.ok, true);
        assert.equal(branchlessRes.ready, false);
        assert.equal(branchlessRes.status, "no_active_session");
      }

      // 3. Newer exited/failed/stopped sessions are excluded so older working or done session wins
      const exitedVsWorkingRunner: OrcaCommandRunner = async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              {
                workspaceKind: "git",
                path: stateRepo,
                branch: "refs/heads/main",
                isMainWorktree: true,
                agents: [
                  {
                    address: "orca_session_id:newer-exited",
                    parentPaneKey: null,
                    state: "exited",
                    updatedAt: 9_000_000_000_000,
                  },
                  {
                    address: "orca_session_id:newer-failed",
                    parentPaneKey: null,
                    state: "failed",
                    updatedAt: 8_000_000_000_000,
                  },
                  {
                    address: "orca_session_id:older-working",
                    parentPaneKey: null,
                    state: "working",
                    updatedAt: 1_700_000_001_000,
                  },
                ],
              },
            ],
          },
        }),
      });
      const workingChosen = await resolveProjectLeadTarget({
        projectQuery: "state-check",
        urworkHome: homeDir,
        orcaBin: "/mock/orca",
        runner: exitedVsWorkingRunner,
      });
      assert.equal(workingChosen.status, "routed");
      assert.equal(workingChosen.target?.address, "orca_session_id:older-working");

      // 4. `done` session is still routable when only `done` and `exited` exist
      const exitedVsDoneRunner: OrcaCommandRunner = async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              {
                workspaceKind: "git",
                path: stateRepo,
                branch: "refs/heads/main",
                isMainWorktree: true,
                agents: [
                  {
                    address: "orca_session_id:newer-exited",
                    parentPaneKey: null,
                    state: "exited",
                    updatedAt: 9_000_000_000_000,
                  },
                  {
                    address: "orca_session_id:routable-done",
                    parentPaneKey: null,
                    state: "done",
                    updatedAt: 1_700_000_001_000,
                  },
                ],
              },
            ],
          },
        }),
      });
      const doneChosen = await resolveProjectLeadTarget({
        projectQuery: "state-check",
        urworkHome: homeDir,
        orcaBin: "/mock/orca",
        runner: exitedVsDoneRunner,
      });
      assert.equal(doneChosen.status, "routed");
      assert.equal(doneChosen.target?.address, "orca_session_id:routable-done");

      // 5. Malformed / wrong-shaped projects.json returns structured registry_error instead of throwing or not_found
      const badHome = resolve(tmpRoot, "bad-home");
      mkdirSync(badHome, { recursive: true });
      for (const [label, payload] of [
        ["invalid JSON", "{ invalid json"],
        ["non-array root object", "{}"],
        ["malformed entry missing fields", JSON.stringify([{ id: "bad" }])],
        [
          "malformed entry non-array aliases",
          JSON.stringify([{ id: "bad", name: "Bad", repoPath: "/tmp/x", aliases: "not-array" }]),
        ],
        [
          "malformed entry non-string defaultBranch",
          JSON.stringify([
            {
              id: "bad",
              name: "Bad",
              repoPath: "/tmp/x",
              aliases: [],
              defaultBranch: 42,
              domain: "software",
              summary: "x",
            },
          ]),
        ],
        [
          "malformed entry blank defaultBranch",
          JSON.stringify([
            {
              id: "bad",
              name: "Bad",
              repoPath: "/tmp/x",
              aliases: [],
              defaultBranch: "  ",
              domain: "software",
              summary: "x",
            },
          ]),
        ],
        [
          "malformed entry non-string domain",
          JSON.stringify([
            {
              id: "bad",
              name: "Bad",
              repoPath: "/tmp/x",
              aliases: [],
              defaultBranch: "main",
              domain: 123,
              summary: "x",
            },
          ]),
        ],
        [
          "malformed entry unsupported domain",
          JSON.stringify([
            {
              id: "bad",
              name: "Bad",
              repoPath: "/tmp/x",
              aliases: [],
              defaultBranch: "main",
              domain: "finance",
              summary: "x",
            },
          ]),
        ],
        [
          "malformed entry non-string summary",
          JSON.stringify([
            {
              id: "bad",
              name: "Bad",
              repoPath: "/tmp/x",
              aliases: [],
              defaultBranch: "main",
              domain: "software",
              summary: null,
            },
          ]),
        ],
        [
          "malformed entry non-string forgeUrl",
          JSON.stringify([
            {
              id: "bad",
              name: "Bad",
              repoPath: "/tmp/x",
              aliases: [],
              defaultBranch: "main",
              domain: "software",
              summary: "x",
              forgeUrl: 99,
            },
          ]),
        ],
      ] as const) {
        writeFileSync(resolve(badHome, "projects.json"), payload, "utf8");
        const badReg = await resolveProjectLeadTarget({
          projectQuery: "anything",
          urworkHome: badHome,
          orcaBin: "/mock/orca",
        });
        assert.equal(badReg.ok, false, `Expected ok=false for ${label}`);
        assert.equal(badReg.ready, false, `Expected ready=false for ${label}`);
        assert.equal(
          badReg.status,
          "registry_error",
          `Expected registry_error for ${label}, got ${badReg.status}`,
        );
        assert.ok(badReg.reason?.includes("projects.json"));
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("canonicalizes symlinked repoRoot via realpathSync in prepareWorkspace for worktree create and repo add", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-orca-symlink-repo-"));
    const realRepo = resolve(tmpRoot, "real-repo");
    const symlinkRepo = resolve(tmpRoot, "link-repo");
    const wtPath = resolve(tmpRoot, "wt-canon");
    mkdirSync(realRepo, { recursive: true });
    mkdirSync(wtPath, { recursive: true });
    symlinkSync(realRepo, symlinkRepo);

    try {
      const canonicalRepo = realpathSync(realRepo);
      const calls: { args: readonly string[]; cwd: string | undefined }[] = [];
      let createCount = 0;

      const driver = new OrcaDriver({
        orcaBin: "/mock/orca",
        environment: "local",
        runner: async (_bin, args, cwd) => {
          calls.push({ args, cwd });
          const key = args.slice(0, 2).join(" ");
          if (key === "worktree create") {
            createCount += 1;
            if (createCount === 1) {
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
          if (key === "repo add") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ ok: true, result: { ok: true } }),
            };
          }
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: {} }) };
        },
      });

      const ws = await driver.prepareWorkspace({
        repoRoot: symlinkRepo,
        baseRef: "main",
        branch: "feat/canonical",
      });

      assert.equal(ws.repoRoot, canonicalRepo);
      const createCalls = calls.filter((c) => c.args.slice(0, 2).join(" ") === "worktree create");
      assert.equal(createCalls.length, 2);
      for (const call of createCalls) {
        const repoIdx = call.args.indexOf("--repo");
        assert.equal(call.args[repoIdx + 1], `path:${canonicalRepo}`);
        assert.equal(call.cwd, canonicalRepo);
      }
      const addCall = calls.find((c) => c.args.slice(0, 2).join(" ") === "repo add");
      assert.ok(addCall);
      const pathIdx = addCall.args.indexOf("--path");
      assert.equal(addCall.args[pathIdx + 1], canonicalRepo);
      assert.equal(addCall.cwd, canonicalRepo);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
