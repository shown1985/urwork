import {
  URWORK_FORGE_ROLE_PRINCIPALS,
  type ForgeRolePrincipalSpec,
  type UrworkGlobalConfig,
} from "./config.ts";
import { checkCrossFamily } from "./cross-family.ts";
import type { DomainId } from "./types.ts";

export type ProjectWorkflowId = "scrum" | "research" | "operations" | "custom";

export type ProjectRoleKind =
  | "po"
  | "tech-lead"
  | "developer"
  | "qa"
  | "reviewer"
  | "researcher"
  | "analyst"
  | "custom";

export interface ProjectTeamRoleConfig {
  readonly id: string;
  readonly kind: ProjectRoleKind;
  readonly title: string;
  readonly enabled: boolean;
  readonly agent?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly defaultSkill?: string;
  readonly skills?: readonly string[];
  readonly forgePrincipalRole?: ForgeRolePrincipalSpec["role"];
  readonly canModifyBusinessFiles: boolean;
  readonly requireCrossFamilyWith?: readonly string[];
}

export interface ProjectTeamConfig {
  readonly schemaVersion: "0.1";
  readonly projectId: string;
  readonly domain: DomainId;
  readonly workflow: ProjectWorkflowId;
  readonly scrum?: {
    readonly enableSprint0OnDemand: boolean;
    readonly processOversightBy: "pmo";
  };
  readonly roles: readonly ProjectTeamRoleConfig[];
  readonly updatedAt?: string;
}

export interface ProjectTeamValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export interface ResolvedProjectRoleExecution {
  readonly requestedRole: string;
  readonly matchedRole?: ProjectTeamRoleConfig;
  readonly roleDisabled: boolean;
  readonly source: "project-team" | "global-fallback";
  readonly isReviewer: boolean;
  readonly isPo: boolean;
  readonly agent: string;
  readonly model?: string;
  readonly effort?: string;
  readonly defaultSkill?: string;
  readonly forgePrincipalRole?: ForgeRolePrincipalSpec["role"];
}

const VALID_WORKFLOWS = new Set<ProjectWorkflowId>([
  "scrum",
  "research",
  "operations",
  "custom",
]);

const VALID_ROLE_KINDS = new Set<ProjectRoleKind>([
  "po",
  "tech-lead",
  "developer",
  "qa",
  "reviewer",
  "researcher",
  "analyst",
  "custom",
]);

const VALID_FORGE_PRINCIPAL_ROLES = new Set<ForgeRolePrincipalSpec["role"]>(
  URWORK_FORGE_ROLE_PRINCIPALS.map((spec) => spec.role),
);

const ROLE_SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isScrumMasterToken(value: string): boolean {
  const normalized = value.trim().toLowerCase().replace(/[\s_-]+/g, "");
  return normalized === "scrummaster";
}

function executionFields(
  agent: string | undefined,
  model: string | undefined,
  effort: string | undefined,
): {
  readonly agent?: string;
  readonly model?: string;
  readonly effort?: string;
} {
  const a = nonEmpty(agent);
  const m = nonEmpty(model);
  const e = nonEmpty(effort);
  return {
    ...(a !== undefined ? { agent: a } : {}),
    ...(m !== undefined ? { model: m } : {}),
    ...(e !== undefined ? { effort: e } : {}),
  };
}

export function createDefaultProjectTeamConfig(opts: {
  readonly projectId: string;
  readonly domain: DomainId;
  readonly globalConfig?: UrworkGlobalConfig;
}): ProjectTeamConfig {
  const exec = opts.globalConfig?.execution;
  const poExec = executionFields(exec?.poAgent, exec?.poModel, exec?.poEffort);
  const builderExec = executionFields(
    exec?.builderAgent,
    exec?.builderModel,
    exec?.builderEffort,
  );
  const reviewerExec = executionFields(
    exec?.reviewerAgent,
    exec?.reviewerModel,
    exec?.reviewerEffort,
  );

  const poRole: ProjectTeamRoleConfig = {
    id: "po",
    kind: "po",
    title: "Product Owner (PO)",
    enabled: true,
    ...poExec,
    forgePrincipalRole: "po",
    canModifyBusinessFiles: false,
  };

  if (opts.domain === "software") {
    return {
      schemaVersion: "0.1",
      projectId: opts.projectId,
      domain: "software",
      workflow: "scrum",
      scrum: {
        enableSprint0OnDemand: true,
        processOversightBy: "pmo",
      },
      roles: [
        poRole,
        {
          id: "tech-lead",
          kind: "tech-lead",
          title: "Tech Lead (Project main)",
          enabled: true,
          defaultSkill: "software/contract-freeze",
          skills: ["software/contract-freeze"],
          forgePrincipalRole: "lead",
          canModifyBusinessFiles: false,
        },
        {
          id: "developer",
          kind: "developer",
          title: "Developer (Sprint Builder)",
          enabled: true,
          ...builderExec,
          defaultSkill: "software/scoped-implementation",
          skills: ["software/scoped-implementation"],
          forgePrincipalRole: "builder",
          canModifyBusinessFiles: true,
        },
        {
          id: "qa",
          kind: "qa",
          title: "QA Engineer",
          enabled: true,
          ...builderExec,
          defaultSkill: "software/scoped-implementation",
          skills: ["software/scoped-implementation"],
          forgePrincipalRole: "builder",
          canModifyBusinessFiles: true,
        },
        {
          id: "reviewer",
          kind: "reviewer",
          title: "Adversarial Reviewer",
          enabled: true,
          ...reviewerExec,
          defaultSkill: "software/two-stage-diff-review",
          skills: ["software/two-stage-diff-review"],
          forgePrincipalRole: "reviewer",
          canModifyBusinessFiles: false,
          requireCrossFamilyWith: ["developer", "qa"],
        },
      ],
    };
  }

  if (opts.domain === "medical") {
    return {
      schemaVersion: "0.1",
      projectId: opts.projectId,
      domain: "medical",
      workflow: "research",
      roles: [
        poRole,
        {
          id: "tech-lead",
          kind: "tech-lead",
          title: "Tech Lead (Research Coordinator)",
          enabled: true,
          forgePrincipalRole: "lead",
          canModifyBusinessFiles: false,
        },
        {
          id: "researcher",
          kind: "researcher",
          title: "Clinical Researcher / Biostatistician",
          enabled: true,
          ...builderExec,
          defaultSkill: "medical/cohort-cleaning",
          skills: ["medical/cohort-cleaning", "medical/statistical-modeling"],
          forgePrincipalRole: "builder",
          canModifyBusinessFiles: true,
        },
        {
          id: "reviewer",
          kind: "reviewer",
          title: "Adversarial Methodology Reviewer",
          enabled: true,
          ...reviewerExec,
          forgePrincipalRole: "reviewer",
          canModifyBusinessFiles: false,
          requireCrossFamilyWith: ["researcher"],
        },
      ],
    };
  }

  if (opts.domain === "office") {
    return {
      schemaVersion: "0.1",
      projectId: opts.projectId,
      domain: "office",
      workflow: "operations",
      roles: [
        poRole,
        {
          id: "tech-lead",
          kind: "tech-lead",
          title: "Tech Lead (Operations Lead)",
          enabled: true,
          forgePrincipalRole: "lead",
          canModifyBusinessFiles: false,
        },
        {
          id: "analyst",
          kind: "analyst",
          title: "Operations Analyst",
          enabled: true,
          ...builderExec,
          defaultSkill: "office/three-way-match",
          skills: ["office/three-way-match", "office/structured-extraction"],
          forgePrincipalRole: "builder",
          canModifyBusinessFiles: true,
        },
        {
          id: "reviewer",
          kind: "reviewer",
          title: "Adversarial Compliance Reviewer",
          enabled: true,
          ...reviewerExec,
          forgePrincipalRole: "reviewer",
          canModifyBusinessFiles: false,
          requireCrossFamilyWith: ["analyst"],
        },
      ],
    };
  }

  return {
    schemaVersion: "0.1",
    projectId: opts.projectId,
    domain: opts.domain,
    workflow: "custom",
    roles: [
      poRole,
      {
        id: "tech-lead",
        kind: "tech-lead",
        title: "Tech Lead (Project main)",
        enabled: true,
        forgePrincipalRole: "lead",
        canModifyBusinessFiles: false,
      },
      {
        id: "developer",
        kind: "developer",
        title: "Developer",
        enabled: true,
        ...builderExec,
        forgePrincipalRole: "builder",
        canModifyBusinessFiles: true,
      },
      {
        id: "reviewer",
        kind: "reviewer",
        title: "Adversarial Reviewer",
        enabled: true,
        ...reviewerExec,
        forgePrincipalRole: "reviewer",
        canModifyBusinessFiles: false,
        requireCrossFamilyWith: ["developer"],
      },
    ],
  };
}

function resolveValidationRoleModel(
  target: ProjectTeamRoleConfig,
  globalConfig?: UrworkGlobalConfig | null,
): string | undefined {
  const explicit = nonEmpty(target.model);
  if (explicit !== undefined) return explicit;
  if (target.kind === "reviewer") {
    return nonEmpty(globalConfig?.execution.reviewerModel);
  }
  if (target.kind === "po") {
    return (
      nonEmpty(globalConfig?.execution.poModel) ??
      nonEmpty(globalConfig?.execution.builderModel)
    );
  }
  if (target.kind === "tech-lead") {
    return (
      nonEmpty(globalConfig?.bots.lead.model) ??
      nonEmpty(globalConfig?.execution.builderModel)
    );
  }
  return nonEmpty(globalConfig?.execution.builderModel);
}

export function validateProjectTeamConfig(
  config: ProjectTeamConfig,
  globalConfig?: UrworkGlobalConfig,
): ProjectTeamValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return {
      valid: false,
      errors: ["Project team config must be a JSON object"],
      warnings,
    };
  }

  if (config.schemaVersion !== "0.1") {
    errors.push(
      `Unsupported project team schemaVersion '${String(config.schemaVersion)}' (expected '0.1')`,
    );
  }

  const projectId =
    typeof config.projectId === "string" ? config.projectId.trim() : "";
  if (
    !projectId ||
    projectId.includes("/") ||
    projectId.includes("\\") ||
    projectId.includes("..")
  ) {
    errors.push(
      `Invalid projectId '${String(config.projectId)}': must be non-empty and cannot contain path separators or '..'`,
    );
  }

  const domain = typeof config.domain === "string" ? config.domain.trim() : "";
  if (!domain) {
    errors.push("Project team config requires a non-empty 'domain'");
  }

  if (!VALID_WORKFLOWS.has(config.workflow)) {
    errors.push(
      `Invalid workflow '${String(config.workflow)}' (expected one of: scrum, research, operations, custom)`,
    );
  }

  if (config.scrum !== undefined) {
    if (
      typeof config.scrum !== "object" ||
      config.scrum === null ||
      config.scrum.processOversightBy !== "pmo"
    ) {
      errors.push(
        "Scrum process oversight must be owned by 'pmo' (Scrum Master is not permitted)",
      );
    }
  }

  if (!Array.isArray(config.roles) || config.roles.length === 0) {
    errors.push("Project team config requires a non-empty 'roles' array");
    return { valid: false, errors, warnings };
  }

  const seenIds = new Set<string>();
  const roleById = new Map<string, ProjectTeamRoleConfig>();

  for (const role of config.roles) {
    if (!role || typeof role !== "object" || Array.isArray(role)) {
      errors.push("Project team role entries must be non-null objects");
      continue;
    }

    const rawId = typeof role.id === "string" ? role.id : "";
    const rawKind = typeof role.kind === "string" ? role.kind : "";

    if (isScrumMasterToken(rawId) || isScrumMasterToken(rawKind)) {
      errors.push(
        `Role '${rawId || rawKind}' is prohibited: urwork does not use a Scrum Master (PMO handles Scrum process oversight)`,
      );
      continue;
    }

    if (!ROLE_SLUG_RE.test(rawId) || rawId.includes("..")) {
      errors.push(
        `Invalid role id '${rawId}': must be a lowercase slug matching ${ROLE_SLUG_RE.source}`,
      );
    } else if (seenIds.has(rawId)) {
      errors.push(`Duplicate project team role id '${rawId}'`);
    } else {
      seenIds.add(rawId);
      roleById.set(rawId, role);
    }

    if (!VALID_ROLE_KINDS.has(role.kind)) {
      errors.push(
        `Invalid role kind '${rawKind}' for role '${rawId || "<unknown>"}'`,
      );
    }

    if (typeof role.title !== "string" || role.title.trim().length === 0) {
      errors.push(`Role '${rawId || "<unknown>"}' requires a non-empty 'title'`);
    }

    if (typeof role.enabled !== "boolean") {
      errors.push(`Role '${rawId || "<unknown>"}' requires a boolean 'enabled'`);
    }

    if (typeof role.canModifyBusinessFiles !== "boolean") {
      errors.push(
        `Role '${rawId || "<unknown>"}' requires a boolean 'canModifyBusinessFiles'`,
      );
    }

    if (
      role.forgePrincipalRole !== undefined &&
      !VALID_FORGE_PRINCIPAL_ROLES.has(role.forgePrincipalRole)
    ) {
      errors.push(
        `Invalid forgePrincipalRole '${String(role.forgePrincipalRole)}' for role '${rawId || "<unknown>"}'`,
      );
    }

    if (role.agent !== undefined && !nonEmpty(role.agent)) {
      errors.push(`Role '${rawId || "<unknown>"}' has empty 'agent'`);
    }
    if (role.model !== undefined && !nonEmpty(role.model)) {
      errors.push(`Role '${rawId || "<unknown>"}' has empty 'model'`);
    }
    if (role.effort !== undefined && !nonEmpty(role.effort)) {
      errors.push(`Role '${rawId || "<unknown>"}' has empty 'effort'`);
    }

    if (role.requireCrossFamilyWith !== undefined) {
      if (!Array.isArray(role.requireCrossFamilyWith)) {
        errors.push(
          `Role '${rawId || "<unknown>"}' requires 'requireCrossFamilyWith' to be an array of non-empty strings`,
        );
      } else if (
        role.requireCrossFamilyWith.some(
          (item) => typeof item !== "string" || item.trim().length === 0,
        )
      ) {
        errors.push(
          `Role '${rawId || "<unknown>"}' has invalid entries in 'requireCrossFamilyWith' (expected non-empty strings)`,
        );
      }
    }
  }

  for (const role of config.roles) {
    if (!role || typeof role !== "object" || Array.isArray(role)) continue;
    if (!role.enabled || role.kind !== "reviewer") continue;
    const reviewerModel = resolveValidationRoleModel(role, globalConfig);
    if (!reviewerModel) continue;

    const targets = new Set<ProjectTeamRoleConfig>();
    for (const candidate of config.roles) {
      if (
        !candidate ||
        typeof candidate !== "object" ||
        Array.isArray(candidate)
      ) {
        continue;
      }
      if (
        candidate.enabled === true &&
        candidate.canModifyBusinessFiles === true &&
        candidate.id !== role.id
      ) {
        targets.add(candidate);
      }
    }

    if (Array.isArray(role.requireCrossFamilyWith)) {
      for (const targetId of role.requireCrossFamilyWith) {
        if (typeof targetId !== "string" || targetId.trim().length === 0) {
          continue;
        }
        const matched = roleById.get(targetId.trim().toLowerCase());
        if (!matched) {
          warnings.push(
            `Reviewer role '${role.id}' references unknown cross-family target '${targetId}'`,
          );
          continue;
        }
        if (matched.enabled && matched.id !== role.id) {
          targets.add(matched);
        }
      }
    }

    for (const target of targets) {
      const targetModel = resolveValidationRoleModel(target, globalConfig);
      if (!targetModel) continue;
      const check = checkCrossFamily({
        authorRole: target.id,
        authorModel: targetModel,
        reviewerRole: role.id,
        reviewerModel,
      });
      if (!check.passed) {
        errors.push(check.reason);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

function matchProjectTeamRole(
  normalizedRoleId: string,
  roles: readonly ProjectTeamRoleConfig[],
): ProjectTeamRoleConfig | undefined {
  const exact = roles.find((r) => r.id.toLowerCase() === normalizedRoleId);
  if (exact) return exact;

  if (normalizedRoleId === "software-builder" || normalizedRoleId === "builder") {
    const dev = roles.find((r) => r.id.toLowerCase() === "developer");
    if (dev) return dev;
    const writableKinds = new Set<ProjectRoleKind>([
      "developer",
      "researcher",
      "analyst",
      "custom",
    ]);
    return (
      roles.find(
        (r) =>
          r.enabled && r.canModifyBusinessFiles && writableKinds.has(r.kind),
      ) ??
      roles.find((r) => r.canModifyBusinessFiles && writableKinds.has(r.kind))
    );
  }

  if (
    normalizedRoleId === "software-reviewer" ||
    normalizedRoleId === "adversarial-reviewer" ||
    normalizedRoleId === "reviewer"
  ) {
    return (
      roles.find((r) => r.id.toLowerCase() === "reviewer") ??
      roles.find((r) => r.kind === "reviewer")
    );
  }

  if (normalizedRoleId === "software-po" || normalizedRoleId === "po") {
    return (
      roles.find((r) => r.id.toLowerCase() === "po") ??
      roles.find((r) => r.kind === "po")
    );
  }

  if (
    normalizedRoleId === "software-lead" ||
    normalizedRoleId === "lead" ||
    normalizedRoleId === "tech-lead"
  ) {
    return (
      roles.find((r) => r.id.toLowerCase() === "tech-lead") ??
      roles.find((r) => r.kind === "tech-lead")
    );
  }

  if (normalizedRoleId === "qa") {
    return (
      roles.find((r) => r.id.toLowerCase() === "qa") ??
      roles.find((r) => r.kind === "qa")
    );
  }

  return undefined;
}

export function resolveProjectRoleEffectiveConfig(opts: {
  readonly roleId: string;
  readonly teamConfig?: ProjectTeamConfig | null;
  readonly globalConfig?: UrworkGlobalConfig | null;
}): ResolvedProjectRoleExecution {
  const normalizedRoleId = opts.roleId.trim().toLowerCase();
  const globalCfg = opts.globalConfig ?? undefined;
  const matchedRole = opts.teamConfig
    ? matchProjectTeamRole(normalizedRoleId, opts.teamConfig.roles)
    : undefined;

  const isReviewer = matchedRole
    ? matchedRole.kind === "reviewer"
    : normalizedRoleId === "reviewer" ||
      normalizedRoleId === "adversarial-reviewer" ||
      normalizedRoleId.endsWith("-reviewer");

  const isPo = matchedRole
    ? matchedRole.kind === "po"
    : normalizedRoleId === "po" || normalizedRoleId.endsWith("-po");

  const isTechLead = matchedRole
    ? matchedRole.kind === "tech-lead"
    : normalizedRoleId === "lead" ||
      normalizedRoleId === "tech-lead" ||
      normalizedRoleId.endsWith("-lead");

  let agent: string;
  let model: string | undefined;
  let effort: string | undefined;

  if (isReviewer) {
    agent =
      nonEmpty(matchedRole?.agent) ??
      nonEmpty(globalCfg?.execution.reviewerAgent) ??
      nonEmpty(globalCfg?.bots.lead.agent) ??
      "antigravity";
    model =
      nonEmpty(matchedRole?.model) ??
      nonEmpty(globalCfg?.execution.reviewerModel);
    effort =
      nonEmpty(matchedRole?.effort) ??
      nonEmpty(globalCfg?.execution.reviewerEffort);
  } else if (isPo) {
    agent =
      nonEmpty(matchedRole?.agent) ??
      nonEmpty(globalCfg?.execution.poAgent) ??
      nonEmpty(globalCfg?.execution.builderAgent) ??
      nonEmpty(globalCfg?.bots.lead.agent) ??
      "antigravity";
    model =
      nonEmpty(matchedRole?.model) ??
      nonEmpty(globalCfg?.execution.poModel) ??
      nonEmpty(globalCfg?.execution.builderModel);
    effort =
      nonEmpty(matchedRole?.effort) ??
      nonEmpty(globalCfg?.execution.poEffort) ??
      nonEmpty(globalCfg?.execution.builderEffort);
  } else if (isTechLead) {
    agent =
      nonEmpty(matchedRole?.agent) ??
      nonEmpty(globalCfg?.bots.lead.agent) ??
      nonEmpty(globalCfg?.execution.builderAgent) ??
      "antigravity";
    model =
      nonEmpty(matchedRole?.model) ??
      nonEmpty(globalCfg?.bots.lead.model) ??
      nonEmpty(globalCfg?.execution.builderModel);
    effort =
      nonEmpty(matchedRole?.effort) ??
      nonEmpty(globalCfg?.bots.lead.effort) ??
      nonEmpty(globalCfg?.execution.builderEffort);
  } else {
    agent =
      nonEmpty(matchedRole?.agent) ??
      nonEmpty(globalCfg?.execution.builderAgent) ??
      nonEmpty(globalCfg?.bots.lead.agent) ??
      "antigravity";
    model =
      nonEmpty(matchedRole?.model) ??
      nonEmpty(globalCfg?.execution.builderModel);
    effort =
      nonEmpty(matchedRole?.effort) ??
      nonEmpty(globalCfg?.execution.builderEffort);
  }

  const defaultSkill =
    nonEmpty(matchedRole?.defaultSkill) ?? nonEmpty(matchedRole?.skills?.[0]);
  const forgePrincipalRole: ForgeRolePrincipalSpec["role"] =
    matchedRole?.forgePrincipalRole ??
    (isReviewer ? "reviewer" : isPo ? "po" : isTechLead ? "lead" : "builder");

  return {
    requestedRole: opts.roleId,
    ...(matchedRole !== undefined ? { matchedRole } : {}),
    roleDisabled: matchedRole !== undefined ? !matchedRole.enabled : false,
    source: matchedRole !== undefined ? "project-team" : "global-fallback",
    isReviewer,
    isPo,
    agent,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(defaultSkill !== undefined ? { defaultSkill } : {}),
    forgePrincipalRole,
  };
}

export function deriveProjectForgeCollaboratorRoles(
  teamConfig?: ProjectTeamConfig | null,
): readonly ForgeRolePrincipalSpec[] {
  if (!teamConfig) {
    return URWORK_FORGE_ROLE_PRINCIPALS;
  }

  const activeRoles = new Set<ForgeRolePrincipalSpec["role"]>([
    "advisor",
    "coordinator",
    "pmo",
  ]);
  for (const role of teamConfig.roles) {
    if (role.enabled && role.forgePrincipalRole) {
      activeRoles.add(role.forgePrincipalRole);
    }
  }

  return URWORK_FORGE_ROLE_PRINCIPALS.filter((spec) =>
    activeRoles.has(spec.role),
  );
}
