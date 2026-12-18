import { execFile } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import {
  DEFAULT_GITEA_TOKEN_ENV_VAR,
  DEFAULT_LITE_ARTIFACT_DIR,
  DEFAULT_LITE_CONFIG_FILENAME,
  DEFAULT_PR_BASE_BRANCH,
  DEFAULT_PR_MERGE_STRATEGY,
  isValidGitBranchRef,
  isValidRepoSlug,
  parseGitRemoteUrl,
  validateLiteConfig,
} from "./config.ts";
import type {
  LiteMergeStrategy,
  ParsedRemoteRepo,
  UrworkLiteConfig,
} from "./config.ts";

export interface LiteCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type LiteCommandRunner = (
  bin: string,
  args: readonly string[],
  opts?: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
) => Promise<LiteCommandResult>;

export type LiteFetchFn = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export type LiteIssueType = "epic" | "story" | "bug";
export type LiteIssueState = "open" | "closed";

export interface LiteIssueSummary {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly url: string;
  readonly labels: readonly string[];
  readonly body?: string;
}

export interface LitePrChecksSummary {
  readonly state: string;
  readonly passed: boolean;
  readonly total: number;
  readonly pending: number;
  readonly failed: number;
}

export interface LitePrReviewsSummary {
  readonly hasUnresolvedChangesRequested: boolean;
  readonly unresolvedReviewers: readonly string[];
  readonly approvedCount: number;
}

export interface LitePrStatusResult {
  readonly ok: true;
  readonly provider: "gitea" | "github";
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly state: "open" | "merged" | "closed";
  readonly mergeable: boolean;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headSha: string;
  readonly checks: LitePrChecksSummary;
  readonly reviews: LitePrReviewsSummary;
}

export interface LitePrPreflightSummary {
  readonly branch: string;
  readonly baseBranch: string;
  readonly compareBase?: string;
  readonly includeArtifacts: boolean;
  readonly artifactDir: string;
  readonly notBaseBranch: boolean;
  readonly cleanWorkingTree: boolean;
  readonly artifactsClean: boolean;
  readonly baseFreshAndNonEmpty: boolean;
  readonly behindCount?: number;
  readonly aheadCount?: number;
  readonly offendingArtifacts: readonly string[];
}

export interface LitePrMergeGates {
  readonly openAndMergeable: boolean;
  readonly checksPassed: boolean;
  readonly reviewsClear: boolean;
  readonly headShaMatched: boolean;
}

export interface LiteForgeFailure {
  readonly ok: false;
  readonly error: string;
  readonly details?: Record<string, unknown>;
}

export type LiteOperationResult<T extends Record<string, unknown>> =
  | (T & { readonly ok: true })
  | LiteForgeFailure;

export interface PathInspection {
  readonly exists: boolean;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
  readonly error?: string;
}

export interface ResolvedForgeContext {
  readonly provider: "gitea" | "github";
  readonly repo: string;
  readonly baseUrl?: string;
  readonly tokenEnvVar?: string;
  readonly token?: string;
}

const VALID_ISSUE_TYPES = new Set<string>(["epic", "story", "bug"]);
const VALID_ISSUE_STATES = new Set<string>(["open", "closed"]);
const VALID_MERGE_STRATEGIES = new Set<string>(["squash", "merge", "rebase"]);
const FULL_SHA_RE = /^[0-9a-fA-F]{40}$/;

const ISSUE_LABEL_COLORS: Readonly<Record<LiteIssueType, string>> = {
  epic: "#5319e7",
  story: "#0075ca",
  bug: "#d73a4a",
};

export const defaultCommandRunner: LiteCommandRunner = (bin, args, opts) =>
  new Promise((resolvePromise) => {
    execFile(
      bin,
      [...args],
      {
        ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
        env: opts?.env !== undefined ? { ...opts.env } : process.env,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err === null) {
          resolvePromise({
            exitCode: 0,
            stdout: typeof stdout === "string" ? stdout : String(stdout),
            stderr: typeof stderr === "string" ? stderr : String(stderr),
          });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { code?: number | string };
        const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
        const stderrText =
          typeof stderr === "string" && stderr.length > 0
            ? stderr
            : err.message;
        resolvePromise({
          exitCode,
          stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
          stderr: stderrText,
        });
      },
    );
  });

export function redactSecrets(
  text: string,
  secrets: readonly (string | undefined)[],
): string {
  let out = text;
  for (const secret of secrets) {
    if (secret !== undefined && secret.length > 0) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  // Redact common auth headers and embedded URL credentials defensively.
  out = out.replace(/(Authorization:\s*(?:token|Bearer|Basic)\s+)[^\s"']+/gi, "$1[REDACTED]");
  out = out.replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, "$1[REDACTED]:[REDACTED]@");
  return out;
}

export function inspectPathNoSymlink(targetPath: string): PathInspection {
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

export function readTextFileStrict(
  filePath: string,
): { readonly content?: string; readonly error?: string } {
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

  try {
    return { content: readFileSync(filePath, "utf8") };
  } catch (err) {
    return {
      error: `Failed to read '${filePath}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function readJsonFileStrict(
  filePath: string,
): { readonly data?: unknown; readonly error?: string } {
  const text = readTextFileStrict(filePath);
  if (text.error !== undefined || text.content === undefined) {
    return { error: text.error ?? `Failed to read '${filePath}'` };
  }
  try {
    return { data: JSON.parse(text.content) as unknown };
  } catch (err) {
    return {
      error: `Invalid JSON in '${filePath}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function loadOptionalLiteConfig(opts: {
  readonly cwd: string;
  readonly configPath?: string;
  readonly repoDir?: string;
}): {
  readonly ok: true;
  readonly repoDir: string;
  readonly configPath?: string;
  readonly config?: UrworkLiteConfig;
} | LiteForgeFailure {
  if (opts.configPath !== undefined && opts.repoDir !== undefined) {
    return { ok: false, error: "Specify either --config or --repo, not both" };
  }

  if (opts.configPath !== undefined) {
    const absConfig = resolve(opts.cwd, opts.configPath);
    const loaded = readJsonFileStrict(absConfig);
    if (loaded.error !== undefined) {
      return { ok: false, error: loaded.error, details: { configPath: absConfig } };
    }
    const validation = validateLiteConfig(loaded.data);
    if (!validation.valid) {
      return {
        ok: false,
        error: "Referenced configuration failed validation",
        details: { configPath: absConfig, validation },
      };
    }
    return {
      ok: true,
      repoDir: dirname(absConfig),
      configPath: absConfig,
      config: loaded.data as UrworkLiteConfig,
    };
  }

  const repoDir = opts.repoDir !== undefined ? resolve(opts.cwd, opts.repoDir) : opts.cwd;
  const repoInfo = inspectPathNoSymlink(repoDir);
  if (repoInfo.error !== undefined) {
    return { ok: false, error: repoInfo.error };
  }
  if (repoInfo.isSymlink) {
    return { ok: false, error: `Refusing to operate on symlinked directory: ${repoDir}` };
  }
  if (!repoInfo.exists || !repoInfo.isDirectory) {
    return { ok: false, error: `Repository directory does not exist: ${repoDir}` };
  }

  const candidateConfig = resolve(repoDir, DEFAULT_LITE_CONFIG_FILENAME);
  const candidateInfo = inspectPathNoSymlink(candidateConfig);
  if (candidateInfo.error !== undefined) {
    return {
      ok: false,
      error: candidateInfo.error,
      details: { configPath: candidateConfig },
    };
  }
  if (!candidateInfo.exists) {
    return { ok: true, repoDir };
  }

  const loaded = readJsonFileStrict(candidateConfig);
  if (loaded.error !== undefined) {
    return {
      ok: false,
      error: loaded.error,
      details: { configPath: candidateConfig },
    };
  }
  const validation = validateLiteConfig(loaded.data);
  if (!validation.valid) {
    return {
      ok: false,
      error: "Repository .urwork-lite.json failed validation",
      details: { configPath: candidateConfig, validation },
    };
  }

  return {
    ok: true,
    repoDir,
    configPath: candidateConfig,
    config: loaded.data as UrworkLiteConfig,
  };
}

export async function resolveForgeContext(opts: {
  readonly repoDir: string;
  readonly config?: UrworkLiteConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly commandRunner?: LiteCommandRunner;
  readonly requireToken?: boolean;
}): Promise<({ readonly ok: true } & ResolvedForgeContext) | LiteForgeFailure> {
  const runner = opts.commandRunner ?? defaultCommandRunner;
  const env = opts.env ?? process.env;
  const forgeCfg = opts.config?.forge;
  const configuredProvider = forgeCfg?.provider ?? "auto";

  if (configuredProvider === "none") {
    return {
      ok: false,
      error: "Forge operations are disabled by configuration (forge.provider is 'none')",
    };
  }

  let parsedRemote: ParsedRemoteRepo | undefined;
  let remoteError: string | undefined;

  const needRemote =
    configuredProvider === "auto" ||
    forgeCfg?.repo === undefined ||
    (configuredProvider === "gitea" && forgeCfg?.baseUrl === undefined);

  if (needRemote) {
    const remoteRes = await runner(
      "git",
      ["-C", opts.repoDir, "remote", "get-url", "origin"],
      { env },
    );
    if (remoteRes.exitCode !== 0) {
      remoteError = `Failed to read git remote 'origin': ${redactSecrets(remoteRes.stderr.trim() || "unknown error", [])}`;
    } else {
      const rawUrl = remoteRes.stdout.trim();
      parsedRemote = parseGitRemoteUrl(rawUrl);
      if (parsedRemote === undefined) {
        remoteError = `Unsupported or unparseable git remote 'origin' URL: ${redactSecrets(rawUrl, [])}`;
      }
    }
  }

  const provider: "gitea" | "github" | undefined =
    configuredProvider === "auto" ? parsedRemote?.provider : configuredProvider;

  if (provider === undefined) {
    return {
      ok: false,
      error:
        remoteError ??
        "Unable to auto-detect forge provider from git remote 'origin'",
    };
  }

  const repo = forgeCfg?.repo ?? parsedRemote?.repo;
  if (repo === undefined || !isValidRepoSlug(repo)) {
    return {
      ok: false,
      error:
        remoteError ??
        "Unable to resolve target repository 'owner/repo'; configure forge.repo or git remote 'origin'",
    };
  }

  if (provider === "github") {
    return {
      ok: true,
      provider: "github",
      repo,
    };
  }

  const rawBaseUrl = forgeCfg?.baseUrl ?? parsedRemote?.baseUrl;
  if (rawBaseUrl === undefined || rawBaseUrl.trim().length === 0) {
    return {
      ok: false,
      error:
        remoteError ??
        "Unable to resolve Gitea baseUrl; configure forge.baseUrl or an HTTP(S)/SSH git remote 'origin'",
    };
  }
  const baseUrl = rawBaseUrl.replace(/\/+$/, "");

  const tokenEnvVar = forgeCfg?.tokenEnvVar ?? DEFAULT_GITEA_TOKEN_ENV_VAR;
  const rawToken = env[tokenEnvVar];
  const token = rawToken !== undefined ? rawToken.trim() : "";

  if ((opts.requireToken ?? true) && token.length === 0) {
    return {
      ok: false,
      error: `Missing environment variable '${tokenEnvVar}' for Gitea authentication`,
    };
  }

  return {
    ok: true,
    provider: "gitea",
    repo,
    baseUrl,
    tokenEnvVar,
    ...(token.length > 0 ? { token } : {}),
  };
}

function encodeRepoPath(repo: string): string {
  const parts = repo.split("/");
  return `${encodeURIComponent(parts[0] ?? "")}/${encodeURIComponent(parts[1] ?? "")}`;
}

async function giteaRequest(opts: {
  readonly fetchFn: LiteFetchFn;
  readonly baseUrl: string;
  readonly path: string;
  readonly method?: string;
  readonly token: string;
  readonly body?: unknown;
}): Promise<
  | { readonly ok: true; readonly status: number; readonly data: unknown }
  | { readonly ok: false; readonly status: number; readonly error: string }
> {
  const url = `${opts.baseUrl}${opts.path}`;
  const headers: Record<string, string> = {
    Authorization: `token ${opts.token}`,
    Accept: "application/json",
  };
  const init: RequestInit = {
    method: opts.method ?? "GET",
    headers,
  };
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }

  let res: Response;
  try {
    res = await opts.fetchFn(url, init);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 0,
      error: `Gitea API request failed (${opts.method ?? "GET"} ${opts.path}): ${redactSecrets(rawMsg, [opts.token])}`,
    };
  }

  const rawText = await res.text();
  let parsed: unknown = undefined;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText) as unknown;
    } catch {
      parsed = rawText;
    }
  }

  if (!res.ok) {
    const apiMessage =
      typeof parsed === "object" &&
      parsed !== null &&
      "message" in parsed &&
      typeof (parsed as { message?: unknown }).message === "string"
        ? (parsed as { message: string }).message
        : rawText.trim() || res.statusText || `HTTP ${res.status}`;
    return {
      ok: false,
      status: res.status,
      error: `Gitea API error (${res.status} on ${opts.method ?? "GET"} ${opts.path}): ${redactSecrets(apiMessage, [opts.token])}`,
    };
  }

  return { ok: true, status: res.status, data: parsed };
}

function extractLabelNames(rawLabels: unknown): string[] {
  if (!Array.isArray(rawLabels)) return [];
  const names: string[] = [];
  for (const item of rawLabels) {
    if (typeof item === "string" && item.trim().length > 0) {
      names.push(item);
    } else if (
      typeof item === "object" &&
      item !== null &&
      "name" in item &&
      typeof (item as { name?: unknown }).name === "string"
    ) {
      names.push((item as { name: string }).name);
    }
  }
  return names;
}

function mapGiteaIssue(raw: Record<string, unknown>, includeBody: boolean): LiteIssueSummary {
  const num = typeof raw["number"] === "number" ? raw["number"] : 0;
  const title = typeof raw["title"] === "string" ? raw["title"] : "";
  const state = typeof raw["state"] === "string" ? raw["state"].toLowerCase() : "open";
  const url =
    typeof raw["html_url"] === "string"
      ? raw["html_url"]
      : typeof raw["url"] === "string"
        ? raw["url"]
        : "";
  const labels = extractLabelNames(raw["labels"]);
  const body = typeof raw["body"] === "string" ? raw["body"] : "";
  return {
    number: num,
    title,
    state,
    url,
    labels,
    ...(includeBody ? { body } : {}),
  };
}

function parsePositiveInt(raw: number | string): number | undefined {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 1 ? raw : undefined;
  }
  if (!/^\d+$/.test(raw)) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

function appendEpicRef(body: string, epicNumber: number): string {
  const refRe = new RegExp(`(?<![A-Za-z0-9_])#${epicNumber}(?![0-9])`);
  if (refRe.test(body)) {
    return body;
  }
  const trimmed = body.trimEnd();
  if (trimmed.length === 0) {
    return `Refs #${epicNumber}`;
  }
  return `${trimmed}\n\nRefs #${epicNumber}`;
}

export async function listIssues(opts: {
  readonly cwd: string;
  readonly repoDir?: string;
  readonly configPath?: string;
  readonly type?: string;
  readonly state?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: LiteFetchFn;
  readonly commandRunner?: LiteCommandRunner;
}): Promise<
  LiteOperationResult<{
    readonly provider: "gitea" | "github";
    readonly repo: string;
    readonly state: LiteIssueState;
    readonly type?: LiteIssueType;
    readonly issues: readonly LiteIssueSummary[];
  }>
> {
  let issueType: LiteIssueType | undefined;
  if (opts.type !== undefined) {
    if (!VALID_ISSUE_TYPES.has(opts.type)) {
      return {
        ok: false,
        error: `Invalid issue --type '${opts.type}': must be one of 'epic', 'story', or 'bug'`,
      };
    }
    issueType = opts.type as LiteIssueType;
  }

  const rawState = opts.state ?? "open";
  if (!VALID_ISSUE_STATES.has(rawState)) {
    return {
      ok: false,
      error: `Invalid issue --state '${rawState}': must be 'open' or 'closed'`,
    };
  }
  const issueState = rawState as LiteIssueState;

  const loaded = loadOptionalLiteConfig({
    cwd: opts.cwd,
    ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}),
    ...(opts.repoDir !== undefined ? { repoDir: opts.repoDir } : {}),
  });
  if (!loaded.ok) return loaded;

  const env = opts.env ?? process.env;
  const runner = opts.commandRunner ?? defaultCommandRunner;
  const fetchFn = opts.fetchFn ?? fetch;

  const ctx = await resolveForgeContext({
    repoDir: loaded.repoDir,
    ...(loaded.config !== undefined ? { config: loaded.config } : {}),
    env,
    commandRunner: runner,
    requireToken: true,
  });
  if (!ctx.ok) return ctx;

  if (ctx.provider === "gitea") {
    const params = new URLSearchParams();
    params.set("state", issueState);
    if (issueType !== undefined) {
      params.set("labels", `type:${issueType}`);
    }
    const res = await giteaRequest({
      fetchFn,
      baseUrl: ctx.baseUrl!,
      path: `/api/v1/repos/${encodeRepoPath(ctx.repo)}/issues?${params.toString()}`,
      token: ctx.token!,
    });
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    if (!Array.isArray(res.data)) {
      return { ok: false, error: "Unexpected non-array response from Gitea issues endpoint" };
    }
    const issues: LiteIssueSummary[] = [];
    for (const entry of res.data) {
      if (typeof entry !== "object" || entry === null) continue;
      const obj = entry as Record<string, unknown>;
      // Filter out pull requests returned by Gitea /issues endpoint.
      if (obj["pull_request"] !== null && obj["pull_request"] !== undefined) {
        continue;
      }
      issues.push(mapGiteaIssue(obj, false));
    }
    return {
      ok: true,
      provider: "gitea",
      repo: ctx.repo,
      state: issueState,
      ...(issueType !== undefined ? { type: issueType } : {}),
      issues,
    };
  }

  const ghArgs = [
    "issue",
    "list",
    "--repo",
    ctx.repo,
    "--state",
    issueState,
    ...(issueType !== undefined ? ["--label", `type:${issueType}`] : []),
    "--json",
    "number,title,state,url,labels",
  ];
  const ghRes = await runner("gh", ghArgs, { cwd: loaded.repoDir, env });
  if (ghRes.exitCode !== 0) {
    return {
      ok: false,
      error: `gh issue list failed: ${redactSecrets(ghRes.stderr.trim() || ghRes.stdout.trim(), [])}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(ghRes.stdout);
  } catch (err) {
    return {
      ok: false,
      error: `Failed to parse gh issue list JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, error: "Unexpected non-array response from gh issue list" };
  }
  const issues: LiteIssueSummary[] = parsed
    .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null)
    .map((obj) => ({
      number: typeof obj["number"] === "number" ? obj["number"] : 0,
      title: typeof obj["title"] === "string" ? obj["title"] : "",
      state: typeof obj["state"] === "string" ? obj["state"].toLowerCase() : "open",
      url: typeof obj["url"] === "string" ? obj["url"] : "",
      labels: extractLabelNames(obj["labels"]),
    }));

  return {
    ok: true,
    provider: "github",
    repo: ctx.repo,
    state: issueState,
    ...(issueType !== undefined ? { type: issueType } : {}),
    issues,
  };
}

export async function viewIssue(opts: {
  readonly issueNumber: number | string;
  readonly cwd: string;
  readonly repoDir?: string;
  readonly configPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: LiteFetchFn;
  readonly commandRunner?: LiteCommandRunner;
}): Promise<
  LiteOperationResult<{
    readonly provider: "gitea" | "github";
    readonly repo: string;
    readonly issue: LiteIssueSummary;
  }>
> {
  const num = parsePositiveInt(opts.issueNumber);
  if (num === undefined) {
    return {
      ok: false,
      error: `Issue number must be a positive integer, received '${String(opts.issueNumber)}'`,
    };
  }

  const loaded = loadOptionalLiteConfig({
    cwd: opts.cwd,
    ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}),
    ...(opts.repoDir !== undefined ? { repoDir: opts.repoDir } : {}),
  });
  if (!loaded.ok) return loaded;

  const env = opts.env ?? process.env;
  const runner = opts.commandRunner ?? defaultCommandRunner;
  const fetchFn = opts.fetchFn ?? fetch;

  const ctx = await resolveForgeContext({
    repoDir: loaded.repoDir,
    ...(loaded.config !== undefined ? { config: loaded.config } : {}),
    env,
    commandRunner: runner,
    requireToken: true,
  });
  if (!ctx.ok) return ctx;

  if (ctx.provider === "gitea") {
    const res = await giteaRequest({
      fetchFn,
      baseUrl: ctx.baseUrl!,
      path: `/api/v1/repos/${encodeRepoPath(ctx.repo)}/issues/${num}`,
      token: ctx.token!,
    });
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    if (typeof res.data !== "object" || res.data === null || Array.isArray(res.data)) {
      return { ok: false, error: "Unexpected response from Gitea issue endpoint" };
    }
    const obj = res.data as Record<string, unknown>;
    if (obj["pull_request"] !== null && obj["pull_request"] !== undefined) {
      return { ok: false, error: `#${num} is a pull request, not an issue` };
    }
    return {
      ok: true,
      provider: "gitea",
      repo: ctx.repo,
      issue: mapGiteaIssue(obj, true),
    };
  }

  const ghRes = await runner(
    "gh",
    [
      "issue",
      "view",
      String(num),
      "--repo",
      ctx.repo,
      "--json",
      "number,title,state,body,labels,url",
    ],
    { cwd: loaded.repoDir, env },
  );
  if (ghRes.exitCode !== 0) {
    return {
      ok: false,
      error: `gh issue view failed: ${redactSecrets(ghRes.stderr.trim() || ghRes.stdout.trim(), [])}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(ghRes.stdout);
  } catch (err) {
    return {
      ok: false,
      error: `Failed to parse gh issue view JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "Unexpected response from gh issue view" };
  }
  const obj = parsed as Record<string, unknown>;
  return {
    ok: true,
    provider: "github",
    repo: ctx.repo,
    issue: {
      number: typeof obj["number"] === "number" ? obj["number"] : num,
      title: typeof obj["title"] === "string" ? obj["title"] : "",
      state: typeof obj["state"] === "string" ? obj["state"].toLowerCase() : "open",
      body: typeof obj["body"] === "string" ? obj["body"] : "",
      labels: extractLabelNames(obj["labels"]),
      url: typeof obj["url"] === "string" ? obj["url"] : "",
    },
  };
}

export async function createIssue(opts: {
  readonly type: string;
  readonly title: string;
  readonly body?: string;
  readonly bodyFile?: string;
  readonly epic?: number | string;
  readonly dryRun?: boolean;
  readonly cwd: string;
  readonly repoDir?: string;
  readonly configPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: LiteFetchFn;
  readonly commandRunner?: LiteCommandRunner;
}): Promise<
  LiteOperationResult<{
    readonly dryRun: boolean;
    readonly action: "would_create" | "created";
    readonly provider: "gitea" | "github";
    readonly repo: string;
    readonly type: LiteIssueType;
    readonly label: string;
    readonly epic?: number;
    readonly issue: LiteIssueSummary;
  }>
> {
  if (!VALID_ISSUE_TYPES.has(opts.type)) {
    return {
      ok: false,
      error: `Invalid issue --type '${opts.type}': must be one of 'epic', 'story', or 'bug'`,
    };
  }
  const issueType = opts.type as LiteIssueType;

  if (typeof opts.title !== "string" || opts.title.trim().length === 0) {
    return { ok: false, error: "Issue --title must be a non-empty string" };
  }
  const title = opts.title.trim();

  if (opts.body !== undefined && opts.bodyFile !== undefined) {
    return { ok: false, error: "Specify either --body or --body-file, not both" };
  }

  let bodyText = opts.body ?? "";
  if (opts.bodyFile !== undefined) {
    const absBodyFile = resolve(opts.cwd, opts.bodyFile);
    const read = readTextFileStrict(absBodyFile);
    if (read.error !== undefined || read.content === undefined) {
      return { ok: false, error: read.error ?? `Failed to read '${absBodyFile}'` };
    }
    bodyText = read.content;
  }

  let epicNumber: number | undefined;
  if (opts.epic !== undefined) {
    epicNumber = parsePositiveInt(opts.epic);
    if (epicNumber === undefined) {
      return {
        ok: false,
        error: `Flag '--epic' must be a positive integer, received '${String(opts.epic)}'`,
      };
    }
    if (issueType !== "epic") {
      bodyText = appendEpicRef(bodyText, epicNumber);
    }
  }

  const loaded = loadOptionalLiteConfig({
    cwd: opts.cwd,
    ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}),
    ...(opts.repoDir !== undefined ? { repoDir: opts.repoDir } : {}),
  });
  if (!loaded.ok) return loaded;

  const dryRun = opts.dryRun === true;
  const env = opts.env ?? process.env;
  const runner = opts.commandRunner ?? defaultCommandRunner;
  const fetchFn = opts.fetchFn ?? fetch;

  const ctx = await resolveForgeContext({
    repoDir: loaded.repoDir,
    ...(loaded.config !== undefined ? { config: loaded.config } : {}),
    env,
    commandRunner: runner,
    requireToken: !dryRun,
  });
  if (!ctx.ok) return ctx;

  const labelName = `type:${issueType}`;
  const labelColor = ISSUE_LABEL_COLORS[issueType];

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      action: "would_create",
      provider: ctx.provider,
      repo: ctx.repo,
      type: issueType,
      label: labelName,
      ...(epicNumber !== undefined ? { epic: epicNumber } : {}),
      issue: {
        number: 0,
        title,
        state: "open",
        url: "",
        labels: [labelName],
        body: bodyText,
      },
    };
  }

  if (ctx.provider === "gitea") {
    const repoPath = encodeRepoPath(ctx.repo);
    const labelsRes = await giteaRequest({
      fetchFn,
      baseUrl: ctx.baseUrl!,
      path: `/api/v1/repos/${repoPath}/labels?limit=100`,
      token: ctx.token!,
    });
    if (!labelsRes.ok) {
      return { ok: false, error: labelsRes.error };
    }
    if (!Array.isArray(labelsRes.data)) {
      return { ok: false, error: "Unexpected non-array response from Gitea labels endpoint" };
    }

    let labelId: number | undefined;
    for (const rawLabel of labelsRes.data) {
      if (typeof rawLabel !== "object" || rawLabel === null) continue;
      const obj = rawLabel as Record<string, unknown>;
      if (
        typeof obj["name"] === "string" &&
        obj["name"].toLowerCase() === labelName.toLowerCase() &&
        typeof obj["id"] === "number"
      ) {
        labelId = obj["id"];
        break;
      }
    }

    if (labelId === undefined) {
      const createLabelRes = await giteaRequest({
        fetchFn,
        baseUrl: ctx.baseUrl!,
        path: `/api/v1/repos/${repoPath}/labels`,
        method: "POST",
        token: ctx.token!,
        body: {
          name: labelName,
          color: labelColor,
          description: `urwork-lite ${issueType} issue`,
        },
      });
      if (!createLabelRes.ok) {
        return { ok: false, error: createLabelRes.error };
      }
      if (
        typeof createLabelRes.data !== "object" ||
        createLabelRes.data === null ||
        typeof (createLabelRes.data as { id?: unknown }).id !== "number"
      ) {
        return {
          ok: false,
          error: `Gitea label creation for '${labelName}' did not return a numeric label id`,
        };
      }
      labelId = (createLabelRes.data as { id: number }).id;
    }

    const createRes = await giteaRequest({
      fetchFn,
      baseUrl: ctx.baseUrl!,
      path: `/api/v1/repos/${repoPath}/issues`,
      method: "POST",
      token: ctx.token!,
      body: {
        title,
        body: bodyText,
        labels: [labelId],
      },
    });
    if (!createRes.ok) {
      return { ok: false, error: createRes.error };
    }
    if (typeof createRes.data !== "object" || createRes.data === null || Array.isArray(createRes.data)) {
      return { ok: false, error: "Unexpected response from Gitea create issue endpoint" };
    }

    return {
      ok: true,
      dryRun: false,
      action: "created",
      provider: "gitea",
      repo: ctx.repo,
      type: issueType,
      label: labelName,
      ...(epicNumber !== undefined ? { epic: epicNumber } : {}),
      issue: mapGiteaIssue(createRes.data as Record<string, unknown>, true),
    };
  }

  // GitHub via gh CLI.
  const ensureLabelRes = await runner(
    "gh",
    [
      "label",
      "create",
      labelName,
      "--repo",
      ctx.repo,
      "--color",
      labelColor.replace(/^#/, ""),
      "--force",
    ],
    { cwd: loaded.repoDir, env },
  );
  if (
    ensureLabelRes.exitCode !== 0 &&
    !/already exists/i.test(`${ensureLabelRes.stderr}\n${ensureLabelRes.stdout}`)
  ) {
    return {
      ok: false,
      error: `Failed to ensure GitHub label '${labelName}': ${redactSecrets(ensureLabelRes.stderr.trim() || ensureLabelRes.stdout.trim(), [])}`,
    };
  }

  const createGhRes = await runner(
    "gh",
    [
      "issue",
      "create",
      "--repo",
      ctx.repo,
      "--title",
      title,
      "--body",
      bodyText,
      "--label",
      labelName,
    ],
    { cwd: loaded.repoDir, env },
  );
  if (createGhRes.exitCode !== 0) {
    return {
      ok: false,
      error: `gh issue create failed: ${redactSecrets(createGhRes.stderr.trim() || createGhRes.stdout.trim(), [])}`,
    };
  }

  const urlMatch = createGhRes.stdout.trim().match(/https?:\/\/\S+\/issues\/(\d+)/);
  const createdUrl = urlMatch?.[0] ?? createGhRes.stdout.trim();
  const createdNum = urlMatch?.[1] !== undefined ? Number.parseInt(urlMatch[1], 10) : 0;

  return {
    ok: true,
    dryRun: false,
    action: "created",
    provider: "github",
    repo: ctx.repo,
    type: issueType,
    label: labelName,
    ...(epicNumber !== undefined ? { epic: epicNumber } : {}),
    issue: {
      number: createdNum,
      title,
      state: "open",
      url: createdUrl,
      labels: [labelName],
      body: bodyText,
    },
  };
}

function normalizeArtifactDirPrefix(rawDir: string): string {
  let norm = rawDir.trim().replaceAll("\\", "/");
  while (norm.startsWith("./")) {
    norm = norm.slice(2);
  }
  while (norm.endsWith("/") && norm.length > 1) {
    norm = norm.slice(0, -1);
  }
  return norm;
}

export async function openPullRequest(opts: {
  readonly cwd: string;
  readonly repoDir?: string;
  readonly configPath?: string;
  readonly branch?: string;
  readonly baseBranch?: string;
  readonly title?: string;
  readonly body?: string;
  readonly bodyFile?: string;
  readonly draft?: boolean;
  readonly dryRun?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: LiteFetchFn;
  readonly commandRunner?: LiteCommandRunner;
}): Promise<
  LiteOperationResult<{
    readonly dryRun: boolean;
    readonly action: "would_open" | "created" | "updated";
    readonly provider: "gitea" | "github";
    readonly repo: string;
    readonly branch: string;
    readonly baseBranch: string;
    readonly title: string;
    readonly body: string;
    readonly draft: boolean;
    readonly headSha: string;
    readonly number?: number;
    readonly url?: string;
    readonly preflight: LitePrPreflightSummary;
  }>
> {
  if (opts.body !== undefined && opts.bodyFile !== undefined) {
    return { ok: false, error: "Specify either --body or --body-file, not both" };
  }

  let bodyText = opts.body ?? "";
  if (opts.bodyFile !== undefined) {
    const absBodyFile = resolve(opts.cwd, opts.bodyFile);
    const read = readTextFileStrict(absBodyFile);
    if (read.error !== undefined || read.content === undefined) {
      return { ok: false, error: read.error ?? `Failed to read '${absBodyFile}'` };
    }
    bodyText = read.content;
  }

  const loaded = loadOptionalLiteConfig({
    cwd: opts.cwd,
    ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}),
    ...(opts.repoDir !== undefined ? { repoDir: opts.repoDir } : {}),
  });
  if (!loaded.ok) return loaded;

  const env = opts.env ?? process.env;
  const runner = opts.commandRunner ?? defaultCommandRunner;
  const fetchFn = opts.fetchFn ?? fetch;
  const dryRun = opts.dryRun === true;

  let branch = opts.branch;
  if (branch !== undefined) {
    if (!isValidGitBranchRef(branch)) {
      return { ok: false, error: `Invalid --branch name '${branch}'` };
    }
  } else {
    const branchRes = await runner(
      "git",
      ["-C", loaded.repoDir, "rev-parse", "--abbrev-ref", "HEAD"],
      { env },
    );
    if (branchRes.exitCode !== 0) {
      return {
        ok: false,
        error: `Failed to determine current git branch: ${branchRes.stderr.trim() || "not a git repository"}`,
      };
    }
    branch = branchRes.stdout.trim();
  }

  const baseBranch =
    opts.baseBranch ?? loaded.config?.pr?.baseBranch ?? DEFAULT_PR_BASE_BRANCH;
  if (!isValidGitBranchRef(baseBranch)) {
    return { ok: false, error: `Invalid base branch name '${baseBranch}'` };
  }

  const draft = opts.draft === true || (opts.draft === undefined && loaded.config?.pr?.draft === true);
  const includeArtifacts = loaded.config?.pr?.includeArtifacts === true;
  const artifactDir = normalizeArtifactDirPrefix(
    loaded.config?.design?.artifactDir ?? DEFAULT_LITE_ARTIFACT_DIR,
  );

  // --- 4 Mandatory Preflight Gates (ALWAYS run before any network call) ---
  const gateErrors: string[] = [];

  // Gate 1: Not detached HEAD and not baseBranch.
  let notBaseBranch = true;
  if (branch === "HEAD" || branch.length === 0) {
    notBaseBranch = false;
    gateErrors.push("Cannot open PR from detached HEAD");
  } else if (branch === baseBranch) {
    notBaseBranch = false;
    gateErrors.push(`Cannot open PR from base branch '${baseBranch}'`);
  }

  // Verify branch resolves to a commit if Gate 1 passed.
  let headSha = "";
  if (notBaseBranch) {
    const shaRes = await runner(
      "git",
      ["-C", loaded.repoDir, "rev-parse", "--verify", `${branch}^{commit}`],
      { env },
    );
    if (shaRes.exitCode !== 0) {
      notBaseBranch = false;
      gateErrors.push(`Source branch '${branch}' does not resolve to a valid commit`);
    } else {
      headSha = shaRes.stdout.trim();
    }
  }

  // Gate 2: Working tree must be clean.
  const statusRes = await runner(
    "git",
    ["-C", loaded.repoDir, "status", "--porcelain"],
    { env },
  );
  let cleanWorkingTree = false;
  if (statusRes.exitCode !== 0) {
    gateErrors.push(`Failed to check git status: ${statusRes.stderr.trim() || "unknown error"}`);
  } else if (statusRes.stdout.trim().length > 0) {
    gateErrors.push("Working tree is not clean (commit or stash changes before opening a PR)");
  } else {
    cleanWorkingTree = true;
  }

  // Resolve compareBase: prefer origin/<baseBranch>, fall back to <baseBranch>.
  let compareBase: string | undefined;
  const originBaseCheck = await runner(
    "git",
    ["-C", loaded.repoDir, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseBranch}^{commit}`],
    { env },
  );
  if (originBaseCheck.exitCode === 0) {
    compareBase = `origin/${baseBranch}`;
  } else {
    const localBaseCheck = await runner(
      "git",
      ["-C", loaded.repoDir, "rev-parse", "--verify", "--quiet", `${baseBranch}^{commit}`],
      { env },
    );
    if (localBaseCheck.exitCode === 0) {
      compareBase = baseBranch;
    }
  }

  // Gate 4: Base freshness & non-empty diff.
  let baseFreshAndNonEmpty = false;
  let behindCount: number | undefined;
  let aheadCount: number | undefined;
  if (compareBase === undefined) {
    gateErrors.push(
      `Compare base '${baseBranch}' (or 'origin/${baseBranch}') could not be resolved`,
    );
  } else if (notBaseBranch) {
    const behindRes = await runner(
      "git",
      ["-C", loaded.repoDir, "rev-list", "--count", `${branch}..${compareBase}`],
      { env },
    );
    const aheadRes = await runner(
      "git",
      ["-C", loaded.repoDir, "rev-list", "--count", `${compareBase}..${branch}`],
      { env },
    );
    if (behindRes.exitCode !== 0 || aheadRes.exitCode !== 0) {
      gateErrors.push(
        `Failed to compute commits ahead/behind '${compareBase}'`,
      );
    } else {
      behindCount = Number.parseInt(behindRes.stdout.trim(), 10);
      aheadCount = Number.parseInt(aheadRes.stdout.trim(), 10);
      if (Number.isNaN(behindCount) || Number.isNaN(aheadCount)) {
        gateErrors.push("Failed to parse git rev-list counts");
      } else {
        if (behindCount > 0) {
          gateErrors.push(
            `Branch '${branch}' is ${behindCount} commit(s) behind '${compareBase}'; rebase or merge '${compareBase}' first`,
          );
        }
        if (aheadCount === 0) {
          gateErrors.push(
            `Branch '${branch}' has 0 commits ahead of '${compareBase}'`,
          );
        }
        if (behindCount === 0 && aheadCount > 0) {
          baseFreshAndNonEmpty = true;
        }
      }
    }
  }

  // Gate 3: Artifact exclusion when pr.includeArtifacts !== true.
  let artifactsClean = true;
  const offendingArtifacts: string[] = [];
  if (!includeArtifacts && compareBase !== undefined && notBaseBranch) {
    const diffRes = await runner(
      "git",
      ["-C", loaded.repoDir, "diff", "--name-only", `${compareBase}...${branch}`],
      { env },
    );
    if (diffRes.exitCode !== 0) {
      artifactsClean = false;
      gateErrors.push(
        `Failed to inspect changed files against '${compareBase}': ${diffRes.stderr.trim() || "unknown error"}`,
      );
    } else {
      const files = diffRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      for (const file of files) {
        const normFile = file.replaceAll("\\", "/").replace(/^\.\//, "");
        if (normFile === artifactDir || normFile.startsWith(`${artifactDir}/`)) {
          offendingArtifacts.push(normFile);
        }
      }
      if (offendingArtifacts.length > 0) {
        artifactsClean = false;
        gateErrors.push(
          `Branch '${branch}' modifies artifact directory '${artifactDir}' (${offendingArtifacts.join(", ")}) while pr.includeArtifacts is false`,
        );
      }
    }
  }

  const preflight: LitePrPreflightSummary = {
    branch,
    baseBranch,
    ...(compareBase !== undefined ? { compareBase } : {}),
    includeArtifacts,
    artifactDir,
    notBaseBranch,
    cleanWorkingTree,
    artifactsClean,
    baseFreshAndNonEmpty,
    ...(behindCount !== undefined ? { behindCount } : {}),
    ...(aheadCount !== undefined ? { aheadCount } : {}),
    offendingArtifacts,
  };

  if (gateErrors.length > 0) {
    return {
      ok: false,
      error: `PR open preflight failed: ${gateErrors.join("; ")}`,
      details: { preflight, gateErrors },
    };
  }

  // Resolve PR title (default: latest commit subject on branch).
  let title = opts.title?.trim();
  if (title === undefined || title.length === 0) {
    const logRes = await runner(
      "git",
      ["-C", loaded.repoDir, "log", "-1", "--format=%s", branch],
      { env },
    );
    if (logRes.exitCode !== 0 || logRes.stdout.trim().length === 0) {
      return {
        ok: false,
        error: "PR --title was not provided and latest commit subject could not be read",
        details: { preflight },
      };
    }
    title = logRes.stdout.trim();
  }

  const ctx = await resolveForgeContext({
    repoDir: loaded.repoDir,
    ...(loaded.config !== undefined ? { config: loaded.config } : {}),
    env,
    commandRunner: runner,
    requireToken: !dryRun,
  });
  if (!ctx.ok) return ctx;

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      action: "would_open",
      provider: ctx.provider,
      repo: ctx.repo,
      branch,
      baseBranch,
      title,
      body: bodyText,
      draft,
      headSha,
      preflight,
    };
  }

  if (ctx.provider === "gitea") {
    const repoPath = encodeRepoPath(ctx.repo);
    const existingRes = await giteaRequest({
      fetchFn,
      baseUrl: ctx.baseUrl!,
      path: `/api/v1/repos/${repoPath}/pulls?state=open&limit=50`,
      token: ctx.token!,
    });
    if (!existingRes.ok) {
      return { ok: false, error: existingRes.error, details: { preflight } };
    }
    if (!Array.isArray(existingRes.data)) {
      return {
        ok: false,
        error: "Unexpected non-array response from Gitea pulls endpoint",
        details: { preflight },
      };
    }

    let existingPr: Record<string, unknown> | undefined;
    for (const item of existingRes.data) {
      if (typeof item !== "object" || item === null) continue;
      const pr = item as Record<string, unknown>;
      const headObj = pr["head"] as Record<string, unknown> | undefined;
      const baseObj = pr["base"] as Record<string, unknown> | undefined;
      if (headObj?.["ref"] === branch && baseObj?.["ref"] === baseBranch) {
        existingPr = pr;
        break;
      }
    }

    if (existingPr !== undefined && typeof existingPr["number"] === "number") {
      const prNumber = existingPr["number"];
      const updateRes = await giteaRequest({
        fetchFn,
        baseUrl: ctx.baseUrl!,
        path: `/api/v1/repos/${repoPath}/pulls/${prNumber}`,
        method: "PATCH",
        token: ctx.token!,
        body: { title, body: bodyText },
      });
      if (!updateRes.ok) {
        return { ok: false, error: updateRes.error, details: { preflight } };
      }
      const updated = (
        typeof updateRes.data === "object" && updateRes.data !== null
          ? updateRes.data
          : existingPr
      ) as Record<string, unknown>;
      const updatedHead = updated["head"] as Record<string, unknown> | undefined;
      return {
        ok: true,
        dryRun: false,
        action: "updated",
        provider: "gitea",
        repo: ctx.repo,
        branch,
        baseBranch,
        title: typeof updated["title"] === "string" ? updated["title"] : title,
        body: typeof updated["body"] === "string" ? updated["body"] : bodyText,
        draft,
        headSha: typeof updatedHead?.["sha"] === "string" ? updatedHead["sha"] : headSha,
        number: prNumber,
        url: typeof updated["html_url"] === "string" ? updated["html_url"] : "",
        preflight,
      };
    }

    const createRes = await giteaRequest({
      fetchFn,
      baseUrl: ctx.baseUrl!,
      path: `/api/v1/repos/${repoPath}/pulls`,
      method: "POST",
      token: ctx.token!,
      body: {
        title,
        body: bodyText,
        head: branch,
        base: baseBranch,
        ...(draft ? { draft: true } : {}),
      },
    });
    if (!createRes.ok) {
      return { ok: false, error: createRes.error, details: { preflight } };
    }
    const created = (
      typeof createRes.data === "object" && createRes.data !== null ? createRes.data : {}
    ) as Record<string, unknown>;
    const createdHead = created["head"] as Record<string, unknown> | undefined;
    return {
      ok: true,
      dryRun: false,
      action: "created",
      provider: "gitea",
      repo: ctx.repo,
      branch,
      baseBranch,
      title: typeof created["title"] === "string" ? created["title"] : title,
      body: typeof created["body"] === "string" ? created["body"] : bodyText,
      draft,
      headSha: typeof createdHead?.["sha"] === "string" ? createdHead["sha"] : headSha,
      ...(typeof created["number"] === "number" ? { number: created["number"] } : {}),
      url: typeof created["html_url"] === "string" ? created["html_url"] : "",
      preflight,
    };
  }

  // GitHub via gh CLI.
  const listRes = await runner(
    "gh",
    [
      "pr",
      "list",
      "--repo",
      ctx.repo,
      "--state",
      "open",
      "--base",
      baseBranch,
      "--head",
      branch,
      "--json",
      "number,url,title,headRefOid,isDraft",
    ],
    { cwd: loaded.repoDir, env },
  );
  if (listRes.exitCode !== 0) {
    return {
      ok: false,
      error: `gh pr list failed: ${redactSecrets(listRes.stderr.trim() || listRes.stdout.trim(), [])}`,
      details: { preflight },
    };
  }
  let existingList: unknown;
  try {
    existingList = JSON.parse(listRes.stdout);
  } catch (err) {
    return {
      ok: false,
      error: `Failed to parse gh pr list JSON: ${err instanceof Error ? err.message : String(err)}`,
      details: { preflight },
    };
  }

  if (Array.isArray(existingList) && existingList.length > 0) {
    const first = existingList[0] as Record<string, unknown>;
    const prNum = typeof first["number"] === "number" ? first["number"] : 0;
    const editRes = await runner(
      "gh",
      [
        "pr",
        "edit",
        String(prNum),
        "--repo",
        ctx.repo,
        "--title",
        title,
        "--body",
        bodyText,
      ],
      { cwd: loaded.repoDir, env },
    );
    if (editRes.exitCode !== 0) {
      return {
        ok: false,
        error: `gh pr edit failed: ${redactSecrets(editRes.stderr.trim() || editRes.stdout.trim(), [])}`,
        details: { preflight },
      };
    }
    return {
      ok: true,
      dryRun: false,
      action: "updated",
      provider: "github",
      repo: ctx.repo,
      branch,
      baseBranch,
      title,
      body: bodyText,
      draft: typeof first["isDraft"] === "boolean" ? first["isDraft"] : draft,
      headSha: typeof first["headRefOid"] === "string" ? first["headRefOid"] : headSha,
      number: prNum,
      url: typeof first["url"] === "string" ? first["url"] : "",
      preflight,
    };
  }

  const createGhArgs = [
    "pr",
    "create",
    "--repo",
    ctx.repo,
    "--base",
    baseBranch,
    "--head",
    branch,
    "--title",
    title,
    "--body",
    bodyText,
    ...(draft ? ["--draft"] : []),
  ];
  const createGhRes = await runner("gh", createGhArgs, { cwd: loaded.repoDir, env });
  if (createGhRes.exitCode !== 0) {
    return {
      ok: false,
      error: `gh pr create failed: ${redactSecrets(createGhRes.stderr.trim() || createGhRes.stdout.trim(), [])}`,
      details: { preflight },
    };
  }

  const urlMatch = createGhRes.stdout.trim().match(/https?:\/\/\S+\/pull\/(\d+)/);
  const prUrl = urlMatch?.[0] ?? createGhRes.stdout.trim();
  const prNumber = urlMatch?.[1] !== undefined ? Number.parseInt(urlMatch[1], 10) : undefined;

  return {
    ok: true,
    dryRun: false,
    action: "created",
    provider: "github",
    repo: ctx.repo,
    branch,
    baseBranch,
    title,
    body: bodyText,
    draft,
    headSha,
    ...(prNumber !== undefined ? { number: prNumber } : {}),
    url: prUrl,
    preflight,
  };
}

function summarizeReviews(
  reviews: readonly {
    readonly reviewer: string;
    readonly state: string;
    readonly dismissed?: boolean;
  }[],
): LitePrReviewsSummary {
  const latestByReviewer = new Map<string, "APPROVED" | "REQUEST_CHANGES" | "DISMISSED">();
  for (const review of reviews) {
    const normalized = review.state.toUpperCase();
    if (review.dismissed === true || normalized === "DISMISSED") {
      latestByReviewer.set(review.reviewer, "DISMISSED");
    } else if (normalized === "APPROVED") {
      latestByReviewer.set(review.reviewer, "APPROVED");
    } else if (normalized === "REQUEST_CHANGES" || normalized === "CHANGES_REQUESTED") {
      latestByReviewer.set(review.reviewer, "REQUEST_CHANGES");
    }
    // Ignore COMMENT, COMMENTED, PENDING, etc.
  }

  const unresolvedReviewers: string[] = [];
  let approvedCount = 0;
  for (const [reviewer, verdict] of latestByReviewer.entries()) {
    if (verdict === "REQUEST_CHANGES") {
      unresolvedReviewers.push(reviewer);
    } else if (verdict === "APPROVED") {
      approvedCount += 1;
    }
  }
  unresolvedReviewers.sort((a, b) => a.localeCompare(b));

  return {
    hasUnresolvedChangesRequested: unresolvedReviewers.length > 0,
    unresolvedReviewers,
    approvedCount,
  };
}

export async function getPullRequestStatus(opts: {
  readonly ref: string;
  readonly cwd: string;
  readonly repoDir?: string;
  readonly configPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: LiteFetchFn;
  readonly commandRunner?: LiteCommandRunner;
}): Promise<LitePrStatusResult | LiteForgeFailure> {
  const ref = opts.ref.trim();
  if (ref.length === 0) {
    return { ok: false, error: "PR reference (<number|branch>) must be non-empty" };
  }

  const isNumericRef = /^\d+$/.test(ref);
  if (isNumericRef) {
    if (parsePositiveInt(ref) === undefined) {
      return { ok: false, error: `PR number must be a positive integer, received '${ref}'` };
    }
  } else if (!isValidGitBranchRef(ref)) {
    return { ok: false, error: `Invalid PR branch reference '${ref}'` };
  }

  const loaded = loadOptionalLiteConfig({
    cwd: opts.cwd,
    ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}),
    ...(opts.repoDir !== undefined ? { repoDir: opts.repoDir } : {}),
  });
  if (!loaded.ok) return loaded;

  const env = opts.env ?? process.env;
  const runner = opts.commandRunner ?? defaultCommandRunner;
  const fetchFn = opts.fetchFn ?? fetch;

  const ctx = await resolveForgeContext({
    repoDir: loaded.repoDir,
    ...(loaded.config !== undefined ? { config: loaded.config } : {}),
    env,
    commandRunner: runner,
    requireToken: true,
  });
  if (!ctx.ok) return ctx;

  if (ctx.provider === "gitea") {
    const repoPath = encodeRepoPath(ctx.repo);
    let prObj: Record<string, unknown> | undefined;

    if (isNumericRef) {
      const prRes = await giteaRequest({
        fetchFn,
        baseUrl: ctx.baseUrl!,
        path: `/api/v1/repos/${repoPath}/pulls/${ref}`,
        token: ctx.token!,
      });
      if (!prRes.ok) {
        return { ok: false, error: prRes.error };
      }
      if (typeof prRes.data !== "object" || prRes.data === null || Array.isArray(prRes.data)) {
        return { ok: false, error: "Unexpected response from Gitea pull request endpoint" };
      }
      prObj = prRes.data as Record<string, unknown>;
    } else {
      for (const searchState of ["open", "closed"] as const) {
        const listRes = await giteaRequest({
          fetchFn,
          baseUrl: ctx.baseUrl!,
          path: `/api/v1/repos/${repoPath}/pulls?state=${searchState}&limit=50`,
          token: ctx.token!,
        });
        if (!listRes.ok) {
          return { ok: false, error: listRes.error };
        }
        if (Array.isArray(listRes.data)) {
          for (const item of listRes.data) {
            if (typeof item !== "object" || item === null) continue;
            const candidate = item as Record<string, unknown>;
            const head = candidate["head"] as Record<string, unknown> | undefined;
            if (head?.["ref"] === ref) {
              prObj = candidate;
              break;
            }
          }
        }
        if (prObj !== undefined) break;
      }
      if (prObj === undefined) {
        return {
          ok: false,
          error: `No pull request found for branch '${ref}' in '${ctx.repo}'`,
        };
      }
    }

    const prNumber = typeof prObj["number"] === "number" ? prObj["number"] : 0;
    const headObj = prObj["head"] as Record<string, unknown> | undefined;
    const baseObj = prObj["base"] as Record<string, unknown> | undefined;
    const headSha = typeof headObj?.["sha"] === "string" ? headObj["sha"] : "";
    const headBranch = typeof headObj?.["ref"] === "string" ? headObj["ref"] : "";
    const baseBranch = typeof baseObj?.["ref"] === "string" ? baseObj["ref"] : "";
    const isMerged =
      prObj["merged"] === true ||
      (typeof prObj["merged_at"] === "string" && prObj["merged_at"].length > 0);
    const rawState = typeof prObj["state"] === "string" ? prObj["state"].toLowerCase() : "closed";
    const state: "open" | "merged" | "closed" = isMerged
      ? "merged"
      : rawState === "open"
        ? "open"
        : "closed";

    // Combined commit status.
    let checks: LitePrChecksSummary = {
      state: "empty",
      passed: true,
      total: 0,
      pending: 0,
      failed: 0,
    };
    if (headSha.length > 0) {
      const statusRes = await giteaRequest({
        fetchFn,
        baseUrl: ctx.baseUrl!,
        path: `/api/v1/repos/${repoPath}/commits/${encodeURIComponent(headSha)}/status`,
        token: ctx.token!,
      });
      if (!statusRes.ok) {
        return { ok: false, error: statusRes.error };
      }
      const statusData = (
        typeof statusRes.data === "object" && statusRes.data !== null ? statusRes.data : {}
      ) as Record<string, unknown>;
      const combinedState =
        typeof statusData["state"] === "string" ? statusData["state"].toLowerCase() : "";
      const rawStatuses = Array.isArray(statusData["statuses"])
        ? statusData["statuses"]
        : [];
      let pending = 0;
      let failed = 0;
      for (const st of rawStatuses) {
        if (typeof st !== "object" || st === null) continue;
        const stObj = st as Record<string, unknown>;
        const val =
          typeof stObj["status"] === "string"
            ? stObj["status"].toLowerCase()
            : typeof stObj["state"] === "string"
              ? stObj["state"].toLowerCase()
              : "";
        if (val === "pending") {
          pending += 1;
        } else if (val === "failure" || val === "error" || val === "warning") {
          failed += 1;
        }
      }
      const total = rawStatuses.length;
      const passed =
        pending === 0 &&
        failed === 0 &&
        (combinedState === "success" ||
          (total === 0 &&
            (combinedState === "" || combinedState === "empty" || combinedState === "success")));
      checks = {
        state: combinedState || (total === 0 ? "empty" : "unknown"),
        passed,
        total,
        pending,
        failed,
      };
    }

    // Reviews.
    const reviewsRes = await giteaRequest({
      fetchFn,
      baseUrl: ctx.baseUrl!,
      path: `/api/v1/repos/${repoPath}/pulls/${prNumber}/reviews`,
      token: ctx.token!,
    });
    if (!reviewsRes.ok) {
      return { ok: false, error: reviewsRes.error };
    }
    const rawReviews = Array.isArray(reviewsRes.data) ? reviewsRes.data : [];
    const normalizedReviews: Array<{
      readonly reviewer: string;
      readonly state: string;
      readonly dismissed?: boolean;
    }> = [];
    for (const r of rawReviews) {
      if (typeof r !== "object" || r === null) continue;
      const rObj = r as Record<string, unknown>;
      const userObj = rObj["user"] as Record<string, unknown> | undefined;
      const reviewer =
        typeof userObj?.["login"] === "string"
          ? userObj["login"]
          : typeof userObj?.["username"] === "string"
            ? userObj["username"]
            : typeof userObj?.["id"] === "number"
              ? String(userObj["id"])
              : "unknown";
      const rState = typeof rObj["state"] === "string" ? rObj["state"] : "";
      const dismissed = rObj["dismissed"] === true;
      normalizedReviews.push({
        reviewer,
        state: rState,
        ...(dismissed ? { dismissed: true } : {}),
      });
    }

    return {
      ok: true,
      provider: "gitea",
      repo: ctx.repo,
      number: prNumber,
      url: typeof prObj["html_url"] === "string" ? prObj["html_url"] : "",
      title: typeof prObj["title"] === "string" ? prObj["title"] : "",
      state,
      mergeable: prObj["mergeable"] === true,
      headBranch,
      baseBranch,
      headSha,
      checks,
      reviews: summarizeReviews(normalizedReviews),
    };
  }

  // GitHub via gh CLI.
  const ghRes = await runner(
    "gh",
    [
      "pr",
      "view",
      ref,
      "--repo",
      ctx.repo,
      "--json",
      "number,url,title,state,mergeable,headRefName,baseRefName,headRefOid,statusCheckRollup,reviews,reviewDecision",
    ],
    { cwd: loaded.repoDir, env },
  );
  if (ghRes.exitCode !== 0) {
    return {
      ok: false,
      error: `gh pr view failed: ${redactSecrets(ghRes.stderr.trim() || ghRes.stdout.trim(), [])}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(ghRes.stdout);
  } catch (err) {
    return {
      ok: false,
      error: `Failed to parse gh pr view JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "Unexpected response from gh pr view" };
  }
  const prObj = parsed as Record<string, unknown>;
  const rawState = typeof prObj["state"] === "string" ? prObj["state"].toUpperCase() : "CLOSED";
  const state: "open" | "merged" | "closed" =
    rawState === "MERGED" ? "merged" : rawState === "OPEN" ? "open" : "closed";
  const mergeable = prObj["mergeable"] === "MERGEABLE" || prObj["mergeable"] === true;

  const rollup = Array.isArray(prObj["statusCheckRollup"]) ? prObj["statusCheckRollup"] : [];
  let pending = 0;
  let failed = 0;
  for (const item of rollup) {
    if (typeof item !== "object" || item === null) continue;
    const c = item as Record<string, unknown>;
    const status = typeof c["status"] === "string" ? c["status"].toUpperCase() : undefined;
    const conclusion =
      typeof c["conclusion"] === "string" ? c["conclusion"].toUpperCase() : undefined;
    const ctxState = typeof c["state"] === "string" ? c["state"].toUpperCase() : undefined;

    if (status !== undefined) {
      if (status !== "COMPLETED") {
        pending += 1;
      } else if (
        conclusion !== "SUCCESS" &&
        conclusion !== "NEUTRAL" &&
        conclusion !== "SKIPPED"
      ) {
        failed += 1;
      }
    } else if (ctxState !== undefined) {
      if (ctxState === "PENDING" || ctxState === "EXPECTED") {
        pending += 1;
      } else if (ctxState !== "SUCCESS") {
        failed += 1;
      }
    }
  }
  const total = rollup.length;
  const checks: LitePrChecksSummary = {
    state:
      failed > 0 ? "failure" : pending > 0 ? "pending" : total > 0 ? "success" : "empty",
    passed: pending === 0 && failed === 0,
    total,
    pending,
    failed,
  };

  const rawReviews = Array.isArray(prObj["reviews"]) ? prObj["reviews"] : [];
  const normalizedReviews: Array<{ readonly reviewer: string; readonly state: string }> = [];
  for (const r of rawReviews) {
    if (typeof r !== "object" || r === null) continue;
    const rObj = r as Record<string, unknown>;
    const authorObj = rObj["author"] as Record<string, unknown> | undefined;
    const reviewer =
      typeof authorObj?.["login"] === "string" ? authorObj["login"] : "unknown";
    const rState = typeof rObj["state"] === "string" ? rObj["state"] : "";
    normalizedReviews.push({ reviewer, state: rState });
  }
  let reviews = summarizeReviews(normalizedReviews);
  if (
    prObj["reviewDecision"] === "CHANGES_REQUESTED" &&
    !reviews.hasUnresolvedChangesRequested
  ) {
    reviews = {
      ...reviews,
      hasUnresolvedChangesRequested: true,
    };
  }

  return {
    ok: true,
    provider: "github",
    repo: ctx.repo,
    number: typeof prObj["number"] === "number" ? prObj["number"] : 0,
    url: typeof prObj["url"] === "string" ? prObj["url"] : "",
    title: typeof prObj["title"] === "string" ? prObj["title"] : "",
    state,
    mergeable,
    headBranch: typeof prObj["headRefName"] === "string" ? prObj["headRefName"] : "",
    baseBranch: typeof prObj["baseRefName"] === "string" ? prObj["baseRefName"] : "",
    headSha: typeof prObj["headRefOid"] === "string" ? prObj["headRefOid"] : "",
    checks,
    reviews,
  };
}

export async function mergePullRequest(opts: {
  readonly prNumber: number | string;
  readonly confirmHumanApproval: boolean;
  readonly verifiedSha?: string;
  readonly strategy?: string;
  readonly keepBranch?: boolean;
  readonly dryRun?: boolean;
  readonly cwd: string;
  readonly repoDir?: string;
  readonly configPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: LiteFetchFn;
  readonly commandRunner?: LiteCommandRunner;
}): Promise<
  LiteOperationResult<{
    readonly dryRun: boolean;
    readonly merged: boolean;
    readonly provider: "gitea" | "github";
    readonly repo: string;
    readonly number: number;
    readonly strategy: LiteMergeStrategy;
    readonly deleteBranch: boolean;
    readonly verifiedSha: string;
    readonly gates: LitePrMergeGates;
    readonly status: LitePrStatusResult;
  }>
> {
  // Pre-network fail-closed validation.
  const prNum = parsePositiveInt(opts.prNumber);
  if (prNum === undefined) {
    return {
      ok: false,
      error: `PR number must be a positive integer, received '${String(opts.prNumber)}'`,
    };
  }
  if (!opts.confirmHumanApproval) {
    return {
      ok: false,
      error: "Refusing to merge PR: explicit --confirm-human-approval flag is required",
    };
  }
  if (opts.verifiedSha === undefined || !FULL_SHA_RE.test(opts.verifiedSha)) {
    return {
      ok: false,
      error:
        "Refusing to merge PR: --verified-sha must be a full 40-character hexadecimal commit SHA",
    };
  }
  const verifiedSha = opts.verifiedSha;

  if (opts.strategy !== undefined && !VALID_MERGE_STRATEGIES.has(opts.strategy)) {
    return {
      ok: false,
      error: `Invalid merge --strategy '${opts.strategy}': must be one of 'squash', 'merge', or 'rebase'`,
    };
  }

  const loaded = loadOptionalLiteConfig({
    cwd: opts.cwd,
    ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}),
    ...(opts.repoDir !== undefined ? { repoDir: opts.repoDir } : {}),
  });
  if (!loaded.ok) return loaded;

  const effectiveStrategy: LiteMergeStrategy =
    (opts.strategy as LiteMergeStrategy | undefined) ??
    loaded.config?.pr?.mergeStrategy ??
    DEFAULT_PR_MERGE_STRATEGY;
  const deleteBranch = opts.keepBranch !== true;
  const dryRun = opts.dryRun === true;
  const env = opts.env ?? process.env;
  const runner = opts.commandRunner ?? defaultCommandRunner;
  const fetchFn = opts.fetchFn ?? fetch;

  const status = await getPullRequestStatus({
    ref: String(prNum),
    cwd: opts.cwd,
    ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}),
    ...(opts.repoDir !== undefined ? { repoDir: opts.repoDir } : {}),
    env,
    fetchFn,
    commandRunner: runner,
  });
  if (!status.ok) return status;

  // Evaluate 4 Hard Gates (in BOTH normal and --dry-run modes).
  const gates: LitePrMergeGates = {
    openAndMergeable: status.state === "open" && status.mergeable === true,
    checksPassed: status.checks.passed === true,
    reviewsClear: status.reviews.hasUnresolvedChangesRequested === false,
    headShaMatched: status.headSha.toLowerCase() === verifiedSha.toLowerCase(),
  };

  const gateFailures: string[] = [];
  if (!gates.openAndMergeable) {
    gateFailures.push(
      `openAndMergeable failed (state=${status.state}, mergeable=${String(status.mergeable)})`,
    );
  }
  if (!gates.checksPassed) {
    gateFailures.push(
      `checksPassed failed (state=${status.checks.state}, pending=${status.checks.pending}, failed=${status.checks.failed})`,
    );
  }
  if (!gates.reviewsClear) {
    gateFailures.push(
      `reviewsClear failed (unresolved changes requested by: ${status.reviews.unresolvedReviewers.join(", ") || "reviewer"})`,
    );
  }
  if (!gates.headShaMatched) {
    gateFailures.push(
      `headShaMatched failed (live headSha=${status.headSha}, verifiedSha=${verifiedSha})`,
    );
  }

  if (gateFailures.length > 0) {
    return {
      ok: false,
      error: `PR #${prNum} merge blocked by hard gate(s): ${gateFailures.join("; ")}`,
      details: {
        number: prNum,
        strategy: effectiveStrategy,
        deleteBranch,
        gates,
        gateFailures,
        status,
      },
    };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      merged: false,
      provider: status.provider,
      repo: status.repo,
      number: prNum,
      strategy: effectiveStrategy,
      deleteBranch,
      verifiedSha,
      gates,
      status,
    };
  }

  const ctx = await resolveForgeContext({
    repoDir: loaded.repoDir,
    ...(loaded.config !== undefined ? { config: loaded.config } : {}),
    env,
    commandRunner: runner,
    requireToken: true,
  });
  if (!ctx.ok) return ctx;

  if (ctx.provider === "gitea") {
    const mergeRes = await giteaRequest({
      fetchFn,
      baseUrl: ctx.baseUrl!,
      path: `/api/v1/repos/${encodeRepoPath(ctx.repo)}/pulls/${prNum}/merge`,
      method: "POST",
      token: ctx.token!,
      body: {
        Do: effectiveStrategy,
        head_commit_id: verifiedSha,
        delete_branch_after_merge: deleteBranch,
      },
    });
    if (!mergeRes.ok) {
      return {
        ok: false,
        error: mergeRes.error,
        details: { number: prNum, gates, status },
      };
    }

    return {
      ok: true,
      dryRun: false,
      merged: true,
      provider: "gitea",
      repo: ctx.repo,
      number: prNum,
      strategy: effectiveStrategy,
      deleteBranch,
      verifiedSha,
      gates,
      status,
    };
  }

  const ghMergeArgs = [
    "pr",
    "merge",
    String(prNum),
    "--repo",
    ctx.repo,
    `--${effectiveStrategy}`,
    "--match-head-commit",
    verifiedSha,
    ...(deleteBranch ? ["--delete-branch"] : []),
  ];
  const ghMergeRes = await runner("gh", ghMergeArgs, { cwd: loaded.repoDir, env });
  if (ghMergeRes.exitCode !== 0) {
    return {
      ok: false,
      error: `gh pr merge failed: ${redactSecrets(ghMergeRes.stderr.trim() || ghMergeRes.stdout.trim(), [])}`,
      details: { number: prNum, gates, status },
    };
  }

  return {
    ok: true,
    dryRun: false,
    merged: true,
    provider: "github",
    repo: ctx.repo,
    number: prNum,
    strategy: effectiveStrategy,
    deleteBranch,
    verifiedSha,
    gates,
    status,
  };
}
