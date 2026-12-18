#!/usr/bin/env node
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { validateAndPlanBacklog } from "./backlog.ts";
import { cleanupWorktree } from "./cleanup.ts";
import {
  createDefaultLiteConfig,
  DEFAULT_LITE_CONFIG_FILENAME,
  DEFAULT_MAX_PARALLEL_WORKERS,
  validateLiteConfig,
} from "./config.ts";
import type { UrworkLiteConfig } from "./config.ts";
import {
  createIssue,
  getPullRequestStatus,
  inspectPathNoSymlink,
  listIssues,
  mergePullRequest,
  openPullRequest,
  readJsonFileStrict,
  viewIssue,
} from "./forge.ts";
import type {
  LiteCommandRunner,
  LiteFetchFn,
  LiteForgeFailure,
} from "./forge.ts";

export interface LiteCliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: LiteFetchFn;
  readonly commandRunner?: LiteCommandRunner;
}

const DEFAULT_IO: LiteCliIo = {
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
};

export const DEFAULT_LITE_SKILL_REL_PATH = ".agents/skills/urwork-lite/SKILL.md";

const SKILL_CLI_PLACEHOLDER = "URWORK_LITE_CLI='packages/lite/src/cli.ts'";
const SKILL_TEMPLATES_PLACEHOLDER = "URWORK_LITE_TEMPLATES='lite/templates'";

const USAGE = `urwork-lite — Orca-Only Lightweight Governance CLI (0-Token Deterministic Gate)

Usage:
  urwork-lite init [--repo <dir>] [--force] [--dry-run] [--no-skill] [--design-mcp <name>]
  urwork-lite validate [--config <path> | --repo <dir>]
  urwork-lite plan-check <backlog.json> [--config <path> | --repo <dir>] [--max-parallel <n>]
  urwork-lite issue list [--type epic|story|bug] [--state open|closed] [--repo <dir> | --config <path>]
  urwork-lite issue view <number> [--repo <dir> | --config <path>]
  urwork-lite issue create --type epic|story|bug --title <title> [--body <text> | --body-file <path>] [--epic <number>] [--repo <dir> | --config <path>] [--dry-run]
  urwork-lite pr open [--repo <dir> | --config <path>] [--branch <name>] [--base <branch>] [--title <title>] [--body <text> | --body-file <path>] [--draft] [--dry-run]
  urwork-lite pr status <number|branch> [--repo <dir> | --config <path>]
  urwork-lite pr merge <number> --confirm-human-approval --verified-sha <40-hex-sha> [--repo <dir> | --config <path>] [--strategy squash|merge|rebase] [--keep-branch] [--dry-run]
  urwork-lite cleanup --stage task --worktree <path> --into <feature-branch> [--git-only] [--orca-bin <bin>] [--dry-run]
  urwork-lite cleanup --stage feature --worktree <path> [--pr <number>] [--abandoned] [--config <path> | --repo <dir>] [--sync-main] [--git-only] [--orca-bin <bin>] [--dry-run]
  urwork-lite --help | -h

Subcommands:
  init        Create .urwork-lite.json and install ${DEFAULT_LITE_SKILL_REL_PATH} (atomic write, fail-closed)
  validate    Validate .urwork-lite.json schema, role models, and cross-family review separation
  plan-check  Validate SMART backlog DAG, block cycles/intra-wave file overlaps, and emit batches
  issue       Manage host forge Issues (Gitea REST / GitHub gh) as canonical Product Backlog
  pr          Open (4 preflight gates, idempotent), inspect status, and hard-gated merge PRs
  cleanup     Two-stage fail-closed worktree cleanup (task merged into feature; feature PR merged/abandoned)`;

export function quotePosixSingle(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function renderInstalledSkill(
  sourceContent: string,
  opts: { readonly cliPath: string; readonly templatesDir: string },
): string {
  const lines = sourceContent.split("\n");
  let hasCliPlaceholder = false;
  let hasTemplatesPlaceholder = false;

  const renderedLines = lines.map((line) => {
    const hasCr = line.endsWith("\r");
    const core = hasCr ? line.slice(0, -1) : line;
    const suffix = hasCr ? "\r" : "";
    if (core === SKILL_CLI_PLACEHOLDER) {
      hasCliPlaceholder = true;
      return `URWORK_LITE_CLI=${quotePosixSingle(opts.cliPath)}${suffix}`;
    }
    if (core === SKILL_TEMPLATES_PLACEHOLDER) {
      hasTemplatesPlaceholder = true;
      return `URWORK_LITE_TEMPLATES=${quotePosixSingle(opts.templatesDir)}${suffix}`;
    }
    return line;
  });

  const missing: string[] = [];
  if (!hasCliPlaceholder) missing.push(SKILL_CLI_PLACEHOLDER);
  if (!hasTemplatesPlaceholder) missing.push(SKILL_TEMPLATES_PLACEHOLDER);
  if (missing.length > 0) {
    throw new Error(
      `Source SKILL.md is missing required placeholder line(s): ${missing.join(", ")}`,
    );
  }

  return renderedLines.join("\n");
}

function resolveLiteRuntimePaths(): {
  readonly cliPath: string;
  readonly urworkRepoRoot: string;
  readonly sourceSkillPath: string;
  readonly templatesDir: string;
} {
  const rawCliPath = fileURLToPath(import.meta.url);
  let cliPath: string;
  try {
    cliPath = realpathSync(rawCliPath);
  } catch {
    cliPath = resolve(rawCliPath);
  }
  const urworkRepoRoot = resolve(dirname(cliPath), "../../..");
  const sourceSkillPath = resolve(urworkRepoRoot, "lite/skills/urwork-lite/SKILL.md");
  const templatesDir = resolve(urworkRepoRoot, "lite/templates");
  return { cliPath, urworkRepoRoot, sourceSkillPath, templatesDir };
}

function emitJson(io: LiteCliIo, payload: Record<string, unknown>): void {
  io.stdout(JSON.stringify(payload, null, 2));
}

function fail(io: LiteCliIo, error: string, extra?: Record<string, unknown>): number {
  emitJson(io, { ok: false, error, ...(extra ?? {}) });
  return 1;
}

function readNextFlagValue(
  args: readonly string[],
  index: number,
  flag: string,
): { readonly value?: string; readonly error?: string } {
  const next = args[index + 1];
  if (next === undefined || next.trim().length === 0 || next.startsWith("-")) {
    return { error: `Flag '${flag}' requires a non-empty value` };
  }
  return { value: next };
}

function readNextTextValue(
  args: readonly string[],
  index: number,
  flag: string,
): { readonly value?: string; readonly error?: string } {
  const next = args[index + 1];
  if (next === undefined || next.trim().length === 0) {
    return { error: `Flag '${flag}' requires a non-empty value` };
  }
  return { value: next };
}

function emitForgeFailure(io: LiteCliIo, failure: LiteForgeFailure): number {
  return fail(io, failure.error, failure.details);
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath);
  const tmpPath = resolve(
    dir,
    `.urwork-lite.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`,
  );
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx" });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors for temp file.
    }
    throw err;
  }
}

function runInit(args: readonly string[], io: LiteCliIo, cwd: string): number {
  let repoDir = cwd;
  let force = false;
  let dryRun = false;
  let noSkill = false;
  let designMcp: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      io.stdout(USAGE);
      return 0;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--no-skill") {
      noSkill = true;
      continue;
    }
    if (arg === "--repo") {
      const next = readNextFlagValue(args, i, "--repo");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --repo value");
      }
      repoDir = resolve(cwd, next.value);
      i += 1;
      continue;
    }
    if (arg === "--design-mcp") {
      const next = readNextFlagValue(args, i, "--design-mcp");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --design-mcp value");
      }
      designMcp = next.value;
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return fail(io, `Unknown flag for 'init': ${arg}`);
    }
    return fail(io, `Unexpected positional argument for 'init': ${arg}`);
  }

  const repoInfo = inspectPathNoSymlink(repoDir);
  if (repoInfo.error !== undefined) {
    return fail(io, repoInfo.error);
  }
  if (repoInfo.isSymlink) {
    return fail(io, `Refusing to operate on symlinked directory: ${repoDir}`);
  }
  if (!repoInfo.exists) {
    return fail(io, `Target repository directory does not exist: ${repoDir}`);
  }
  if (!repoInfo.isDirectory) {
    return fail(io, `Target --repo path is not a directory: ${repoDir}`);
  }

  const configPath = resolve(repoDir, DEFAULT_LITE_CONFIG_FILENAME);
  const configInfo = inspectPathNoSymlink(configPath);
  if (configInfo.error !== undefined) {
    return fail(io, configInfo.error);
  }
  if (configInfo.isSymlink) {
    return fail(io, `Refusing to touch symlinked config path: ${configPath}`);
  }
  if (configInfo.exists && !configInfo.isFile) {
    return fail(io, `Existing config path is not a regular file: ${configPath}`);
  }
  if (configInfo.exists && !force) {
    return fail(
      io,
      `${DEFAULT_LITE_CONFIG_FILENAME} already exists (pass --force to overwrite)`,
      { configPath, dryRun },
    );
  }

  const config = createDefaultLiteConfig(
    designMcp !== undefined ? { designMcp } : undefined,
  );
  const validation = validateLiteConfig(config);
  if (!validation.valid) {
    return fail(io, "Generated default configuration failed validation", {
      configPath,
      validation,
    });
  }

  const { cliPath, sourceSkillPath, templatesDir } = resolveLiteRuntimePaths();
  const skillPath = resolve(repoDir, DEFAULT_LITE_SKILL_REL_PATH);
  let renderedSkill: string | undefined;
  let skillExists = false;

  if (!noSkill) {
    const sourceInfo = inspectPathNoSymlink(sourceSkillPath);
    if (sourceInfo.error !== undefined) {
      return fail(io, sourceInfo.error, { configPath, skillPath, dryRun });
    }
    if (!sourceInfo.exists) {
      return fail(io, `Source SKILL.md not found: ${sourceSkillPath}`, {
        configPath,
        skillPath,
        dryRun,
      });
    }
    if (sourceInfo.isSymlink) {
      return fail(io, `Refusing to read symlinked source SKILL.md: ${sourceSkillPath}`, {
        configPath,
        skillPath,
        dryRun,
      });
    }
    if (!sourceInfo.isFile) {
      return fail(io, `Expected a regular file for source SKILL.md: ${sourceSkillPath}`, {
        configPath,
        skillPath,
        dryRun,
      });
    }

    try {
      const sourceContent = readFileSync(sourceSkillPath, "utf8");
      renderedSkill = renderInstalledSkill(sourceContent, { cliPath, templatesDir });
    } catch (err) {
      return fail(
        io,
        `Failed to render SKILL.md from '${sourceSkillPath}': ${err instanceof Error ? err.message : String(err)}`,
        { configPath, skillPath, dryRun },
      );
    }

    const intermediateSegments = DEFAULT_LITE_SKILL_REL_PATH.split("/").slice(0, -1);
    let currentDir = repoDir;
    for (const segment of intermediateSegments) {
      currentDir = resolve(currentDir, segment);
      const dirInfo = inspectPathNoSymlink(currentDir);
      if (dirInfo.error !== undefined) {
        return fail(io, dirInfo.error, { configPath, skillPath, dryRun });
      }
      if (dirInfo.isSymlink) {
        return fail(io, `Refusing to traverse symlinked directory: ${currentDir}`, {
          configPath,
          skillPath,
          dryRun,
        });
      }
      if (dirInfo.exists && !dirInfo.isDirectory) {
        return fail(
          io,
          `Expected directory along skill installation path, found non-directory: ${currentDir}`,
          { configPath, skillPath, dryRun },
        );
      }
    }

    const skillInfo = inspectPathNoSymlink(skillPath);
    if (skillInfo.error !== undefined) {
      return fail(io, skillInfo.error, { configPath, skillPath, dryRun });
    }
    if (skillInfo.isSymlink) {
      return fail(io, `Refusing to touch symlinked skill path: ${skillPath}`, {
        configPath,
        skillPath,
        dryRun,
      });
    }
    if (skillInfo.exists && !skillInfo.isFile) {
      return fail(io, `Existing skill path is not a regular file: ${skillPath}`, {
        configPath,
        skillPath,
        dryRun,
      });
    }
    if (skillInfo.exists && !force) {
      return fail(io, "Skill file already exists (pass --force to overwrite)", {
        configPath,
        skillPath,
        dryRun,
      });
    }
    skillExists = skillInfo.exists;
  }

  const skillAction: "created" | "overwritten" | "skipped" = noSkill
    ? "skipped"
    : skillExists
      ? "overwritten"
      : "created";

  if (!dryRun) {
    try {
      writeFileAtomic(configPath, `${JSON.stringify(config, null, 2)}\n`);
    } catch (err) {
      return fail(
        io,
        `Failed to write '${configPath}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!noSkill && renderedSkill !== undefined) {
      try {
        mkdirSync(dirname(skillPath), { recursive: true });
        writeFileAtomic(skillPath, renderedSkill);
      } catch (err) {
        return fail(
          io,
          `Failed to write '${skillPath}': ${err instanceof Error ? err.message : String(err)}`,
          { configPath, skillPath },
        );
      }
    }
  }

  emitJson(io, {
    ok: true,
    dryRun,
    action: configInfo.exists ? "overwritten" : "created",
    configPath,
    skillPath,
    skillAction,
    skillInstalled: !noSkill && !dryRun,
    cliPath,
    templatesDir,
    config,
    validation,
  });
  return 0;
}

function runValidate(args: readonly string[], io: LiteCliIo, cwd: string): number {
  let configArg: string | undefined;
  let repoArg: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      io.stdout(USAGE);
      return 0;
    }
    if (arg === "--config") {
      const next = readNextFlagValue(args, i, "--config");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --config value");
      }
      configArg = next.value;
      i += 1;
      continue;
    }
    if (arg === "--repo") {
      const next = readNextFlagValue(args, i, "--repo");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --repo value");
      }
      repoArg = next.value;
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return fail(io, `Unknown flag for 'validate': ${arg}`);
    }
    return fail(io, `Unexpected positional argument for 'validate': ${arg}`);
  }

  if (configArg !== undefined && repoArg !== undefined) {
    return fail(io, "Specify either --config or --repo, not both");
  }

  let configPath: string;
  if (configArg !== undefined) {
    configPath = resolve(cwd, configArg);
  } else {
    const repoDir = repoArg !== undefined ? resolve(cwd, repoArg) : cwd;
    const repoInfo = inspectPathNoSymlink(repoDir);
    if (repoInfo.error !== undefined) {
      return fail(io, repoInfo.error);
    }
    if (repoInfo.isSymlink) {
      return fail(io, `Refusing to operate on symlinked directory: ${repoDir}`);
    }
    if (!repoInfo.exists || !repoInfo.isDirectory) {
      return fail(io, `Repository directory does not exist: ${repoDir}`);
    }
    configPath = resolve(repoDir, DEFAULT_LITE_CONFIG_FILENAME);
  }

  const loaded = readJsonFileStrict(configPath);
  if (loaded.error !== undefined) {
    return fail(io, loaded.error, { configPath });
  }

  const validation = validateLiteConfig(loaded.data);
  emitJson(io, {
    ok: validation.valid,
    configPath,
    ...validation,
    ...(validation.valid
      ? {
          integratorFallbackUsed:
            (loaded.data as UrworkLiteConfig).roles.integrator === undefined,
        }
      : {}),
  });
  return validation.valid ? 0 : 1;
}

function runPlanCheck(args: readonly string[], io: LiteCliIo, cwd: string): number {
  let backlogArg: string | undefined;
  let configArg: string | undefined;
  let repoArg: string | undefined;
  let maxParallelOverride: number | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      io.stdout(USAGE);
      return 0;
    }
    if (arg === "--config") {
      const next = readNextFlagValue(args, i, "--config");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --config value");
      }
      configArg = next.value;
      i += 1;
      continue;
    }
    if (arg === "--repo") {
      const next = readNextFlagValue(args, i, "--repo");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --repo value");
      }
      repoArg = next.value;
      i += 1;
      continue;
    }
    if (arg === "--max-parallel") {
      const next = readNextFlagValue(args, i, "--max-parallel");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --max-parallel value");
      }
      if (!/^\d+$/.test(next.value)) {
        return fail(
          io,
          `Flag '--max-parallel' must be an integer between 1 and 8, received '${next.value}'`,
        );
      }
      const parsed = Number.parseInt(next.value, 10);
      if (parsed < 1 || parsed > 8) {
        return fail(
          io,
          `Flag '--max-parallel' must be an integer between 1 and 8, received ${parsed}`,
        );
      }
      maxParallelOverride = parsed;
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return fail(io, `Unknown flag for 'plan-check': ${arg}`);
    }
    if (backlogArg !== undefined) {
      return fail(io, `Unexpected extra positional argument for 'plan-check': ${arg}`);
    }
    backlogArg = arg;
  }

  if (configArg !== undefined && repoArg !== undefined) {
    return fail(io, "Specify either --config or --repo, not both");
  }
  if (backlogArg === undefined) {
    return fail(io, "Missing required positional argument: <backlog.json>");
  }

  let effectiveMaxParallel = DEFAULT_MAX_PARALLEL_WORKERS;

  // Optional or explicit config lookup for concurrency.maxParallelWorkers.
  if (configArg !== undefined) {
    const configPath = resolve(cwd, configArg);
    const loadedConfig = readJsonFileStrict(configPath);
    if (loadedConfig.error !== undefined) {
      return fail(io, loadedConfig.error, { configPath });
    }
    const validation = validateLiteConfig(loadedConfig.data);
    if (!validation.valid) {
      return fail(io, "Referenced configuration failed validation", {
        configPath,
        validation,
      });
    }
    const cfg = loadedConfig.data as UrworkLiteConfig;
    if (cfg.concurrency?.maxParallelWorkers !== undefined) {
      effectiveMaxParallel = cfg.concurrency.maxParallelWorkers;
    }
  } else {
    const repoDir = repoArg !== undefined ? resolve(cwd, repoArg) : cwd;
    if (repoArg !== undefined) {
      const repoInfo = inspectPathNoSymlink(repoDir);
      if (repoInfo.error !== undefined) {
        return fail(io, repoInfo.error);
      }
      if (repoInfo.isSymlink) {
        return fail(io, `Refusing to operate on symlinked directory: ${repoDir}`);
      }
      if (!repoInfo.exists || !repoInfo.isDirectory) {
        return fail(io, `Repository directory does not exist: ${repoDir}`);
      }
    }

    const candidateConfig = resolve(repoDir, DEFAULT_LITE_CONFIG_FILENAME);
    const candidateInfo = inspectPathNoSymlink(candidateConfig);
    if (candidateInfo.error !== undefined) {
      return fail(io, candidateInfo.error, { configPath: candidateConfig });
    }
    if (candidateInfo.exists) {
      const loadedConfig = readJsonFileStrict(candidateConfig);
      if (loadedConfig.error !== undefined) {
        return fail(io, loadedConfig.error, { configPath: candidateConfig });
      }
      const validation = validateLiteConfig(loadedConfig.data);
      if (!validation.valid) {
        return fail(io, "Repository .urwork-lite.json failed validation", {
          configPath: candidateConfig,
          validation,
        });
      }
      const cfg = loadedConfig.data as UrworkLiteConfig;
      if (cfg.concurrency?.maxParallelWorkers !== undefined) {
        effectiveMaxParallel = cfg.concurrency.maxParallelWorkers;
      }
    }
  }

  if (maxParallelOverride !== undefined) {
    effectiveMaxParallel = maxParallelOverride;
  }

  const backlogPath = resolve(cwd, backlogArg);
  const loadedBacklog = readJsonFileStrict(backlogPath);
  if (loadedBacklog.error !== undefined) {
    return fail(io, loadedBacklog.error, { backlogPath });
  }

  const result = validateAndPlanBacklog(loadedBacklog.data, {
    maxParallelWorkers: effectiveMaxParallel,
  });

  emitJson(io, {
    ok: result.valid,
    backlogPath,
    maxParallelWorkers: effectiveMaxParallel,
    ...result,
  });
  return result.valid ? 0 : 1;
}

async function runIssue(
  args: readonly string[],
  io: LiteCliIo,
  cwd: string,
): Promise<number> {
  const action = args[0];
  if (action === "--help" || action === "-h") {
    io.stdout(USAGE);
    return 0;
  }
  if (action === undefined) {
    return fail(io, "Missing 'issue' action. Expected 'list', 'view', or 'create'.");
  }

  const rest = args.slice(1);
  if (action === "list") {
    let typeArg: string | undefined;
    let stateArg: string | undefined;
    let repoArg: string | undefined;
    let configArg: string | undefined;

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--help" || arg === "-h") {
        io.stdout(USAGE);
        return 0;
      }
      if (arg === "--type") {
        const next = readNextFlagValue(rest, i, "--type");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --type value");
        }
        typeArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--state") {
        const next = readNextFlagValue(rest, i, "--state");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --state value");
        }
        stateArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--repo") {
        const next = readNextFlagValue(rest, i, "--repo");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --repo value");
        }
        repoArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--config") {
        const next = readNextFlagValue(rest, i, "--config");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --config value");
        }
        configArg = next.value;
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        return fail(io, `Unknown flag for 'issue list': ${arg}`);
      }
      return fail(io, `Unexpected positional argument for 'issue list': ${arg}`);
    }

    const res = await listIssues({
      cwd,
      ...(typeArg !== undefined ? { type: typeArg } : {}),
      ...(stateArg !== undefined ? { state: stateArg } : {}),
      ...(repoArg !== undefined ? { repoDir: repoArg } : {}),
      ...(configArg !== undefined ? { configPath: configArg } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
      ...(io.commandRunner !== undefined ? { commandRunner: io.commandRunner } : {}),
    });
    if (!res.ok) return emitForgeFailure(io, res);
    emitJson(io, res);
    return 0;
  }

  if (action === "view") {
    let numberArg: string | undefined;
    let repoArg: string | undefined;
    let configArg: string | undefined;

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--help" || arg === "-h") {
        io.stdout(USAGE);
        return 0;
      }
      if (arg === "--repo") {
        const next = readNextFlagValue(rest, i, "--repo");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --repo value");
        }
        repoArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--config") {
        const next = readNextFlagValue(rest, i, "--config");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --config value");
        }
        configArg = next.value;
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        return fail(io, `Unknown flag for 'issue view': ${arg}`);
      }
      if (numberArg !== undefined) {
        return fail(io, `Unexpected extra positional argument for 'issue view': ${arg}`);
      }
      numberArg = arg;
    }

    if (numberArg === undefined) {
      return fail(io, "Missing required positional argument: <number>");
    }

    const res = await viewIssue({
      issueNumber: numberArg,
      cwd,
      ...(repoArg !== undefined ? { repoDir: repoArg } : {}),
      ...(configArg !== undefined ? { configPath: configArg } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
      ...(io.commandRunner !== undefined ? { commandRunner: io.commandRunner } : {}),
    });
    if (!res.ok) return emitForgeFailure(io, res);
    emitJson(io, res);
    return 0;
  }

  if (action === "create") {
    let typeArg: string | undefined;
    let titleArg: string | undefined;
    let bodyArg: string | undefined;
    let bodyFileArg: string | undefined;
    let epicArg: string | undefined;
    let repoArg: string | undefined;
    let configArg: string | undefined;
    let dryRun = false;

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--help" || arg === "-h") {
        io.stdout(USAGE);
        return 0;
      }
      if (arg === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (arg === "--type") {
        const next = readNextFlagValue(rest, i, "--type");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --type value");
        }
        typeArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--title") {
        const next = readNextTextValue(rest, i, "--title");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --title value");
        }
        titleArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--body") {
        const next = readNextTextValue(rest, i, "--body");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --body value");
        }
        bodyArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--body-file") {
        const next = readNextFlagValue(rest, i, "--body-file");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --body-file value");
        }
        bodyFileArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--epic") {
        const next = readNextFlagValue(rest, i, "--epic");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --epic value");
        }
        epicArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--repo") {
        const next = readNextFlagValue(rest, i, "--repo");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --repo value");
        }
        repoArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--config") {
        const next = readNextFlagValue(rest, i, "--config");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --config value");
        }
        configArg = next.value;
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        return fail(io, `Unknown flag for 'issue create': ${arg}`);
      }
      return fail(io, `Unexpected positional argument for 'issue create': ${arg}`);
    }

    if (typeArg === undefined) {
      return fail(io, "Missing required flag: --type <epic|story|bug>");
    }
    if (titleArg === undefined) {
      return fail(io, "Missing required flag: --title <title>");
    }

    const res = await createIssue({
      type: typeArg,
      title: titleArg,
      cwd,
      dryRun,
      ...(bodyArg !== undefined ? { body: bodyArg } : {}),
      ...(bodyFileArg !== undefined ? { bodyFile: bodyFileArg } : {}),
      ...(epicArg !== undefined ? { epic: epicArg } : {}),
      ...(repoArg !== undefined ? { repoDir: repoArg } : {}),
      ...(configArg !== undefined ? { configPath: configArg } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
      ...(io.commandRunner !== undefined ? { commandRunner: io.commandRunner } : {}),
    });
    if (!res.ok) return emitForgeFailure(io, res);
    emitJson(io, res);
    return 0;
  }

  return fail(
    io,
    `Unknown 'issue' action '${action}'. Expected 'list', 'view', or 'create'.`,
  );
}

async function runPr(
  args: readonly string[],
  io: LiteCliIo,
  cwd: string,
): Promise<number> {
  const action = args[0];
  if (action === "--help" || action === "-h") {
    io.stdout(USAGE);
    return 0;
  }
  if (action === undefined) {
    return fail(io, "Missing 'pr' action. Expected 'open', 'status', or 'merge'.");
  }

  const rest = args.slice(1);
  if (action === "open") {
    let repoArg: string | undefined;
    let configArg: string | undefined;
    let branchArg: string | undefined;
    let baseArg: string | undefined;
    let titleArg: string | undefined;
    let bodyArg: string | undefined;
    let bodyFileArg: string | undefined;
    let draft: boolean | undefined;
    let dryRun = false;

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--help" || arg === "-h") {
        io.stdout(USAGE);
        return 0;
      }
      if (arg === "--draft") {
        draft = true;
        continue;
      }
      if (arg === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (arg === "--repo") {
        const next = readNextFlagValue(rest, i, "--repo");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --repo value");
        }
        repoArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--config") {
        const next = readNextFlagValue(rest, i, "--config");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --config value");
        }
        configArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--branch") {
        const next = readNextFlagValue(rest, i, "--branch");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --branch value");
        }
        branchArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--base") {
        const next = readNextFlagValue(rest, i, "--base");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --base value");
        }
        baseArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--title") {
        const next = readNextTextValue(rest, i, "--title");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --title value");
        }
        titleArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--body") {
        const next = readNextTextValue(rest, i, "--body");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --body value");
        }
        bodyArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--body-file") {
        const next = readNextFlagValue(rest, i, "--body-file");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --body-file value");
        }
        bodyFileArg = next.value;
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        return fail(io, `Unknown flag for 'pr open': ${arg}`);
      }
      return fail(io, `Unexpected positional argument for 'pr open': ${arg}`);
    }

    const res = await openPullRequest({
      cwd,
      dryRun,
      ...(repoArg !== undefined ? { repoDir: repoArg } : {}),
      ...(configArg !== undefined ? { configPath: configArg } : {}),
      ...(branchArg !== undefined ? { branch: branchArg } : {}),
      ...(baseArg !== undefined ? { baseBranch: baseArg } : {}),
      ...(titleArg !== undefined ? { title: titleArg } : {}),
      ...(bodyArg !== undefined ? { body: bodyArg } : {}),
      ...(bodyFileArg !== undefined ? { bodyFile: bodyFileArg } : {}),
      ...(draft !== undefined ? { draft } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
      ...(io.commandRunner !== undefined ? { commandRunner: io.commandRunner } : {}),
    });
    if (!res.ok) return emitForgeFailure(io, res);
    emitJson(io, res);
    return 0;
  }

  if (action === "status") {
    let refArg: string | undefined;
    let repoArg: string | undefined;
    let configArg: string | undefined;

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--help" || arg === "-h") {
        io.stdout(USAGE);
        return 0;
      }
      if (arg === "--repo") {
        const next = readNextFlagValue(rest, i, "--repo");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --repo value");
        }
        repoArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--config") {
        const next = readNextFlagValue(rest, i, "--config");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --config value");
        }
        configArg = next.value;
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        return fail(io, `Unknown flag for 'pr status': ${arg}`);
      }
      if (refArg !== undefined) {
        return fail(io, `Unexpected extra positional argument for 'pr status': ${arg}`);
      }
      refArg = arg;
    }

    if (refArg === undefined) {
      return fail(io, "Missing required positional argument: <number|branch>");
    }

    const res = await getPullRequestStatus({
      ref: refArg,
      cwd,
      ...(repoArg !== undefined ? { repoDir: repoArg } : {}),
      ...(configArg !== undefined ? { configPath: configArg } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
      ...(io.commandRunner !== undefined ? { commandRunner: io.commandRunner } : {}),
    });
    if (!res.ok) return emitForgeFailure(io, res);
    emitJson(io, res as unknown as Record<string, unknown>);
    return 0;
  }

  if (action === "merge") {
    let numberArg: string | undefined;
    let confirmHumanApproval = false;
    let verifiedShaArg: string | undefined;
    let repoArg: string | undefined;
    let configArg: string | undefined;
    let strategyArg: string | undefined;
    let keepBranch = false;
    let dryRun = false;

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === undefined) continue;
      if (arg === "--help" || arg === "-h") {
        io.stdout(USAGE);
        return 0;
      }
      if (arg === "--confirm-human-approval") {
        confirmHumanApproval = true;
        continue;
      }
      if (arg === "--keep-branch") {
        keepBranch = true;
        continue;
      }
      if (arg === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (arg === "--verified-sha") {
        const next = readNextFlagValue(rest, i, "--verified-sha");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --verified-sha value");
        }
        verifiedShaArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--strategy") {
        const next = readNextFlagValue(rest, i, "--strategy");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --strategy value");
        }
        strategyArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--repo") {
        const next = readNextFlagValue(rest, i, "--repo");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --repo value");
        }
        repoArg = next.value;
        i += 1;
        continue;
      }
      if (arg === "--config") {
        const next = readNextFlagValue(rest, i, "--config");
        if (next.error !== undefined || next.value === undefined) {
          return fail(io, next.error ?? "Invalid --config value");
        }
        configArg = next.value;
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        return fail(io, `Unknown flag for 'pr merge': ${arg}`);
      }
      if (numberArg !== undefined) {
        return fail(io, `Unexpected extra positional argument for 'pr merge': ${arg}`);
      }
      numberArg = arg;
    }

    if (numberArg === undefined) {
      return fail(io, "Missing required positional argument: <number>");
    }

    const res = await mergePullRequest({
      prNumber: numberArg,
      confirmHumanApproval,
      cwd,
      keepBranch,
      dryRun,
      ...(verifiedShaArg !== undefined ? { verifiedSha: verifiedShaArg } : {}),
      ...(strategyArg !== undefined ? { strategy: strategyArg } : {}),
      ...(repoArg !== undefined ? { repoDir: repoArg } : {}),
      ...(configArg !== undefined ? { configPath: configArg } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
      ...(io.commandRunner !== undefined ? { commandRunner: io.commandRunner } : {}),
    });
    if (!res.ok) return emitForgeFailure(io, res);
    emitJson(io, res);
    return 0;
  }

  return fail(
    io,
    `Unknown 'pr' action '${action}'. Expected 'open', 'status', or 'merge'.`,
  );
}

async function runCleanup(
  args: readonly string[],
  io: LiteCliIo,
  cwd: string,
): Promise<number> {
  let stageArg: string | undefined;
  let worktreeArg: string | undefined;
  let intoArg: string | undefined;
  let prArg: string | undefined;
  let abandoned = false;
  let configArg: string | undefined;
  let repoArg: string | undefined;
  let syncMain = false;
  let gitOnly = false;
  let orcaBinArg: string | undefined;
  let dryRun = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      io.stdout(USAGE);
      return 0;
    }
    if (arg === "--abandoned") {
      abandoned = true;
      continue;
    }
    if (arg === "--sync-main") {
      syncMain = true;
      continue;
    }
    if (arg === "--git-only") {
      gitOnly = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--stage") {
      const next = readNextFlagValue(args, i, "--stage");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --stage value");
      }
      stageArg = next.value;
      i += 1;
      continue;
    }
    if (arg === "--worktree") {
      const next = readNextFlagValue(args, i, "--worktree");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --worktree value");
      }
      worktreeArg = next.value;
      i += 1;
      continue;
    }
    if (arg === "--into") {
      const next = readNextFlagValue(args, i, "--into");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --into value");
      }
      intoArg = next.value;
      i += 1;
      continue;
    }
    if (arg === "--pr") {
      const next = readNextFlagValue(args, i, "--pr");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --pr value");
      }
      prArg = next.value;
      i += 1;
      continue;
    }
    if (arg === "--config") {
      const next = readNextFlagValue(args, i, "--config");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --config value");
      }
      configArg = next.value;
      i += 1;
      continue;
    }
    if (arg === "--repo") {
      const next = readNextFlagValue(args, i, "--repo");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --repo value");
      }
      repoArg = next.value;
      i += 1;
      continue;
    }
    if (arg === "--orca-bin") {
      const next = readNextFlagValue(args, i, "--orca-bin");
      if (next.error !== undefined || next.value === undefined) {
        return fail(io, next.error ?? "Invalid --orca-bin value");
      }
      orcaBinArg = next.value;
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return fail(io, `Unknown flag for 'cleanup': ${arg}`);
    }
    return fail(io, `Unexpected positional argument for 'cleanup': ${arg}`);
  }

  if (stageArg === undefined) {
    return fail(io, "Missing required flag: --stage <task|feature>");
  }
  if (worktreeArg === undefined) {
    return fail(io, "Missing required flag: --worktree <path>");
  }

  const res = await cleanupWorktree({
    stage: stageArg,
    worktreePath: worktreeArg,
    cwd,
    abandoned,
    syncMain,
    gitOnly,
    dryRun,
    ...(intoArg !== undefined ? { into: intoArg } : {}),
    ...(prArg !== undefined ? { prNumber: prArg } : {}),
    ...(configArg !== undefined ? { configPath: configArg } : {}),
    ...(repoArg !== undefined ? { repoDir: repoArg } : {}),
    ...(orcaBinArg !== undefined ? { orcaBin: orcaBinArg } : {}),
    ...(io.env !== undefined ? { env: io.env } : {}),
    ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
    ...(io.commandRunner !== undefined ? { commandRunner: io.commandRunner } : {}),
  });
  if (!res.ok) return emitForgeFailure(io, res);
  emitJson(io, res as unknown as Record<string, unknown>);
  return 0;
}

export async function runLiteCli(
  argv: readonly string[],
  io: LiteCliIo = DEFAULT_IO,
): Promise<number> {
  const cwd = io.cwd ?? process.cwd();

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i]?.trim().length === 0) {
      return fail(io, `Empty argument at position ${i} is not allowed`);
    }
  }

  const command = argv[0];
  if (command === undefined || command === "--help" || command === "-h") {
    io.stdout(USAGE);
    return 0;
  }

  const rest = argv.slice(1);
  switch (command) {
    case "init":
      return runInit(rest, io, cwd);
    case "validate":
      return runValidate(rest, io, cwd);
    case "plan-check":
      return runPlanCheck(rest, io, cwd);
    case "issue":
      return await runIssue(rest, io, cwd);
    case "pr":
      return await runPr(rest, io, cwd);
    case "cleanup":
      return await runCleanup(rest, io, cwd);
    default:
      return fail(
        io,
        `Unknown subcommand '${command}'. Run 'urwork-lite --help' for usage.`,
      );
  }
}

function isExecutedDirectly(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  try {
    return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(invoked) === fileURLToPath(import.meta.url);
  }
}

if (isExecutedDirectly()) {
  runLiteCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
