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

const REQUIRED_ROLES = ["po", "developer", "reviewer"] as const;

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
