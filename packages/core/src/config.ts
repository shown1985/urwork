import { checkCrossFamily } from "./cross-family.ts";
import type { GovernanceRoleId } from "./types.ts";

export interface BotSlotConfig {
  readonly name: string;
  readonly agent: string;
  readonly model: string;
  readonly effort?: string;
  readonly enabled: boolean;
}

export const BUILTIN_GITEA_DEFAULT_URL = "http://localhost:13000";
export const BUILTIN_GITEA_DEFAULT_ADMIN_USER = "urwork";
export const BUILTIN_GITEA_DEFAULT_ADMIN_PASSWORD = "urwork";

export interface ForgeRolePrincipalSpec {
  readonly role:
    | "advisor"
    | "coordinator"
    | "po"
    | "lead"
    | "builder"
    | "reviewer"
    | "pmo";
  readonly username: string;
  readonly email: string;
  readonly tokenEnvVar: string;
  readonly repoPermission: "read" | "write";
}

export const URWORK_FORGE_ROLE_PRINCIPALS: readonly ForgeRolePrincipalSpec[] = [
  {
    role: "advisor",
    username: "urwork-advisor",
    email: "advisor@urwork.local",
    tokenEnvVar: "URWORK_GITEA_ADVISOR_TOKEN",
    repoPermission: "read",
  },
  {
    role: "coordinator",
    username: "urwork-coordinator",
    email: "coordinator@urwork.local",
    tokenEnvVar: "URWORK_GITEA_COORDINATOR_TOKEN",
    repoPermission: "read",
  },
  {
    role: "po",
    username: "urwork-po",
    email: "po@urwork.local",
    tokenEnvVar: "URWORK_GITEA_PO_TOKEN",
    repoPermission: "write",
  },
  {
    role: "lead",
    username: "urwork-lead",
    email: "lead@urwork.local",
    tokenEnvVar: "URWORK_GITEA_LEAD_TOKEN",
    repoPermission: "write",
  },
  {
    role: "builder",
    username: "urwork-builder",
    email: "builder@urwork.local",
    tokenEnvVar: "URWORK_GITEA_BUILDER_TOKEN",
    repoPermission: "write",
  },
  {
    role: "reviewer",
    username: "urwork-reviewer",
    email: "reviewer@urwork.local",
    tokenEnvVar: "URWORK_GITEA_REVIEWER_TOKEN",
    repoPermission: "write",
  },
  {
    role: "pmo",
    username: "urwork-pmo",
    email: "pmo@urwork.local",
    tokenEnvVar: "URWORK_GITEA_PMO_TOKEN",
    repoPermission: "write",
  },
];

export interface ForgeConfig {
  readonly provider: "gitea" | "none";
  readonly mode: "local-docker" | "remote" | "disabled";
  readonly baseUrl?: string;
  readonly owner?: string;
  readonly adminUser?: string;
  readonly defaultRepo?: string;
  readonly tokenEnvVar: string;
}

export interface UrworkGlobalConfig {
  readonly schemaVersion: "0.1";
  readonly updatedAt: string;
  readonly host: {
    readonly target: string;
    readonly version: string;
    readonly environment: string;
    readonly orcaBotsDir?: string;
  };
  readonly bots: {
    readonly advisor: BotSlotConfig;
    readonly coordinator: BotSlotConfig;
    readonly lead: BotSlotConfig;
    readonly pmo: BotSlotConfig;
  };
  readonly execution: {
    readonly poAgent?: string;
    readonly poModel?: string;
    readonly poEffort?: string;
    readonly builderAgent: string;
    readonly builderModel: string;
    readonly builderEffort?: string;
    readonly reviewerAgent: string;
    readonly reviewerModel: string;
    readonly reviewerEffort?: string;
  };
  readonly forge: ForgeConfig;
}

export interface GlobalConfigOverrides {
  readonly updatedAt?: string;
  readonly host?: Partial<UrworkGlobalConfig["host"]>;
  readonly bots?: {
    readonly advisor?: Partial<BotSlotConfig>;
    readonly coordinator?: Partial<BotSlotConfig>;
    readonly lead?: Partial<BotSlotConfig>;
    readonly pmo?: Partial<BotSlotConfig>;
  };
  readonly execution?: Partial<UrworkGlobalConfig["execution"]>;
  readonly forge?: Partial<ForgeConfig>;
}

export function createDefaultGlobalConfig(
  overrides: GlobalConfigOverrides = {},
): UrworkGlobalConfig {
  const defaultAdvisor: BotSlotConfig = {
    name: "CEO",
    agent: "antigravity",
    model: "claude-opus-5-5",
    effort: "high",
    enabled: true,
    ...overrides.bots?.advisor,
  };
  const defaultCoordinator: BotSlotConfig = {
    name: "COO",
    agent: "antigravity",
    model: "gemini-4-neon",
    effort: "high",
    enabled: true,
    ...overrides.bots?.coordinator,
  };
  const defaultLead: BotSlotConfig = {
    name: "urwork-lead",
    agent: "antigravity",
    model: "gemini-4-carbon",
    effort: "high",
    enabled: false,
    ...overrides.bots?.lead,
  };
  const defaultPmo: BotSlotConfig = {
    name: "PMO",
    agent: "antigravity",
    model: "gemini-4-carbon",
    effort: "medium",
    enabled: true,
    ...overrides.bots?.pmo,
  };

  return {
    schemaVersion: "0.1",
    updatedAt: overrides.updatedAt ?? new Date().toISOString(),
    host: {
      target: "orca",
      version: "auto",
      environment: "local",
      ...overrides.host,
    },
    bots: {
      advisor: defaultAdvisor,
      coordinator: defaultCoordinator,
      lead: defaultLead,
      pmo: defaultPmo,
    },
    execution: {
      builderAgent: "antigravity",
      builderModel: "claude-sonnet-5-5",
      builderEffort: "medium",
      reviewerAgent: "antigravity",
      reviewerModel: "gemini-4-carbon",
      reviewerEffort: "high",
      ...overrides.execution,
    },
    forge: {
      provider: "gitea",
      mode: "local-docker",
      baseUrl: BUILTIN_GITEA_DEFAULT_URL,
      owner: BUILTIN_GITEA_DEFAULT_ADMIN_USER,
      adminUser: BUILTIN_GITEA_DEFAULT_ADMIN_USER,
      tokenEnvVar: "URWORK_GITEA_TOKEN",
      ...overrides.forge,
    },
  };
}

export interface GlobalConfigValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export function validateGlobalConfig(
  config: UrworkGlobalConfig,
): GlobalConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (config.schemaVersion !== "0.1") {
    errors.push(`Unsupported schemaVersion '${config.schemaVersion}' (expected '0.1')`);
  }

  const roles: readonly GovernanceRoleId[] = [
    "advisor",
    "coordinator",
    "lead",
    "pmo",
  ];
  const seenNames = new Map<string, GovernanceRoleId>();

  for (const role of roles) {
    const slot = config.bots[role];
    if (!slot.enabled) continue;
    const trimmed = slot.name.trim();
    if (!trimmed) {
      errors.push(`Bot '${role}' is enabled but has an empty name`);
      continue;
    }
    if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
      errors.push(`Bot '${role}' name '${slot.name}' cannot contain path separators`);
    }
    const key = trimmed.toLowerCase();
    const prev = seenNames.get(key);
    if (prev) {
      errors.push(
        `Duplicate enabled bot name '${slot.name}' shared by '${prev}' and '${role}'`,
      );
    } else {
      seenNames.set(key, role);
    }
    if (!slot.agent.trim()) {
      errors.push(`Bot '${role}' requires a non-empty agent identifier`);
    }
    if (!slot.model.trim()) {
      errors.push(`Bot '${role}' requires a non-empty model identifier`);
    }
  }

  if (config.execution.poAgent !== undefined && !config.execution.poAgent.trim()) {
    errors.push("Execution 'poAgent' cannot be empty when specified");
  }
  if (config.execution.poModel !== undefined && !config.execution.poModel.trim()) {
    errors.push("Execution 'poModel' cannot be empty when specified");
  }
  if (!config.execution.builderAgent.trim()) {
    errors.push("Execution 'builderAgent' requires a non-empty agent identifier");
  }
  if (!config.execution.reviewerAgent.trim()) {
    errors.push("Execution 'reviewerAgent' requires a non-empty agent identifier");
  }

  const execFamily = checkCrossFamily({
    authorRole: "builder",
    authorModel: config.execution.builderModel,
    reviewerRole: "reviewer",
    reviewerModel: config.execution.reviewerModel,
  });
  if (!execFamily.passed) {
    errors.push(execFamily.reason);
  }

  if (config.forge.provider === "gitea" && config.forge.mode !== "disabled") {
    const url = config.forge.baseUrl?.trim() ?? "";
    if (!/^https?:\/\//i.test(url)) {
      errors.push(
        `Gitea baseUrl must start with http:// or https:// when forge mode is '${config.forge.mode}'`,
      );
    }
    if (!config.forge.owner?.trim()) {
      warnings.push("Gitea owner is empty; pass --owner when running `urwork forge init`");
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}
