import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  checkCrossFamily,
  createDefaultLiteConfig,
  DEFAULT_GITEA_TOKEN_ENV_VAR,
  DEFAULT_LITE_CONFIG_FILENAME,
  DEFAULT_LITE_SKILL_REL_PATH,
  DEFAULT_PR_BASE_BRANCH,
  DEFAULT_PR_MERGE_STRATEGY,
  normalizeModelFamily,
  normalizeRepoPattern,
  parseGitRemoteUrl,
  patternsCanOverlap,
  quotePosixSingle,
  renderInstalledSkill,
  resolveEffectiveRoles,
  resolveIntegratorRole,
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
  it("creates and validates a valid default 3-role configuration with integrator fallback", () => {
    const cfg = createDefaultLiteConfig();
    assert.equal(cfg.roles.integrator, undefined);
    assert.equal("integrator" in cfg.roles, false);

    const result = validateLiteConfig(cfg);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.crossFamily?.passed, true);

    assert.deepEqual(resolveIntegratorRole(cfg), cfg.roles.reviewer);
    const effective = resolveEffectiveRoles(cfg);
    assert.equal(effective.integratorFallbackUsed, true);
    assert.deepEqual(effective.integrator, cfg.roles.reviewer);
    assert.deepEqual(effective.po, cfg.roles.po);
    assert.deepEqual(effective.developer, cfg.roles.developer);
    assert.deepEqual(effective.reviewer, cfg.roles.reviewer);
  });

  it("supports optional explicit 4-role integrator and validates invalid integrator strictly", () => {
    const base = createDefaultLiteConfig();
    const explicitIntegrator = {
      agent: "codex",
      model: "gpt-5.4",
      effort: "medium",
    };
    const fourRoleCfg = {
      ...base,
      roles: {
        ...base.roles,
        integrator: explicitIntegrator,
      },
    };
    const validRes = validateLiteConfig(fourRoleCfg);
    assert.equal(validRes.valid, true);
    assert.deepEqual(validRes.errors, []);
    assert.deepEqual(resolveIntegratorRole(fourRoleCfg), explicitIntegrator);
    const effective = resolveEffectiveRoles(fourRoleCfg);
    assert.equal(effective.integratorFallbackUsed, false);
    assert.deepEqual(effective.integrator, explicitIntegrator);

    const warnRes = validateLiteConfig({
      ...base,
      roles: {
        ...base.roles,
        integrator: { agent: "opencode2", model: "gpt-5.4" },
      },
    });
    assert.equal(warnRes.valid, true);
    assert.ok(
      warnRes.warnings.some(
        (w) => w.includes("Role 'integrator'") && w.includes("'opencode2'"),
      ),
    );

    const zcodeWarnRes = validateLiteConfig({
      ...base,
      roles: {
        ...base.roles,
        integrator: { agent: "zcode", model: "glm-5" },
      },
    });
    assert.equal(zcodeWarnRes.valid, true);
    assert.ok(
      zcodeWarnRes.warnings.some(
        (w) => w.includes("Role 'integrator'") && w.includes("'zcode'"),
      ),
    );

    for (const badIntegrator of [
      null,
      {},
      { agent: "", model: "gpt-5.4" },
      { agent: "codex", model: "   " },
      { agent: "codex", model: "gpt-5.4", effort: "" },
    ]) {
      const badRes = validateLiteConfig({
        ...base,
        roles: {
          ...base.roles,
          integrator: badIntegrator,
        },
      });
      assert.equal(
        badRes.valid,
        false,
        `Expected invalid integrator ${JSON.stringify(badIntegrator)} to fail`,
      );
      assert.ok(badRes.errors.some((e) => e.includes("roles.integrator")));
    }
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

  it("validates forge and pr extensions while remaining backward-compatible with legacy configs", () => {
    const def = createDefaultLiteConfig();
    assert.deepEqual(def.forge, {
      provider: "auto",
      tokenEnvVar: DEFAULT_GITEA_TOKEN_ENV_VAR,
    });
    assert.deepEqual(def.pr, {
      baseBranch: DEFAULT_PR_BASE_BRANCH,
      mergeStrategy: DEFAULT_PR_MERGE_STRATEGY,
      draft: false,
      includeArtifacts: false,
    });

    // Legacy config without forge or pr remains valid.
    const legacyCfg = {
      schemaVersion: "0.1",
      roles: def.roles,
      design: def.design,
      concurrency: def.concurrency,
      verifyCommands: def.verifyCommands,
    };
    assert.equal(validateLiteConfig(legacyCfg).valid, true);

    // Full valid forge & pr config passes.
    const fullValid = validateLiteConfig({
      ...def,
      forge: {
        provider: "gitea",
        baseUrl: "http://127.0.0.1:3000",
        repo: "shown1985/demo-app",
        tokenEnvVar: "MY_GITEA_TOKEN_2",
      },
      pr: {
        baseBranch: "release/v1.0",
        mergeStrategy: "rebase",
        draft: true,
        includeArtifacts: true,
      },
    });
    assert.equal(fullValid.valid, true, fullValid.errors.join("; "));

    // Reject embedded credentials in forge.baseUrl, bad repo slugs, bad env var, bad pr fields.
    const invalidRes = validateLiteConfig({
      ...def,
      forge: {
        provider: "gitlab",
        baseUrl: "https://user:pass@git.example.com",
        repo: "../escape",
        tokenEnvVar: "123-BAD",
      },
      pr: {
        baseBranch: "-bad..branch",
        mergeStrategy: "fast-forward",
        draft: "no",
        includeArtifacts: 1,
      },
    });
    assert.equal(invalidRes.valid, false);
    assert.ok(invalidRes.errors.some((e) => e.includes("forge.provider")));
    assert.ok(invalidRes.errors.some((e) => e.includes("forge.baseUrl") && e.includes("credentials")));
    assert.ok(invalidRes.errors.some((e) => e.includes("forge.repo")));
    assert.ok(invalidRes.errors.some((e) => e.includes("forge.tokenEnvVar")));
    assert.ok(invalidRes.errors.some((e) => e.includes("pr.baseBranch")));
    assert.ok(invalidRes.errors.some((e) => e.includes("pr.mergeStrategy")));
    assert.ok(invalidRes.errors.some((e) => e.includes("pr.draft")));
    assert.ok(invalidRes.errors.some((e) => e.includes("pr.includeArtifacts")));

    // Reject dot segments in forge.repo and unsafe branch refs.
    for (const badRepo of ["./foo", "foo/..", "owner/repo/extra", "noslash"]) {
      assert.equal(
        validateLiteConfig({ ...def, forge: { provider: "gitea", repo: badRepo } }).valid,
        false,
        `Expected repo '${badRepo}' to be rejected`,
      );
    }
    for (const badBranch of ["", "main branch", "a..b", "-flag", "main@{1}", "a\0b"]) {
      assert.equal(
        validateLiteConfig({ ...def, pr: { baseBranch: badBranch } }).valid,
        false,
        `Expected branch '${badBranch}' to be rejected`,
      );
    }
  });

  it("parses GitHub and Gitea remote URLs across HTTP, HTTPS, SSH, custom ports, and strips embedded credentials", () => {
    assert.deepEqual(parseGitRemoteUrl("https://github.com/shown1985/urwork.git"), {
      provider: "github",
      host: "github.com",
      repo: "shown1985/urwork",
    });
    assert.deepEqual(parseGitRemoteUrl("git@github.com:shown1985/urwork.git"), {
      provider: "github",
      host: "github.com",
      repo: "shown1985/urwork",
    });
    assert.deepEqual(parseGitRemoteUrl("ssh://git@github.com/shown1985/urwork"), {
      provider: "github",
      host: "github.com",
      repo: "shown1985/urwork",
    });
    assert.deepEqual(parseGitRemoteUrl("http://user:secret@127.0.0.1:3000/team/app.git"), {
      provider: "gitea",
      host: "127.0.0.1",
      repo: "team/app",
      baseUrl: "http://127.0.0.1:3000",
    });
    assert.deepEqual(parseGitRemoteUrl("https://git.corp.local:8443/org/svc.git"), {
      provider: "gitea",
      host: "git.corp.local",
      repo: "org/svc",
      baseUrl: "https://git.corp.local:8443",
    });
    assert.deepEqual(parseGitRemoteUrl("git@git.corp.local:org/svc.git"), {
      provider: "gitea",
      host: "git.corp.local",
      repo: "org/svc",
      baseUrl: "https://git.corp.local",
    });
    assert.deepEqual(parseGitRemoteUrl("ssh://git@git.corp.local:2222/org/svc.git"), {
      provider: "gitea",
      host: "git.corp.local",
      repo: "org/svc",
      baseUrl: "https://git.corp.local",
    });

    assert.equal(parseGitRemoteUrl(""), undefined);
    assert.equal(parseGitRemoteUrl("file:///tmp/bare.git"), undefined);
    assert.equal(parseGitRemoteUrl("https://github.com/only-one"), undefined);
    assert.equal(parseGitRemoteUrl("https://github.com/../escape.git"), undefined);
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
  it("prints help and rejects empty arguments or unknown commands", async () => {
    const tmp = makeTempDir("urwork-lite-help-");
    try {
      const cap1 = createCaptureIo(tmp);
      assert.equal(await runLiteCli(["--help"], cap1.io), 0);
      assert.match(cap1.out.join("\n"), /urwork-lite/);

      const cap2 = createCaptureIo(tmp);
      assert.equal(await runLiteCli(["init", ""], cap2.io), 1);
      assert.equal(JSON.parse(cap2.out.join("\n")).ok, false);

      const cap3 = createCaptureIo(tmp);
      assert.equal(await runLiteCli(["bogus"], cap3.io), 1);
      assert.equal(JSON.parse(cap3.out.join("\n")).ok, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports init dry-run, creation, overwrite protection, --force, and validate", async () => {
    const tmp = makeTempDir("urwork-lite-init-");
    try {
      const dryCap = createCaptureIo(tmp);
      assert.equal(await runLiteCli(["init", "--repo", tmp, "--dry-run", "--design-mcp", "opendesign"], dryCap.io), 0);
      const dryJson = JSON.parse(dryCap.out.join("\n")) as {
        ok: boolean;
        dryRun: boolean;
        skillInstalled: boolean;
        skillAction: string;
      };
      assert.equal(dryJson.ok, true);
      assert.equal(dryJson.dryRun, true);
      assert.equal(dryJson.skillInstalled, false);
      assert.equal(dryJson.skillAction, "created");
      assert.equal(existsSync(join(tmp, DEFAULT_LITE_CONFIG_FILENAME)), false);
      assert.equal(existsSync(join(tmp, ".agents")), false);

      const createCap = createCaptureIo(tmp);
      assert.equal(await runLiteCli(["init", "--repo", tmp], createCap.io), 0);
      const createJson = JSON.parse(createCap.out.join("\n")) as {
        ok: boolean;
        action: string;
        skillAction: string;
        skillInstalled: boolean;
      };
      assert.equal(createJson.ok, true);
      assert.equal(createJson.action, "created");
      assert.equal(createJson.skillAction, "created");
      assert.equal(createJson.skillInstalled, true);
      assert.equal(existsSync(join(tmp, DEFAULT_LITE_CONFIG_FILENAME)), true);
      assert.equal(existsSync(join(tmp, DEFAULT_LITE_SKILL_REL_PATH)), true);

      const dupCap = createCaptureIo(tmp);
      assert.equal(await runLiteCli(["init", "--repo", tmp], dupCap.io), 1);
      assert.match(dupCap.out.join("\n"), /already exists/);

      const forceCap = createCaptureIo(tmp);
      assert.equal(await runLiteCli(["init", "--repo", tmp, "--force", "--design-mcp", "figma-mcp"], forceCap.io), 0);
      const forceJson = JSON.parse(forceCap.out.join("\n")) as {
        action: string;
        skillAction: string;
        skillInstalled: boolean;
        config: { design: { mcp: string } };
      };
      assert.equal(forceJson.action, "overwritten");
      assert.equal(forceJson.skillAction, "overwritten");
      assert.equal(forceJson.skillInstalled, true);
      assert.equal(forceJson.config.design.mcp, "figma-mcp");

      const valCap = createCaptureIo(tmp);
      assert.equal(await runLiteCli(["validate", "--repo", tmp], valCap.io), 0);
      const valJson = JSON.parse(valCap.out.join("\n")) as {
        ok: boolean;
        integratorFallbackUsed: boolean;
      };
      assert.equal(valJson.ok, true);
      assert.equal(valJson.integratorFallbackUsed, true);

      const conflictCap = createCaptureIo(tmp);
      assert.equal(
        await runLiteCli(["validate", "--repo", tmp, "--config", join(tmp, DEFAULT_LITE_CONFIG_FILENAME)], conflictCap.io),
        1,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("installs project-level SKILL.md with resolved absolute paths in an external repo without touching AGENTS.md/CLAUDE.md", async () => {
    const extDir = makeTempDir("urwork-lite-ext-repo-");
    try {
      const agentsContent = "# Custom Project AGENTS.md\nDo not overwrite me.\n";
      const claudeContent = "# Custom Project CLAUDE.md\nKeep byte-identical.\n";
      writeFileSync(join(extDir, "AGENTS.md"), agentsContent, "utf8");
      writeFileSync(join(extDir, "CLAUDE.md"), claudeContent, "utf8");

      const initCap = createCaptureIo(extDir);
      assert.equal(await runLiteCli(["init", "--repo", extDir], initCap.io), 0);
      const initJson = JSON.parse(initCap.out.join("\n")) as {
        ok: boolean;
        dryRun: boolean;
        action: string;
        configPath: string;
        skillPath: string;
        skillAction: string;
        skillInstalled: boolean;
        cliPath: string;
        templatesDir: string;
      };

      const expectedCliPath = realpathSync(resolve(repoRoot, "packages/lite/src/cli.ts"));
      const expectedTemplatesDir = resolve(dirname(expectedCliPath), "../../../lite/templates");

      assert.equal(initJson.ok, true);
      assert.equal(initJson.dryRun, false);
      assert.equal(initJson.action, "created");
      assert.equal(initJson.configPath, join(extDir, DEFAULT_LITE_CONFIG_FILENAME));
      assert.equal(initJson.skillPath, join(extDir, DEFAULT_LITE_SKILL_REL_PATH));
      assert.equal(initJson.skillAction, "created");
      assert.equal(initJson.skillInstalled, true);
      assert.equal(initJson.cliPath, expectedCliPath);
      assert.equal(initJson.templatesDir, expectedTemplatesDir);

      // AGENTS.md and CLAUDE.md remain byte-identical
      assert.equal(readFileSync(join(extDir, "AGENTS.md"), "utf8"), agentsContent);
      assert.equal(readFileSync(join(extDir, "CLAUDE.md"), "utf8"), claudeContent);

      // Installed SKILL.md has resolved absolute paths and no repo-relative placeholders
      const installedSkill = readFileSync(initJson.skillPath, "utf8");
      assert.ok(installedSkill.includes(`URWORK_LITE_CLI=${quotePosixSingle(expectedCliPath)}`));
      assert.ok(installedSkill.includes(`URWORK_LITE_TEMPLATES=${quotePosixSingle(expectedTemplatesDir)}`));
      assert.equal(
        installedSkill.includes("URWORK_LITE_CLI='packages/lite/src/cli.ts'"),
        false,
      );
      assert.equal(
        installedSkill.includes("URWORK_LITE_TEMPLATES='lite/templates'"),
        false,
      );

      // Extract the helper shell block from installed SKILL.md and execute `urwork_lite validate --repo .` from extDir
      const snippetMatch = installedSkill.match(
        /```sh\n(URWORK_LITE_CLI=[\s\S]*?urwork_lite\(\)[^\n]*)\n```/,
      );
      const helperSnippet = snippetMatch?.[1];
      assert.ok(helperSnippet !== undefined, "Expected shell helper block in installed SKILL.md");
      const shOut = execFileSync(
        "sh",
        ["-c", `${helperSnippet}\nurwork_lite validate --repo .`],
        { cwd: extDir, encoding: "utf8" },
      );
      const shJson = JSON.parse(shOut) as {
        ok: boolean;
        integratorFallbackUsed: boolean;
      };
      assert.equal(shJson.ok, true);
      assert.equal(shJson.integratorFallbackUsed, true);

      // Verify validate reports integratorFallbackUsed: false when explicit integrator is added
      const explicitCfg = {
        ...createDefaultLiteConfig(),
        roles: {
          ...createDefaultLiteConfig().roles,
          integrator: { agent: "codex", model: "gpt-5.4", effort: "medium" },
        },
      };
      writeFileSync(
        join(extDir, DEFAULT_LITE_CONFIG_FILENAME),
        `${JSON.stringify(explicitCfg, null, 2)}\n`,
        "utf8",
      );
      const valExplicitCap = createCaptureIo(extDir);
      assert.equal(await runLiteCli(["validate", "--repo", extDir], valExplicitCap.io), 0);
      const valExplicitJson = JSON.parse(valExplicitCap.out.join("\n")) as {
        ok: boolean;
        integratorFallbackUsed: boolean;
      };
      assert.equal(valExplicitJson.ok, true);
      assert.equal(valExplicitJson.integratorFallbackUsed, false);
    } finally {
      rmSync(extDir, { recursive: true, force: true });
    }
  });

  it("renderInstalledSkill quotes paths with spaces and single quotes safely and fails closed on missing placeholders", () => {
    const sample = [
      "```sh",
      "URWORK_LITE_CLI='packages/lite/src/cli.ts'",
      "URWORK_LITE_TEMPLATES='lite/templates'",
      'urwork_lite() { node "$URWORK_LITE_CLI" "$@"; }',
      "```",
    ].join("\n");

    const cliWithSpecials = "/Users/shawn's team/my urwork/packages/lite/src/cli.ts";
    const templatesWithSpecials = "/Users/shawn's team/my urwork/lite/templates";
    const rendered = renderInstalledSkill(sample, {
      cliPath: cliWithSpecials,
      templatesDir: templatesWithSpecials,
    });

    assert.ok(rendered.includes("URWORK_LITE_CLI='/Users/shawn'\\''s team/my urwork/packages/lite/src/cli.ts'"));
    assert.ok(rendered.includes("URWORK_LITE_TEMPLATES='/Users/shawn'\\''s team/my urwork/lite/templates'"));

    // Confirm POSIX sh parses the quoted paths back to the exact original strings
    const cliLine = rendered.split("\n")[1] ?? "";
    const tplLine = rendered.split("\n")[2] ?? "";
    const echoed = execFileSync(
      "sh",
      ["-c", `${cliLine}\n${tplLine}\nprintf '%s\\n%s' "$URWORK_LITE_CLI" "$URWORK_LITE_TEMPLATES"`],
      { encoding: "utf8" },
    );
    assert.equal(echoed, `${cliWithSpecials}\n${templatesWithSpecials}`);

    assert.throws(
      () =>
        renderInstalledSkill("URWORK_LITE_TEMPLATES='lite/templates'\n", {
          cliPath: "/a/cli.ts",
          templatesDir: "/a/templates",
        }),
      /URWORK_LITE_CLI/,
    );
    assert.throws(
      () =>
        renderInstalledSkill("URWORK_LITE_CLI='packages/lite/src/cli.ts'\n", {
          cliPath: "/a/cli.ts",
          templatesDir: "/a/templates",
        }),
      /URWORK_LITE_TEMPLATES/,
    );
  });

  it("supports --no-skill and rejects overwriting existing SKILL.md without --force with zero partial writes", async () => {
    const noSkillDir = makeTempDir("urwork-lite-noskill-");
    const preExistingSkillDir = makeTempDir("urwork-lite-pre-skill-");
    try {
      const noSkillCap = createCaptureIo(noSkillDir);
      assert.equal(await runLiteCli(["init", "--repo", noSkillDir, "--no-skill"], noSkillCap.io), 0);
      const noSkillJson = JSON.parse(noSkillCap.out.join("\n")) as {
        ok: boolean;
        skillInstalled: boolean;
        skillAction: string;
      };
      assert.equal(noSkillJson.ok, true);
      assert.equal(noSkillJson.skillInstalled, false);
      assert.equal(noSkillJson.skillAction, "skipped");
      assert.equal(existsSync(join(noSkillDir, DEFAULT_LITE_CONFIG_FILENAME)), true);
      assert.equal(existsSync(join(noSkillDir, ".agents")), false);

      // Existing SKILL.md without .urwork-lite.json: init without --force must fail closed AND not write .urwork-lite.json
      const skillFullPath = join(preExistingSkillDir, DEFAULT_LITE_SKILL_REL_PATH);
      mkdirSync(dirname(skillFullPath), { recursive: true });
      const originalSkill = "# Existing custom skill\n";
      writeFileSync(skillFullPath, originalSkill, "utf8");

      const refuseCap = createCaptureIo(preExistingSkillDir);
      assert.equal(await runLiteCli(["init", "--repo", preExistingSkillDir], refuseCap.io), 1);
      assert.match(refuseCap.out.join("\n"), /Skill file already exists/);
      assert.equal(existsSync(join(preExistingSkillDir, DEFAULT_LITE_CONFIG_FILENAME)), false);
      assert.equal(readFileSync(skillFullPath, "utf8"), originalSkill);

      // With --force, creates .urwork-lite.json and overwrites SKILL.md cleanly
      const forceCap = createCaptureIo(preExistingSkillDir);
      assert.equal(await runLiteCli(["init", "--repo", preExistingSkillDir, "--force"], forceCap.io), 0);
      const forceJson = JSON.parse(forceCap.out.join("\n")) as {
        ok: boolean;
        action: string;
        skillAction: string;
        skillInstalled: boolean;
      };
      assert.equal(forceJson.ok, true);
      assert.equal(forceJson.action, "created");
      assert.equal(forceJson.skillAction, "overwritten");
      assert.equal(forceJson.skillInstalled, true);
      assert.equal(existsSync(join(preExistingSkillDir, DEFAULT_LITE_CONFIG_FILENAME)), true);
      assert.notEqual(readFileSync(skillFullPath, "utf8"), originalSkill);
    } finally {
      rmSync(noSkillDir, { recursive: true, force: true });
      rmSync(preExistingSkillDir, { recursive: true, force: true });
    }
  });

  it("fails closed with zero disk writes on symlinked .agents hierarchy or symlinked/dangling SKILL.md (even with --force)", async () => {
    const tmp = makeTempDir("urwork-lite-skill-sym-");
    try {
      const outsideDir = join(tmp, "outside");
      mkdirSync(outsideDir);
      const outsideFile = join(outsideDir, "target.md");
      writeFileSync(outsideFile, "untouched\n", "utf8");

      const cases: Array<{
        readonly name: string;
        readonly setup: (repo: string) => void;
      }> = [
        {
          name: "symlinked .agents",
          setup: (repo) => symlinkSync(outsideDir, join(repo, ".agents")),
        },
        {
          name: "symlinked .agents/skills",
          setup: (repo) => {
            mkdirSync(join(repo, ".agents"), { recursive: true });
            symlinkSync(outsideDir, join(repo, ".agents/skills"));
          },
        },
        {
          name: "symlinked .agents/skills/urwork-lite",
          setup: (repo) => {
            mkdirSync(join(repo, ".agents/skills"), { recursive: true });
            symlinkSync(outsideDir, join(repo, ".agents/skills/urwork-lite"));
          },
        },
        {
          name: "symlinked SKILL.md pointing to file",
          setup: (repo) => {
            mkdirSync(join(repo, ".agents/skills/urwork-lite"), { recursive: true });
            symlinkSync(outsideFile, join(repo, DEFAULT_LITE_SKILL_REL_PATH));
          },
        },
        {
          name: "dangling symlink SKILL.md",
          setup: (repo) => {
            mkdirSync(join(repo, ".agents/skills/urwork-lite"), { recursive: true });
            symlinkSync(join(outsideDir, "does-not-exist.md"), join(repo, DEFAULT_LITE_SKILL_REL_PATH));
          },
        },
        {
          name: "regular file at .agents",
          setup: (repo) => {
            writeFileSync(join(repo, ".agents"), "not-a-dir", "utf8");
          },
        },
      ];

      for (const tc of cases) {
        const repo = join(tmp, tc.name.replaceAll(/[^a-z0-9]+/gi, "-"));
        mkdirSync(repo);
        tc.setup(repo);

        for (const extraArgs of [[], ["--force"]]) {
          const cap = createCaptureIo(repo);
          const exitCode = await runLiteCli(["init", "--repo", repo, ...extraArgs], cap.io);
          assert.equal(
            exitCode,
            1,
            `Expected exit 1 for ${tc.name} (${extraArgs.join(" ") || "no flags"})`,
          );
          assert.equal(
            existsSync(join(repo, DEFAULT_LITE_CONFIG_FILENAME)),
            false,
            `Expected zero disk writes (.urwork-lite.json) for ${tc.name}`,
          );
        }
      }

      // Confirm outsideFile was never modified and symlink targets were untouched
      assert.equal(readFileSync(outsideFile, "utf8"), "untouched\n");
      const danglingRepo = join(tmp, "dangling-symlink-SKILL-md");
      assert.equal(
        lstatSync(join(danglingRepo, DEFAULT_LITE_SKILL_REL_PATH)).isSymbolicLink(),
        true,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports plan-check with config maxParallelWorkers and --max-parallel override", async () => {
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
      assert.equal(await runLiteCli(["plan-check", templatePath, "--config", cfgPath], cap1.io), 0);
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
        await runLiteCli(["plan-check", templatePath, "--config", cfgPath, "--max-parallel", "2"], cap2.io),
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
      assert.equal(await runLiteCli(["plan-check", templatePath, "--max-parallel", "9"], badFlagCap.io), 1);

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
      assert.equal(await runLiteCli(["plan-check", braceOverlapPath], braceCap.io), 1);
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

  it("fails closed on symlinked config, symlinked repo directory, and symlinked backlog files", async () => {
    const tmp = makeTempDir("urwork-lite-sym-");
    try {
      const realRepo = join(tmp, "real-repo");
      mkdirSync(realRepo);
      const linkRepo = join(tmp, "link-repo");
      symlinkSync(realRepo, linkRepo);

      const initLinkCap = createCaptureIo(tmp);
      assert.equal(await runLiteCli(["init", "--repo", linkRepo], initLinkCap.io), 1);
      assert.match(initLinkCap.out.join("\n"), /symlink/i);

      const valLinkCap = createCaptureIo(tmp);
      assert.equal(await runLiteCli(["validate", "--repo", linkRepo], valLinkCap.io), 1);
      assert.match(valLinkCap.out.join("\n"), /symlink/i);

      const realBacklog = resolve(repoRoot, "lite/templates/backlog.json");
      const planRepoLinkCap = createCaptureIo(tmp);
      assert.equal(await runLiteCli(["plan-check", realBacklog, "--repo", linkRepo], planRepoLinkCap.io), 1);
      assert.match(planRepoLinkCap.out.join("\n"), /symlink/i);

      const realCfg = join(tmp, "external.json");
      writeFileSync(realCfg, JSON.stringify(createDefaultLiteConfig()), "utf8");
      symlinkSync(realCfg, join(realRepo, DEFAULT_LITE_CONFIG_FILENAME));

      const valSymCap = createCaptureIo(tmp);
      assert.equal(await runLiteCli(["validate", "--repo", realRepo], valSymCap.io), 1);
      assert.match(valSymCap.out.join("\n"), /symlinked file/);

      const linkBacklog = join(tmp, "backlog-link.json");
      symlinkSync(realBacklog, linkBacklog);

      const planSymCap = createCaptureIo(tmp);
      assert.equal(await runLiteCli(["plan-check", linkBacklog], planSymCap.io), 1);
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
