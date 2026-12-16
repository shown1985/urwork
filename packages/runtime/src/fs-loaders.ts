import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import {
  DEFAULT_INTAKE_CONFIG,
  parseRoleHubManifest,
  type DomainId,
  type IntakeConfig,
  type RoleHubManifest,
} from "@urwork/core";

export function readSafeRelativeFile(baseDir: string, relPath: string): string {
  const resolvedBase = resolve(baseDir);
  const target = resolve(resolvedBase, relPath);
  if (target !== resolvedBase && !target.startsWith(`${resolvedBase}${sep}`)) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  return readFileSync(target, "utf8");
}

export function loadRoleHubManifest(roleHubDir: string): RoleHubManifest {
  const raw = readSafeRelativeFile(roleHubDir, "manifest.json");
  return parseRoleHubManifest(raw);
}

export function loadIntakeConfig(roleHubDir: string): IntakeConfig {
  const configPath = resolve(roleHubDir, "governance/intake.config.json");
  if (!existsSync(configPath)) {
    return DEFAULT_INTAKE_CONFIG;
  }
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<IntakeConfig>;
  return {
    track1MaxFiles: raw.track1MaxFiles ?? DEFAULT_INTAKE_CONFIG.track1MaxFiles,
    l2FilesMin: raw.l2FilesMin ?? DEFAULT_INTAKE_CONFIG.l2FilesMin,
    l3FilesMin: raw.l3FilesMin ?? DEFAULT_INTAKE_CONFIG.l3FilesMin,
    batchRecordMin: raw.batchRecordMin ?? DEFAULT_INTAKE_CONFIG.batchRecordMin,
    batchRepeatedMin:
      raw.batchRepeatedMin ?? DEFAULT_INTAKE_CONFIG.batchRepeatedMin,
  };
}

export interface RepoScanResult {
  readonly repoRoot: string;
  readonly hasAgentsMd: boolean;
  readonly gitBranch: string | null;
  readonly detectedDomain: DomainId;
  readonly stackMarkers: readonly string[];
  readonly readonlyDirs: readonly string[];
  readonly recommendedSkills: readonly string[];
  readonly draftAgentsMd: string;
}

const IGNORED_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".urwork",
  ".next",
  ".turbo",
  "coverage",
]);

function collectShallowEntries(
  dir: string,
  depth: number,
  maxDepth: number,
  acc: string[],
  relPrefix = "",
): void {
  if (depth > maxDepth || !existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_SCAN_DIRS.has(entry.name)) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    acc.push(entry.isDirectory() ? `${rel}/` : rel);
    if (entry.isDirectory() && depth < maxDepth) {
      collectShallowEntries(resolve(dir, entry.name), depth + 1, maxDepth, acc, rel);
    }
  }
}

function tryGetGitBranch(repoRoot: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString("utf8")
      .trim();
  } catch {
    return null;
  }
}

/**
 * 0-Token repository charter scanner: inspects files, stack markers, readonly
 * data folders, and git branch to propose domain matching & initial AGENTS.md.
 */
export function scanRepoCharter(repoRoot: string): RepoScanResult {
  const absRoot = resolve(repoRoot);
  const hasAgentsMd = existsSync(resolve(absRoot, "AGENTS.md"));
  const gitBranch = tryGetGitBranch(absRoot);

  const entries: string[] = [];
  collectShallowEntries(absRoot, 0, 2, entries);

  const markers: string[] = [];
  let softwareScore = 0;
  let medicalScore = 0;
  let officeScore = 0;

  for (const entry of entries) {
    const lower = entry.toLowerCase();
    const ext = extname(lower);
    if (
      lower === "package.json" ||
      lower === "tsconfig.json" ||
      lower === "pyproject.toml" ||
      lower === "go.mod" ||
      lower === "cargo.toml"
    ) {
      softwareScore += 3;
      markers.push(entry);
    } else if (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".go" || ext === ".rs") {
      softwareScore += 1;
    }

    if (
      ext === ".r" ||
      ext === ".rmd" ||
      ext === ".qmd" ||
      ext === ".sas" ||
      lower.includes("protocol") ||
      lower.includes("cohort") ||
      lower.includes("sap")
    ) {
      medicalScore += 3;
      markers.push(entry);
    }

    if (
      !lower.endsWith("evolution.jsonl") &&
      lower !== "ledger/" &&
      (lower.includes("invoice") ||
        lower.includes("voucher") ||
        lower.includes("payroll") ||
        lower.includes("reimburse") ||
        lower.includes("ledger") ||
        ext === ".xlsx" ||
        ext === ".pdf")
    ) {
      officeScore += 3;
      markers.push(entry);
    }
  }

  let detectedDomain: DomainId = "software";
  if (medicalScore > softwareScore && medicalScore >= officeScore) {
    detectedDomain = "medical";
  } else if (officeScore > softwareScore && officeScore > medicalScore) {
    detectedDomain = "office";
  }

  const candidateReadonly = [
    "data/raw",
    "raw",
    "invoices",
    "vouchers",
    "contracts",
    "docs/sprint-0/contracts",
  ];
  const readonlyDirs = candidateReadonly.filter((rel) =>
    existsSync(resolve(absRoot, rel)),
  );

  const recommendedSkills =
    detectedDomain === "medical"
      ? ["medical/cohort-cleaning", "medical/statistical-modeling"]
      : detectedDomain === "office"
        ? ["office/three-way-match", "office/structured-extraction"]
        : ["software/scoped-implementation", "software/two-stage-diff-review"];

  const readonlyText =
    readonlyDirs.length > 0
      ? readonlyDirs.map((d) => `- \`${d}/**\`（绝对只读）`).join("\n")
      : "- `.urwork/specs/**`（冻结契约只读）";

  const draftAgentsMd = [
    "# AGENTS.md — 仓库长期宪章（0-Token 扫描草案）",
    "",
    `- **检测领域**：\`${detectedDomain}\``,
    `- **当前分支**：\`${gitBranch ?? "unknown"}\``,
    `- **拟挂载技能**：${recommendedSkills.map((s) => `\`${s}\``).join(", ")}`,
    "",
    "## 只读路径保护",
    readonlyText,
    "",
    "## 全局验证入口（0-Token 确定性门禁）",
    detectedDomain === "software"
      ? "- `npm test`"
      : detectedDomain === "medical"
        ? "- 请补充样本量守恒与前提假设校验脚本"
        : "- 请补充借贷试算平衡与 JSON Schema 校验脚本",
  ].join("\n");

  return {
    repoRoot: absRoot,
    hasAgentsMd,
    gitBranch,
    detectedDomain,
    stackMarkers: Array.from(new Set(markers)).slice(0, 12),
    readonlyDirs,
    recommendedSkills,
    draftAgentsMd,
  };
}
