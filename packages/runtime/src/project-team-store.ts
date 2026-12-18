import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import {
  createDefaultGlobalConfig,
  createDefaultProjectTeamConfig,
  validateProjectTeamConfig,
  type DomainId,
  type ProjectRegistryEntry,
  type ProjectTeamConfig,
  type ProjectTeamValidationResult,
  type UrworkGlobalConfig,
} from "@urwork/core";
import { scanRepoCharter, type RepoScanResult } from "./fs-loaders.ts";
import {
  inspectOrcaEnvironment,
  type OrcaCommandRunner,
  type OrcaInstalledAgent,
} from "./orca-driver.ts";
import {
  loadGlobalConfig,
  resolveUrworkHome,
  upsertProjectRegistryEntry,
} from "./state-store.ts";

export const PROJECT_TEAM_REL_PATH = ".urwork/team.json";

export interface LoadedProjectTeamConfig {
  readonly exists: boolean;
  readonly path: string;
  readonly config: ProjectTeamConfig | null;
  readonly error?: string;
}

export interface ProjectOnboardingDraftResult {
  readonly ok: boolean;
  readonly repoRoot: string;
  readonly projectId: string;
  readonly alreadyRegistered: boolean;
  readonly existingFiles: {
    readonly hasTeamJson: boolean;
    readonly hasAgentsMd: boolean;
  };
  readonly scan: RepoScanResult | null;
  readonly recommendedTeam: ProjectTeamConfig | null;
  readonly validation: ProjectTeamValidationResult;
  readonly draftAgentsMd: string;
  readonly availableOrcaAgents: readonly OrcaInstalledAgent[];
  readonly warnings: readonly string[];
  readonly nextStepCommand: string;
  readonly error?: string;
}

export type ProjectInitFileAction =
  | "created"
  | "overwritten"
  | "preserved_existing";

export interface InitializeProjectTeamResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly repoRoot: string;
  readonly projectId: string;
  readonly teamConfigPath: string;
  readonly agentsMdPath: string;
  readonly teamConfigAction?: ProjectInitFileAction;
  readonly agentsMdAction?: ProjectInitFileAction;
  readonly teamConfig?: ProjectTeamConfig;
  readonly registryEntry?: ProjectRegistryEntry;
  readonly registryUpdated: boolean;
  readonly validation: ProjectTeamValidationResult;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

function lstatOrNull(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function assertNonSymlinkRepoDir(repoRoot: string): string | null {
  const stat = lstatOrNull(repoRoot);
  if (!stat) {
    return `Repository path does not exist: '${repoRoot}'`;
  }
  if (stat.isSymbolicLink()) {
    return `Refusing to operate on symlinked repository root: '${repoRoot}'`;
  }
  if (!stat.isDirectory()) {
    return `Repository path is not a directory: '${repoRoot}'`;
  }
  return null;
}

function checkProjectManagedPathSymlinks(repoRoot: string): string | null {
  const urworkDir = resolve(repoRoot, ".urwork");
  const urworkStat = lstatOrNull(urworkDir);
  if (urworkStat) {
    if (urworkStat.isSymbolicLink()) {
      return `Refusing to access symlinked '.urwork' directory at '${urworkDir}'`;
    }
    if (!urworkStat.isDirectory()) {
      return `Expected '.urwork' to be a directory at '${urworkDir}'`;
    }
  }

  const teamPath = resolve(repoRoot, PROJECT_TEAM_REL_PATH);
  const teamStat = lstatOrNull(teamPath);
  if (teamStat) {
    if (teamStat.isSymbolicLink()) {
      return `Refusing to access symlinked '${PROJECT_TEAM_REL_PATH}' at '${teamPath}'`;
    }
    if (!teamStat.isFile()) {
      return `Expected '${PROJECT_TEAM_REL_PATH}' to be a regular file at '${teamPath}'`;
    }
  }

  const agentsPath = resolve(repoRoot, "AGENTS.md");
  const agentsStat = lstatOrNull(agentsPath);
  if (agentsStat) {
    if (agentsStat.isSymbolicLink()) {
      return `Refusing to access symlinked 'AGENTS.md' at '${agentsPath}'`;
    }
    if (!agentsStat.isFile()) {
      return `Expected 'AGENTS.md' to be a regular file at '${agentsPath}'`;
    }
  }

  return null;
}

function atomicWriteFileSync(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, targetPath);
}

function quotePosix(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function normalizePathSafe(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function readProjectRegistryStrict(registryPath: string): {
  readonly entries: ProjectRegistryEntry[];
  readonly error?: string;
} {
  if (!existsSync(registryPath)) {
    return { entries: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(registryPath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) {
      return {
        entries: [],
        error: `Malformed project registry '${registryPath}': expected a JSON array`,
      };
    }
    return { entries: parsed as ProjectRegistryEntry[] };
  } catch (err) {
    return {
      entries: [],
      error: `Failed to parse project registry '${registryPath}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function loadProjectTeamConfig(repoRoot: string): LoadedProjectTeamConfig {
  const absRoot = resolve(repoRoot);
  const teamPath = resolve(absRoot, PROJECT_TEAM_REL_PATH);

  try {
    const urworkDir = resolve(absRoot, ".urwork");
    const urworkStat = lstatOrNull(urworkDir);
    if (urworkStat) {
      if (urworkStat.isSymbolicLink()) {
        return {
          exists: false,
          path: teamPath,
          config: null,
          error: `Refusing to read '${PROJECT_TEAM_REL_PATH}' through symlink directory '${urworkDir}'`,
        };
      }
      if (!urworkStat.isDirectory()) {
        return {
          exists: false,
          path: teamPath,
          config: null,
          error: `Expected '.urwork' to be a directory at '${urworkDir}'`,
        };
      }
    }

    const fileStat = lstatOrNull(teamPath);
    if (!fileStat) {
      return { exists: false, path: teamPath, config: null };
    }
    if (fileStat.isSymbolicLink()) {
      return {
        exists: true,
        path: teamPath,
        config: null,
        error: `Refusing to read symlinked '${PROJECT_TEAM_REL_PATH}' at '${teamPath}'`,
      };
    }
    if (!fileStat.isFile()) {
      return {
        exists: true,
        path: teamPath,
        config: null,
        error: `Expected '${PROJECT_TEAM_REL_PATH}' to be a regular file at '${teamPath}'`,
      };
    }

    const parsed = JSON.parse(readFileSync(teamPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        exists: true,
        path: teamPath,
        config: null,
        error: `Malformed '${PROJECT_TEAM_REL_PATH}': expected a JSON object`,
      };
    }

    return {
      exists: true,
      path: teamPath,
      config: parsed as ProjectTeamConfig,
    };
  } catch (err) {
    return {
      exists: true,
      path: teamPath,
      config: null,
      error: `Failed to load '${PROJECT_TEAM_REL_PATH}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function saveProjectTeamConfig(
  repoRoot: string,
  config: ProjectTeamConfig,
  globalConfig?: UrworkGlobalConfig,
): string {
  const absRoot = resolve(repoRoot);
  const repoErr = assertNonSymlinkRepoDir(absRoot);
  if (repoErr) {
    throw new Error(repoErr);
  }

  const urworkDir = resolve(absRoot, ".urwork");
  const urworkStat = lstatOrNull(urworkDir);
  if (urworkStat) {
    if (urworkStat.isSymbolicLink()) {
      throw new Error(
        `Refusing to write '${PROJECT_TEAM_REL_PATH}' through symlink directory '${urworkDir}'`,
      );
    }
    if (!urworkStat.isDirectory()) {
      throw new Error(`Expected '.urwork' to be a directory at '${urworkDir}'`);
    }
  }

  const teamPath = resolve(absRoot, PROJECT_TEAM_REL_PATH);
  const fileStat = lstatOrNull(teamPath);
  if (fileStat) {
    if (fileStat.isSymbolicLink()) {
      throw new Error(
        `Refusing to overwrite symlinked '${PROJECT_TEAM_REL_PATH}' at '${teamPath}'`,
      );
    }
    if (!fileStat.isFile()) {
      throw new Error(
        `Expected '${PROJECT_TEAM_REL_PATH}' to be a regular file at '${teamPath}'`,
      );
    }
  }

  const validation = validateProjectTeamConfig(config, globalConfig);
  if (!validation.valid) {
    throw new Error(
      `Invalid project team config: ${validation.errors.join("; ")}`,
    );
  }

  atomicWriteFileSync(teamPath, `${JSON.stringify(config, null, 2)}\n`);
  return teamPath;
}

function buildDraftAgentsMarkdown(opts: {
  readonly projectId: string;
  readonly scan: RepoScanResult;
  readonly team: ProjectTeamConfig;
}): string {
  const { projectId, scan, team } = opts;
  const readonlyLines = [
    ...scan.readonlyDirs.map((d) => `- \`${d}/**\`（只读数据/契约保护）`),
    "- `.urwork/specs/**`（冻结契约只读）",
    "- `.urwork/team.json` 与 `AGENTS.md`（仅通过受控初始化或变更评审更新）",
  ];
  const roleLines = team.roles.map((r) => {
    const mode = r.canModifyBusinessFiles ? "可写子分支/Worktree" : "业务源码只读";
    const skillText = r.defaultSkill ? ` · 默认技能 \`${r.defaultSkill}\`` : "";
    const modelText = r.model ? ` · 模型 \`${r.model}\`` : " · 继承全局默认池";
    return `- **\`${r.id}\`**（${r.title}，\`${r.kind}\`，${mode}${skillText}${modelText}）`;
  });

  const workflowSection =
    team.workflow === "scrum"
      ? [
          "## 2. 项目内 Scrum 协作与权力边界（不设 Scrum Master）",
          "- **外部与项目内职责分离**：人类 Owner 负责业务里程碑拍板，全局 `CEO` 专注战略参谋，全局 `COO` 负责跨项目路由与汇报（均不代行项目内 PO）；**不设 Scrum Master**，Scrum 流程合规巡检与制度进化由全局 `PMO` 异步承接。",
          "- **项目内角色闭环**：`po` 负责需求分级（`Hotfix` / `Bug` / `Story` / `Epic` / `Backlog`）、Product Backlog 优先级、Given-When-Then AC、触发 Sprint Planning、决定是否开启按需 Sprint 0 及 Sprint Review 验收；`tech-lead` 驻守项目 `main`（不直改业务源码），负责架构评估、按需 Sprint 0、无冲突分支边界规划与跨家族派单协调。",
          "- **隔离执行原则**：严格遵循 **1 Story = 1 干净隔离的 Worktree/会话**（`developer` / `qa` 仅在分配的 `writeAllowlist` 与隔离分支内执行 TDD）。",
        ]
      : [
          `## 2. 项目团队协作边界（workflow: \`${team.workflow}\`）`,
          "- **外部与项目内职责分离**：人类 Owner / 全局 `CEO` / 全局 `COO` 不代行项目内 `po`；流程巡检与复盘进化由全局 `PMO` 异步承接（不设 Scrum Master）。",
          "- **隔离执行原则**：`tech-lead` 驻守 `main`（严禁直接修改业务源码或原始数据），实际任务在隔离 Worktree 中按写入白名单派发执行。",
        ];

  const verifyGate =
    team.domain === "software"
      ? "- `urwork gate --stage post-build --track track-1`\n- `npm test`"
      : team.domain === "medical"
        ? "- `urwork gate --stage post-build --track track-1`\n- 补充样本量守恒与统计前提假设 0-Token 校验脚本"
        : team.domain === "office"
          ? "- `urwork gate --stage post-build --track track-1`\n- 补充借贷试算平衡与 JSON Schema 0-Token 校验脚本"
          : "- `urwork gate --stage post-build --track track-1`\n- 补充本项目 0-Token 确定性验证脚本";

  return [
    `# AGENTS.md — ${projectId} 项目长期宪章`,
    "",
    `- **项目 ID**：\`${projectId}\``,
    `- **所属领域**：\`${team.domain}\``,
    `- **工作流**：\`${team.workflow}\``,
    `- **默认基线分支**：\`${scan.gitBranch ?? "main"}\`（生产基线纯净，日常业务严禁直改 \`main\`）`,
    "- **团队硬配置**：`.urwork/team.json`（缺失模型/Agent 字段自动回退 `~/.urwork/config.json` 全局默认池）",
    "",
    "## 1. 项目团队编制（`.urwork/team.json`）",
    ...roleLines,
    "",
    ...workflowSection,
    "",
    "## 3. 写审分离与只读路径保护",
    "- **跨家族对抗盲审**：所有可写执行角色与 `reviewer` 必须分属不同模型家族（`urwork check-family`）；0-Token 门禁全绿后方可触发同步盲审，连续失败 2 次仅允许 1 次定向 `unblock:` 外科手术，再败升级人类。",
    ...readonlyLines,
    "",
    "## 4. 0-Token 全局验证门禁",
    verifyGate,
    "",
  ].join("\n");
}

export async function buildProjectOnboardingDraft(opts: {
  readonly repoRoot: string;
  readonly urworkHome?: string;
  readonly projectId?: string;
  readonly domainOverride?: DomainId;
  readonly orcaBin?: string;
  readonly environment?: string;
  readonly orcaRunner?: OrcaCommandRunner;
  readonly probeOrca?: boolean;
}): Promise<ProjectOnboardingDraftResult> {
  const absRoot = resolve(opts.repoRoot);
  const fallbackProjectId = opts.projectId?.trim() || basename(absRoot);

  const repoErr = assertNonSymlinkRepoDir(absRoot);
  if (repoErr) {
    return {
      ok: false,
      repoRoot: absRoot,
      projectId: fallbackProjectId,
      alreadyRegistered: false,
      existingFiles: { hasTeamJson: false, hasAgentsMd: false },
      scan: null,
      recommendedTeam: null,
      validation: { valid: false, errors: [repoErr], warnings: [] },
      draftAgentsMd: "",
      availableOrcaAgents: [],
      warnings: [],
      nextStepCommand: "",
      error: repoErr,
    };
  }

  const warnings: string[] = [];
  const scan = scanRepoCharter(absRoot);
  const loadedTeam = loadProjectTeamConfig(absRoot);
  if (loadedTeam.error) {
    warnings.push(loadedTeam.error);
  } else if (loadedTeam.exists) {
    warnings.push(
      `Existing '${PROJECT_TEAM_REL_PATH}' detected; project init will preserve it unless --force is specified.`,
    );
  }

  const agentsStat = lstatOrNull(resolve(absRoot, "AGENTS.md"));
  const hasAgentsMd = agentsStat !== null;
  if (agentsStat?.isSymbolicLink()) {
    warnings.push("Existing 'AGENTS.md' is a symlink; project init will fail closed until resolved.");
  }

  let globalConfig = createDefaultGlobalConfig();
  try {
    const loadedGlobal = loadGlobalConfig(opts.urworkHome);
    if (loadedGlobal) {
      globalConfig = loadedGlobal;
    }
  } catch (err) {
    warnings.push(
      `Failed to read global config.json (falling back to defaults): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const registryPath = resolve(
    resolveUrworkHome(opts.urworkHome),
    "projects.json",
  );
  const registryRead = readProjectRegistryStrict(registryPath);
  if (registryRead.error) {
    warnings.push(registryRead.error);
  }
  const registry = registryRead.entries;
  const normRoot = normalizePathSafe(absRoot);
  const matchesByPath = registry.filter(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      typeof entry.repoPath === "string" &&
      normalizePathSafe(entry.repoPath) === normRoot,
  );
  if (matchesByPath.length > 1) {
    warnings.push(
      `Multiple project registry entries match canonical repository path '${normRoot}' (${matchesByPath.map((e) => e.id).join(", ")}); resolve duplicates in projects.json before initializing.`,
    );
  }
  const existingByPath = matchesByPath.length === 1 ? matchesByPath[0] : undefined;
  const projectId =
    opts.projectId?.trim() ||
    loadedTeam.config?.projectId?.trim() ||
    existingByPath?.id?.trim() ||
    basename(absRoot);
  const alreadyRegistered =
    matchesByPath.length > 0 ||
    registry.some(
      (entry) => entry && typeof entry === "object" && entry.id === projectId,
    );

  let availableOrcaAgents: readonly OrcaInstalledAgent[] = [];
  if (opts.probeOrca !== false) {
    try {
      const doctor = await inspectOrcaEnvironment({
        ...(opts.orcaBin ? { orcaBin: opts.orcaBin } : {}),
        environment: opts.environment ?? globalConfig.host.environment,
        ...(opts.orcaRunner ? { runner: opts.orcaRunner } : {}),
      });
      if (doctor.reachable) {
        availableOrcaAgents = doctor.installedAgents;
      } else {
        warnings.push(
          "Orca daemon is unreachable; onboarding draft generated with default/configured agent pool.",
        );
      }
    } catch (err) {
      warnings.push(
        `Orca environment probe degraded cleanly: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const effectiveDomain: DomainId = opts.domainOverride ?? scan.detectedDomain;
  const recommendedTeam = createDefaultProjectTeamConfig({
    projectId,
    domain: effectiveDomain,
    globalConfig,
  });
  const validation = validateProjectTeamConfig(recommendedTeam, globalConfig);
  warnings.push(...validation.warnings);

  const draftAgentsMd = buildDraftAgentsMarkdown({
    projectId,
    scan,
    team: recommendedTeam,
  });

  const nextStepCommand = `urwork project init --repo ${quotePosix(absRoot)} --project-id ${quotePosix(projectId)} --domain ${quotePosix(String(effectiveDomain))}`;

  return {
    ok: validation.valid,
    repoRoot: absRoot,
    projectId,
    alreadyRegistered,
    existingFiles: {
      hasTeamJson: loadedTeam.exists,
      hasAgentsMd,
    },
    scan,
    recommendedTeam,
    validation,
    draftAgentsMd,
    availableOrcaAgents,
    warnings,
    nextStepCommand,
    ...(validation.valid ? {} : { error: validation.errors.join("; ") }),
  };
}

export function initializeProjectTeam(opts: {
  readonly repoRoot: string;
  readonly urworkHome?: string;
  readonly teamConfig?: ProjectTeamConfig;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly aliases?: readonly string[];
  readonly domainOverride?: DomainId;
  readonly agentsMdContent?: string;
  readonly force?: boolean;
  readonly dryRun?: boolean;
}): InitializeProjectTeamResult {
  const absRoot = resolve(opts.repoRoot);
  const teamConfigPath = resolve(absRoot, PROJECT_TEAM_REL_PATH);
  const agentsMdPath = resolve(absRoot, "AGENTS.md");
  const dryRun = opts.dryRun ?? false;
  const force = opts.force ?? false;
  const initialFallbackProjectId =
    opts.projectId?.trim() || opts.teamConfig?.projectId?.trim() || basename(absRoot);

  const repoErr = assertNonSymlinkRepoDir(absRoot);
  if (repoErr) {
    return {
      ok: false,
      dryRun,
      repoRoot: absRoot,
      projectId: initialFallbackProjectId,
      teamConfigPath,
      agentsMdPath,
      registryUpdated: false,
      validation: { valid: false, errors: [repoErr], warnings: [] },
      errors: [repoErr],
      warnings: [],
    };
  }

  const symlinkErr = checkProjectManagedPathSymlinks(absRoot);
  if (symlinkErr) {
    return {
      ok: false,
      dryRun,
      repoRoot: absRoot,
      projectId: initialFallbackProjectId,
      teamConfigPath,
      agentsMdPath,
      registryUpdated: false,
      validation: { valid: false, errors: [symlinkErr], warnings: [] },
      errors: [symlinkErr],
      warnings: [],
    };
  }

  const registryPath = resolve(
    resolveUrworkHome(opts.urworkHome),
    "projects.json",
  );
  const registryRead = readProjectRegistryStrict(registryPath);
  if (registryRead.error) {
    return {
      ok: false,
      dryRun,
      repoRoot: absRoot,
      projectId: initialFallbackProjectId,
      teamConfigPath,
      agentsMdPath,
      registryUpdated: false,
      validation: { valid: false, errors: [registryRead.error], warnings: [] },
      errors: [registryRead.error],
      warnings: [],
    };
  }

  const existingRegistry = registryRead.entries;
  const normRoot = normalizePathSafe(absRoot);
  const matchesByPath = existingRegistry.filter(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      typeof entry.repoPath === "string" &&
      normalizePathSafe(entry.repoPath) === normRoot,
  );
  if (matchesByPath.length > 1) {
    const dupErr = `Multiple project registry entries already exist for canonical path '${normRoot}' (${matchesByPath.map((e) => e.id).join(", ")})`;
    return {
      ok: false,
      dryRun,
      repoRoot: absRoot,
      projectId: initialFallbackProjectId,
      teamConfigPath,
      agentsMdPath,
      registryUpdated: false,
      validation: { valid: false, errors: [dupErr], warnings: [] },
      errors: [dupErr],
      warnings: [],
    };
  }
  const existingByPath = matchesByPath[0];
  const fallbackProjectId =
    opts.projectId?.trim() ||
    opts.teamConfig?.projectId?.trim() ||
    existingByPath?.id?.trim() ||
    basename(absRoot);

  const warnings: string[] = [];
  let globalConfig = createDefaultGlobalConfig();
  try {
    const loadedGlobal = loadGlobalConfig(opts.urworkHome);
    if (loadedGlobal) {
      globalConfig = loadedGlobal;
    }
  } catch (err) {
    warnings.push(
      `Failed to read global config.json (falling back to defaults): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const scan = scanRepoCharter(absRoot);
  const existingTeam = loadProjectTeamConfig(absRoot);
  if (existingTeam.error && !force) {
    return {
      ok: false,
      dryRun,
      repoRoot: absRoot,
      projectId: fallbackProjectId,
      teamConfigPath,
      agentsMdPath,
      registryUpdated: false,
      validation: { valid: false, errors: [existingTeam.error], warnings },
      errors: [existingTeam.error],
      warnings,
    };
  }

  const hasExistingTeam = existingTeam.exists;
  const hasExistingAgents = lstatOrNull(agentsMdPath) !== null;

  let candidateTeam: ProjectTeamConfig;
  if (opts.teamConfig) {
    candidateTeam = {
      ...opts.teamConfig,
      ...(opts.projectId?.trim() ? { projectId: opts.projectId.trim() } : {}),
      ...(opts.domainOverride ? { domain: opts.domainOverride } : {}),
    };
  } else if (hasExistingTeam && !force && existingTeam.config) {
    candidateTeam = existingTeam.config;
  } else {
    const domain: DomainId = opts.domainOverride ?? scan.detectedDomain;
    candidateTeam = createDefaultProjectTeamConfig({
      projectId: fallbackProjectId,
      domain,
      globalConfig,
    });
  }

  const validation = validateProjectTeamConfig(candidateTeam, globalConfig);
  warnings.push(...validation.warnings);
  if (!validation.valid) {
    return {
      ok: false,
      dryRun,
      repoRoot: absRoot,
      projectId: candidateTeam.projectId || fallbackProjectId,
      teamConfigPath,
      agentsMdPath,
      teamConfig: candidateTeam,
      registryUpdated: false,
      validation,
      errors: validation.errors,
      warnings,
    };
  }

  const teamConfigAction: ProjectInitFileAction = hasExistingTeam
    ? force
      ? "overwritten"
      : "preserved_existing"
    : "created";

  const agentsMdAction: ProjectInitFileAction = hasExistingAgents
    ? force
      ? "overwritten"
      : "preserved_existing"
    : "created";

  const effectiveTeamForFiles =
    teamConfigAction === "preserved_existing" && existingTeam.config
      ? existingTeam.config
      : candidateTeam;

  if (
    teamConfigAction === "preserved_existing" &&
    existingTeam.config &&
    opts.teamConfig
  ) {
    const existingVal = validateProjectTeamConfig(
      existingTeam.config,
      globalConfig,
    );
    if (!existingVal.valid) {
      return {
        ok: false,
        dryRun,
        repoRoot: absRoot,
        projectId: existingTeam.config.projectId || fallbackProjectId,
        teamConfigPath,
        agentsMdPath,
        teamConfig: existingTeam.config,
        registryUpdated: false,
        validation: existingVal,
        errors: existingVal.errors,
        warnings,
      };
    }
  }

  const finalProjectId =
    opts.projectId?.trim() || effectiveTeamForFiles.projectId;
  const existingById = existingRegistry.find(
    (entry) => entry && typeof entry === "object" && entry.id === finalProjectId,
  );
  if (
    existingById &&
    (typeof existingById.repoPath !== "string" ||
      normalizePathSafe(existingById.repoPath) !== normRoot)
  ) {
    const conflictErr = `Project id '${finalProjectId}' is already registered for a different repository (${existingById.repoPath})`;
    return {
      ok: false,
      dryRun,
      repoRoot: absRoot,
      projectId: finalProjectId,
      teamConfigPath,
      agentsMdPath,
      teamConfig: effectiveTeamForFiles,
      registryUpdated: false,
      validation: { valid: false, errors: [conflictErr], warnings },
      errors: [conflictErr],
      warnings,
    };
  }
  const prevEntry = existingById ?? existingByPath;

  const projectName =
    opts.projectName?.trim() || prevEntry?.name || finalProjectId;
  const aliases =
    opts.aliases !== undefined
      ? Array.from(
          new Set(opts.aliases.map((a) => a.trim()).filter((a) => a.length > 0)),
        )
      : prevEntry
        ? [...prevEntry.aliases]
        : [finalProjectId];

  const derivedForgeUrl =
    prevEntry?.forgeUrl ??
    (globalConfig.forge.baseUrl && globalConfig.forge.owner
      ? `${globalConfig.forge.baseUrl.replace(/\/+$/, "")}/${globalConfig.forge.owner}/${finalProjectId}`
      : undefined);

  const registryEntry: ProjectRegistryEntry = {
    id: finalProjectId,
    name: projectName,
    aliases,
    repoPath: absRoot,
    domain: effectiveTeamForFiles.domain,
    defaultBranch: scan.gitBranch ?? prevEntry?.defaultBranch ?? "main",
    ...(derivedForgeUrl ? { forgeUrl: derivedForgeUrl } : {}),
    summary:
      prevEntry?.summary ??
      `${effectiveTeamForFiles.domain} project (${effectiveTeamForFiles.workflow}) managed by urwork`,
  };

  const agentsContent =
    opts.agentsMdContent ??
    buildDraftAgentsMarkdown({
      projectId: finalProjectId,
      scan,
      team: effectiveTeamForFiles,
    });

  if (!dryRun) {
    if (teamConfigAction === "created" || teamConfigAction === "overwritten") {
      saveProjectTeamConfig(
        absRoot,
        {
          ...effectiveTeamForFiles,
          updatedAt: new Date().toISOString(),
        },
        globalConfig,
      );
    }
    if (agentsMdAction === "created" || agentsMdAction === "overwritten") {
      atomicWriteFileSync(agentsMdPath, agentsContent);
    }
    upsertProjectRegistryEntry(registryEntry, opts.urworkHome, {
      matchCanonicalPath: true,
    });
  }

  return {
    ok: true,
    dryRun,
    repoRoot: absRoot,
    projectId: finalProjectId,
    teamConfigPath,
    agentsMdPath,
    teamConfigAction,
    agentsMdAction,
    teamConfig: effectiveTeamForFiles,
    registryEntry,
    registryUpdated: !dryRun,
    validation,
    errors: [],
    warnings,
  };
}
