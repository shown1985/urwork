import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  allowlistPatternsCanOverlap,
  extractDefinedSpecIds,
  runGate0StaticCheck,
} from "@urwork/core";

describe("@urwork/core lean Track 2 Gate 0 static checker", () => {
  it("skips immediately on Track L0, Track 1, and Track 0", () => {
    for (const track of ["track-l0", "track-1", "track-0"] as const) {
      const res = runGate0StaticCheck({
        track,
        gateCommands: [],
        specMarkdown: "Broken ref AC-99",
      });
      assert.equal(res.skipped, true);
      assert.equal(res.passed, true);
      assert.equal(res.violations.length, 0);
    }
  });

  it("detects conservative allowlist overlaps aligned with scope-guard semantics", () => {
    assert.equal(allowlistPatternsCanOverlap("src/a.ts", "src/b.ts"), false);
    assert.equal(allowlistPatternsCanOverlap("src/a/**", "src/b/**"), false);
    assert.equal(allowlistPatternsCanOverlap("src/**.ts", "src/sub/a.ts"), true);
    assert.equal(allowlistPatternsCanOverlap("packages/*/src/**", "packages/core/src/a.ts"), true);

    const res = runGate0StaticCheck({
      track: "track-2",
      level: "L2",
      slices: [
        { taskId: "t1", wave: 1, writeAllowlist: ["packages/core/src/**"] },
        { taskId: "t2", wave: 1, writeAllowlist: ["packages/core/src/gate.ts"] },
        { taskId: "t3", wave: 2, writeAllowlist: ["packages/core/src/gate.ts"] },
      ],
      gateCommands: ["npm test"],
      specMarkdown: "- AC-1: Works cleanly.",
      repoCommandFacts: { packageScripts: ["test"] },
    });
    assert.equal(res.passed, false);
    assert.equal(res.violations.length, 1);
    assert.equal(res.violations[0]?.code, "overlapping_write_allowlist");
  });

  it("checks deterministic repo command facts and keeps PATH issues warning-only", () => {
    const res = runGate0StaticCheck({
      track: "track-2",
      level: "L2",
      gateCommands: ["NODE_ENV=test npm test && npm run lint:missing", "./scripts/nope.sh"],
      specMarkdown: "- AC-1: Valid.",
      repoCommandFacts: {
        packageScripts: ["test"],
        existingRelativeScripts: [],
        pathWarnings: ["Executable 'Rscript' not found on current PATH (warning only)."],
      },
    });
    assert.equal(res.passed, false);
    const codes = new Set(res.violations.map((v) => v.code));
    assert.ok(codes.has("missing_package_script"));
    assert.ok(codes.has("missing_relative_script"));
    assert.equal(res.warnings.length, 1);
  });

  it("checks duplicate IDs and dangling references while ignoring code blocks and allowing deliberate gaps", () => {
    const spec = [
      "# SPEC",
      "- AC-1: First requirement.",
      "- AC-3: Builds on AC-1 after removing an obsolete middle item.",
      "```ts",
      "// AC-99 inside code fence must not trigger dangling ref",
      "const id = 'AC-1';",
      "```",
      "Inline code `AC-88` is also ignored.",
    ].join("\n");

    assert.deepEqual(extractDefinedSpecIds(spec), ["AC-1", "AC-3"]);
    const clean = runGate0StaticCheck({
      track: "track-2",
      level: "L2",
      gateCommands: ["npm test"],
      specMarkdown: spec,
      repoCommandFacts: { packageScripts: ["test"] },
    });
    assert.equal(clean.passed, true);

    const broken = runGate0StaticCheck({
      track: "track-2",
      level: "L3",
      gateCommands: ["npm test"],
      specMarkdown: "- AC-1: First\n- AC-1: Duplicate\nSee AC-42 for details.",
      repoCommandFacts: { packageScripts: ["test"] },
    });
    assert.equal(broken.passed, false);
    const codes = new Set(broken.violations.map((v) => v.code));
    assert.ok(codes.has("spec_duplicate_id"));
    assert.ok(codes.has("spec_dangling_reference"));
  });
});
