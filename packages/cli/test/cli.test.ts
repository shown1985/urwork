import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { resolveOrcaBinary } from "@urwork/runtime";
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
      assert.equal(parsed14.fileCount, 12);
      assert.equal(existsSync(resolve(outDir14, "projection.manifest.json")), true);
      assert.equal(existsSync(resolve(outDir14, "orca-setup-commands.txt")), true);
      for (const role of ["advisor", "lead", "pmo"]) {
        for (const file of ["SOUL.md", "AGENTS.md", "CLAUDE.md", "MEMORY.md"]) {
          assert.equal(
            existsSync(resolve(outDir14, "bots", role, file)),
            true,
            `Expected ${role}/${file}`,
          );
        }
        assert.equal(
          readFileSync(resolve(outDir14, "bots", role, "CLAUDE.md"), "utf8"),
          "@AGENTS.md\n",
        );
      }
      const setupTxt = readFileSync(resolve(outDir14, "orca-setup-commands.txt"), "utf8");
      assert.ok(setupTxt.includes("bot tools add"));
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

      const leadMemPath = resolve(outDir14, "bots/lead/MEMORY.md");
      writeFileSync(leadMemPath, `${readFileSync(leadMemPath, "utf8")}\ntampered`, "utf8");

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
});
