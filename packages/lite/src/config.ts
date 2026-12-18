import { checkCrossFamily } from "./cross-family.ts";
import type { CrossFamilyCheckResult } from "./cross-family.ts";

export interface LiteRoleConfig {
  readonly agent: string;
  readonly model: string;
  readonly effort?: string;
}

export interface LiteDesignConfig {
  readonly mcp?: string;
  readonly artifactDir?: string;
}

export interface LiteConcurrencyConfig {
  readonly maxParallelWorkers?: number;
  readonly maxReviewRounds?: number;
  readonly enforceCrossFamilyReview?: boolean;
}

export type LiteForgeProvider = "auto" | "gitea" | "github" | "none";

export type LiteMergeStrategy = "squash" | "merge" | "rebase";

export interface LiteForgeConfig {
  readonly provider: LiteForgeProvider;
  readonly baseUrl?: string;
  readonly repo?: string;
  readonly tokenEnvVar?: string;
}

export interface LitePrConfig {
  readonly baseBranch?: string;
  readonly mergeStrategy?: LiteMergeStrategy;
  readonly draft?: boolean;
  readonly includeArtifacts?: boolean;
}

export interface ParsedRemoteRepo {
  readonly provider: "github" | "gitea";
  readonly host: string;
  readonly repo: string;
  readonly baseUrl?: string;
}

export interface UrworkLiteConfig {
  readonly schemaVersion: "0.1";
  readonly roles: {
    readonly po: LiteRoleConfig;
    readonly developer: LiteRoleConfig;
    readonly reviewer: LiteRoleConfig;
    readonly integrator?: LiteRoleConfig;
  };
  readonly design?: LiteDesignConfig;
  readonly concurrency?: LiteConcurrencyConfig;
  readonly forge?: LiteForgeConfig;
  readonly pr?: LitePrConfig;
  readonly verifyCommands?: readonly string[];
}

export interface EffectiveLiteRoles {
  readonly po: LiteRoleConfig;
  readonly developer: LiteRoleConfig;
  readonly reviewer: LiteRoleConfig;
  readonly integrator: LiteRoleConfig;
  readonly integratorFallbackUsed: boolean;
}

export interface LiteConfigValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly crossFamily?: CrossFamilyCheckResult;
}

export const DEFAULT_LITE_CONFIG_FILENAME = ".urwork-lite.json";
export const DEFAULT_LITE_ARTIFACT_DIR = ".urwork-lite";
export const DEFAULT_MAX_PARALLEL_WORKERS = 4;
export const DEFAULT_MAX_REVIEW_ROUNDS = 2;
export const DEFAULT_PR_BASE_BRANCH = "main";
export const DEFAULT_PR_MERGE_STRATEGY: LiteMergeStrategy = "squash";
export const DEFAULT_GITEA_TOKEN_ENV_VAR = "GITEA_TOKEN";

const REQUIRED_ROLES = ["po", "developer", "reviewer"] as const;
const VALID_FORGE_PROVIDERS = new Set<string>(["auto", "gitea", "github", "none"]);
const VALID_MERGE_STRATEGIES = new Set<string>(["squash", "merge", "rebase"]);
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SCP_REMOTE_RE = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):\/?([^/\s]+\/[^/\s]+)$/;

export function resolveIntegratorRole(config: UrworkLiteConfig): LiteRoleConfig {
  return config.roles.integrator ?? config.roles.reviewer;
}

export function resolveEffectiveRoles(config: UrworkLiteConfig): EffectiveLiteRoles {
  return {
    po: config.roles.po,
    developer: config.roles.developer,
    reviewer: config.roles.reviewer,
    integrator: resolveIntegratorRole(config),
    integratorFallbackUsed: config.roles.integrator === undefined,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isValidRepoSlug(value: string): boolean {
  if (!REPO_SLUG_RE.test(value)) {
    return false;
  }
  const parts = value.split("/");
  if (parts.length !== 2) {
    return false;
  }
  const owner = parts[0];
  const repo = parts[1];
  if (owner === undefined || repo === undefined) {
    return false;
  }
  if (owner === "." || owner === ".." || repo === "." || repo === "..") {
    return false;
  }
  return true;
}

export function isValidGitBranchRef(value: string): boolean {
  if (value.length === 0 || value.trim() !== value) {
    return false;
  }
  if (/[\x00-\x1f\x7f\s]/.test(value)) {
    return false;
  }
  if (
    value.startsWith("-") ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.includes("..") ||
    value.includes("//") ||
    value.includes("@{") ||
    value === "@"
  ) {
    return false;
  }
  if (/[~^:?*[\\]/.test(value)) {
    return false;
  }
  const segments = value.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === ".." || seg.endsWith(".lock")) {
      return false;
    }
  }
  return true;
}

function validateForgeBaseUrl(rawUrl: string): string | undefined {
  if (rawUrl.includes("\0") || /[\x00-\x1f\x7f\s]/.test(rawUrl)) {
    return "must not contain whitespace or control characters";
  }
  if (rawUrl.length === 0) {
    return "must be a valid http:// or https:// URL";
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "must be a valid http:// or https:// URL";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "must use http: or https: scheme";
  }
  if (parsed.hostname.length === 0) {
    return "must include a valid hostname";
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return "must not contain embedded credentials";
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    return "must not include query parameters or hash fragments";
  }
  return undefined;
}

export function parseGitRemoteUrl(remoteUrl: string): ParsedRemoteRepo | undefined {
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0 || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    return undefined;
  }

  let host: string;
  let repoRaw: string;
  let inferredBaseUrl: string | undefined;

  if (trimmed.includes("://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:" &&
      parsed.protocol !== "ssh:"
    ) {
      return undefined;
    }
    if (parsed.hostname.length === 0) {
      return undefined;
    }
    host = parsed.hostname.toLowerCase();
    const pathClean = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
    const segments = pathClean.split("/").filter((s) => s.length > 0);
    if (segments.length !== 2) {
      return undefined;
    }
    const owner = segments[0];
    const repoPart = segments[1];
    if (owner === undefined || repoPart === undefined) {
      return undefined;
    }
    repoRaw = `${owner}/${repoPart}`;
    const isGitHub = host === "github.com";
    if (!isGitHub) {
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        inferredBaseUrl = `${parsed.protocol}//${parsed.host}`;
      } else {
        inferredBaseUrl = `https://${host}`;
      }
    }
  } else {
    const match = SCP_REMOTE_RE.exec(trimmed);
    if (match === null) {
      return undefined;
    }
    const matchedHost = match[1];
    const matchedPath = match[2];
    if (matchedHost === undefined || matchedPath === undefined) {
      return undefined;
    }
    host = matchedHost.toLowerCase();
    repoRaw = matchedPath.replace(/\/+$/, "");
    if (host !== "github.com") {
      inferredBaseUrl = `https://${host}`;
    }
  }

  const repo = repoRaw.endsWith(".git") ? repoRaw.slice(0, -4) : repoRaw;
  if (!isValidRepoSlug(repo)) {
    return undefined;
  }

  const provider: "github" | "gitea" = host === "github.com" ? "github" : "gitea";
  return {
    provider,
    host,
    repo,
    ...(inferredBaseUrl !== undefined ? { baseUrl: inferredBaseUrl } : {}),
  };
}

function validateSafeRelativeDir(rawPath: string): string | undefined {
  if (rawPath.includes("\0")) {
    return "must not contain NUL bytes";
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return "must be a non-empty relative path";
  }
  const posix = trimmed.replaceAll("\\", "/");
  if (posix.startsWith("/") || /^[a-zA-Z]:/.test(posix)) {
    return "must be a relative path inside the repository (not absolute)";
  }
  const segments = posix.split("/").filter((seg) => seg.length > 0);
  if (segments.length === 0 || (segments.length === 1 && segments[0] === ".")) {
    return "must reference a subdirectory inside the repository";
  }
  for (const segment of segments) {
    if (segment === ".." || segment === ".") {
      return "must not contain path traversal or dot segments ('.' or '..')";
    }
  }
  if (segments[0]?.toLowerCase() === ".git") {
    return "must not point into '.git'";
  }
  return undefined;
}

export function createDefaultLiteConfig(opts?: {
  readonly designMcp?: string;
}): UrworkLiteConfig {
  const designMcp = opts?.designMcp?.trim();
  const design: LiteDesignConfig = {
    ...(designMcp ? { mcp: designMcp } : { mcp: "opendesign" }),
    artifactDir: DEFAULT_LITE_ARTIFACT_DIR,
  };

  return {
    schemaVersion: "0.1",
    roles: {
      po: {
        agent: "claude",
        model: "claude-sonnet-4-6",
      },
      developer: {
        agent: "codex",
        model: "gpt-5.4",
        effort: "medium",
      },
      reviewer: {
        agent: "claude",
        model: "claude-sonnet-4-6",
      },
    },
    design,
    concurrency: {
      maxParallelWorkers: DEFAULT_MAX_PARALLEL_WORKERS,
      maxReviewRounds: DEFAULT_MAX_REVIEW_ROUNDS,
      enforceCrossFamilyReview: true,
    },
    forge: {
      provider: "auto",
      tokenEnvVar: DEFAULT_GITEA_TOKEN_ENV_VAR,
    },
    pr: {
      baseBranch: DEFAULT_PR_BASE_BRANCH,
      mergeStrategy: DEFAULT_PR_MERGE_STRATEGY,
      draft: false,
      includeArtifacts: false,
    },
    verifyCommands: ["npm test"],
  };
}

function validateLiteRoleEntry(
  roleName: string,
  roleVal: unknown,
  errors: string[],
  warnings: string[],
): { readonly model?: string } {
  if (!isPlainObject(roleVal)) {
    errors.push(`Field 'roles.${roleName}' must be a plain object`);
    return {};
  }

  const agent = roleVal["agent"];
  const model = roleVal["model"];
  const effort = roleVal["effort"];

  if (!isNonEmptyString(agent)) {
    errors.push(`Field 'roles.${roleName}.agent' must be a non-empty string`);
  }
  if (!isNonEmptyString(model)) {
    errors.push(`Field 'roles.${roleName}.model' must be a non-empty string`);
  }
  if (effort !== undefined && !isNonEmptyString(effort)) {
    errors.push(`Field 'roles.${roleName}.effort' must be a non-empty string when provided`);
  }

  if (isNonEmptyString(agent)) {
    const normalizedAgent = agent.trim().toLowerCase();
    if (normalizedAgent === "opencode2" || normalizedAgent === "zcode") {
      warnings.push(
        `Role '${roleName}' uses agent '${normalizedAgent}': Orca worker-start ignores --model for '${normalizedAgent}' and --effort requires --model, so omit both --model and --effort when launching '${normalizedAgent}' (model routing depends on that CLI's local default).`,
      );
    }
    if (normalizedAgent === "opencode" && isNonEmptyString(effort)) {
      warnings.push(
        `Role '${roleName}' sets effort '${effort.trim()}' on agent 'opencode': Orca worker-start does not accept --effort for 'opencode'.`,
      );
    }
  }

  return isNonEmptyString(model) ? { model: model.trim() } : {};
}

export function validateLiteConfig(raw: unknown): LiteConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!isPlainObject(raw)) {
    return {
      valid: false,
      errors: ["Config root must be a plain JSON object"],
      warnings,
    };
  }

  if (raw["schemaVersion"] !== "0.1") {
    errors.push(
      `Unsupported or missing schemaVersion: expected "0.1", received ${JSON.stringify(raw["schemaVersion"])}`,
    );
  }

  let developerModel: string | undefined;
  let reviewerModel: string | undefined;

  const rawRoles = raw["roles"];
  if (!isPlainObject(rawRoles)) {
    errors.push(
      "Field 'roles' must be a plain object with po, developer, and reviewer (plus optional integrator)",
    );
  } else {
    for (const roleName of REQUIRED_ROLES) {
      const validated = validateLiteRoleEntry(roleName, rawRoles[roleName], errors, warnings);
      if (roleName === "developer" && validated.model !== undefined) {
        developerModel = validated.model;
      }
      if (roleName === "reviewer" && validated.model !== undefined) {
        reviewerModel = validated.model;
      }
    }

    if (rawRoles["integrator"] !== undefined) {
      validateLiteRoleEntry("integrator", rawRoles["integrator"], errors, warnings);
    }
  }

  const rawDesign = raw["design"];
  if (rawDesign !== undefined) {
    if (!isPlainObject(rawDesign)) {
      errors.push("Field 'design' must be a plain object when provided");
    } else {
      const mcp = rawDesign["mcp"];
      if (mcp !== undefined && !isNonEmptyString(mcp)) {
        errors.push("Field 'design.mcp' must be a non-empty string when provided");
      }
      const artifactDir = rawDesign["artifactDir"];
      if (artifactDir !== undefined) {
        if (typeof artifactDir !== "string") {
          errors.push("Field 'design.artifactDir' must be a string when provided");
        } else {
          const pathError = validateSafeRelativeDir(artifactDir);
          if (pathError !== undefined) {
            errors.push(`Field 'design.artifactDir' ${pathError}`);
          }
        }
      }
    }
  }

  let enforceCrossFamilyReview = true;
  const rawConcurrency = raw["concurrency"];
  if (rawConcurrency !== undefined) {
    if (!isPlainObject(rawConcurrency)) {
      errors.push("Field 'concurrency' must be a plain object when provided");
    } else {
      const maxParallelWorkers = rawConcurrency["maxParallelWorkers"];
      if (maxParallelWorkers !== undefined) {
        if (
          typeof maxParallelWorkers !== "number" ||
          !Number.isInteger(maxParallelWorkers) ||
          maxParallelWorkers < 1 ||
          maxParallelWorkers > 8
        ) {
          errors.push(
            "Field 'concurrency.maxParallelWorkers' must be an integer between 1 and 8",
          );
        }
      }

      const maxReviewRounds = rawConcurrency["maxReviewRounds"];
      if (maxReviewRounds !== undefined) {
        if (
          typeof maxReviewRounds !== "number" ||
          !Number.isInteger(maxReviewRounds) ||
          maxReviewRounds < 1 ||
          maxReviewRounds > 5
        ) {
          errors.push(
            "Field 'concurrency.maxReviewRounds' must be an integer between 1 and 5",
          );
        }
      }

      const enforce = rawConcurrency["enforceCrossFamilyReview"];
      if (enforce !== undefined) {
        if (typeof enforce !== "boolean") {
          errors.push(
            "Field 'concurrency.enforceCrossFamilyReview' must be a boolean when provided",
          );
        } else {
          enforceCrossFamilyReview = enforce;
        }
      }
    }
  }

  const rawForge = raw["forge"];
  if (rawForge !== undefined) {
    if (!isPlainObject(rawForge)) {
      errors.push("Field 'forge' must be a plain object when provided");
    } else {
      const provider = rawForge["provider"];
      if (typeof provider !== "string" || !VALID_FORGE_PROVIDERS.has(provider)) {
        errors.push(
          "Field 'forge.provider' must be one of 'auto', 'gitea', 'github', or 'none'",
        );
      }

      const baseUrl = rawForge["baseUrl"];
      if (baseUrl !== undefined) {
        if (typeof baseUrl !== "string") {
          errors.push("Field 'forge.baseUrl' must be a string when provided");
        } else {
          const urlErr = validateForgeBaseUrl(baseUrl);
          if (urlErr !== undefined) {
            errors.push(`Field 'forge.baseUrl' ${urlErr}`);
          }
        }
      }

      const repo = rawForge["repo"];
      if (repo !== undefined) {
        if (typeof repo !== "string" || !isValidRepoSlug(repo)) {
          errors.push(
            "Field 'forge.repo' must be a strict 'owner/repo' slug without '.' or '..' segments",
          );
        }
      }

      const tokenEnvVar = rawForge["tokenEnvVar"];
      if (tokenEnvVar !== undefined) {
        if (typeof tokenEnvVar !== "string" || !ENV_VAR_NAME_RE.test(tokenEnvVar)) {
          errors.push(
            "Field 'forge.tokenEnvVar' must be a valid environment variable name (/^[A-Za-z_][A-Za-z0-9_]*$/)",
          );
        }
      }
    }
  }

  const rawPr = raw["pr"];
  if (rawPr !== undefined) {
    if (!isPlainObject(rawPr)) {
      errors.push("Field 'pr' must be a plain object when provided");
    } else {
      const baseBranch = rawPr["baseBranch"];
      if (baseBranch !== undefined) {
        if (typeof baseBranch !== "string" || !isValidGitBranchRef(baseBranch)) {
          errors.push("Field 'pr.baseBranch' must be a valid safe git branch name");
        }
      }

      const mergeStrategy = rawPr["mergeStrategy"];
      if (mergeStrategy !== undefined) {
        if (typeof mergeStrategy !== "string" || !VALID_MERGE_STRATEGIES.has(mergeStrategy)) {
          errors.push(
            "Field 'pr.mergeStrategy' must be one of 'squash', 'merge', or 'rebase'",
          );
        }
      }

      const draft = rawPr["draft"];
      if (draft !== undefined && typeof draft !== "boolean") {
        errors.push("Field 'pr.draft' must be a boolean when provided");
      }

      const includeArtifacts = rawPr["includeArtifacts"];
      if (includeArtifacts !== undefined && typeof includeArtifacts !== "boolean") {
        errors.push("Field 'pr.includeArtifacts' must be a boolean when provided");
      }
    }
  }

  const rawVerifyCommands = raw["verifyCommands"];
  if (rawVerifyCommands !== undefined) {
    if (!Array.isArray(rawVerifyCommands)) {
      errors.push("Field 'verifyCommands' must be an array of non-empty strings when provided");
    } else {
      for (let i = 0; i < rawVerifyCommands.length; i += 1) {
        if (!isNonEmptyString(rawVerifyCommands[i])) {
          errors.push(`Field 'verifyCommands[${i}]' must be a non-empty string`);
        }
      }
    }
  }

  let crossFamily: CrossFamilyCheckResult | undefined;
  if (developerModel !== undefined && reviewerModel !== undefined) {
    crossFamily = checkCrossFamily({
      authorRole: "developer",
      authorModel: developerModel,
      reviewerRole: "reviewer",
      reviewerModel,
    });
    if (!crossFamily.passed) {
      if (enforceCrossFamilyReview) {
        errors.push(crossFamily.reason);
      } else {
        warnings.push(
          `Cross-family review check relaxed (enforceCrossFamilyReview=false): ${crossFamily.reason}`,
        );
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    ...(crossFamily !== undefined ? { crossFamily } : {}),
  };
}
