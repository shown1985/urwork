import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "../../..");

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

function extractImportSpecifiers(source: string): string[] {
  const matches: string[] = [];
  const regex = /(?:import|export)\s+(?:type\s+)?(?:[^"']*?from\s+)?["']([^"']+)["']/g;
  for (const m of source.matchAll(regex)) {
    if (m[1]) matches.push(m[1]);
  }
  return matches;
}

describe("Architecture boundary enforcement (cli -> runtime -> core)", () => {
  it("enforces zero node:* or upward/cross-package imports inside packages/core/src", () => {
    const files = collectTsFiles(resolve(repoRoot, "packages/core/src"));
    assert.ok(files.length > 0);
    for (const file of files) {
      const specs = extractImportSpecifiers(readFileSync(file, "utf8"));
      for (const spec of specs) {
        assert.ok(
          !spec.startsWith("node:"),
          `Forbidden node:* import '${spec}' in pure core file ${file}`,
        );
        assert.ok(
          !spec.includes("@urwork/runtime") && !spec.includes("@urwork/cli"),
          `Forbidden upward import '${spec}' in core file ${file}`,
        );
        assert.ok(
          !spec.includes("/runtime/") && !spec.includes("/cli/"),
          `Forbidden cross-package path '${spec}' in core file ${file}`,
        );
      }
    }
  });

  it("enforces @urwork/core package imports (no relative cross-package or upward cli imports) inside packages/runtime/src", () => {
    const files = collectTsFiles(resolve(repoRoot, "packages/runtime/src"));
    assert.ok(files.length > 0);
    for (const file of files) {
      const specs = extractImportSpecifiers(readFileSync(file, "utf8"));
      for (const spec of specs) {
        assert.ok(
          !spec.includes("@urwork/cli") && !spec.includes("/cli/"),
          `Forbidden upward import '${spec}' in runtime file ${file}`,
        );
        if (spec.startsWith(".")) {
          assert.ok(
            !spec.includes("/core/") && !spec.endsWith("/core"),
            `Must import '@urwork/core' instead of relative path '${spec}' in ${file}`,
          );
        }
      }
    }
  });

  it("enforces package imports (no relative cross-package imports) inside packages/cli/src", () => {
    const files = collectTsFiles(resolve(repoRoot, "packages/cli/src"));
    assert.ok(files.length > 0);
    for (const file of files) {
      const specs = extractImportSpecifiers(readFileSync(file, "utf8"));
      for (const spec of specs) {
        if (spec.startsWith(".")) {
          assert.ok(
            !spec.includes("/core/") && !spec.includes("/runtime/"),
            `Must import '@urwork/core' or '@urwork/runtime' instead of relative path '${spec}' in ${file}`,
          );
        }
      }
    }
  });
});
