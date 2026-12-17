import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, parse, relative, resolve } from "node:path";
import {
  defaultBuiltinGiteaRunner,
  type BuiltinGiteaCommandRunner,
} from "./forge/gitea-bootstrap.ts";
import {
  defaultOrcaRunner,
  inspectOrcaEnvironment,
  resolveOrcaBinary,
  type OrcaCommandOutput,
  type OrcaCommandRunner,
} from "./orca-driver.ts";
import {
  isOrcaFailure,
  resolveOrcaBotFolder,
  resolveOrcaBotsDir,
} from "./orca-installer.ts";
import { readLeaseState, resolveUrworkHome } from "./state-store.ts";

export const URWORK_GITEA_PURGE_CONFIRM_PHRASE = "DELETE-GITEA-DATA";

const GITEA_CONTAINER_NAME = "urwork-gitea";
const GITEA_VOLUMES = ["urwork_gitea_data", "urwork_gitea_config"] as const;

const PROTECTED_BOT_FILENAMES = new Set([
  "bot.json",
  "AGENTS.md",
  "CLAUDE.md",
  "MEMORY.md",
]);

const BASE_PRESTAGED_FILENAMES = new Set([
  ".urwork-projection.json",
  "SOUL.md",
  "MEMORY.urwork-projected.md",
]);

const LIVE_BOT_CLEANUP_FILES = [
  ".urwork-projection.json",
  "MEMORY.urwork-projected.md",
] as const;

export interface UninstallGiteaPurgeInfo {
  readonly composeFilePath: string;
  readonly containerName: string;
  readonly volumes: readonly string[];
}

export interface UninstallUrworkOptions {
  readonly repoRoot: string;
  readonly urworkHome?: string;
  readonly orcaBotsDir?: string;
  readonly environment?: string;
  readonly orcaBin?: string;
  readonly composeFilePath?: string;
  readonly dryRun?: boolean;
  readonly skipGitea?: boolean;
  readonly purgeGiteaData?: boolean;
  readonly confirmPurgeGiteaData?: (
    info: UninstallGiteaPurgeInfo,
  ) => Promise<boolean>;
  readonly orcaRunner?: OrcaCommandRunner;
  readonly dockerRunner?: BuiltinGiteaCommandRunner;
  readonly env?: NodeJS.ProcessEnv;
}

export type UninstallGiteaAction =
  | "skipped_flag"
  | "skipped_invalid_config"
  | "skipped_no_config"
  | "skipped_disabled"
  | "skipped_remote"
  | "skipped_missing_compose"
  | "skipped_docker_unavailable"
  | "dry_run_down"
  | "dry_run_down_purge_volumes"
  | "down_volumes_preserved"
  | "down_volumes_purged"
  | "failed";

export interface UninstallGiteaReport {
  readonly mode: string | null;
  readonly baseUrl: string | null;
  readonly composeFilePath: string;
  readonly containerName: string;
  readonly volumes: readonly string[];
  readonly action: UninstallGiteaAction;
  readonly volumesPurged: boolean;
  readonly detail?: string;
}

export interface UninstallOrcaBotReport {
  readonly botName: string;
  readonly role?: string;
  readonly botDir: string;
  readonly registeredInOrca: boolean;
  readonly hasBotJson: boolean;
  readonly isLiveBot: boolean;
  readonly mcpAction:
    | "skipped_not_registered"
    | "skipped_orca_unreachable"
    | "planned_unbind"
    | "unbound"
    | "already_unbound"
    | "failed";
  readonly folderAction:
    | "preserved_live_bot"
    | "removed_prestaged_dir"
    | "planned_remove_prestaged_dir"
    | "cleaned_projection_files_only"
    | "planned_clean_projection_files_only"
    | "skipped_symlink"
    | "skipped_unsafe_path"
    | "not_found";
  readonly removedFiles: readonly string[];
  readonly plannedFiles: readonly string[];
}

export interface UninstallOrcaAutomationReport {
  readonly id: string;
  readonly name: string;
  readonly action: "planned_remove" | "removed" | "failed";
}

export interface UninstallOrcaReport {
  readonly reachable: boolean;
  readonly botsDir: string;
  readonly bots: readonly UninstallOrcaBotReport[];
  readonly automations: readonly UninstallOrcaAutomationReport[];
}

export interface UninstallRepoActiveLease {
  readonly leaseId: string;
  readonly roleId: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly dispatchId?: string;
}

export interface UninstallRepoReport {
  readonly repoRoot: string;
  readonly activeLeases: readonly UninstallRepoActiveLease[];
  readonly secondaryWorktrees: readonly string[];
  readonly removedPaths: readonly string[];
  readonly plannedPaths: readonly string[];
  readonly skippedPaths: readonly string[];
}

export interface UninstallHomeCleanupReport {
  readonly urworkHome: string;
  readonly removedPaths: readonly string[];
  readonly plannedPaths: readonly string[];
  readonly skippedPaths: readonly string[];
  readonly homeDirRemoved: boolean;
  readonly homeDirPlannedRemove: boolean;
}

export interface UninstallUrworkReport {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly urworkHome: string;
  readonly orcaBotsDir: string;
  readonly environment: string;
  readonly gitea: UninstallGiteaReport;
  readonly orca: UninstallOrcaReport;
  readonly repos: readonly UninstallRepoReport[];
  readonly homeCleanup: UninstallHomeCleanupReport;
  readonly warnings: readonly string[];
  readonly manualActions: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryLstat(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
}

function isSymlinkPath(targetPath: string): boolean {
  const st = tryLstat(targetPath);
  return st !== null && st.isSymbolicLink();
}

function canonicalizeIfExists(targetPath: string): string {
  const abs = resolve(targetPath);
  if (!existsSync(abs)) return abs;
  try {
    return typeof realpathSync.native === "function"
      ? realpathSync.native(abs)
      : realpathSync(abs);
  } catch {
    return abs;
  }
}

function isSameFilesystemNode(pathA: string, pathB: string): boolean {
  try {
    const stA = statSync(pathA);
    const stB = statSync(pathB);
    return stA.dev === stB.dev && stA.ino === stB.ino;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    return false;
  }
}

function isRelativeInside(rel: string): boolean {
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !isAbsolute(rel)
  );
}

function pathContainsOrEquals(dirPath: string, candidatePath: string): boolean {
  const absDir = resolve(dirPath);
  const absCandidate = resolve(candidatePath);
  if (absCandidate === absDir) return true;

  const canonicalDir = canonicalizeIfExists(absDir);
  const canonicalCandidate = canonicalizeIfExists(absCandidate);
  if (canonicalCandidate === canonicalDir) return true;
  if (isRelativeInside(relative(canonicalDir, canonicalCandidate))) {
    return true;
  }

  if (isRelativeInside(relative(absDir, absCandidate))) {
    return true;
  }

  if (existsSync(absDir)) {
    let current = absCandidate;
    while (true) {
      if (isSameFilesystemNode(absDir, current)) {
        return true;
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  return false;
}

function hasSymlinkInChain(
  baseDir: string,
  relativeSegments: readonly string[],
): string | null {
  if (isSymlinkPath(baseDir)) return baseDir;
  let current = baseDir;
  for (const segment of relativeSegments) {
    current = resolve(current, segment);
    if (isSymlinkPath(current)) return current;
  }
  return null;
}

function isStrictSubpath(parentDir: string, childDir: string): boolean {
  const canonicalParent = canonicalizeIfExists(parentDir);
  const canonicalChild = canonicalizeIfExists(childDir);
  const rel = relative(canonicalParent, canonicalChild);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function validateBotDirContainment(
  botsDir: string,
  candidateDir: string,
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "symlink" | "outside";
      readonly detail: string;
    } {
  if (isSymlinkPath(botsDir)) {
    return {
      ok: false,
      reason: "symlink",
      detail: `Refusing to access bot folder '${candidateDir}' because Orca bots directory '${botsDir}' is a symbolic link.`,
    };
  }
  const absBotsDir = resolve(botsDir);
  const absCandidate = resolve(candidateDir);
  const rel = relative(absBotsDir, absCandidate);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return {
      ok: false,
      reason: "outside",
      detail: `Refusing to access bot folder '${absCandidate}' outside Orca bots directory '${absBotsDir}'.`,
    };
  }
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  const sym = hasSymlinkInChain(absBotsDir, segments);
  if (sym !== null) {
    return {
      ok: false,
      reason: "symlink",
      detail: `Skipped bot folder '${absCandidate}' because symbolic link was encountered at '${sym}'.`,
    };
  }
  if (existsSync(absCandidate) && !isStrictSubpath(botsDir, candidateDir)) {
    return {
      ok: false,
      reason: "outside",
      detail: `Refusing to access bot folder '${absCandidate}' outside Orca bots directory '${absBotsDir}'.`,
    };
  }
  return { ok: true };
}

export function assertSafeUrworkHome(
  homeDir: string,
  userHomeOverride?: string,
): string {
  const absHome = resolve(homeDir);
  const userHome = resolve(userHomeOverride ?? homedir());

  const homeLstat = tryLstat(absHome);
  if (homeLstat?.isSymbolicLink()) {
    throw new Error(
      `Refusing to uninstall from symbolic link URWORK_HOME '${absHome}' (fail-closed).`,
    );
  }

  const canonicalHome = canonicalizeIfExists(absHome);
  const canonicalUserHome = canonicalizeIfExists(userHome);
  const absRoot = parse(absHome).root;
  const canonicalRoot = parse(canonicalHome).root;

  const caseInsensitive =
    process.platform === "darwin" || process.platform === "win32";
  const samePath = (a: string, b: string): boolean =>
    a === b || (caseInsensitive && a.toLowerCase() === b.toLowerCase());

  if (
    samePath(absHome, absRoot) ||
    samePath(canonicalHome, canonicalRoot) ||
    samePath(absHome, userHome) ||
    samePath(canonicalHome, canonicalUserHome) ||
    isSameFilesystemNode(absHome, absRoot) ||
    isSameFilesystemNode(absHome, userHome)
  ) {
    throw new Error(
      `Refusing to uninstall from unsafe URWORK_HOME '${absHome}' (matches filesystem root or user home directory).`,
    );
  }

  return absHome;
}

export function isLocalDockerEndpoint(endpoint: string): boolean {
  const trimmed = endpoint.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("unix://")) {
    return trimmed.slice("unix://".length).trim().length > 0;
  }
  if (/^npipe:\/\/(?:\/\/\.)?\/pipe\/.+$/i.test(trimmed)) {
    return true;
  }
  if (
    lower.startsWith("tcp://") ||
    lower.startsWith("http://") ||
    lower.startsWith("https://")
  ) {
    const normalized = `http://${trimmed.slice(trimmed.indexOf("://") + 3)}`;
    let parsed: URL;
    try {
      parsed = new URL(normalized);
    } catch {
      return false;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]"
    );
  }
  return false;
}

export function isLoopbackGiteaUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]"
  );
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isOrcaToolNotFound(out: OrcaCommandOutput): boolean {
  const parsed =
    parseJsonObjectSafe(out.stdout) ?? parseJsonObjectSafe(out.stderr);
  const errObj = parsed && isRecord(parsed.error) ? parsed.error : undefined;
  const code = typeof errObj?.code === "string" ? errObj.code : "";
  const msg = typeof errObj?.message === "string" ? errObj.message : "";
  const combined = `${code}\n${msg}\n${out.stdout}\n${out.stderr}`;
  return /not_found|toolNotFound|not found|does not have|no tool named/i.test(
    combined,
  );
}

interface DiscoveredBotCandidate {
  botName: string;
  role?: string;
  botDir: string;
  hasProjectionMeta: boolean;
  projectionFiles: string[];
  unsafeContainment?: boolean;
}

function readBotJsonInfo(botDir: string): {
  readonly hasBotJson: boolean;
  readonly id?: string;
  readonly name?: string;
} {
  const botJsonPath = resolve(botDir, "bot.json");
  const st = tryLstat(botJsonPath);
  if (!st || st.isSymbolicLink()) {
    return { hasBotJson: st !== null };
  }
  try {
    const parsed = parseJsonObjectSafe(readFileSync(botJsonPath, "utf8"));
    const id =
      typeof parsed?.id === "string" && parsed.id.trim().length > 0
        ? parsed.id.trim()
        : undefined;
    const name =
      typeof parsed?.name === "string" && parsed.name.trim().length > 0
        ? parsed.name.trim()
        : undefined;
    return {
      hasBotJson: true,
      ...(id !== undefined ? { id } : {}),
      ...(name !== undefined ? { name } : {}),
    };
  } catch {
    return { hasBotJson: true };
  }
}

function readProjectionMeta(botDir: string): {
  readonly exists: boolean;
  readonly isSymlink: boolean;
  readonly botName?: string;
  readonly role?: string;
  readonly files: string[];
} {
  const metaPath = resolve(botDir, ".urwork-projection.json");
  const st = tryLstat(metaPath);
  if (!st) {
    return { exists: false, isSymlink: false, files: [] };
  }
  if (st.isSymbolicLink()) {
    return { exists: true, isSymlink: true, files: [] };
  }
  try {
    const parsed = parseJsonObjectSafe(readFileSync(metaPath, "utf8"));
    const botName =
      typeof parsed?.botName === "string" && parsed.botName.trim().length > 0
        ? parsed.botName.trim()
        : undefined;
    const role =
      typeof parsed?.role === "string" && parsed.role.trim().length > 0
        ? parsed.role.trim()
        : undefined;
    const files = Array.isArray(parsed?.files)
      ? parsed.files.filter((f): f is string => typeof f === "string")
      : [];
    return {
      exists: true,
      isSymlink: false,
      ...(botName !== undefined ? { botName } : {}),
      ...(role !== undefined ? { role } : {}),
      files,
    };
  } catch {
    return { exists: true, isSymlink: false, files: [] };
  }
}

function listSecondaryGitWorktrees(canonicalRepoRoot: string): string[] {
  const gitMarker = resolve(canonicalRepoRoot, ".git");
  const gitSt = tryLstat(gitMarker);
  if (!gitSt || gitSt.isSymbolicLink()) {
    return [];
  }
  try {
    const stdout = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: canonicalRepoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const secondary: string[] = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      if (!rawLine.startsWith("worktree ")) continue;
      const wtRaw = rawLine.slice("worktree ".length).trim();
      if (!wtRaw) continue;
      const canonicalWt = canonicalizeIfExists(wtRaw);
      if (canonicalWt !== canonicalRepoRoot) {
        secondary.push(canonicalWt);
      }
    }
    return secondary;
  } catch {
    return [];
  }
}

export async function uninstallUrwork(
  opts: UninstallUrworkOptions,
): Promise<UninstallUrworkReport> {
  const dryRun = opts.dryRun ?? false;
  const skipGitea = opts.skipGitea ?? false;
  const purgeGiteaData = opts.purgeGiteaData ?? false;
  const orcaRunner = opts.orcaRunner ?? defaultOrcaRunner;
  const dockerRunner = opts.dockerRunner ?? defaultBuiltinGiteaRunner;
  const env = opts.env ?? process.env;
  const warnings: string[] = [];
  const manualActions: string[] = [];

  // Phase 0: Fail-closed URWORK_HOME validation & safe config/registry load
  const urworkHome = assertSafeUrworkHome(resolveUrworkHome(opts.urworkHome));
  const absRepoRoot = resolve(opts.repoRoot);
  const composeFilePath = resolve(
    opts.composeFilePath ??
      resolve(absRepoRoot, "infra/gitea/docker-compose.yml"),
  );

  let rawConfig: Record<string, unknown> | null = null;
  let configInvalid = false;
  const configPath = resolve(urworkHome, "config.json");
  const configSt = tryLstat(configPath);
  if (configSt) {
    if (configSt.isSymbolicLink()) {
      configInvalid = true;
      warnings.push(
        `Refusing to read symbolic link '${configPath}'; skipping local Gitea teardown.`,
      );
    } else {
      try {
        const parsed = parseJsonObjectSafe(readFileSync(configPath, "utf8"));
        if (!parsed) {
          configInvalid = true;
          warnings.push(
            `Malformed JSON in '${configPath}'; skipping local Gitea teardown.`,
          );
        } else {
          rawConfig = parsed;
        }
      } catch (err) {
        configInvalid = true;
        warnings.push(
          `Failed to read '${configPath}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  const registryRepoPaths: string[] = [];
  const projectsPath = resolve(urworkHome, "projects.json");
  const projectsSt = tryLstat(projectsPath);
  if (projectsSt) {
    if (projectsSt.isSymbolicLink()) {
      warnings.push(`Refusing to read symbolic link '${projectsPath}'.`);
    } else {
      try {
        const parsed = JSON.parse(readFileSync(projectsPath, "utf8")) as unknown;
        if (!Array.isArray(parsed)) {
          warnings.push(`Malformed project registry in '${projectsPath}' (expected JSON array).`);
        } else {
          for (const item of parsed) {
            if (
              isRecord(item) &&
              typeof item.repoPath === "string" &&
              item.repoPath.trim().length > 0
            ) {
              registryRepoPaths.push(item.repoPath.trim());
            }
          }
        }
      } catch (err) {
        warnings.push(
          `Malformed JSON in '${projectsPath}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  const configHost =
    rawConfig && isRecord(rawConfig.host) ? rawConfig.host : undefined;
  const configHostEnv =
    typeof configHost?.environment === "string" &&
    configHost.environment.trim().length > 0
      ? configHost.environment.trim()
      : undefined;
  const configHostBotsDir =
    typeof configHost?.orcaBotsDir === "string" &&
    configHost.orcaBotsDir.trim().length > 0
      ? configHost.orcaBotsDir.trim()
      : undefined;

  const environment =
    opts.environment && opts.environment.trim().length > 0
      ? opts.environment.trim()
      : (configHostEnv ?? "local");
  const orcaBotsDir = resolveOrcaBotsDir(
    opts.orcaBotsDir ?? configHostBotsDir,
  );
  const orcaBin = resolveOrcaBinary(opts.orcaBin);

  // Phase 1: Local vs. Remote Gitea double-check
  const rawForge =
    rawConfig && isRecord(rawConfig.forge) ? rawConfig.forge : undefined;
  const forgeProvider =
    typeof rawForge?.provider === "string" ? rawForge.provider.trim() : null;
  const forgeMode =
    typeof rawForge?.mode === "string" ? rawForge.mode.trim() : null;
  const forgeBaseUrl =
    typeof rawForge?.baseUrl === "string" && rawForge.baseUrl.trim().length > 0
      ? rawForge.baseUrl.trim()
      : null;

  const buildGiteaReport = (
    action: UninstallGiteaAction,
    volumesPurged: boolean,
    detail?: string,
  ): UninstallGiteaReport => ({
    mode: forgeMode,
    baseUrl: forgeBaseUrl,
    composeFilePath,
    containerName: GITEA_CONTAINER_NAME,
    volumes: GITEA_VOLUMES,
    action,
    volumesPurged,
    ...(detail !== undefined ? { detail } : {}),
  });

  const runLocalDockerTeardown = async (): Promise<UninstallGiteaReport> => {
    const dockerHost = env.DOCKER_HOST?.trim() ?? "";
    let dockerPrefixArgs: string[] = [];

    if (dockerHost.length > 0) {
      if (!isLocalDockerEndpoint(dockerHost)) {
        const msg = `Configured DOCKER_HOST '${dockerHost}' points to a non-local Docker daemon; refusing to touch Docker Gitea.`;
        warnings.push(msg);
        return buildGiteaReport("skipped_remote", false, msg);
      }
    } else {
      const ctxOut = await dockerRunner("docker", [
        "context",
        "inspect",
        "--format",
        "{{.Name}}\t{{.Endpoints.docker.Host}}",
      ]);
      const firstLine = ctxOut.stdout
        .split(/\r?\n/)
        .find((line) => line.trim().length > 0);
      const tabParts = firstLine ? firstLine.split("\t") : [];
      const ctxName = tabParts[0]?.trim() ?? "";
      const ctxEndpoint = tabParts[1]?.trim() ?? "";
      if (ctxOut.exitCode !== 0 || !ctxName || !ctxEndpoint) {
        const msg = `Could not inspect active Docker context; skipped stopping local Gitea container (${ctxOut.stderr.trim() || ctxOut.stdout.trim() || `exit ${ctxOut.exitCode}`}).`;
        warnings.push(msg);
        return buildGiteaReport("skipped_docker_unavailable", false, msg);
      }
      if (!isLocalDockerEndpoint(ctxEndpoint)) {
        const msg = `Active Docker context '${ctxName}' points to non-local endpoint '${ctxEndpoint}'; refusing to touch Docker Gitea.`;
        warnings.push(msg);
        return buildGiteaReport("skipped_remote", false, msg);
      }
      dockerPrefixArgs = ["--context", ctxName];
    }

    const infoOut = await dockerRunner("docker", [
      ...dockerPrefixArgs,
      "info",
    ]);
    if (infoOut.exitCode !== 0) {
      const msg = `Docker daemon unavailable; skipped stopping local Gitea container (${infoOut.stderr || infoOut.stdout || `exit ${infoOut.exitCode}`}).`;
      warnings.push(msg);
      return buildGiteaReport("skipped_docker_unavailable", false, msg);
    }

    const shouldPurge = opts.confirmPurgeGiteaData
      ? await opts.confirmPurgeGiteaData({
          composeFilePath,
          containerName: GITEA_CONTAINER_NAME,
          volumes: GITEA_VOLUMES,
        })
      : Boolean(purgeGiteaData);
    const downArgs = shouldPurge
      ? [...dockerPrefixArgs, "compose", "-f", composeFilePath, "down", "-v"]
      : [...dockerPrefixArgs, "compose", "-f", composeFilePath, "down"];
    const downOut = await dockerRunner(
      "docker",
      downArgs,
      dirname(composeFilePath),
    );
    if (downOut.exitCode === 0) {
      return buildGiteaReport(
        shouldPurge ? "down_volumes_purged" : "down_volumes_preserved",
        shouldPurge,
      );
    }
    const detail =
      downOut.stderr.trim() ||
      downOut.stdout.trim() ||
      `exit ${downOut.exitCode}`;
    warnings.push(`docker compose down failed for local Gitea: ${detail}`);
    return buildGiteaReport("failed", false, detail);
  };

  let giteaReport: UninstallGiteaReport;
  if (skipGitea) {
    giteaReport = buildGiteaReport(
      "skipped_flag",
      false,
      "Skipped by --skip-gitea",
    );
  } else if (configInvalid) {
    giteaReport = buildGiteaReport(
      "skipped_invalid_config",
      false,
      "config.json is invalid or a symlink; refusing to assume local-docker Gitea",
    );
  } else if (!rawConfig) {
    giteaReport = buildGiteaReport(
      "skipped_no_config",
      false,
      "No config.json found; skipping Docker Gitea teardown",
    );
  } else if (forgeProvider === "none") {
    giteaReport = buildGiteaReport(
      "skipped_disabled",
      false,
      "Forge provider is 'none' in config.json",
    );
  } else if (forgeProvider !== "gitea") {
    giteaReport = buildGiteaReport(
      "skipped_invalid_config",
      false,
      `Forge provider '${forgeProvider ?? "missing"}' is not 'gitea'; refusing to touch Docker Gitea`,
    );
  } else if (forgeMode === "disabled") {
    giteaReport = buildGiteaReport(
      "skipped_disabled",
      false,
      "Forge is disabled in config.json",
    );
  } else if (forgeMode === "remote") {
    giteaReport = buildGiteaReport(
      "skipped_remote",
      false,
      "Forge mode is 'remote'; external/remote Gitea left untouched",
    );
  } else if (forgeMode !== "local-docker") {
    giteaReport = buildGiteaReport(
      "skipped_invalid_config",
      false,
      `Forge mode '${forgeMode ?? "missing"}' is not 'local-docker'; refusing to touch Docker Gitea`,
    );
  } else if (forgeBaseUrl === null) {
    const reason =
      "Configured local-docker forge.baseUrl is missing, blank, or non-string; refusing to touch Docker Gitea.";
    warnings.push(reason);
    giteaReport = buildGiteaReport("skipped_invalid_config", false, reason);
  } else if (!isLoopbackGiteaUrl(forgeBaseUrl)) {
    giteaReport = buildGiteaReport(
      "skipped_remote",
      false,
      `Configured forge.baseUrl '${forgeBaseUrl}' is not a loopback address; refusing to touch Docker Gitea`,
    );
  } else {
    const composeSymlink =
      isSymlinkPath(composeFilePath) ||
      isSymlinkPath(dirname(composeFilePath)) ||
      (!opts.composeFilePath &&
        hasSymlinkInChain(absRepoRoot, [
          "infra",
          "gitea",
          "docker-compose.yml",
        ]) !== null);
    if (composeSymlink || !existsSync(composeFilePath)) {
      const reason = composeSymlink
        ? `Refusing to use symbolic link compose path '${composeFilePath}'.`
        : `Local Gitea compose file not found at '${composeFilePath}'.`;
      warnings.push(reason);
      giteaReport = buildGiteaReport("skipped_missing_compose", false, reason);
    } else if (dryRun) {
      giteaReport = buildGiteaReport(
        purgeGiteaData ? "dry_run_down_purge_volumes" : "dry_run_down",
        false,
        purgeGiteaData
          ? "Dry-run: would stop local Gitea container and purge Docker volumes (-v)"
          : "Dry-run: would stop local Gitea container while preserving Docker volumes",
      );
    } else {
      giteaReport = await runLocalDockerTeardown();
    }
  }

  // Phase 2: Orca Bots, MCP unbinding & urwork-* Automations
  const doctor = await inspectOrcaEnvironment({
    orcaBin,
    environment,
    runner: orcaRunner,
  });
  const localLiveBots = doctor.bots.filter((b) => b.isLocalToEnvironment);
  const liveBotIds = new Set(localLiveBots.map((b) => b.id));

  const discovered: DiscoveredBotCandidate[] = [];
  const byCanonicalDir = new Map<string, DiscoveredBotCandidate>();
  const byLowerName = new Map<string, DiscoveredBotCandidate>();

  const registerCandidate = (candidate: DiscoveredBotCandidate): void => {
    const canonicalDir = candidate.unsafeContainment
      ? resolve(candidate.botDir)
      : canonicalizeIfExists(candidate.botDir);
    const lowerName = candidate.botName.trim().toLowerCase();
    let existing = byCanonicalDir.get(canonicalDir);
    if (!existing) {
      const byName = byLowerName.get(lowerName);
      if (
        byName &&
        !candidate.unsafeContainment &&
        !byName.unsafeContainment
      ) {
        const existingCanonicalDir = canonicalizeIfExists(byName.botDir);
        const bothExistDistinct =
          existingCanonicalDir !== canonicalDir &&
          existsSync(existingCanonicalDir) &&
          existsSync(canonicalDir);
        if (!bothExistDistinct) {
          existing = byName;
        }
      }
    }
    if (existing) {
      if (!existing.role && candidate.role) {
        existing.role = candidate.role;
      }
      if (!existing.hasProjectionMeta && candidate.hasProjectionMeta) {
        existing.hasProjectionMeta = true;
        existing.projectionFiles = candidate.projectionFiles;
      }
      return;
    }
    discovered.push(candidate);
    byCanonicalDir.set(canonicalDir, candidate);
    if (!candidate.unsafeContainment && !byLowerName.has(lowerName)) {
      byLowerName.set(lowerName, candidate);
    }
  };

  const botsDirIsSymlink = isSymlinkPath(orcaBotsDir);
  if (botsDirIsSymlink) {
    warnings.push(
      `Refusing to traverse symbolic link Orca bots directory '${orcaBotsDir}'.`,
    );
  } else if (existsSync(orcaBotsDir)) {
    try {
      const scannedCandidates: {
        readonly candidate: DiscoveredBotCandidate;
        readonly hasBotJson: boolean;
      }[] = [];
      for (const entry of readdirSync(orcaBotsDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const candidateDir = resolve(orcaBotsDir, entry.name);
        if (!validateBotDirContainment(orcaBotsDir, candidateDir).ok) continue;
        const meta = readProjectionMeta(candidateDir);
        if (!meta.exists || meta.isSymlink) {
          if (meta.isSymlink) {
            warnings.push(
              `Skipped symbolic link '.urwork-projection.json' inside '${candidateDir}'.`,
            );
          }
          continue;
        }
        const botJsonInfo = readBotJsonInfo(candidateDir);
        const botName = meta.botName ?? botJsonInfo.name ?? entry.name;
        scannedCandidates.push({
          hasBotJson: botJsonInfo.hasBotJson,
          candidate: {
            botName,
            ...(meta.role !== undefined ? { role: meta.role } : {}),
            botDir: candidateDir,
            hasProjectionMeta: true,
            projectionFiles: meta.files,
          },
        });
      }
      scannedCandidates.sort(
        (a, b) => Number(b.hasBotJson) - Number(a.hasBotJson),
      );
      for (const item of scannedCandidates) {
        registerCandidate(item.candidate);
      }
    } catch (err) {
      warnings.push(
        `Failed to scan Orca bots directory '${orcaBotsDir}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const rawBots =
    rawConfig && isRecord(rawConfig.bots) ? rawConfig.bots : undefined;
  if (rawBots) {
    for (const role of ["advisor", "coordinator", "lead", "pmo"] as const) {
      const slot = rawBots[role];
      if (
        !isRecord(slot) ||
        slot.enabled !== true ||
        typeof slot.name !== "string" ||
        slot.name.trim().length === 0
      ) {
        continue;
      }
      const slotName = slot.name.trim();
      const slotDir = botsDirIsSymlink
        ? resolve(orcaBotsDir, slotName)
        : resolveOrcaBotFolder(orcaBotsDir, slotName, liveBotIds);
      const containment = validateBotDirContainment(orcaBotsDir, slotDir);
      const meta: ReturnType<typeof readProjectionMeta> =
        containment.ok && existsSync(slotDir)
          ? readProjectionMeta(slotDir)
          : { exists: false, isSymlink: false, files: [] };
      registerCandidate({
        botName: slotName,
        role,
        botDir: slotDir,
        hasProjectionMeta: meta.exists && !meta.isSymlink,
        projectionFiles: meta.files,
        ...(!containment.ok ? { unsafeContainment: true } : {}),
      });
    }
  }

  const botReports: UninstallOrcaBotReport[] = [];
  for (const candidate of discovered) {
    const containment = validateBotDirContainment(
      orcaBotsDir,
      candidate.botDir,
    );
    const botDirExists = containment.ok && existsSync(candidate.botDir);
    const botJsonInfo: ReturnType<typeof readBotJsonInfo> = botDirExists
      ? readBotJsonInfo(candidate.botDir)
      : { hasBotJson: false };

    let liveMatch: (typeof localLiveBots)[number] | undefined;
    if (containment.ok) {
      if (botJsonInfo.id !== undefined) {
        liveMatch = localLiveBots.find((b) => b.id === botJsonInfo.id);
      } else {
        const lookupName = (botJsonInfo.name ?? candidate.botName)
          .trim()
          .toLowerCase();
        liveMatch = localLiveBots.find(
          (b) => b.name.trim().toLowerCase() === lookupName,
        );
      }
    }
    const registeredInOrca = Boolean(liveMatch);
    const targetBotName =
      liveMatch?.name ?? botJsonInfo.name ?? candidate.botName;
    const isLiveBot = registeredInOrca || botJsonInfo.hasBotJson;

    let mcpAction: UninstallOrcaBotReport["mcpAction"];
    if (!registeredInOrca) {
      mcpAction = "skipped_not_registered";
    } else if (!doctor.reachable) {
      mcpAction = "skipped_orca_unreachable";
    } else if (dryRun) {
      mcpAction = "planned_unbind";
    } else {
      const rmOut = await orcaRunner(orcaBin, [
        "bot",
        "tools",
        "rm",
        "urwork",
        "--bot",
        targetBotName,
        "--environment",
        environment,
        "--json",
      ]);
      if (!isOrcaFailure(rmOut)) {
        mcpAction = "unbound";
      } else if (isOrcaToolNotFound(rmOut)) {
        mcpAction = "already_unbound";
      } else {
        mcpAction = "failed";
        warnings.push(
          `orca bot tools rm urwork failed for '${targetBotName}': ${rmOut.stderr || rmOut.stdout}`,
        );
      }
    }

    const removedFiles: string[] = [];
    const plannedFiles: string[] = [];
    let folderAction: UninstallOrcaBotReport["folderAction"];

    const cleanProjectionFilesOnly = () => {
      for (const fileName of LIVE_BOT_CLEANUP_FILES) {
        const filePath = resolve(candidate.botDir, fileName);
        if (isSymlinkPath(filePath)) {
          warnings.push(
            `Skipped symbolic link '${filePath}' inside bot directory '${candidate.botDir}'.`,
          );
          continue;
        }
        if (tryLstat(filePath) !== null) {
          if (dryRun) {
            plannedFiles.push(filePath);
          } else {
            rmSync(filePath, { force: true });
            removedFiles.push(filePath);
          }
        }
      }
    };

    if (!containment.ok) {
      folderAction =
        containment.reason === "symlink"
          ? "skipped_symlink"
          : "skipped_unsafe_path";
      if (!botsDirIsSymlink) {
        warnings.push(containment.detail);
      }
    } else if (!botDirExists) {
      folderAction = "not_found";
      if (isLiveBot) {
        manualActions.push(
          `Delete live Orca bot '${targetBotName}' manually from Orca's sidebar Bots UI if you no longer need it.`,
        );
      }
    } else if (isLiveBot) {
      cleanProjectionFilesOnly();
      folderAction = "preserved_live_bot";
      manualActions.push(
        `Delete live Orca bot '${targetBotName}' manually from Orca's sidebar Bots UI if you no longer need it (folder preserved at '${candidate.botDir}').`,
      );
    } else if (candidate.hasProjectionMeta) {
      const strictInside = isStrictSubpath(orcaBotsDir, candidate.botDir);
      if (!strictInside) {
        warnings.push(
          `Refusing to remove pre-staged bot folder '${candidate.botDir}' outside '${orcaBotsDir}'.`,
        );
        folderAction = "skipped_unsafe_path";
      } else {
        const allowedNames = new Set(BASE_PRESTAGED_FILENAMES);
        for (const listed of candidate.projectionFiles) {
          const trimmed = listed.trim();
          if (
            trimmed.length > 0 &&
            !trimmed.includes("/") &&
            !trimmed.includes("\\") &&
            !trimmed.includes("..") &&
            !PROTECTED_BOT_FILENAMES.has(trimmed)
          ) {
            allowedNames.add(trimmed);
          }
        }

        const dirEntries = readdirSync(candidate.botDir, {
          withFileTypes: true,
        });
        const allOwnedFiles = dirEntries.every(
          (entry) =>
            !entry.isSymbolicLink() &&
            entry.isFile() &&
            allowedNames.has(entry.name),
        );

        if (allOwnedFiles) {
          if (dryRun) {
            plannedFiles.push(candidate.botDir);
            folderAction = "planned_remove_prestaged_dir";
          } else {
            rmSync(candidate.botDir, { recursive: true, force: true });
            removedFiles.push(candidate.botDir);
            folderAction = "removed_prestaged_dir";
          }
        } else {
          cleanProjectionFilesOnly();
          warnings.push(
            `Preserved pre-staged bot folder '${candidate.botDir}' because it contains non-projection files; removed only urwork projection metadata/memory files.`,
          );
          folderAction = dryRun
            ? "planned_clean_projection_files_only"
            : "cleaned_projection_files_only";
        }
      }
    } else {
      cleanProjectionFilesOnly();
      folderAction = dryRun
        ? "planned_clean_projection_files_only"
        : "cleaned_projection_files_only";
    }

    botReports.push({
      botName: targetBotName,
      ...(candidate.role !== undefined ? { role: candidate.role } : {}),
      botDir: candidate.botDir,
      registeredInOrca,
      hasBotJson: botJsonInfo.hasBotJson,
      isLiveBot,
      mcpAction,
      folderAction,
      removedFiles,
      plannedFiles,
    });
  }

  const automationReports: UninstallOrcaAutomationReport[] = [];
  if (doctor.reachable) {
    const listOut = await orcaRunner(orcaBin, [
      "automations",
      "list",
      "--environment",
      environment,
      "--json",
    ]);
    if (isOrcaFailure(listOut)) {
      warnings.push(
        `Failed to list Orca automations: ${listOut.stderr || listOut.stdout}`,
      );
    } else {
      const parsed = parseJsonObjectSafe(listOut.stdout);
      const resObj =
        parsed && isRecord(parsed.result) ? parsed.result : undefined;
      const rawItems = Array.isArray(resObj?.automations)
        ? resObj.automations
        : Array.isArray(resObj?.items)
          ? resObj.items
          : [];
      for (const item of rawItems) {
        if (!isRecord(item)) continue;
        const id =
          typeof item.id === "string" && item.id.trim().length > 0
            ? item.id.trim()
            : null;
        if (!id) continue;
        const name = typeof item.name === "string" ? item.name.trim() : "";
        const title = typeof item.title === "string" ? item.title.trim() : "";
        const isUrworkAutomation =
          name.toLowerCase().startsWith("urwork-") ||
          title.toLowerCase().startsWith("urwork-");
        if (!isUrworkAutomation) continue;
        const displayName = name || title || id;
        if (dryRun) {
          automationReports.push({
            id,
            name: displayName,
            action: "planned_remove",
          });
        } else {
          const rmOut = await orcaRunner(orcaBin, [
            "automations",
            "remove",
            id,
            "--environment",
            environment,
            "--json",
          ]);
          if (!isOrcaFailure(rmOut)) {
            automationReports.push({
              id,
              name: displayName,
              action: "removed",
            });
          } else {
            warnings.push(
              `Failed to remove Orca automation '${displayName}' (${id}): ${rmOut.stderr || rmOut.stdout}`,
            );
            automationReports.push({
              id,
              name: displayName,
              action: "failed",
            });
          }
        }
      }
    }
  }

  // Phase 3: Repository generated artifacts & active lease checks
  const candidateRepos: string[] = [];
  const seenRepos = new Set<string>();
  for (const rawRepo of [absRepoRoot, ...registryRepoPaths]) {
    const resolvedRepo = resolve(rawRepo);
    const st = tryLstat(resolvedRepo);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      warnings.push(
        `Skipped symbolic link repository path '${resolvedRepo}'.`,
      );
      continue;
    }
    if (!st.isDirectory()) continue;
    const canonicalRepo = canonicalizeIfExists(resolvedRepo);
    if (!seenRepos.has(canonicalRepo)) {
      seenRepos.add(canonicalRepo);
      candidateRepos.push(canonicalRepo);
    }
  }

  const repoReports: UninstallRepoReport[] = [];
  for (const repo of candidateRepos) {
    const activeLeases: UninstallRepoActiveLease[] = [];
    const removedPaths: string[] = [];
    const plannedPaths: string[] = [];
    const skippedPaths: string[] = [];

    // Inspect active leases BEFORE removing .urwork/state
    const stateSymlink = hasSymlinkInChain(repo, [
      ".urwork",
      "state",
      "leases.json",
    ]);
    if (stateSymlink === null) {
      try {
        const leaseState = readLeaseState(repo);
        for (const lease of Object.values(leaseState.leases)) {
          if (lease.status !== "running") continue;
          activeLeases.push({
            leaseId: lease.leaseId,
            roleId: lease.roleId,
            branch: lease.branch,
            worktreePath: lease.worktreePath,
            ...(lease.dispatchId !== undefined
              ? { dispatchId: lease.dispatchId }
              : {}),
          });
          const leaseDesc = `Active running lease '${lease.leaseId}' in '${repo}' (branch=${lease.branch}, worktree=${lease.worktreePath}${lease.dispatchId ? `, dispatchId=${lease.dispatchId}` : ""})`;
          warnings.push(`${leaseDesc}; worktree was NOT deleted.`);
          manualActions.push(
            `Inspect or stop ${leaseDesc}, then remove its worktree manually when safe.`,
          );
        }
      } catch (err) {
        warnings.push(
          `Could not read lease state in '${repo}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const secondaryWorktrees = listSecondaryGitWorktrees(repo);
    if (secondaryWorktrees.length > 0) {
      const wtList = secondaryWorktrees.join(", ");
      warnings.push(
        `Detected ${secondaryWorktrees.length} secondary git worktree(s) for '${repo}' (${wtList}); left untouched.`,
      );
      manualActions.push(
        `Review and prune secondary git worktree(s) for '${repo}' manually if no longer needed: ${wtList}`,
      );
    }

    const repoTargetSegments: readonly (readonly string[])[] = [
      ["dist", "orca"],
      [".urwork", "runtime"],
      [".urwork", "state"],
      [".urwork", "lead-charter.md"],
    ];
    const protectedWorktrees: string[] = [
      ...activeLeases.map((l) => l.worktreePath),
      ...secondaryWorktrees,
    ];
    const skippedSet = new Set<string>();

    for (const segments of repoTargetSegments) {
      const targetPath = resolve(repo, ...segments);
      const sym = hasSymlinkInChain(repo, segments);
      if (sym !== null) {
        warnings.push(
          `Skipped removing '${targetPath}' because symbolic link was encountered at '${sym}'.`,
        );
        skippedPaths.push(targetPath);
        skippedSet.add(targetPath);
        continue;
      }
      if (tryLstat(targetPath) !== null) {
        const containingWt = protectedWorktrees.find((wt) =>
          pathContainsOrEquals(targetPath, wt),
        );
        if (containingWt !== undefined) {
          warnings.push(
            `Skipped removing '${targetPath}' because it contains active or secondary worktree '${containingWt}'.`,
          );
          skippedPaths.push(targetPath);
          skippedSet.add(targetPath);
          continue;
        }
        if (dryRun) {
          plannedPaths.push(targetPath);
        } else {
          rmSync(targetPath, { recursive: true, force: true });
          removedPaths.push(targetPath);
        }
      }
    }

    const urworkDir = resolve(repo, ".urwork");
    const urworkSt = tryLstat(urworkDir);
    if (urworkSt && !urworkSt.isSymbolicLink() && urworkSt.isDirectory()) {
      const removableNames = new Set([
        "runtime",
        "state",
        "lead-charter.md",
      ]);
      const entries = readdirSync(urworkDir);
      if (dryRun) {
        const hasSkippedInsideUrwork = skippedPaths.some((p) =>
          pathContainsOrEquals(urworkDir, p),
        );
        const wouldBeEmpty =
          !hasSkippedInsideUrwork &&
          entries.every(
            (name) =>
              removableNames.has(name) &&
              !skippedSet.has(resolve(urworkDir, name)) &&
              !isSymlinkPath(resolve(urworkDir, name)),
          );
        if (wouldBeEmpty) {
          plannedPaths.push(urworkDir);
        }
      } else if (entries.length === 0) {
        rmdirSync(urworkDir);
        removedPaths.push(urworkDir);
      }
    }

    repoReports.push({
      repoRoot: repo,
      activeLeases,
      secondaryWorktrees,
      removedPaths,
      plannedPaths,
      skippedPaths,
    });
  }

  const hasFailures =
    giteaReport.action === "failed" ||
    botReports.some((b) => b.mcpAction === "failed") ||
    automationReports.some((a) => a.action === "failed");

  // Phase 4: $URWORK_HOME owned files cleanup
  const homeRemovedPaths: string[] = [];
  const homePlannedPaths: string[] = [];
  const homeSkippedPaths: string[] = [];
  let homeDirRemoved = false;
  let homeDirPlannedRemove = false;

  const homeTargetSegments: readonly (readonly string[])[] = [
    ["config.json"],
    ["projects.json"],
    ["secrets.env"],
    ["memory", "advisor"],
  ];

  if (!dryRun && hasFailures) {
    for (const segments of homeTargetSegments) {
      const targetPath = resolve(urworkHome, ...segments);
      if (
        hasSymlinkInChain(urworkHome, segments) === null &&
        tryLstat(targetPath) !== null
      ) {
        homeSkippedPaths.push(targetPath);
      }
    }
    const memoryDir = resolve(urworkHome, "memory");
    if (tryLstat(memoryDir) !== null) {
      homeSkippedPaths.push(memoryDir);
    }
    if (tryLstat(urworkHome) !== null) {
      homeSkippedPaths.push(urworkHome);
    }
    warnings.push(
      `Preserved URWORK_HOME configuration at '${urworkHome}' because earlier uninstall steps failed.`,
    );
    manualActions.push(
      `Resolve the earlier uninstall failure(s) and re-run 'urwork uninstall' to finish cleaning '${urworkHome}'.`,
    );
  } else {
    for (const segments of homeTargetSegments) {
      const targetPath = resolve(urworkHome, ...segments);
      const sym = hasSymlinkInChain(urworkHome, segments);
      if (sym !== null) {
        warnings.push(
          `Skipped removing '${targetPath}' because symbolic link was encountered at '${sym}'.`,
        );
        homeSkippedPaths.push(targetPath);
        continue;
      }
      if (tryLstat(targetPath) !== null) {
        if (dryRun) {
          homePlannedPaths.push(targetPath);
        } else {
          rmSync(targetPath, { recursive: true, force: true });
          homeRemovedPaths.push(targetPath);
        }
      }
    }

    let memoryWouldBeRemoved = false;
    const memoryDir = resolve(urworkHome, "memory");
    const memorySt = tryLstat(memoryDir);
    if (memorySt && !memorySt.isSymbolicLink() && memorySt.isDirectory()) {
      const entries = readdirSync(memoryDir);
      if (dryRun) {
        const wouldBeEmpty = entries.every(
          (name) =>
            name === "advisor" && !isSymlinkPath(resolve(memoryDir, name)),
        );
        if (wouldBeEmpty) {
          homePlannedPaths.push(memoryDir);
          memoryWouldBeRemoved = true;
        }
      } else if (entries.length === 0) {
        rmdirSync(memoryDir);
        homeRemovedPaths.push(memoryDir);
      }
    }

    const homeDirSt = tryLstat(urworkHome);
    if (homeDirSt && !homeDirSt.isSymbolicLink() && homeDirSt.isDirectory()) {
      const entries = readdirSync(urworkHome);
      if (dryRun) {
        const removableRootNames = new Set([
          "config.json",
          "projects.json",
          "secrets.env",
        ]);
        const wouldBeEmpty = entries.every(
          (name) =>
            (removableRootNames.has(name) &&
              !isSymlinkPath(resolve(urworkHome, name))) ||
            (name === "memory" && memoryWouldBeRemoved),
        );
        if (wouldBeEmpty) {
          homePlannedPaths.push(urworkHome);
          homeDirPlannedRemove = true;
        }
      } else if (entries.length === 0) {
        rmdirSync(urworkHome);
        homeRemovedPaths.push(urworkHome);
        homeDirRemoved = true;
      }
    }
  }

  return {
    ok: !hasFailures,
    dryRun,
    urworkHome,
    orcaBotsDir,
    environment,
    gitea: giteaReport,
    orca: {
      reachable: doctor.reachable,
      botsDir: orcaBotsDir,
      bots: botReports,
      automations: automationReports,
    },
    repos: repoReports,
    homeCleanup: {
      urworkHome,
      removedPaths: homeRemovedPaths,
      plannedPaths: homePlannedPaths,
      skippedPaths: homeSkippedPaths,
      homeDirRemoved,
      homeDirPlannedRemove,
    },
    warnings,
    manualActions,
  };
}
