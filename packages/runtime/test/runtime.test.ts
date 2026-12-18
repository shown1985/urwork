import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  DirectCliDriver,
  GiteaForgeAdapter,
  STANDARD_URWORK_LABELS,
  appendEvolutionLedger,
  createGitWorktree,
  defaultUrworkMilestones,
  getChangedFiles,
  inspectWorktreeCleanliness,
  isAncestor,
  loadIntakeConfig,
  loadRoleHubManifest,
  readLeaseState,
  readSafeRelativeFile,
  removeGitWorktree,
  resolveProjectSelection,
  scanRepoCharter,
} from "@urwork/runtime";
import type { CompiledBotBundle, ProjectRegistryEntry } from "@urwork/core";

const repoRoot = resolve(import.meta.dirname, "../../..");

describe("@urwork/runtime fs-loaders & 0-token repo scanner", () => {
  it("loads role-hub manifest and intake config, rejecting path traversal", () => {
    const roleHubDir = resolve(repoRoot, "role-hub");
    const manifest = loadRoleHubManifest(roleHubDir);
    assert.equal(manifest.hubVersion, "0.3.0");
    assert.equal(manifest.governance?.roles.length, 4);
    assert.deepEqual(
      manifest.governance?.roles.map((r) => r.id),
      ["advisor", "coordinator", "lead", "pmo"],
    );
    const coordEntry = manifest.governance?.roles.find((r) => r.id === "coordinator");
    assert.equal(coordEntry?.soulFile, "governance/coordinator/SOUL.md");
    const coordSoul = readSafeRelativeFile(roleHubDir, coordEntry!.soulFile);
    assert.ok(coordSoul.includes("--role coordinator"));
    assert.ok(coordSoul.includes("urwork_route"));
    assert.ok(coordSoul.includes("handoff"));
    assert.deepEqual(
      manifest.domains.map((d) => d.id),
      ["software", "medical", "office"],
    );

    const intakeCfg = loadIntakeConfig(roleHubDir);
    assert.equal(intakeCfg.track1MaxFiles, 3);
    assert.equal(intakeCfg.l2FilesMin, 4);

    assert.throws(
      () => readSafeRelativeFile(roleHubDir, "../AGENTS.md"),
      /Path traversal rejected/,
    );
  });

  it("scans software, synthetic medical, and synthetic office repositories accurately", () => {
    const selfScan = scanRepoCharter(repoRoot);
    assert.equal(selfScan.hasAgentsMd, true);
    assert.equal(selfScan.detectedDomain, "software");

    const medDir = mkdtempSync(resolve(tmpdir(), "urwork-med-"));
    const offDir = mkdtempSync(resolve(tmpdir(), "urwork-off-"));
    try {
      mkdirSync(resolve(medDir, "data/raw"), { recursive: true });
      writeFileSync(resolve(medDir, "cohort_cleaning.R"), "library(survival)\n", "utf8");
      const medScan = scanRepoCharter(medDir);
      assert.equal(medScan.detectedDomain, "medical");
      assert.ok(medScan.readonlyDirs.includes("data/raw"));

      mkdirSync(resolve(offDir, "invoices"), { recursive: true });
      writeFileSync(resolve(offDir, "monthly_ledger.xlsx"), "stub", "utf8");
      const offScan = scanRepoCharter(offDir);
      assert.equal(offScan.detectedDomain, "office");
      assert.ok(offScan.readonlyDirs.includes("invoices"));
    } finally {
      rmSync(medDir, { recursive: true, force: true });
      rmSync(offDir, { recursive: true, force: true });
    }
  });
});

describe("@urwork/runtime project selection & evolution ledger", () => {
  const entries: ProjectRegistryEntry[] = [
    {
      id: "order-sys",
      name: "Order Service",
      aliases: ["订单系统", "orders"],
      repoPath: "/tmp/repos/order-sys",
      domain: "software",
      defaultBranch: "main",
      summary: "Order backend",
    },
    {
      id: "order-web",
      name: "Order Web",
      aliases: ["订单前端", "orders"],
      repoPath: "/tmp/repos/order-web",
      domain: "software",
      defaultBranch: "main",
      summary: "Order frontend",
    },
  ];

  it("matches exact cwd/id/alias and refuses ambiguous aliases or partials", () => {
    const byCwd = resolveProjectSelection(entries, {
      cwd: "/tmp/repos/order-sys/packages/api",
    });
    assert.equal(byCwd.status, "matched");
    if (byCwd.status === "matched") {
      assert.equal(byCwd.project.id, "order-sys");
      assert.equal(byCwd.matchReason, "cwd");
    }

    const byUniqueAlias = resolveProjectSelection(entries, { query: "订单系统" });
    assert.equal(byUniqueAlias.status, "matched");

    const bySharedAlias = resolveProjectSelection(entries, { query: "orders" });
    assert.equal(bySharedAlias.status, "ambiguous");
    if (bySharedAlias.status === "ambiguous") {
      assert.equal(bySharedAlias.candidates.length, 2);
    }

    const byPartial = resolveProjectSelection(entries, { query: "order" });
    assert.equal(byPartial.status, "ambiguous");

    const missing = resolveProjectSelection(entries, { query: "unknown-repo" });
    assert.equal(missing.status, "not_found");
  });

  it("validates and appends JSONL entries to evolution ledger", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "urwork-ledger-"));
    try {
      const file = resolve(dir, "evolution.jsonl");
      appendEvolutionLedger(file, {
        schemaVersion: "0.1",
        timestamp: "2026-12-16T12:00:00.000Z",
        projectId: "urwork",
        issueId: "7",
        eventType: "surgical_escalation",
        domain: "software",
        summary: "Test ledger write",
        proposedTrack: "global_role_hub",
      });
      const content = readFileSync(file, "utf8").trim();
      assert.equal(JSON.parse(content).issueId, "7");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("@urwork/runtime GiteaForgeAdapter against local HTTP mock", () => {
  it("ensures labels/milestones, creates issues/PRs, and routes multi-principal reviews", async () => {
    const calls: { method: string; url: string; auth: string; body: unknown }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as unknown) : undefined;
        calls.push({
          method: req.method ?? "GET",
          url: req.url ?? "",
          auth: String(req.headers.authorization ?? ""),
          body,
        });

        res.setHeader("Content-Type", "application/json");
        if (req.url?.includes("/labels") && req.method === "GET") {
          res.end(JSON.stringify([{ id: 10, name: "track:1" }]));
          return;
        }
        if (req.url?.includes("/labels") && req.method === "POST") {
          res.end(JSON.stringify({ id: 11, name: (body as { name: string }).name }));
          return;
        }
        if (req.url?.includes("/milestones") && req.method === "GET") {
          res.end(JSON.stringify([]));
          return;
        }
        if (req.url?.includes("/milestones") && req.method === "POST") {
          res.end(JSON.stringify({ id: 20, title: (body as { title: string }).title }));
          return;
        }
        if (req.url?.endsWith("/issues") && req.method === "POST") {
          res.end(
            JSON.stringify({
              id: 100,
              number: 1,
              html_url: "http://127.0.0.1/owner/repo/issues/1",
            }),
          );
          return;
        }
        if (req.url?.endsWith("/pulls") && req.method === "POST") {
          res.end(
            JSON.stringify({
              id: 200,
              number: 2,
              html_url: "http://127.0.0.1/owner/repo/pulls/2",
            }),
          );
          return;
        }
        if (req.url?.includes("/reviews") && req.method === "POST") {
          res.end(JSON.stringify({ id: 300 }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    try {
      const adapter = new GiteaForgeAdapter({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        owner: "shown1985",
        repo: "urwork",
        token: "admin-tok",
        principalTokens: {
          "urwork-lead": "lead-tok",
          "urwork-reviewer": "reviewer-tok",
        },
      });

      await adapter.ensureLabels(STANDARD_URWORK_LABELS);
      const milestones = await adapter.ensureMilestones(
        defaultUrworkMilestones("Release v0.2 (Active)"),
      );
      assert.equal(milestones.length, 3);

      const issue = await adapter.createIssue({
        title: "Track 1 fix",
        body: "details",
        labels: ["track:1"],
      });
      assert.equal(issue.number, 1);

      await adapter.postComment(issue.number, "Routed to Track 1", {
        id: "lead",
        gitName: "urwork-lead",
        gitEmail: "lead@urwork.local",
        forgeUsername: "urwork-lead",
      });

      const pr = await adapter.createPullRequest({
        sourceBranch: "fix/issue-1",
        targetBranch: "main",
        title: "fix: issue 1",
        body: "body",
      });
      assert.equal(pr.number, 2);

      const rev = await adapter.submitReview({
        prNumber: pr.number,
        verdict: "REJECT",
        body: "Missing test",
        comments: [{ path: "src/a.ts", line: 12, body: "Null deref here" }],
        principal: {
          id: "reviewer",
          gitName: "urwork-reviewer",
          gitEmail: "reviewer@urwork.local",
          forgeUsername: "urwork-reviewer",
        },
      });
      assert.equal(rev.id, "300");

      const commentCall = calls.find((c) => c.url.includes("/comments"));
      assert.equal(commentCall?.auth, "token lead-tok");

      const reviewCall = calls.find((c) => c.url.includes("/reviews"));
      assert.equal(reviewCall?.auth, "token reviewer-tok");
      assert.equal(
        (reviewCall?.body as { event: string }).event,
        "REQUEST_CHANGES",
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("@urwork/runtime GitWorktree & DirectCliDriver real subprocess lease", () => {
  it("prepares worktree with readonly symlink, runs lease with Principal Git env, detects diff, enforces timeout & abort", async () => {
    const repoDir = mkdtempSync(resolve(tmpdir(), "urwork-git-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["config", "user.name", "Owner"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "owner@urwork.local"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      mkdirSync(resolve(repoDir, "data/raw"), { recursive: true });
      writeFileSync(resolve(repoDir, "data/raw/sample.csv"), "id\n1\n", "utf8");
      writeFileSync(resolve(repoDir, ".gitignore"), "data/raw/\n.urwork/\n", "utf8");
      writeFileSync(resolve(repoDir, "README.md"), "# test\n", "utf8");
      execFileSync("git", ["add", ".gitignore", "README.md"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });

      const driver = new DirectCliDriver({
        customCommand: ({ workspace }) => ({
          cmd: process.execPath,
          args: [
            "-e",
            [
              'const fs = require("node:fs");',
              'fs.writeFileSync("work.txt", process.env.GIT_AUTHOR_NAME + "\\n");',
              'fs.mkdirSync(".urwork", { recursive: true });',
              'fs.writeFileSync(".urwork/receipt.json", JSON.stringify({ status: "ready_for_review" }));',
            ].join(" "),
          ],
        }),
      });

      const ws = await driver.prepareWorkspace({
        repoRoot: repoDir,
        baseRef: "main",
        branch: "fix/task-1",
        readonlyLinks: ["data/raw"],
      });
      assert.ok(existsSync(resolve(ws.worktreePath, "data/raw/sample.csv")));
      assert.equal(isAncestor(repoDir, "main", "fix/task-1"), true);

      const bundle: CompiledBotBundle = {
        leaseId: "lease-100",
        roleId: "software-builder",
        hierarchyLevel: "builder",
        modelTier: "tier-3",
        principal: {
          id: "urwork-builder",
          gitName: "urwork-builder",
          gitEmail: "builder@urwork.local",
        },
        systemPrompt: "sys",
        taskPrompt: "task",
        writeAllowlist: ["work.txt"],
        readonlyPaths: ["data/raw/**"],
      };

      const res = await driver.runLease(ws, bundle, {
        maxAttemptsPerGate: 2,
        maxWallClockSec: 10,
      });
      assert.equal(res.exitCode, 0);
      assert.equal(res.timedOut, false);
      assert.equal(res.aborted, false);
      assert.ok(res.receiptPath);
      assert.equal(
        readFileSync(resolve(ws.worktreePath, "work.txt"), "utf8").trim(),
        "urwork-builder",
      );

      const changed = getChangedFiles(ws.worktreePath, "main");
      assert.ok(changed.includes("work.txt"));
      assert.equal(readLeaseState(repoDir).leases["lease-100"]?.status, "completed");

      const timeoutDriver = new DirectCliDriver({
        customCommand: () => ({
          cmd: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000);"],
        }),
      });
      const timeoutRes = await timeoutDriver.runLease(
        ws,
        { ...bundle, leaseId: "lease-timeout" },
        { maxAttemptsPerGate: 2, maxWallClockSec: 0.1 },
      );
      assert.equal(timeoutRes.timedOut, true);
      assert.equal(readLeaseState(repoDir).leases["lease-timeout"]?.status, "timed_out");

      const abortDriver = new DirectCliDriver({
        customCommand: () => ({
          cmd: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000);"],
        }),
      });
      const runPromise = abortDriver.runLease(
        ws,
        { ...bundle, leaseId: "lease-abort" },
        { maxAttemptsPerGate: 2, maxWallClockSec: 10 },
      );
      setTimeout(() => {
        void abortDriver.abortLease("lease-abort");
      }, 60);
      const abortRes = await runPromise;
      assert.equal(abortRes.aborted, true);

      await driver.cleanupWorkspace(ws);
      assert.equal(existsSync(ws.worktreePath), false);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("links git-ignored workspace packages in child worktree to child packages/* while keeping git status clean", () => {
    const tmpRoot = mkdtempSync(resolve(tmpdir(), "urwork-wt-nm-"));
    const repoDir = resolve(tmpRoot, "repo");
    const wtDir = resolve(tmpRoot, "wt-child");
    try {
      mkdirSync(resolve(repoDir, "packages/core"), { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["config", "user.name", "Owner"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "owner@urwork.local"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      writeFileSync(resolve(repoDir, ".gitignore"), "node_modules/\n", "utf8");
      writeFileSync(resolve(repoDir, "packages/core/index.js"), "export const v = 1;\n", "utf8");
      execFileSync("git", ["add", ".gitignore", "packages/core/index.js"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["commit", "-m", "init workspace"], { cwd: repoDir, stdio: "pipe" });

      // Simulate npm workspaces local symlink inside main repo's node_modules/@urwork/core
      mkdirSync(resolve(repoDir, "node_modules/@urwork"), { recursive: true });
      symlinkSync(
        "../../packages/core",
        resolve(repoDir, "node_modules/@urwork/core"),
      );

      const handle = createGitWorktree({
        repoRoot: repoDir,
        baseRef: "main",
        branch: "feat/child-nm",
        worktreePath: wtDir,
      });

      const childLinkedPkg = resolve(wtDir, "node_modules/@urwork/core");
      assert.equal(lstatSync(childLinkedPkg).isSymbolicLink(), true);
      // Must resolve to child worktree's own packages/core, NOT main repo's packages/core!
      assert.equal(
        realpathSync(childLinkedPkg),
        realpathSync(resolve(wtDir, "packages/core")),
      );
      assert.equal(inspectWorktreeCleanliness(wtDir).clean, true);

      removeGitWorktree(handle);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
