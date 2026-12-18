#!/usr/bin/env node
import {
  lstatSync,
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
import {
  createDefaultLiteConfig,
  DEFAULT_LITE_CONFIG_FILENAME,
  DEFAULT_MAX_PARALLEL_WORKERS,
  validateLiteConfig,
} from "./config.ts";
import type { UrworkLiteConfig } from "./config.ts";

export interface LiteCliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly cwd?: string;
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
  urwork-lite --help | -h

Subcommands:
  init        Create .urwork-lite.json and install ${DEFAULT_LITE_SKILL_REL_PATH} (atomic write, fail-closed)
  validate    Validate .urwork-lite.json schema, role models, and cross-family review separation
  plan-check  Validate SMART backlog DAG, block cycles/intra-wave file overlaps, and emit batches`;

function quotePosixSingle(value: string): string {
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

function inspectPathNoSymlink(
  targetPath: string,
): {
  readonly exists: boolean;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
  readonly error?: string;
} {
  try {
    const stat = lstatSync(targetPath);
    return {
      exists: true,
      isFile: stat.isFile(),
      isDirectory: stat.isDirectory(),
      isSymlink: stat.isSymbolicLink(),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return {
        exists: false,
        isFile: false,
        isDirectory: false,
        isSymlink: false,
      };
    }
    return {
      exists: false,
      isFile: false,
      isDirectory: false,
      isSymlink: false,
      error: `Failed to inspect '${targetPath}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function readJsonFileStrict(
  filePath: string,
): { readonly data?: unknown; readonly error?: string } {
  const info = inspectPathNoSymlink(filePath);
  if (info.error !== undefined) {
    return { error: info.error };
  }
  if (!info.exists) {
    return { error: `File not found: ${filePath}` };
  }
  if (info.isSymlink) {
    return { error: `Refusing to read symlinked file: ${filePath}` };
  }
  if (!info.isFile) {
    return { error: `Expected a regular file: ${filePath}` };
  }

  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      error: `Failed to read '${filePath}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  try {
    return { data: JSON.parse(content) as unknown };
  } catch (err) {
    return {
      error: `Invalid JSON in '${filePath}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }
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

export function runLiteCli(
  argv: readonly string[],
  io: LiteCliIo = DEFAULT_IO,
): number {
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
  process.exitCode = runLiteCli(process.argv.slice(2));
}
