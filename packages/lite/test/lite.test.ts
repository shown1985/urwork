import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkCrossFamily,
  createDefaultLiteConfig,
  DEFAULT_LITE_CONFIG_FILENAME,
  normalizeModelFamily,
  normalizeRepoPattern,
  patternsCanOverlap,
  runLiteCli,
  validateAndPlanBacklog,
  validateLiteConfig,
} from "../src/index.ts";
import type { LiteCliIo } from "../src/index.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

function createCaptureIo(cwd: string): {
  readonly io: LiteCliIo;
  readonly out: string[];
  readonly err: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      cwd,
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    },
    out,
    err,
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("@urwork/lite cross-family normalization", () => {
  it("normalizes canonical vendor families and multi-hop gateway identifiers", () => {
    assert.equal(normalizeModelFamily("claude-sonnet-4-6"), "anthropic");
    assert.equal(normalizeModelFamily("anthropic/claude-opus-4-6"), "anthropic");
    assert.equal(normalizeModelFamily("gpt-5.4"), "openai");
    assert.equal(normalizeModelFamily("magpie/asm-litellm/gpt-5.4@openai"), "openai");
    assert.equal(normalizeModelFamily("o3-mini"), "openai");
    assert.equal(normalizeModelFamily("gemini-3.1-pro"), "google");
    assert.equal(normalizeModelFamily("opencode-go/kimi-k2.5"), "moonshot");
    assert.equal(normalizeModelFamily("openrouter/deepseek/deepseek-r1"), "deepseek");
    assert.equal(normalizeModelFamily("litellm/qwen3-coder"), "qwen");
    assert.equal(normalizeModelFamily("zcode/glm-5"), "zhipu");
    assert.equal(normalizeModelFamily("xai/grok-4"), "xai");
    assert.equal(normalizeModelFamily("minimax-m2"), "minimax");
    assert.equal(normalizeModelFamily("mimo-v2"), "xiaomi");
    assert.equal(normalizeModelFamily("opencode/step-3"), "stepfun");
    assert.equal(normalizeModelFamily("hunyuan-turbo"), "tencent");
    assert.equal(normalizeModelFamily("nvidia/nemotron-ultra"), "nvidia");
    assert.equal(normalizeModelFamily("longcat-pro"), "meituan");
    assert.equal(normalizeModelFamily("devstral-small"), "mistral");
    assert.equal(normalizeModelFamily("meta-llama-4"), "meta");
    assert.equal(normalizeModelFamily("opencode/litellm/custommodel-v2@prod"), "custommodel");
    assert.equal(normalizeModelFamily("   "), "unknown");
  });

  it("enforces cross-family separation and rejects unknown or matching families", () => {
    const pass = checkCrossFamily({
      authorRole: "developer",
      authorModel: "codex/gpt-5.4",
      reviewerRole: "reviewer",
      reviewerModel: "anthropic/claude-sonnet-4-6",
    });
    assert.equal(pass.passed, true);
    assert.equal(pass.authorFamily, "openai");
    assert.equal(pass.reviewerFamily, "anthropic");

    const sameFamily = checkCrossFamily({
      authorRole: "developer",
      authorModel: "gpt-5.4",
      reviewerRole: "reviewer",
      reviewerModel: "openrouter/openai/o3",
    });
    assert.equal(sameFamily.passed, false);
    assert.match(sameFamily.reason, /share model family 'openai'/);

    const unknown = checkCrossFamily({
      authorRole: "developer",
      authorModel: "",
      reviewerRole: "reviewer",
      reviewerModel: "claude-sonnet-4-6",
    });
    assert.equal(unknown.passed, false);
    assert.match(unknown.reason, /Cannot verify cross-family/);
  });
});

describe("@urwork/lite config validation", () => {
  it("creates and validates a valid default configuration", () => {
    const cfg = createDefaultLiteConfig();
    const result = validateLiteConfig(cfg);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.crossFamily?.passed, true);
  });

  it("rejects same-family developer/reviewer by default and warns when relaxed", () => {
    const base = createDefaultLiteConfig();
    const sameFamilyStrict = {
      ...base,
      roles: {
        ...base.roles,
        developer: { agent: "claude", model: "claude-opus-4-6" },
        reviewer: { agent: "claude", model: "claude-sonnet-4-6" },
      },
    };
    const strictRes = validateLiteConfig(sameFamilyStrict);
    assert.equal(strictRes.valid, false);
    assert.ok(strictRes.errors.some((e) => e.includes("Cross-family violation")));

    const relaxedRes = validateLiteConfig({
      ...sameFamilyStrict,
      concurrency: {
        ...base.concurrency,
        enforceCrossFamilyReview: false,
      },
    });
    assert.equal(relaxedRes.valid, true);
    assert.equal(relaxedRes.errors.length, 0);
    assert.ok(relaxedRes.warnings.some((w) => w.includes("enforceCrossFamilyReview=false")));
  });

  it("emits non-blocking warnings for opencode2/zcode model and opencode effort caveats", () => {
    const base = createDefaultLiteConfig();
    const res = validateLiteConfig({
      ...base,
      roles: {
        po: { agent: "opencode2", model: "claude-sonnet-4-6" },
        developer: { agent: "opencode", model: "gpt-5.4", effort: "high" },
        reviewer: { agent: "zcode", model: "claude-sonnet-4-6" },
        integrator: base.roles.integrator,
      },
    });
    assert.equal(res.valid, true);
    assert.ok(
      res.warnings.some(
        (w) => w.includes("'opencode2'") && w.includes("--model") && w.includes("--effort"),
      ),
    );
    assert.ok(
      res.warnings.some(
        (w) => w.includes("'zcode'") && w.includes("--model") && w.includes("--effort"),
      ),
    );
    assert.ok(
      res.warnings.some(
        (w) => w.includes("'opencode'") && w.includes("--effort"),
      ),
    );
  });

  it("rejects malformed root inputs, invalid bounds, and unsafe artifactDir paths cleanly", () => {
    for (const bad of [null, undefined, 42, "str", []]) {
      const res = validateLiteConfig(bad);
      assert.equal(res.valid, false);
      assert.ok(res.errors.length > 0);
    }

    const base = createDefaultLiteConfig();
    const badFields = validateLiteConfig({
      schemaVersion: "9.9",
      roles: {
        po: null,
        developer: { agent: "", model: "gpt-5.4", effort: "" },
        reviewer: { agent: "claude", model: "claude-sonnet-4-6" },
        integrator: base.roles.integrator,
      },
      design: { mcp: "  ", artifactDir: "../escape" },
      concurrency: {
        maxParallelWorkers: 0,
        maxReviewRounds: 9,
        enforceCrossFamilyReview: "yes",
      },
      verifyCommands: ["npm test", ""],
    });
    assert.equal(badFields.valid, false);
    assert.ok(badFields.errors.some((e) => e.includes("schemaVersion")));
    assert.ok(badFields.errors.some((e) => e.includes("roles.po")));
    assert.ok(badFields.errors.some((e) => e.includes("roles.developer.agent")));
    assert.ok(badFields.errors.some((e) => e.includes("roles.developer.effort")));
    assert.ok(badFields.errors.some((e) => e.includes("design.mcp")));
    assert.ok(badFields.errors.some((e) => e.includes("design.artifactDir")));
    assert.ok(badFields.errors.some((e) => e.includes("maxParallelWorkers")));
    assert.ok(badFields.errors.some((e) => e.includes("maxReviewRounds")));
    assert.ok(badFields.errors.some((e) => e.includes("enforceCrossFamilyReview")));
    assert.ok(badFields.errors.some((e) => e.includes("verifyCommands[1]")));

    for (const unsafeDir of [
      "/tmp/out",
      "C:\\out",
      ".git/hooks",
      "./.git/x",
      ".//.git",
      "a/./b",
      "a\0b",
    ]) {
      const res = validateLiteConfig({
        ...base,
        design: { artifactDir: unsafeDir },
      });
      assert.equal(res.valid, false, `Expected '${unsafeDir}' to be rejected`);
    }
  });
});

describe("@urwork/lite backlog DAG, pattern matching, and overlap guard", () => {
  it("normalizes safe relative patterns and rejects traversal, absolute, NUL, and .git paths", () => {
    assert.deepEqual(normalizeRepoPattern("./src//api/"), { normalized: "src/api/**" });
    assert.deepEqual(normalizeRepoPattern("src\\a\\b.ts"), { normalized: "src/a/b.ts" });
    assert.deepEqual(normalizeRepoPattern("src/**/**/index.ts"), { normalized: "src/**/index.ts" });

    for (const bad of ["", "   ", ".", "./", "/etc/passwd", "C:\\foo", "../secret.ts", "a/../b.ts", ".git/config", "src/a\0.ts"]) {
      const res = normalizeRepoPattern(bad);
      assert.ok(res.error !== undefined, `Expected pattern '${bad}' to be rejected`);
    }
  });

  it("evaluates exact segment-level glob overlap without false positives or false negatives", () => {
    assert.equal(patternsCanOverlap("src/a.ts", "src/a.ts"), true);
    assert.equal(patternsCanOverlap("src/a.ts", "src/b.ts"), false);
    assert.equal(patternsCanOverlap("src/*.ts", "src/*.md"), false);
    assert.equal(patternsCanOverlap("src/foo-*.ts", "src/*-bar.ts"), true);
    assert.equal(patternsCanOverlap("src/*.test.ts", "src/a.ts"), false);
    assert.equal(patternsCanOverlap("src/*.ts", "src/index.ts"), true);
    assert.equal(patternsCanOverlap("src/*.ts", "src/sub/a.ts"), false);
    assert.equal(patternsCanOverlap("src/**", "src/a/b.ts"), true);
    assert.equal(patternsCanOverlap("src/a/", "src/a/b.ts"), true);
    assert.equal(patternsCanOverlap("src/a", "src/a/b.ts"), false);
    assert.equal(patternsCanOverlap("**/*.ts", "packages/a/b.md"), false);
    assert.equal(patternsCanOverlap("**/*.ts", "packages/a/b.ts"), true);
    assert.equal(patternsCanOverlap("src/{a,b}.ts", "docs/readme.md"), false);
    assert.equal(patternsCanOverlap("src/{a,b}.ts", "src/c.ts"), true);
  });

  it("handles cross-segment and unbalanced brace expressions fail-closed with prefix preservation", () => {
    // Cross-segment brace overlaps (symmetric)
    assert.equal(patternsCanOverlap("src/{a/b,c}.ts", "src/c.ts"), true);
    assert.equal(patternsCanOverlap("src/c.ts", "src/{a/b,c}.ts"), true);
    assert.equal(patternsCanOverlap("src/{x,y/z}/k.ts", "src/x/k.ts"), true);
    assert.equal(patternsCanOverlap("src/x/k.ts", "src/{x,y/z}/k.ts"), true);

    // Disjoint static prefix before cross-segment brace remains disjoint
    assert.equal(patternsCanOverlap("src/{a/b,c}.ts", "docs/readme.md"), false);
    assert.equal(patternsCanOverlap("docs/readme.md", "src/{a/b,c}.ts"), false);

    // Root-level cross-segment brace collapses to **
    assert.equal(patternsCanOverlap("{a/b,c}.ts", "docs/readme.md"), true);
    assert.equal(patternsCanOverlap("docs/readme.md", "{a/b,c}.ts"), true);

    // Unbalanced braces fail-closed
    assert.equal(patternsCanOverlap("src/{a,b.ts", "src/x/y.ts"), true);
    assert.equal(patternsCanOverlap("src/a,b}.ts", "src/x/y.ts"), true);
    assert.equal(patternsCanOverlap("src/a}b{c.ts", "src/x/y.ts"), true);
    assert.equal(patternsCanOverlap("src/{a,b.ts", "docs/readme.md"), false);
    assert.equal(patternsCanOverlap("{a,b", "docs/readme.md"), true);

    // Same-wave backlog validation rejects cross-segment brace overlap
    const braceOverlapPlan = {
      schemaVersion: "0.1",
      feature: "brace-overlap-test",
      tasks: [
        {
          id: "t1",
          title: "Task 1",
          files: ["src/{a/b,c}.ts"],
          acceptance: ["ok"],
          verifyCmd: "npm test",
        },
        {
          id: "t2",
          title: "Task 2",
          files: ["src/c.ts"],
          acceptance: ["ok"],
          verifyCmd: "npm test",
        },
      ],
    };
    const res = validateAndPlanBacklog(braceOverlapPlan);
    assert.equal(res.valid, false);
    assert.ok(
      res.errors.some(
        (e) => e.includes("Wave 1 file overlap") && e.includes("'t1'") && e.includes("'t2'"),
      ),
    );
    assert.deepEqual(res.executionBatches, []);
  });

  it("computes deterministic waves, chunks executionBatches, and allows inter-wave shared files", () => {
    const plan = {
      schemaVersion: "0.1",
      feature: "multi-wave-demo",
      tasks: [
        {
          id: "t3",
          title: "Task 3",
          files: ["src/c.ts"],
          acceptance: ["ok"],
          verifyCmd: "npm test",
        },
        {
          id: "t1",
          title: "Task 1",
          files: ["src/a.ts"],
          acceptance: ["ok"],
          verifyCmd: "npm test",
        },
        {
          id: "t2",
          title: "Task 2",
          files: ["src/b.ts"],
          acceptance: ["ok"],
          verifyCmd: "npm test",
        },
        {
          id: "t4",
          title: "Wave 2 touching wave 1 file",
          files: ["src/a.ts", "src/index.ts"],
          dependsOn: ["t1", "t2", "t3"],
          acceptance: ["wires everything"],
          verifyCmd: "npm test",
        },
      ],
    };

    const res = validateAndPlanBacklog(plan, { maxParallelWorkers: 2 });
    assert.equal(res.valid, true);
    assert.equal(res.feature, "multi-wave-demo");
    assert.equal(res.waves.length, 2);
    assert.deepEqual(res.waves[0]?.taskIds, ["t1", "t2", "t3"]);
    assert.deepEqual(res.waves[1]?.taskIds, ["t4"]);
    assert.deepEqual(res.executionBatches, [
      { wave: 1, batch: 1, taskIds: ["t1", "t2"] },
      { wave: 1, batch: 2, taskIds: ["t3"] },
      { wave: 2, batch: 1, taskIds: ["t4"] },
    ]);
  });

  it("blocks intra-wave overlaps, cycles, self-dependencies, and unknown dependencies", () => {
    const overlapPlan = {
      schemaVersion: "0.1",
      feature: "overlap-test",
      tasks: [
        {
          id: "a",
          title: "A",
          files: ["src/api/"],
          acceptance: ["ok"],
          verifyCmd: "npm test",
        },
        {
          id: "b",
          title: "B",
          files: ["src/api/users.ts"],
          acceptance: ["ok"],
          verifyCmd: "npm test",
        },
      ],
    };
    const overlapRes = validateAndPlanBacklog(overlapPlan);
    assert.equal(overlapRes.valid, false);
    assert.ok(overlapRes.errors.some((e) => e.includes("Wave 1 file overlap") && e.includes("'a'") && e.includes("'b'")));
    assert.deepEqual(overlapRes.executionBatches, []);

    const cyclePlan = {
      schemaVersion: "0.1",
      feature: "cycle-test",
      tasks: [
        {
          id: "a",
          title: "A",
          files: ["src/a.ts"],
          dependsOn: ["b"],
          acceptance: ["ok"],
          verifyCmd: "npm test",
        },
        {
          id: "b",
          title: "B",
          files: ["src/b.ts"],
          dependsOn: ["a"],
          acceptance: ["ok"],
          verifyCmd: "npm test",
        },
      ],
    };
    const cycleRes = validateAndPlanBacklog(cyclePlan);
    assert.equal(cycleRes.valid, false);
    assert.ok(cycleRes.errors.some((e) => e.includes("Dependency cycle detected")));
    assert.deepEqual(cycleRes.waves, []);

    const badDepPlan = {
      schemaVersion: "0.1",
      feature: "bad-deps",
      tasks: [
        {
          id: "a",
          title: "A",
          files: ["src/a.ts"],
          dependsOn: ["a", "missing"],
          acceptance: ["ok"],
          verifyCmd: "npm test",
        },
      ],
    };
    const badDepRes = validateAndPlanBacklog(badDepPlan);
    assert.equal(badDepRes.valid, false);
    assert.ok(badDepRes.errors.some((e) => e.includes("cannot depend on itself")));
    assert.ok(badDepRes.errors.some((e) => e.includes("unknown task 'missing'")));
  });

  it("validates lite/templates/backlog.json cleanly out of the box", () => {
    const templatePath = resolve(repoRoot, "lite/templates/backlog.json");
    const raw = JSON.parse(readFileSync(templatePath, "utf8")) as unknown;
    const res = validateAndPlanBacklog(raw);
    assert.equal(res.valid, true, `Template errors: ${res.errors.join("; ")}`);
    assert.equal(res.waves.length, 2);
    assert.equal(res.waves[0]?.taskIds.length, 2);
    assert.equal(res.waves[1]?.taskIds.length, 1);
  });
});

describe("@urwork/lite CLI end-to-end", () => {
  it("prints help and rejects empty arguments or unknown commands", () => {
    const tmp = makeTempDir("urwork-lite-help-");
    try {
      const cap1 = createCaptureIo(tmp);
      assert.equal(runLiteCli(["--help"], cap1.io), 0);
      assert.match(cap1.out.join("\n"), /urwork-lite/);

      const cap2 = createCaptureIo(tmp);
      assert.equal(runLiteCli(["init", ""], cap2.io), 1);
      assert.equal(JSON.parse(cap2.out.join("\n")).ok, false);

      const cap3 = createCaptureIo(tmp);
      assert.equal(runLiteCli(["bogus"], cap3.io), 1);
      assert.equal(JSON.parse(cap3.out.join("\n")).ok, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports init dry-run, creation, overwrite protection, --force, and validate", () => {
    const tmp = makeTempDir("urwork-lite-init-");
    try {
      const dryCap = createCaptureIo(tmp);
      assert.equal(runLiteCli(["init", "--repo", tmp, "--dry-run", "--design-mcp", "opendesign"], dryCap.io), 0);
      const dryJson = JSON.parse(dryCap.out.join("\n")) as { ok: boolean; dryRun: boolean };
      assert.equal(dryJson.ok, true);
      assert.equal(dryJson.dryRun, true);
      assert.equal(existsSync(join(tmp, DEFAULT_LITE_CONFIG_FILENAME)), false);

      const createCap = createCaptureIo(tmp);
      assert.equal(runLiteCli(["init", "--repo", tmp], createCap.io), 0);
      assert.equal(existsSync(join(tmp, DEFAULT_LITE_CONFIG_FILENAME)), true);

      const dupCap = createCaptureIo(tmp);
      assert.equal(runLiteCli(["init", "--repo", tmp], dupCap.io), 1);
      assert.match(dupCap.out.join("\n"), /already exists/);

      const forceCap = createCaptureIo(tmp);
      assert.equal(runLiteCli(["init", "--repo", tmp, "--force", "--design-mcp", "figma-mcp"], forceCap.io), 0);
      const forceJson = JSON.parse(forceCap.out.join("\n")) as { action: string; config: { design: { mcp: string } } };
      assert.equal(forceJson.action, "overwritten");
      assert.equal(forceJson.config.design.mcp, "figma-mcp");

      const valCap = createCaptureIo(tmp);
      assert.equal(runLiteCli(["validate", "--repo", tmp], valCap.io), 0);
      assert.equal(JSON.parse(valCap.out.join("\n")).ok, true);

      const conflictCap = createCaptureIo(tmp);
      assert.equal(
        runLiteCli(["validate", "--repo", tmp, "--config", join(tmp, DEFAULT_LITE_CONFIG_FILENAME)], conflictCap.io),
        1,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports plan-check with config maxParallelWorkers and --max-parallel override", () => {
    const tmp = makeTempDir("urwork-lite-plan-");
    try {
      const cfg = createDefaultLiteConfig();
      const customCfg = {
        ...cfg,
        concurrency: {
          ...cfg.concurrency,
          maxParallelWorkers: 1,
        },
      };
      const cfgPath = join(tmp, DEFAULT_LITE_CONFIG_FILENAME);
      writeFileSync(cfgPath, JSON.stringify(customCfg, null, 2), "utf8");

      const templatePath = resolve(repoRoot, "lite/templates/backlog.json");
      const cap1 = createCaptureIo(tmp);
      assert.equal(runLiteCli(["plan-check", templatePath, "--config", cfgPath], cap1.io), 0);
      const parsed1 = JSON.parse(cap1.out.join("\n")) as {
        ok: boolean;
        maxParallelWorkers: number;
        executionBatches: readonly unknown[];
      };
      assert.equal(parsed1.ok, true);
      assert.equal(parsed1.maxParallelWorkers, 1);
      assert.equal(parsed1.executionBatches.length, 3);

      const cap2 = createCaptureIo(tmp);
      assert.equal(
        runLiteCli(["plan-check", templatePath, "--config", cfgPath, "--max-parallel", "2"], cap2.io),
        0,
      );
      const parsed2 = JSON.parse(cap2.out.join("\n")) as {
        ok: boolean;
        maxParallelWorkers: number;
        executionBatches: readonly unknown[];
      };
      assert.equal(parsed2.ok, true);
      assert.equal(parsed2.maxParallelWorkers, 2);
      assert.equal(parsed2.executionBatches.length, 2);

      const badFlagCap = createCaptureIo(tmp);
      assert.equal(runLiteCli(["plan-check", templatePath, "--max-parallel", "9"], badFlagCap.io), 1);

      const braceOverlapPath = join(tmp, "brace-overlap.json");
      writeFileSync(
        braceOverlapPath,
        JSON.stringify({
          schemaVersion: "0.1",
          feature: "brace-overlap-cli",
          tasks: [
            {
              id: "t1",
              title: "Task 1",
              files: ["src/{a/b,c}.ts"],
              acceptance: ["ok"],
              verifyCmd: "npm test",
            },
            {
              id: "t2",
              title: "Task 2",
              files: ["src/c.ts"],
              acceptance: ["ok"],
              verifyCmd: "npm test",
            },
          ],
        }),
        "utf8",
      );
      const braceCap = createCaptureIo(tmp);
      assert.equal(runLiteCli(["plan-check", braceOverlapPath], braceCap.io), 1);
      const braceJson = JSON.parse(braceCap.out.join("\n")) as {
        ok: boolean;
        valid: boolean;
        errors: readonly string[];
      };
      assert.equal(braceJson.ok, false);
      assert.equal(braceJson.valid, false);
      assert.ok(braceJson.errors.some((e) => e.includes("Wave 1 file overlap")));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed on symlinked config, symlinked repo directory, and symlinked backlog files", () => {
    const tmp = makeTempDir("urwork-lite-sym-");
    try {
      const realRepo = join(tmp, "real-repo");
      mkdirSync(realRepo);
      const linkRepo = join(tmp, "link-repo");
      symlinkSync(realRepo, linkRepo);

      const initLinkCap = createCaptureIo(tmp);
      assert.equal(runLiteCli(["init", "--repo", linkRepo], initLinkCap.io), 1);
      assert.match(initLinkCap.out.join("\n"), /symlink/i);

      const valLinkCap = createCaptureIo(tmp);
      assert.equal(runLiteCli(["validate", "--repo", linkRepo], valLinkCap.io), 1);
      assert.match(valLinkCap.out.join("\n"), /symlink/i);

      const realBacklog = resolve(repoRoot, "lite/templates/backlog.json");
      const planRepoLinkCap = createCaptureIo(tmp);
      assert.equal(runLiteCli(["plan-check", realBacklog, "--repo", linkRepo], planRepoLinkCap.io), 1);
      assert.match(planRepoLinkCap.out.join("\n"), /symlink/i);

      const realCfg = join(tmp, "external.json");
      writeFileSync(realCfg, JSON.stringify(createDefaultLiteConfig()), "utf8");
      symlinkSync(realCfg, join(realRepo, DEFAULT_LITE_CONFIG_FILENAME));

      const valSymCap = createCaptureIo(tmp);
      assert.equal(runLiteCli(["validate", "--repo", realRepo], valSymCap.io), 1);
      assert.match(valSymCap.out.join("\n"), /symlinked file/);

      const linkBacklog = join(tmp, "backlog-link.json");
      symlinkSync(realBacklog, linkBacklog);

      const planSymCap = createCaptureIo(tmp);
      assert.equal(runLiteCli(["plan-check", linkBacklog], planSymCap.io), 1);
      assert.match(planSymCap.out.join("\n"), /symlinked file/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("@urwork/lite standalone architecture boundary", () => {
  function extractImportSpecifiers(source: string): string[] {
    const specs: string[] = [];
    const regex = /(?:import|export)\s+(?:type\s+)?(?:[^"']*?from\s+)?["']([^"']+)["']/g;
    for (const m of source.matchAll(regex)) {
      if (m[1]) specs.push(m[1]);
    }
    return specs;
  }

  it("has zero imports of @urwork/*, external npm packages, or escaping relative paths in packages/lite/src", () => {
    const srcDir = resolve(repoRoot, "packages/lite/src");
    const files = readdirSync(srcDir).filter((name) => name.endsWith(".ts"));
    assert.ok(files.length >= 4);

    const pureFiles = new Set(["cross-family.ts", "config.ts", "backlog.ts"]);

    for (const file of files) {
      const fullPath = resolve(srcDir, file);
      const specs = extractImportSpecifiers(readFileSync(fullPath, "utf8"));
      for (const spec of specs) {
        assert.ok(
          !spec.startsWith("@urwork/"),
          `Forbidden monorepo package import '${spec}' in ${file}`,
        );
        if (spec.startsWith(".")) {
          assert.ok(
            !spec.startsWith(".."),
            `Forbidden relative import escaping packages/lite/src: '${spec}' in ${file}`,
          );
        } else {
          assert.ok(
            spec.startsWith("node:"),
            `Forbidden external npm dependency '${spec}' in ${file}`,
          );
          assert.ok(
            !pureFiles.has(file),
            `Forbidden node:* import '${spec}' in pure domain module ${file}`,
          );
        }
      }
    }
  });
});
