/**
 * 0-Token Write-Scope Guard.
 * Physically enforces hierarchy boundaries by checking changed files against
 * a synthesized agent's writeAllowlist and readonlyPaths before waking any LLM.
 */

export interface ScopeViolation {
  readonly file: string;
  readonly reason: "readonly_path" | "outside_allowlist";
  readonly matchedRule?: string;
}

export interface ScopeGuardResult {
  readonly passed: boolean;
  readonly violations: readonly ScopeViolation[];
}

export const DEFAULT_PROTECTED_READONLY_PATHS: readonly string[] = [
  ".urwork/specs/**",
  "AGENTS.md",
  "data/raw/**",
];

function normalizePosix(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function globToRegExp(pattern: string): RegExp {
  const norm = normalizePosix(pattern);
  let out = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i]!;
    const next = norm[i + 1];
    if (ch === "*" && next === "*") {
      if (norm[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

export function matchesPathPattern(filePath: string, pattern: string): boolean {
  const file = normalizePosix(filePath);
  const normPattern = normalizePosix(pattern);
  if (normPattern.endsWith("/")) {
    return file.startsWith(normPattern);
  }
  return globToRegExp(normPattern).test(file);
}

export function validateWriteScope(opts: {
  readonly changedFiles: readonly string[];
  readonly writeAllowlist: readonly string[];
  readonly readonlyPaths?: readonly string[];
}): ScopeGuardResult {
  const readonlyRules = opts.readonlyPaths ?? DEFAULT_PROTECTED_READONLY_PATHS;
  const violations: ScopeViolation[] = [];

  for (const rawFile of opts.changedFiles) {
    const file = normalizePosix(rawFile);
    if (!file) continue;

    const hitReadonly = readonlyRules.find((rule) => matchesPathPattern(file, rule));
    if (hitReadonly) {
      violations.push({ file, reason: "readonly_path", matchedRule: hitReadonly });
      continue;
    }

    const allowed = opts.writeAllowlist.some((rule) => matchesPathPattern(file, rule));
    if (!allowed) {
      violations.push({ file, reason: "outside_allowlist" });
    }
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}
