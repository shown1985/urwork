import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { createDefaultGlobalConfig, createDefaultProjectTeamConfig } from "@urwork/core";
import {
  PROJECT_TEAM_REL_PATH,
  loadProjectRegistry,
  readLeaseState,
  reconcileOrphanLeases,
  resolveOrcaBinary,
  saveGlobalConfig,
  saveProjectTeamConfig,
  upsertLeaseRecord,
  upsertProjectRegistryEntry,
  type BuiltinGiteaCommandRunner,
  type OrcaCommandRunner,
} from "@urwork/runtime";
import { runCliCommand } from "@urwork/cli";

const repoRoot = resolve(import.meta.dirname, "../../..");

async function invokeCli(
  argv: readonly string[],
  customRepoRoot = repoRoot,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const exitCode = await runCliCommand(argv, {
    repoRoot: customRepoRoot,
    roleHubDir: resolve(repoRoot, "role-hub"),
    stdout: (line) => outLines.push(line),
    stderr: (line) => errLines.push(line),
  });
  return {
    exitCode,
    stdout: outLines.join("\n"),
    stderr: errLines.join("\n"),
  };
}

describe("@urwork/cli unified control plane", () => {
  it("runs status, roles, and scan commands", async () => {
    const status = await invokeCli(["status"]);
    assert.equal(status.exitCode, 0);
    assert.ok(status.stdout.includes("Option C"));
    assert.ok(status.stdout.includes("forge:gitea"));

    const roles = await invokeCli(["roles"]);
    assert.equal(roles.exitCode, 0);
    assert.ok(roles.stdout.includes("[governance]"));
    assert.ok(roles.stdout.includes("software/two-stage-diff-review"));

    const scan = await invokeCli(["scan"]);
    assert.equal(scan.exitCode, 0);
    const parsed = JSON.parse(scan.stdout) as { detectedDomain: string; hasAgentsMd: boolean };
    assert.equal(parsed.detectedDomain, "software");
    assert.equal(parsed.hasAgentsMd, true);
  });

  it("evaluates 2D intake routes cleanly for Track 1 (3 files), L2 (4 files), and Q4 backlog", async () => {
    const t1 = await invokeCli(["intake", "--quadrant", "Q2", "--files", "3", "--bugfix"]);
    assert.equal(t1.exitCode, 0);
    assert.equal(JSON.parse(t1.stdout).track, "track-1");

    const l2 = await invokeCli(["intake", "--quadrant", "Q2", "--files", "4"]);
    assert.equal(l2.exitCode, 0);
    assert.equal(JSON.parse(l2.stdout).track, "track-2");
    assert.equal(JSON.parse(l2.stdout).level, "L2");

    const q4 = await invokeCli(["intake", "--quadrant", "Q4", "--files", "10"]);
    assert.equal(q4.exitCode, 0);
    assert.equal(JSON.parse(q4.stdout).action, "record_backlog");
    assert.equal(JSON.parse(q4.stdout).createBranch, false);
  });

  it("checks cross-family separation with deterministic exit codes", async () => {
    const ok = await invokeCli([
      "check-family",
      "--author-model",
      "claude-opus-5-5",
      "--reviewer-model",
      "gemini-4-carbon",
    ]);
    assert.equal(ok.exitCode, 0);

    const bad = await invokeCli([
      "check-family",
      "--author-model",
      "claude-opus-5-5",
      "--reviewer-model",
      "claude-sonnet-5-5",
    ]);
    assert.equal(bad.exitCode, 1);
  });

  it("compiles versioned orca@1.4 projections, falls back to generic@default on unsupported/unknown targets, and verifies manifest drift", async () => {
    const outDir14 = mkdtempSync(resolve(tmpdir(), "urwork-compile-14-"));
    const outDirFuture = mkdtempSync(resolve(tmpdir(), "urwork-compile-future-"));
    const outDirCustom = mkdtempSync(resolve(tmpdir(), "urwork-compile-custom-"));
    try {
      const compiled14 = await invokeCli([
        "compile",
        "--target",
        "orca",
        "--version",
        "1.4.311",
        "--out",
        outDir14,
      ]);
      assert.equal(compiled14.exitCode, 0);
      const parsed14 = JSON.parse(compiled14.stdout) as {
        projectorId: string;
        fallbackUsed: boolean;
        fileCount: number;
      };
      assert.equal(parsed14.projectorId, "orca@1.4");
      assert.equal(parsed14.fallbackUsed, false);
      assert.equal(parsed14.fileCount, 7);
      assert.equal(existsSync(resolve(outDir14, "projection.manifest.json")), true);
      assert.equal(existsSync(resolve(outDir14, "orca-setup-commands.txt")), true);
      assert.equal(existsSync(resolve(outDir14, "project-lead/LEAD.md")), true);
      const compiledLeadMd = readFileSync(resolve(outDir14, "project-lead/LEAD.md"), "utf8");
      assert.equal(
        compiledLeadMd.includes("Builder 与 Adversarial Reviewer（长耗时任务可用"),
        false,
        "Compiled LEAD.md must not recommend --async for reviewers",
      );
      assert.ok(compiledLeadMd.includes("urwork_dispatch --async"));
      assert.ok(compiledLeadMd.includes("urwork_gate --stage post-build"));
      assert.ok(compiledLeadMd.includes("严禁对 Reviewer 使用 `--async`"));
      assert.ok(compiledLeadMd.includes("urwork_gate --stage review"));
      for (const role of ["advisor", "coordinator", "pmo"]) {
        for (const file of ["SOUL.md", "MEMORY.urwork-projected.md"]) {
          assert.equal(
            existsSync(resolve(outDir14, "bots", role, file)),
            true,
            `Expected ${role}/${file}`,
          );
        }
        for (const forbidden of ["AGENTS.md", "CLAUDE.md", "MEMORY.md"]) {
          assert.equal(
            existsSync(resolve(outDir14, "bots", role, forbidden)),
            false,
            `Forbidden bot file ${role}/${forbidden}`,
          );
        }
      }
      const setupTxt = readFileSync(resolve(outDir14, "orca-setup-commands.txt"), "utf8");
      assert.ok(setupTxt.includes("3 global bots: CEO/COO/PMO + project main Lead"));
      assert.ok(setupTxt.includes("bot tools add"));
      assert.ok(setupTxt.includes("--role advisor"));
      assert.ok(setupTxt.includes("--role coordinator"));
      assert.ok(setupTxt.includes("--role pmo"));
      assert.ok(setupTxt.includes(resolveOrcaBinary()));
      assert.ok(setupTxt.includes("mcp-stdio.ts"));
      assert.ok(setupTxt.includes(process.execPath));

      const checkOk = await invokeCli([
        "compile",
        "--target",
        "orca",
        "--out",
        outDir14,
        "--check",
      ]);
      assert.equal(checkOk.exitCode, 0);

      const advisorMemPath = resolve(outDir14, "bots/advisor/MEMORY.urwork-projected.md");
      writeFileSync(
        advisorMemPath,
        `${readFileSync(advisorMemPath, "utf8")}\ntampered`,
        "utf8",
      );

      const checkFail = await invokeCli([
        "compile",
        "--target",
        "orca",
        "--out",
        outDir14,
        "--check",
      ]);
      assert.equal(checkFail.exitCode, 1);

      const compiledFuture = await invokeCli([
        "compile",
        "--target",
        "orca",
        "--version",
        "2.9.0",
        "--out",
        outDirFuture,
      ]);
      assert.equal(compiledFuture.exitCode, 0);
      const parsedFuture = JSON.parse(compiledFuture.stdout) as {
        projectorId: string;
        fallbackUsed: boolean;
      };
      assert.equal(parsedFuture.projectorId, "generic@default");
      assert.equal(parsedFuture.fallbackUsed, true);
      assert.equal(
        (await invokeCli(["compile", "--target", "orca", "--out", outDirFuture, "--check"])).exitCode,
        0,
      );

      const compiledCustom = await invokeCli([
        "compile",
        "--target",
        "custom-host",
        "--out",
        outDirCustom,
      ]);
      assert.equal(compiledCustom.exitCode, 0);
      const parsedCustom = JSON.parse(compiledCustom.stdout) as {
        projectorId: string;
        fallbackUsed: boolean;
      };
      assert.equal(parsedCustom.projectorId, "generic@default");
      assert.equal(parsedCustom.fallbackUsed, true);
    } finally {
      rmSync(outDir14, { recursive: true, force: true });
      rmSync(outDirFuture, { recursive: true, force: true });
      rmSync(outDirCustom, { recursive: true, force: true });
    }
  });

  it("runs 0-token gate checking scope guard and Track 1 Upgrade Fuse", async () => {
    const tmpRepo = mkdtempSync(resolve(tmpdir(), "urwork-gate-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: tmpRepo, stdio: "pipe" });
      execFileSync("git", ["config", "user.name", "Tester"], { cwd: tmpRepo, stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "t@urwork.local"], {
        cwd: tmpRepo,
        stdio: "pipe",
      });
      writeFileSync(resolve(tmpRepo, "index.ts"), "export const x = 1;\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: tmpRepo, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: tmpRepo, stdio: "pipe" });

      writeFileSync(resolve(tmpRepo, "src.ts"), "export const y = 2;\n", "utf8");
      const passRes = await invokeCli([
        "gate",
        "--repo",
        tmpRepo,
        "--track",
        "track-1",
        "--allow",
        "src.ts",
      ]);
      assert.equal(passRes.exitCode, 0);

      writeFileSync(resolve(tmpRepo, "AGENTS.md"), "# modified\n", "utf8");
      const failRes = await invokeCli([
        "gate",
        "--repo",
        tmpRepo,
        "--track",
        "track-1",
        "--allow",
        "**",
      ]);
      assert.equal(failRes.exitCode, 1);
      const parsed = JSON.parse(failRes.stdout) as {
        scopeGuard: { passed: boolean };
        upgradeFuse: { triggered: boolean };
      };
      assert.equal(parsed.scopeGuard.passed, false);
      assert.equal(parsed.upgradeFuse.triggered, true);
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("runs dispatch --dry-run (enforcing cross-family) and forge issue/pr/review lifecycle", async () => {
    const dryOk = await invokeCli([
      "dispatch",
      "--branch",
      "feat/demo-track1",
      "--role",
      "software-reviewer",
      "--author-model",
      "claude-sonnet-5-5",
      "--model",
      "gemini-4-carbon",
      "--on",
      "shawn-office",
      "--keep-open",
      "--ref",
      "http://127.0.0.1:13000/shown1985/urwork/issues/1",
      "--dry-run",
    ]);
    assert.equal(dryOk.exitCode, 0);
    const parsedDry = JSON.parse(dryOk.stdout) as {
      dryRun: boolean;
      onServer: string;
      keepOpen: boolean;
      refs: string[];
      crossFamily: { passed: boolean };
    };
    assert.equal(parsedDry.dryRun, true);
    assert.equal(parsedDry.onServer, "shawn-office");
    assert.equal(parsedDry.keepOpen, true);
    assert.equal(parsedDry.refs.length, 1);
    assert.equal(parsedDry.crossFamily.passed, true);

    const drySameFamily = await invokeCli([
      "dispatch",
      "--branch",
      "feat/bad-review",
      "--role",
      "software-reviewer",
      "--author-model",
      "claude-sonnet-5-5",
      "--model",
      "claude-opus-5-5",
      "--dry-run",
    ]);
    assert.equal(drySameFamily.exitCode, 1);

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        if (req.url?.includes("/labels") && req.method === "GET") {
          res.end(JSON.stringify([{ id: 1, name: "track:1" }]));
          return;
        }
        if (req.url?.includes("/milestones") && req.method === "GET") {
          res.end(JSON.stringify([{ id: 2, title: "Release v0.1 (Active)" }]));
          return;
        }
        if (req.url?.endsWith("/issues") && req.method === "POST") {
          res.end(JSON.stringify({ id: 10, number: 42, html_url: "http://mock/issues/42" }));
          return;
        }
        if (req.url?.endsWith("/pulls") && req.method === "POST") {
          res.end(JSON.stringify({ id: 20, number: 9, html_url: "http://mock/pulls/9" }));
          return;
        }
        if (req.url?.includes("/reviews") && req.method === "POST") {
          res.end(JSON.stringify({ id: 30 }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    try {
      const baseFlags = [
        "--url",
        `http://127.0.0.1:${addr.port}`,
        "--owner",
        "shown1985",
        "--repo",
        "urwork",
        "--token",
        "tok-mock",
      ];

      const issueRes = await invokeCli([
        "forge",
        "issue",
        ...baseFlags,
        "--title",
        "Add feature",
        "--label",
        "track:1",
      ]);
      assert.equal(issueRes.exitCode, 0);
      assert.equal(JSON.parse(issueRes.stdout).issue.number, 42);

      const prRes = await invokeCli([
        "forge",
        "pr",
        ...baseFlags,
        "--source",
        "feat/42",
        "--target",
        "main",
        "--title",
        "feat: add 42",
      ]);
      assert.equal(prRes.exitCode, 0);
      assert.equal(JSON.parse(prRes.stdout).pr.number, 9);

      const badReview = await invokeCli([
        "forge",
        "review",
        ...baseFlags,
        "--pr",
        "9",
        "--verdict",
        "PASS",
        "--body",
        "LGTM",
        "--author-model",
        "claude-sonnet-5-5",
        "--reviewer-model",
        "claude-opus-5-5",
      ]);
      assert.equal(badReview.exitCode, 1);

      const okReview = await invokeCli([
        "forge",
        "review",
        ...baseFlags,
        "--pr",
        "9",
        "--verdict",
        "PASS",
        "--body",
        "VERDICT: PASS",
        "--author-model",
        "claude-sonnet-5-5",
        "--reviewer-model",
        "gemini-4-carbon",
      ]);
      assert.equal(okReview.exitCode, 0);
      assert.equal(JSON.parse(okReview.stdout).reviewId, "30");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("routes projects via `urwork route` and handles async dispatch + strict-model validation", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-cli-route-async-"));
    const homeDir = resolve(tmpRoot, "home");
    const projDir = resolve(tmpRoot, "demo-proj");
    const wtDir = resolve(tmpRoot, "demo-wt");
    const mockOrca = resolve(tmpRoot, "mock-orca.mjs");
    const callLog = resolve(tmpRoot, "orca-calls.log");
    mkdirSync(projDir, { recursive: true });
    mkdirSync(wtDir, { recursive: true });

    try {
      upsertProjectRegistryEntry(
        {
          id: "demo-proj",
          name: "Demo Project",
          aliases: ["演示项目"],
          repoPath: projDir,
          domain: "software",
          defaultBranch: "main",
          summary: "Demo",
        },
        homeDir,
      );

      writeFileSync(
        mockOrca,
        [
          `#!${process.execPath}`,
          `import { appendFileSync } from "node:fs";`,
          `const args = process.argv.slice(2);`,
          `appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(args) + "\\n");`,
          `const key = args.slice(0, 2).join(" ");`,
          `if (key === "worktree ps") {`,
          `  console.log(JSON.stringify({ ok: true, result: { worktrees: [{ workspaceKind: "git", path: ${JSON.stringify(projDir)}, branch: "refs/heads/main", isMainWorktree: true, agents: [{ address: "orca_session_id:sess-main-1", parentPaneKey: null, agent: "antigravity", state: "idle", updatedAt: 1700000100000 }] }] } }));`,
          `  process.exit(0);`,
          `}`,
          `if (key === "worktree create") {`,
          `  console.log(JSON.stringify({ ok: true, result: { path: ${JSON.stringify(wtDir)} } }));`,
          `  process.exit(0);`,
          `}`,
          `if (key === "orchestration run-create") {`,
          `  console.log(JSON.stringify({ ok: true, result: { runId: "run_cli_async" } }));`,
          `  process.exit(0);`,
          `}`,
          `if (key === "orchestration worker-start") {`,
          `  console.log(JSON.stringify({ ok: true, result: { dispatchId: "ctx_cli_async" } }));`,
          `  process.exit(0);`,
          `}`,
          `if (key === "orchestration worker-show") {`,
          `  process.stderr.write("worker-show should not be called in async mode\\n");`,
          `  process.exit(1);`,
          `}`,
          `console.log(JSON.stringify({ ok: true, result: {} }));`,
        ].join("\n"),
        "utf8",
      );
      chmodSync(mockOrca, 0o755);

      // 1. `urwork route --project 演示项目` resolves cleanly
      const routed = await invokeCli([
        "route",
        "--project",
        "演示项目",
        "--home",
        homeDir,
        "--bin",
        mockOrca,
      ]);
      assert.equal(routed.exitCode, 0);
      const parsedRoute = JSON.parse(routed.stdout) as {
        ok: boolean;
        ready: boolean;
        status: string;
        target: { address: string };
      };
      assert.equal(parsedRoute.ok, true);
      assert.equal(parsedRoute.ready, true);
      assert.equal(parsedRoute.status, "routed");
      assert.equal(parsedRoute.target.address, "orca_session_id:sess-main-1");

      // 2. Unknown project exits 1
      const missingRoute = await invokeCli([
        "route",
        "--project",
        "no-such-proj",
        "--home",
        homeDir,
        "--bin",
        mockOrca,
      ]);
      assert.equal(missingRoute.exitCode, 1);

      // 3. `--strict-model` with opencode2 fails closed even in --dry-run
      const strictFail = await invokeCli([
        "dispatch",
        "--branch",
        "feat/strict-test",
        "--agent",
        "opencode2",
        "--model",
        "gpt-6-astra",
        "--strict-model",
        "--dry-run",
      ]);
      assert.equal(strictFail.exitCode, 1);
      const strictJson = JSON.parse(strictFail.stdout) as {
        ok: boolean;
        modelApplied: boolean;
        error: string;
      };
      assert.equal(strictJson.ok, false);
      assert.equal(strictJson.modelApplied, false);
      assert.ok(strictJson.error.includes("--strict-model"));

      // 4. `--async` with direct-cli fails closed
      const directAsyncFail = await invokeCli([
        "dispatch",
        "--branch",
        "feat/direct-async",
        "--driver",
        "direct-cli",
        "--async",
      ]);
      assert.equal(directAsyncFail.exitCode, 1);

      // 5. `dispatch --async` with opencode2 returns non-blocking dispatchId + modelApplied=false warning,
      //    declares governancePending + postCompletionGateCommand, and performs zero worker-show calls
      const asyncRes = await invokeCli(
        [
          "dispatch",
          "--repo",
          projDir,
          "--branch",
          "feat/async-cli",
          "--track",
          "track-1",
          "--task",
          "issue-77",
          "--agent",
          "opencode2",
          "--model",
          "gpt-6-astra",
          "--async",
          "--bin",
          mockOrca,
        ],
        projDir,
      );
      assert.equal(asyncRes.exitCode, 0);
      const parsedAsync = JSON.parse(asyncRes.stdout) as {
        ok: boolean;
        mode: string;
        governancePending: boolean;
        postCompletionGateCommand: string;
        nextHint: string;
        dispatchId: string;
        runId: string;
        modelApplied: boolean;
        requestedModel: string;
        warnings: string[];
      };
      assert.equal(parsedAsync.ok, true);
      assert.equal(parsedAsync.mode, "async");
      assert.equal(parsedAsync.governancePending, true);
      assert.equal(
        parsedAsync.postCompletionGateCommand,
        `urwork gate --stage post-build --repo '${wtDir}' --state-repo '${projDir}' --base 'main' --track 'track-1' --task 'issue-77' --allow '**' --readonly '.urwork/specs/**' --readonly 'AGENTS.md' --readonly 'data/raw/**'`,
      );
      assert.ok(parsedAsync.nextHint.includes("NOT a governance pass"));
      assert.ok(parsedAsync.nextHint.includes(parsedAsync.postCompletionGateCommand));
      assert.equal(parsedAsync.dispatchId, "ctx_cli_async");
      assert.equal(parsedAsync.runId, "run_cli_async");
      assert.equal(parsedAsync.requestedModel, "gpt-6-astra");
      assert.equal(parsedAsync.modelApplied, false);
      assert.equal(parsedAsync.warnings.length, 1);

      const logged = readFileSync(callLog, "utf8");
      assert.equal(logged.includes("worker-show"), false);

      // 5b. Async Builder dispatch with explicit --allow and --readonly emits scoped postCompletionGateCommand
      //     and running `urwork gate` with those flags catches out-of-scope edits (docs/rogue.md)
      const scopedAsyncRes = await invokeCli(
        [
          "dispatch",
          "--repo",
          projDir,
          "--branch",
          "feat/async-scoped",
          "--track",
          "track-1",
          "--task",
          "issue-78",
          "--allow",
          "src/**",
          "--readonly",
          "AGENTS.md",
          "--agent",
          "antigravity",
          "--model",
          "gemini-4-neon",
          "--async",
          "--bin",
          mockOrca,
        ],
        projDir,
      );
      assert.equal(scopedAsyncRes.exitCode, 0);
      const parsedScopedAsync = JSON.parse(scopedAsyncRes.stdout) as {
        ok: boolean;
        postCompletionGateCommand: string;
      };
      assert.equal(parsedScopedAsync.ok, true);
      assert.ok(parsedScopedAsync.postCompletionGateCommand.includes(`--state-repo '${projDir}'`));
      assert.ok(parsedScopedAsync.postCompletionGateCommand.includes("--allow 'src/**'"));
      assert.ok(parsedScopedAsync.postCompletionGateCommand.includes("--readonly 'AGENTS.md'"));

      // Initialize git in wtDir with an out-of-scope file `docs/rogue.md` and run the emitted gate flags
      execFileSync("git", ["init", "-b", "main"], { cwd: wtDir, stdio: "pipe" });
      execFileSync("git", ["config", "user.name", "Tester"], { cwd: wtDir, stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "t@urwork.local"], { cwd: wtDir, stdio: "pipe" });
      mkdirSync(resolve(wtDir, "src"), { recursive: true });
      writeFileSync(resolve(wtDir, "src/index.ts"), "export const v = 1;\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: wtDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "base"], { cwd: wtDir, stdio: "pipe" });
      mkdirSync(resolve(wtDir, "docs"), { recursive: true });
      writeFileSync(resolve(wtDir, "docs/rogue.md"), "# out of scope\n", "utf8");

      const gateTokens = Array.from(
        parsedScopedAsync.postCompletionGateCommand.matchAll(/'([^']*)'|(\S+)/g),
        (m) => (m[1] !== undefined ? m[1] : m[2]!),
      ).slice(1); // drop leading "urwork"
      const emittedGateRun = await invokeCli(gateTokens, projDir);
      assert.equal(emittedGateRun.exitCode, 1);
      const emittedGateJson = JSON.parse(emittedGateRun.stdout) as {
        passed: boolean;
        scopeGuard: { passed: boolean; violations: { file: string; reason: string }[] };
      };
      assert.equal(emittedGateJson.passed, false);
      assert.equal(emittedGateJson.scopeGuard.passed, false);
      assert.ok(
        emittedGateJson.scopeGuard.violations.some((v) => v.file === "docs/rogue.md"),
      );

      // 5c. Passing `urwork gate --stage post-build` settles running detached async leases on that worktree
      //     so subsequent `reconcileOrphanLeases` / `urwork status` (even past deadlineAt) never marks them owner_lost
      rmSync(resolve(wtDir, "docs/rogue.md"), { force: true });
      upsertLeaseRecord(projDir, {
        leaseId: "detached-post-build-settle",
        roleId: "software-builder",
        worktreePath: wtDir,
        branch: "feat/async-scoped",
        driver: "orca",
        dispatchId: "ctx_post_build_settle",
        ownershipMode: "detached",
        startedAt: new Date(0).toISOString(),
        deadlineAt: new Date(Date.now() - 60_000).toISOString(),
        status: "running",
      });
      const passingGateRun = await invokeCli(gateTokens, projDir);
      assert.equal(passingGateRun.exitCode, 0);
      const passingGateJson = JSON.parse(passingGateRun.stdout) as {
        passed: boolean;
        settledLeases?: string[];
      };
      assert.equal(passingGateJson.passed, true);
      assert.ok(passingGateJson.settledLeases?.includes("detached-post-build-settle"));
      assert.equal(
        readLeaseState(projDir).leases["detached-post-build-settle"]?.status,
        "completed",
      );
      const postSettleReconcile = reconcileOrphanLeases(projDir, {
        terminateOrphans: false,
      });
      assert.equal(
        postSettleReconcile.markedOwnerLost.includes("detached-post-build-settle"),
        false,
      );
      const statusAfterSettle = await invokeCli(["status", "--repo", projDir], projDir);
      assert.equal(statusAfterSettle.exitCode, 0);
      assert.equal(
        readLeaseState(projDir).leases["detached-post-build-settle"]?.status,
        "completed",
      );

      // 5d. Async Builder dispatch on a worktree path containing literal `$` emits POSIX single-quoted
      //     postCompletionGateCommand and preserves literal `$` under `/bin/sh`
      const dollarWtDir = resolve(tmpRoot, "wt-$literal");
      mkdirSync(dollarWtDir, { recursive: true });
      const dollarMockOrca = resolve(tmpRoot, "mock-orca-dollar.mjs");
      writeFileSync(
        dollarMockOrca,
        [
          `#!${process.execPath}`,
          `const args = process.argv.slice(2);`,
          `const key = args.slice(0, 2).join(" ");`,
          `if (key === "worktree create") { console.log(JSON.stringify({ ok: true, result: { path: ${JSON.stringify(dollarWtDir)} } })); process.exit(0); }`,
          `if (key === "orchestration run-create") { console.log(JSON.stringify({ ok: true, result: { runId: "run_dollar" } })); process.exit(0); }`,
          `if (key === "orchestration worker-start") { console.log(JSON.stringify({ ok: true, result: { dispatchId: "ctx_dollar" } })); process.exit(0); }`,
          `console.log(JSON.stringify({ ok: true, result: {} }));`,
        ].join("\n"),
        "utf8",
      );
      chmodSync(dollarMockOrca, 0o755);
      const dollarAsyncRes = await invokeCli(
        [
          "dispatch",
          "--repo",
          projDir,
          "--branch",
          "feat/async-dollar",
          "--agent",
          "antigravity",
          "--model",
          "gemini-4-neon",
          "--async",
          "--bin",
          dollarMockOrca,
        ],
        projDir,
      );
      assert.equal(dollarAsyncRes.exitCode, 0);
      const parsedDollarAsync = JSON.parse(dollarAsyncRes.stdout) as {
        ok: boolean;
        postCompletionGateCommand: string;
      };
      assert.equal(parsedDollarAsync.ok, true);
      assert.ok(
        parsedDollarAsync.postCompletionGateCommand.includes(
          `--repo '${dollarWtDir}'`,
        ),
      );
      const shEvaluatedArgs = execFileSync(
        "/bin/sh",
        [
          "-c",
          `urwork() { printf '%s\\n' "$@"; }; ${parsedDollarAsync.postCompletionGateCommand}`,
        ],
        {
          env: { ...process.env, literal: "EXPANDED_BUG" },
          encoding: "utf8",
        },
      )
        .trim()
        .split("\n");
      const repoFlagIdx = shEvaluatedArgs.indexOf("--repo");
      assert.notEqual(repoFlagIdx, -1);
      assert.equal(shEvaluatedArgs[repoFlagIdx + 1], dollarWtDir);

      // 6. Reviewer dispatch with an agent that ignores --model (opencode2) fails closed even in --dry-run
      const reviewerNoModelApply = await invokeCli([
        "dispatch",
        "--role",
        "adversarial-reviewer",
        "--agent",
        "opencode2",
        "--author-model",
        "gemini-4-neon",
        "--model",
        "gpt-6.2-sol",
        "--dry-run",
      ]);
      assert.equal(reviewerNoModelApply.exitCode, 1);
      const revFailJson = JSON.parse(reviewerNoModelApply.stdout) as {
        ok: boolean;
        modelApplied: boolean;
        crossFamily: { passed: boolean; reason: string };
        error: string;
      };
      assert.equal(revFailJson.ok, false);
      assert.equal(revFailJson.modelApplied, false);
      assert.equal(revFailJson.crossFamily.passed, false);
      assert.ok(revFailJson.error.includes("opencode2"));

      // 6b. Reviewer dispatch on direct-cli ALSO fails closed with crossFamily.passed === false
      const reviewerDirectCliFail = await invokeCli([
        "dispatch",
        "--role",
        "adversarial-reviewer",
        "--driver",
        "direct-cli",
        "--author-model",
        "gemini-4-neon",
        "--model",
        "gpt-6.2-sol",
        "--dry-run",
      ]);
      assert.equal(reviewerDirectCliFail.exitCode, 1);
      const revDirectJson = JSON.parse(reviewerDirectCliFail.stdout) as {
        ok: boolean;
        driver: string;
        modelApplied: boolean;
        crossFamily: { passed: boolean; reason: string };
      };
      assert.equal(revDirectJson.ok, false);
      assert.equal(revDirectJson.driver, "direct-cli");
      assert.equal(revDirectJson.modelApplied, false);
      assert.equal(revDirectJson.crossFamily.passed, false);

      // 6c. Reviewer dispatch with --strict-model on opencode2 includes crossFamily.passed === false
      const reviewerStrictFail = await invokeCli([
        "dispatch",
        "--role",
        "adversarial-reviewer",
        "--driver",
        "orca",
        "--agent",
        "opencode2",
        "--author-model",
        "gemini-4-neon",
        "--model",
        "gpt-6.2-sol",
        "--strict-model",
        "--dry-run",
      ]);
      assert.equal(reviewerStrictFail.exitCode, 1);
      const revStrictJson = JSON.parse(reviewerStrictFail.stdout) as {
        ok: boolean;
        strictModel: boolean;
        modelApplied: boolean;
        crossFamily: { passed: boolean; reason: string };
      };
      assert.equal(revStrictJson.ok, false);
      assert.equal(revStrictJson.strictModel, true);
      assert.equal(revStrictJson.modelApplied, false);
      assert.equal(revStrictJson.crossFamily.passed, false);

      // 6d. Reviewer dispatch with allowlist-excluded agent `zcode` + `--strict-model` fails closed
      const reviewerZcodeStrict = await invokeCli([
        "dispatch",
        "--role",
        "adversarial-reviewer",
        "--agent",
        "zcode",
        "--author-model",
        "gemini-4-neon",
        "--model",
        "gpt-6.2-sol",
        "--strict-model",
        "--dry-run",
      ]);
      assert.equal(reviewerZcodeStrict.exitCode, 1);
      const revZcodeJson = JSON.parse(reviewerZcodeStrict.stdout) as {
        ok: boolean;
        agent: string;
        modelApplied: boolean;
        crossFamily: { passed: boolean; reason: string };
      };
      assert.equal(revZcodeJson.ok, false);
      assert.equal(revZcodeJson.agent, "zcode");
      assert.equal(revZcodeJson.modelApplied, false);
      assert.equal(revZcodeJson.crossFamily.passed, false);

      // 6e. Async reviewer dispatch on direct-cli includes consistent failure fields (modelApplied + crossFamily)
      const asyncRevDirectCli = await invokeCli([
        "dispatch",
        "--async",
        "--role",
        "adversarial-reviewer",
        "--driver",
        "direct-cli",
        "--author-model",
        "gemini-4-neon",
        "--model",
        "gpt-6.2-sol",
        "--dry-run",
      ]);
      assert.equal(asyncRevDirectCli.exitCode, 1);
      const asyncRevDirectJson = JSON.parse(asyncRevDirectCli.stdout) as {
        ok: boolean;
        mode: string;
        driver: string;
        agent: string;
        requestedModel: string | null;
        modelApplied: boolean;
        effectiveModelNote: string;
        warnings: string[];
        crossFamily: { passed: boolean; reason: string };
      };
      assert.equal(asyncRevDirectJson.ok, false);
      assert.equal(asyncRevDirectJson.mode, "async");
      assert.equal(asyncRevDirectJson.driver, "direct-cli");
      assert.equal(asyncRevDirectJson.requestedModel, "gpt-6.2-sol");
      assert.equal(asyncRevDirectJson.modelApplied, false);
      assert.equal(typeof asyncRevDirectJson.effectiveModelNote, "string");
      assert.ok(Array.isArray(asyncRevDirectJson.warnings));
      assert.equal(asyncRevDirectJson.crossFamily.passed, false);

      // 7. Async reviewer dispatch fails closed BEFORE workspace creation (both dry-run and real)
      const callsBeforeAsyncRev = readFileSync(callLog, "utf8");
      const asyncRevDry = await invokeCli([
        "dispatch",
        "--async",
        "--role",
        "adversarial-reviewer",
        "--agent",
        "codex",
        "--author-model",
        "gemini-4-neon",
        "--model",
        "gpt-6.2-sol",
        "--dry-run",
      ]);
      assert.equal(asyncRevDry.exitCode, 1);
      const asyncRevDryJson = JSON.parse(asyncRevDry.stdout) as {
        ok: boolean;
        agent: string;
        requestedModel: string | null;
        modelApplied: boolean;
        effectiveModelNote: string;
        warnings: string[];
        crossFamily: { passed: boolean; reason: string };
      };
      assert.equal(asyncRevDryJson.ok, false);
      assert.equal(asyncRevDryJson.agent, "codex");
      assert.equal(asyncRevDryJson.requestedModel, "gpt-6.2-sol");
      assert.equal(asyncRevDryJson.modelApplied, true);
      assert.equal(typeof asyncRevDryJson.effectiveModelNote, "string");
      assert.ok(Array.isArray(asyncRevDryJson.warnings));
      assert.equal(asyncRevDryJson.crossFamily.passed, false);

      const asyncRevReal = await invokeCli([
        "dispatch",
        "--async",
        "--role",
        "adversarial-reviewer",
        "--agent",
        "codex",
        "--author-model",
        "gemini-4-neon",
        "--model",
        "gpt-6.2-sol",
        "--review-ref",
        "main",
        "--branch",
        "review/async-blocked",
        "--repo",
        projDir,
        "--bin",
        mockOrca,
      ]);
      assert.equal(asyncRevReal.exitCode, 1);
      const asyncRevJson = JSON.parse(asyncRevReal.stdout) as {
        ok: boolean;
        mode: string;
        agent: string;
        modelApplied: boolean;
        crossFamily: { passed: boolean; reason: string };
        error: string;
      };
      assert.equal(asyncRevJson.ok, false);
      assert.equal(asyncRevJson.mode, "async");
      assert.equal(asyncRevJson.agent, "codex");
      assert.equal(asyncRevJson.modelApplied, true);
      assert.equal(asyncRevJson.crossFamily.passed, false);
      assert.ok(asyncRevJson.error.includes("urwork gate --stage review"));
      // Must fail closed before prepareWorkspace (no new mockOrca calls)
      assert.equal(readFileSync(callLog, "utf8"), callsBeforeAsyncRev);

      // 8. `status --repo --reap-orphans` treats `--reap-orphans` as the repo value and NEVER reaps orphans
      const smuggleRepo = resolve(tmpRoot, "--reap-orphans");
      mkdirSync(smuggleRepo, { recursive: true });
      upsertLeaseRecord(smuggleRepo, {
        leaseId: "cli-smuggle-lease",
        roleId: "software-reviewer",
        worktreePath: smuggleRepo,
        branch: "detached:xyz",
        driver: "orca",
        dispatchId: "ctx_cli_smuggle",
        ownerPid: 999_999_991,
        ownerFingerprint: "dead:0:0",
        startedAt: new Date().toISOString(),
        status: "running",
      });
      const cliEntry = resolve(repoRoot, "packages/cli/src/cli.ts");
      const smuggleOut = execFileSync(
        process.execPath,
        [cliEntry, "status", "--repo", "--reap-orphans"],
        { cwd: tmpRoot, encoding: "utf8" },
      );
      assert.equal(smuggleOut.includes("terminated"), false);
      assert.equal(
        readLeaseState(smuggleRepo).leases["cli-smuggle-lease"]?.status,
        "running",
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("fails closed on unknown or malformed --stage forms without settling detached leases, while accepting --stage=<valid>", async () => {
    const tmpRepo = mkdtempSync(resolve(tmpdir(), "urwork-unknown-gate-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: tmpRepo, stdio: "pipe" });
      execFileSync("git", ["config", "user.name", "T"], { cwd: tmpRepo, stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "t@u.local"], { cwd: tmpRepo, stdio: "pipe" });
      writeFileSync(resolve(tmpRepo, "a.ts"), "export const a = 1;\n", "utf8");
      execFileSync("git", ["add", "a.ts"], { cwd: tmpRepo, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: tmpRepo, stdio: "pipe" });

      upsertLeaseRecord(tmpRepo, {
        leaseId: "detached-unknown-stage-lease",
        roleId: "software-builder",
        worktreePath: tmpRepo,
        branch: "detached:unknown-stage",
        driver: "orca",
        dispatchId: "ctx_unknown_stage",
        ownershipMode: "detached",
        ownerPid: process.pid,
        ownerFingerprint: "alive:0:0",
        startedAt: new Date().toISOString(),
        status: "running",
      });

      const malformedCases: ReadonlyArray<{
        readonly label: string;
        readonly argv: readonly string[];
        readonly expectedStage: string;
      }> = [
        {
          label: "--stage post-buid",
          argv: ["gate", "--stage", "post-buid", "--repo", tmpRepo, "--state-repo", tmpRepo],
          expectedStage: "post-buid",
        },
        {
          label: "--stage=post-buid",
          argv: ["gate", "--stage=post-buid", "--repo", tmpRepo, "--state-repo", tmpRepo],
          expectedStage: "post-buid",
        },
        {
          label: "--stage=",
          argv: ["gate", "--stage=", "--repo", tmpRepo, "--state-repo", tmpRepo],
          expectedStage: "",
        },
        {
          label: "trailing --stage",
          argv: ["gate", "--repo", tmpRepo, "--state-repo", tmpRepo, "--stage"],
          expectedStage: "",
        },
        {
          label: "--stage --repo ...",
          argv: ["gate", "--stage", "--repo", tmpRepo, "--state-repo", tmpRepo],
          expectedStage: "--repo",
        },
      ];

      for (const tc of malformedCases) {
        const res = await invokeCli(tc.argv);
        assert.equal(res.exitCode, 1, `${tc.label}: expected exitCode 1`);
        const parsed = JSON.parse(res.stdout) as {
          passed: boolean;
          stage: string;
          error: string;
        };
        assert.equal(parsed.passed, false, `${tc.label}: expected passed === false`);
        assert.equal(parsed.stage, tc.expectedStage, `${tc.label}: unexpected stage`);
        assert.equal(typeof parsed.error, "string", `${tc.label}: expected error string`);
        assert.ok(parsed.error.length > 0, `${tc.label}: expected non-empty error`);
        assert.equal(
          readLeaseState(tmpRepo).leases["detached-unknown-stage-lease"]?.status,
          "running",
          `${tc.label}: detached lease must remain running`,
        );
      }

      // Valid --stage=gate0 executes gate0 (and ignores --stage=bad inside another flag's value)
      const gate0Eq = await invokeCli([
        "gate",
        "--stage=gate0",
        "--repo",
        tmpRepo,
        "--track",
        "track-1",
        "--spec",
        "--stage=bad",
      ]);
      const gate0Json = JSON.parse(gate0Eq.stdout) as {
        stage: string;
        passed: boolean;
      };
      assert.equal(gate0Json.stage, "gate0");
      assert.equal(gate0Json.passed, true);
      assert.equal(gate0Eq.exitCode, 0);
      assert.equal(
        readLeaseState(tmpRepo).leases["detached-unknown-stage-lease"]?.status,
        "running",
      );

      // Valid --stage=post-build executes post-build gate and settles the detached lease
      const postBuildEq = await invokeCli([
        "gate",
        "--stage=post-build",
        "--repo",
        tmpRepo,
        "--state-repo",
        tmpRepo,
      ]);
      assert.equal(postBuildEq.exitCode, 0);
      const postBuildJson = JSON.parse(postBuildEq.stdout) as {
        passed: boolean;
        settledLeases?: string[];
      };
      assert.equal(postBuildJson.passed, true);
      assert.ok(postBuildJson.settledLeases?.includes("detached-unknown-stage-lease"));
      assert.equal(
        readLeaseState(tmpRepo).leases["detached-unknown-stage-lease"]?.status,
        "completed",
      );
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("handles urwork uninstall flags, fail-closed guards, non-interactive --yes/--purge-gitea-data, and interactive confirmation phrases", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-cli-uninstall-"));
    const repoDir = resolve(tmpRoot, "repo");
    const botsDir = resolve(tmpRoot, "bots");
    mkdirSync(resolve(repoDir, "infra/gitea"), { recursive: true });
    writeFileSync(
      resolve(repoDir, "infra/gitea/docker-compose.yml"),
      "services:\n  gitea: {}\n",
      "utf8",
    );

    const noopOrca: OrcaCommandRunner = async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "unreachable",
    });

    const createMockLocalDocker = (
      sink?: (readonly string[])[],
    ): BuiltinGiteaCommandRunner => {
      return async (_bin, args) => {
        sink?.push(args);
        if (args[0] === "context") {
          return {
            exitCode: 0,
            stdout: "orbstack\tunix:///Users/test/.orbstack/run/docker.sock\n",
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      };
    };

    const runUninstall = async (
      args: readonly string[],
      extra: {
        readonly isTTY?: boolean;
        readonly input?: PassThrough;
        readonly output?: PassThrough;
        readonly dockerRunner?: BuiltinGiteaCommandRunner;
        readonly env?: NodeJS.ProcessEnv;
      } = {},
    ) => {
      const outLines: string[] = [];
      const errLines: string[] = [];
      const exitCode = await runCliCommand(["uninstall", ...args], {
        repoRoot: repoDir,
        roleHubDir: resolve(repoRoot, "role-hub"),
        stdout: (l) => outLines.push(l),
        stderr: (l) => errLines.push(l),
        orcaRunner: noopOrca,
        env: extra.env ?? {},
        ...(extra.dockerRunner ? { dockerRunner: extra.dockerRunner } : {}),
        ...(extra.isTTY !== undefined ? { isTTY: extra.isTTY } : {}),
        ...(extra.input ? { input: extra.input } : {}),
        ...(extra.output ? { output: extra.output } : {}),
      });
      return {
        exitCode,
        stdout: outLines.join("\n"),
        stderr: errLines.join("\n"),
      };
    };

    try {
      // 1. Fail-closed on unknown flags, missing/empty values, empty arg, and unexpected positional args
      for (const badArgs of [
        ["--bogus-flag"],
        ["--home"],
        ["--home="],
        ["--home", "--yes"],
        ["extra-positional"],
        ["--dry-run", ""],
      ]) {
        const res = await runUninstall(badArgs, { isTTY: false });
        assert.equal(res.exitCode, 1, `Expected exit 1 for ${badArgs.join(" ")}`);
        assert.ok(res.stderr.length > 0);
      }

      // 2. Non-TTY without --yes or --dry-run fails closed
      const homeNoYes = resolve(tmpRoot, "home-no-yes");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: { provider: "gitea", mode: "local-docker", baseUrl: "http://localhost:13000" },
        }),
        homeNoYes,
      );
      const refused = await runUninstall(
        ["--home", homeNoYes, "--bots-dir", botsDir, "--repo", repoDir],
        { isTTY: false },
      );
      assert.equal(refused.exitCode, 1);
      assert.ok(refused.stderr.includes("non-interactive mode without --yes"));
      assert.equal(existsSync(resolve(homeNoYes, "config.json")), true);

      // 3. Invalid --home (/, homedir()) fails closed cleanly with exit 1
      for (const badHome of ["/", homedir()]) {
        const badHomeRes = await runUninstall(["--dry-run", "--home", badHome], {
          isTTY: false,
        });
        assert.equal(badHomeRes.exitCode, 1);
        assert.ok(badHomeRes.stderr.includes("Refusing to uninstall"));
      }

      // 4. --dry-run previews without mutating anything or calling Docker
      let dryDockerCalls = 0;
      const dryRes = await runUninstall(
        ["--dry-run", `--home=${homeNoYes}`, `--bots-dir=${botsDir}`, `--repo=${repoDir}`],
        {
          isTTY: false,
          dockerRunner: async () => {
            dryDockerCalls += 1;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      );
      assert.equal(dryRes.exitCode, 0);
      assert.equal(dryDockerCalls, 0);
      const dryJson = JSON.parse(dryRes.stdout) as {
        ok: boolean;
        dryRun: boolean;
        gitea: { action: string };
      };
      assert.equal(dryJson.ok, true);
      assert.equal(dryJson.dryRun, true);
      assert.equal(dryJson.gitea.action, "dry_run_down");
      assert.equal(existsSync(resolve(homeNoYes, "config.json")), true);

      // 5. --yes preserves local Gitea volumes (runs `down`, NOT `down -v`)
      const dockerArgsYes: (readonly string[])[] = [];
      const yesRes = await runUninstall(
        ["--yes", "--home", homeNoYes, "--bots-dir", botsDir, "--repo", repoDir],
        {
          isTTY: false,
          dockerRunner: createMockLocalDocker(dockerArgsYes),
        },
      );
      assert.equal(yesRes.exitCode, 0);
      const yesJson = JSON.parse(yesRes.stdout) as {
        ok: boolean;
        gitea: { action: string; volumesPurged: boolean };
      };
      assert.equal(yesJson.ok, true);
      assert.equal(yesJson.gitea.action, "down_volumes_preserved");
      assert.equal(yesJson.gitea.volumesPurged, false);
      assert.equal(
        dockerArgsYes.find((a) => a.includes("compose"))?.includes("-v"),
        false,
      );
      assert.equal(existsSync(homeNoYes), false);

      // 6. --yes --purge-gitea-data runs `down -v` on local-docker and SKIPS Docker on remote
      const homePurgeLocal = resolve(tmpRoot, "home-purge-local");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: { provider: "gitea", mode: "local-docker", baseUrl: "http://localhost:13000" },
        }),
        homePurgeLocal,
      );
      const dockerArgsPurge: (readonly string[])[] = [];
      const purgeLocalRes = await runUninstall(
        [
          "--yes",
          "--purge-gitea-data",
          "--home",
          homePurgeLocal,
          "--bots-dir",
          botsDir,
          "--repo",
          repoDir,
        ],
        {
          isTTY: false,
          dockerRunner: createMockLocalDocker(dockerArgsPurge),
        },
      );
      assert.equal(purgeLocalRes.exitCode, 0);
      const purgeLocalJson = JSON.parse(purgeLocalRes.stdout) as {
        gitea: { action: string; volumesPurged: boolean };
      };
      assert.equal(purgeLocalJson.gitea.action, "down_volumes_purged");
      assert.equal(purgeLocalJson.gitea.volumesPurged, true);
      assert.equal(
        dockerArgsPurge.find((a) => a.includes("compose"))?.includes("-v"),
        true,
      );

      const homePurgeRemote = resolve(tmpRoot, "home-purge-remote");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: { provider: "gitea", mode: "remote", baseUrl: "https://git.example.com" },
        }),
        homePurgeRemote,
      );
      let remoteDockerCalls = 0;
      const purgeRemoteRes = await runUninstall(
        [
          "--yes",
          "--purge-gitea-data",
          "--home",
          homePurgeRemote,
          "--bots-dir",
          botsDir,
          "--repo",
          repoDir,
        ],
        {
          isTTY: false,
          dockerRunner: async () => {
            remoteDockerCalls += 1;
            return { exitCode: 0, stdout: "ok", stderr: "" };
          },
        },
      );
      assert.equal(purgeRemoteRes.exitCode, 0);
      assert.equal(remoteDockerCalls, 0);
      assert.equal(JSON.parse(purgeRemoteRes.stdout).gitea.action, "skipped_remote");

      // 7. Interactive mock TTY: (a) cancel on general confirm
      const homeIntCancel = resolve(tmpRoot, "home-int-cancel");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: { provider: "gitea", mode: "local-docker", baseUrl: "http://localhost:13000" },
        }),
        homeIntCancel,
      );
      let cancelDockerCalls = 0;
      const inCancel = new PassThrough();
      const outCancel = new PassThrough();
      let outCancelStr = "";
      outCancel.on("data", (c: Buffer) => {
        outCancelStr += c.toString("utf8");
      });
      inCancel.end("n\n");
      const cancelRes = await runUninstall(
        ["--home", homeIntCancel, "--bots-dir", botsDir, "--repo", repoDir],
        {
          isTTY: true,
          input: inCancel,
          output: outCancel,
          dockerRunner: async () => {
            cancelDockerCalls += 1;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      );
      assert.equal(cancelRes.exitCode, 0);
      assert.equal(cancelDockerCalls, 0);
      assert.equal(existsSync(resolve(homeIntCancel, "config.json")), true);
      assert.ok(outCancelStr.includes("已取消"));

      // 8. Interactive mock TTY: (b) general confirm=y + wrong purge phrase -> preserves volumes
      const dockerArgsWrong: (readonly string[])[] = [];
      const inWrong = new PassThrough();
      const outWrong = new PassThrough();
      let outWrongStr = "";
      outWrong.on("data", (c: Buffer) => {
        outWrongStr += c.toString("utf8");
      });
      inWrong.end("y\nwrong-phrase\n");
      const wrongRes = await runUninstall(
        ["--home", homeIntCancel, "--bots-dir", botsDir, "--repo", repoDir],
        {
          isTTY: true,
          input: inWrong,
          output: outWrong,
          dockerRunner: createMockLocalDocker(dockerArgsWrong),
        },
      );
      assert.equal(wrongRes.exitCode, 0);
      assert.equal(
        dockerArgsWrong.find((a) => a.includes("compose"))?.includes("-v"),
        false,
      );
      assert.ok(outWrongStr.includes("down_volumes_preserved"));
      assert.equal(existsSync(homeIntCancel), false);

      // 8b. Interactive mock TTY: whitespace-padded "  DELETE-GITEA-DATA  " must NOT authorize `-v`
      const homeIntPadded = resolve(tmpRoot, "home-int-padded");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: { provider: "gitea", mode: "local-docker", baseUrl: "http://localhost:13000" },
        }),
        homeIntPadded,
      );
      const dockerArgsPadded: (readonly string[])[] = [];
      const inPadded = new PassThrough();
      const outPadded = new PassThrough();
      let outPaddedStr = "";
      outPadded.on("data", (c: Buffer) => {
        outPaddedStr += c.toString("utf8");
      });
      inPadded.end("y\n  DELETE-GITEA-DATA  \n");
      const paddedRes = await runUninstall(
        ["--home", homeIntPadded, "--bots-dir", botsDir, "--repo", repoDir],
        {
          isTTY: true,
          input: inPadded,
          output: outPadded,
          dockerRunner: createMockLocalDocker(dockerArgsPadded),
        },
      );
      assert.equal(paddedRes.exitCode, 0);
      assert.equal(
        dockerArgsPadded.find((a) => a.includes("compose"))?.includes("-v"),
        false,
      );
      assert.ok(outPaddedStr.includes("down_volumes_preserved"));
      assert.equal(existsSync(homeIntPadded), false);

      // 9. Interactive mock TTY: (c) general confirm=y + exact DELETE-GITEA-DATA -> purges volumes (-v)
      const homeIntPurge = resolve(tmpRoot, "home-int-purge");
      saveGlobalConfig(
        createDefaultGlobalConfig({
          host: { orcaBotsDir: botsDir },
          forge: { provider: "gitea", mode: "local-docker", baseUrl: "http://localhost:13000" },
        }),
        homeIntPurge,
      );
      const dockerArgsExact: (readonly string[])[] = [];
      const inExact = new PassThrough();
      const outExact = new PassThrough();
      let outExactStr = "";
      outExact.on("data", (c: Buffer) => {
        outExactStr += c.toString("utf8");
      });
      inExact.end("y\nDELETE-GITEA-DATA\n");
      const exactRes = await runUninstall(
        ["--home", homeIntPurge, "--bots-dir", botsDir, "--repo", repoDir],
        {
          isTTY: true,
          input: inExact,
          output: outExact,
          dockerRunner: createMockLocalDocker(dockerArgsExact),
        },
      );
      assert.equal(exactRes.exitCode, 0);
      assert.equal(
        dockerArgsExact.find((a) => a.includes("compose"))?.includes("-v"),
        true,
      );
      assert.ok(outExactStr.includes("down_volumes_purged"));
      assert.equal(existsSync(homeIntPurge), false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("handles `urwork project draft/init` onboarding flow and `dispatch` .urwork/team.json overrides, fallback, and fail-closed guards", async () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-cli-project-team-"));
    const homeDir = resolve(tmpRoot, "home");
    const appRepo = resolve(tmpRoot, "scrum-shop");
    mkdirSync(appRepo, { recursive: true });
    writeFileSync(resolve(appRepo, "package.json"), JSON.stringify({ name: "scrum-shop" }), "utf8");

    try {
      saveGlobalConfig(
        createDefaultGlobalConfig({
          execution: {
            builderAgent: "claude",
            builderModel: "claude-sonnet-5-5",
            builderEffort: "medium",
            reviewerAgent: "antigravity",
            reviewerModel: "gemini-4-carbon",
            reviewerEffort: "high",
          },
        }),
        homeDir,
      );

      // 1. Strict parser fails closed on unknown flags & unexpected positionals
      assert.equal(
        (await invokeCli(["project", "draft", "--unknown-flag"], appRepo)).exitCode,
        1,
      );
      assert.equal(
        (await invokeCli(["project", "init", "unexpected-positional"], appRepo)).exitCode,
        1,
      );

      // 2. `project draft --no-probe-orca` is 100% read-only and recommends Scrum team
      const draftRes = await invokeCli([
        "project",
        "draft",
        "--repo",
        appRepo,
        "--home",
        homeDir,
        "--no-probe-orca",
      ]);
      assert.equal(draftRes.exitCode, 0, draftRes.stderr);
      const draftJson = JSON.parse(draftRes.stdout) as {
        ok: boolean;
        projectId: string;
        alreadyRegistered: boolean;
        recommendedTeam: { workflow: string; roles: { id: string }[] };
        draftAgentsMd: string;
      };
      assert.equal(draftJson.ok, true);
      assert.equal(draftJson.projectId, "scrum-shop");
      assert.equal(draftJson.alreadyRegistered, false);
      assert.equal(draftJson.recommendedTeam.workflow, "scrum");
      assert.deepEqual(
        draftJson.recommendedTeam.roles.map((r) => r.id),
        ["po", "tech-lead", "developer", "qa", "reviewer"],
      );
      assert.equal(existsSync(resolve(appRepo, PROJECT_TEAM_REL_PATH)), false);
      assert.equal(existsSync(resolve(appRepo, "AGENTS.md")), false);

      // 3. Before init, `dispatch --dry-run` falls back to global config
      const fallbackDisp = await invokeCli([
        "dispatch",
        "--repo",
        appRepo,
        "--home",
        homeDir,
        "--branch",
        "feat/global-fallback",
        "--role",
        "developer",
        "--dry-run",
      ]);
      assert.equal(fallbackDisp.exitCode, 0, fallbackDisp.stdout);
      const fallbackJson = JSON.parse(fallbackDisp.stdout) as {
        roleConfigSource: string;
        projectTeamPath?: string;
        agent: string;
        model: string;
      };
      assert.equal(fallbackJson.roleConfigSource, "global-fallback");
      assert.equal(fallbackJson.projectTeamPath, undefined);
      assert.equal(fallbackJson.agent, "claude");
      assert.equal(fallbackJson.model, "claude-sonnet-5-5");

      // 4. `project init --dry-run` writes nothing; real `project init` writes .urwork/team.json + AGENTS.md + registry
      const initDry = await invokeCli([
        "project",
        "init",
        "--repo",
        appRepo,
        "--home",
        homeDir,
        "--alias",
        "商城,shop",
        "--dry-run",
      ]);
      assert.equal(initDry.exitCode, 0);
      assert.equal(JSON.parse(initDry.stdout).dryRun, true);
      assert.equal(existsSync(resolve(appRepo, PROJECT_TEAM_REL_PATH)), false);

      const customTeam = createDefaultProjectTeamConfig({
        projectId: "scrum-shop",
        domain: "software",
      });
      const overriddenTeam = {
        ...customTeam,
        roles: customTeam.roles.map((r) => {
          if (r.id === "developer") {
            return { ...r, agent: "codex", model: "gpt-6-astra", effort: "low" };
          }
          if (r.id === "qa") {
            return { ...r, enabled: false };
          }
          return r;
        }),
      };
      const teamFile = resolve(tmpRoot, "confirmed-team.json");
      writeFileSync(teamFile, JSON.stringify(overriddenTeam, null, 2), "utf8");

      const initReal = await invokeCli([
        "project",
        "init",
        "--repo",
        appRepo,
        "--home",
        homeDir,
        "--team-file",
        teamFile,
        "--alias",
        "商城,shop",
      ]);
      assert.equal(initReal.exitCode, 0, initReal.stdout);
      const initJson = JSON.parse(initReal.stdout) as {
        ok: boolean;
        teamConfigAction: string;
        agentsMdAction: string;
        registryUpdated: boolean;
      };
      assert.equal(initJson.ok, true);
      assert.equal(initJson.teamConfigAction, "created");
      assert.equal(initJson.agentsMdAction, "created");
      assert.equal(initJson.registryUpdated, true);
      assert.deepEqual(
        loadProjectRegistry(resolve(homeDir, "projects.json"))[0]?.aliases,
        ["商城", "shop"],
      );

      // 5. Reject symlinked --team-file fail-closed
      const symTeamFile = resolve(tmpRoot, "sym-team.json");
      symlinkSync(teamFile, symTeamFile);
      const symInit = await invokeCli([
        "project",
        "init",
        "--repo",
        appRepo,
        "--home",
        homeDir,
        "--team-file",
        symTeamFile,
        "--force",
      ]);
      assert.equal(symInit.exitCode, 1);
      assert.ok(symInit.stdout.includes("symlink"));

      // 6. After init, `dispatch --dry-run` honors `.urwork/team.json` overrides and fails closed on disabled role
      const projDisp = await invokeCli([
        "dispatch",
        "--repo",
        appRepo,
        "--home",
        homeDir,
        "--branch",
        "feat/team-override",
        "--role",
        "software-builder",
        "--dry-run",
      ]);
      assert.equal(projDisp.exitCode, 0, projDisp.stdout);
      const projDispJson = JSON.parse(projDisp.stdout) as {
        roleConfigSource: string;
        projectTeamPath: string;
        agent: string;
        model: string;
        effort: string;
      };
      assert.equal(projDispJson.roleConfigSource, "project-team");
      assert.equal(projDispJson.projectTeamPath, resolve(appRepo, PROJECT_TEAM_REL_PATH));
      assert.equal(projDispJson.agent, "codex");
      assert.equal(projDispJson.model, "gpt-6-astra");
      assert.equal(projDispJson.effort, "low");

      const disabledDisp = await invokeCli([
        "dispatch",
        "--repo",
        appRepo,
        "--home",
        homeDir,
        "--branch",
        "feat/disabled-qa",
        "--role",
        "qa",
        "--dry-run",
      ]);
      assert.equal(disabledDisp.exitCode, 1);
      assert.ok(disabledDisp.stdout.includes("disabled"));

      // 7. Malformed .urwork/team.json fails closed on dispatch
      writeFileSync(resolve(appRepo, PROJECT_TEAM_REL_PATH), "{ malformed", "utf8");
      const brokenDisp = await invokeCli([
        "dispatch",
        "--repo",
        appRepo,
        "--home",
        homeDir,
        "--branch",
        "feat/broken",
        "--dry-run",
      ]);
      assert.equal(brokenDisp.exitCode, 1);

      // 8. Re-save valid config via saveProjectTeamConfig works
      saveProjectTeamConfig(appRepo, customTeam);
      assert.equal(
        (
          await invokeCli([
            "dispatch",
            "--repo",
            appRepo,
            "--home",
            homeDir,
            "--branch",
            "feat/recovered",
            "--role",
            "developer",
            "--dry-run",
          ])
        ).exitCode,
        0,
      );

      // 9. CLI `dispatch --dry-run` rejects extra same-family writable role (unlisted) and `requireCrossFamilyWith: []`
      const extraWritableTeam = {
        ...customTeam,
        roles: [
          ...customTeam.roles.map((r) =>
            r.id === "developer" || r.id === "qa"
              ? { ...r, model: "claude-sonnet-5-5" }
              : r.id === "reviewer"
                ? { ...r, model: "gemini-4-carbon", requireCrossFamilyWith: ["developer", "qa"] }
                : r,
          ),
          {
            id: "dev2",
            kind: "developer",
            title: "Extra Developer",
            enabled: true,
            model: "gemini-4-neon",
            canModifyBusinessFiles: true,
          },
        ],
      };
      writeFileSync(
        resolve(appRepo, PROJECT_TEAM_REL_PATH),
        `${JSON.stringify(extraWritableTeam, null, 2)}\n`,
        "utf8",
      );
      const extraWritableDisp = await invokeCli([
        "dispatch",
        "--repo",
        appRepo,
        "--home",
        homeDir,
        "--branch",
        "feat/extra-same-family",
        "--role",
        "dev2",
        "--dry-run",
      ]);
      assert.equal(extraWritableDisp.exitCode, 1);
      assert.equal(JSON.parse(extraWritableDisp.stdout).ok, false);

      const emptyCrossFamilyTeam = {
        ...customTeam,
        roles: customTeam.roles.map((r) =>
          r.id === "developer"
            ? { ...r, model: "claude-sonnet-5-5" }
            : r.id === "reviewer"
              ? { ...r, model: "claude-opus-5-5", requireCrossFamilyWith: [] }
              : r,
        ),
      };
      writeFileSync(
        resolve(appRepo, PROJECT_TEAM_REL_PATH),
        `${JSON.stringify(emptyCrossFamilyTeam, null, 2)}\n`,
        "utf8",
      );
      const emptyCrossDisp = await invokeCli([
        "dispatch",
        "--repo",
        appRepo,
        "--home",
        homeDir,
        "--branch",
        "feat/empty-cf",
        "--role",
        "developer",
        "--dry-run",
      ]);
      assert.equal(emptyCrossDisp.exitCode, 1);
      assert.equal(JSON.parse(emptyCrossDisp.stdout).ok, false);

      // 10. CLI `urwork project init` on already-registered repo keeps projects.json deduplicated & `urwork route --project mp` unambiguous
      const preRegRepo = resolve(tmpRoot, "repo-dir-basename");
      const preRegHome = resolve(tmpRoot, "home-prereg");
      mkdirSync(preRegRepo, { recursive: true });
      writeFileSync(resolve(preRegRepo, "package.json"), JSON.stringify({ name: "repo-dir-basename" }), "utf8");
      upsertProjectRegistryEntry(
        {
          id: "my-proj",
          name: "My Proj",
          aliases: ["mp"],
          repoPath: preRegRepo,
          domain: "software",
          defaultBranch: "main",
          summary: "pre-registered",
        },
        preRegHome,
      );

      const initPreReg = await invokeCli([
        "project",
        "init",
        "--repo",
        preRegRepo,
        "--home",
        preRegHome,
      ]);
      assert.equal(initPreReg.exitCode, 0, initPreReg.stdout);
      const preRegEntries = loadProjectRegistry(resolve(preRegHome, "projects.json"));
      assert.equal(preRegEntries.length, 1);
      assert.equal(preRegEntries[0]?.id, "my-proj");
      assert.deepEqual(preRegEntries[0]?.aliases, ["mp"]);

      const mockOrca = resolve(tmpRoot, "mock-orca-route.mjs");
      writeFileSync(
        mockOrca,
        [
          `#!${process.execPath}`,
          `const args = process.argv.slice(2);`,
          `if (args.slice(0, 2).join(" ") === "worktree ps") {`,
          `  console.log(JSON.stringify({ ok: true, result: { worktrees: [{ workspaceKind: "git", path: ${JSON.stringify(preRegRepo)}, branch: "refs/heads/main", isMainWorktree: true, agents: [{ address: "orca_session_id:sess-mp-1", parentPaneKey: null, agent: "antigravity", state: "idle", updatedAt: 1700000100000 }] }] } }));`,
          `  process.exit(0);`,
          `}`,
          `console.log(JSON.stringify({ ok: true, result: {} }));`,
        ].join("\n"),
        "utf8",
      );
      chmodSync(mockOrca, 0o755);

      const routeMp = await invokeCli([
        "route",
        "--project",
        "mp",
        "--home",
        preRegHome,
        "--bin",
        mockOrca,
      ]);
      assert.equal(routeMp.exitCode, 0, routeMp.stdout);
      const routeMpJson = JSON.parse(routeMp.stdout) as {
        ok: boolean;
        status: string;
        project?: { id: string };
      };
      assert.equal(routeMpJson.ok, true);
      assert.notEqual(routeMpJson.status, "ambiguous");
      assert.equal(routeMpJson.status, "routed");
      assert.equal(routeMpJson.project?.id, "my-proj");
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
