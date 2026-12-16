import { basename, resolve } from "node:path";
import {
  BUILTIN_GITEA_DEFAULT_ADMIN_PASSWORD,
  BUILTIN_GITEA_DEFAULT_ADMIN_USER,
  BUILTIN_GITEA_DEFAULT_URL,
  checkCrossFamily,
  createDefaultGlobalConfig,
  mergeModelCatalog,
  normalizeModelFamily,
  resolveModelEfforts,
  validateGlobalConfig,
  type BotSlotConfig,
  type GlobalConfigOverrides,
  type GovernanceRoleId,
  type ModelCatalogEntry,
  type ProjectRegistryEntry,
  type UrworkGlobalConfig,
} from "@urwork/core";
import {
  ensureBuiltinGitea,
  inspectOrcaEnvironment,
  installProjectionToOrca,
  listOrcaAgentModels,
  listOrcaEnvironments,
  loadGlobalConfig,
  resolveOrcaBotsDir,
  resolveUrworkHome,
  saveGlobalConfig,
  saveSecretEnvVar,
  scanRepoCharter,
  upsertProjectRegistryEntry,
  type BuiltinGiteaBootstrapResult,
  type BuiltinGiteaCommandRunner,
  type OrcaAgentModelCatalog,
  type OrcaCommandRunner,
  type OrcaInstallReport,
  type OrcaSavedEnvironment,
} from "@urwork/runtime";
import {
  compileHostProjections,
  writeCompiledProjectionDir,
} from "./projection-io.ts";
import {
  TuiCancelledError,
  TuiSession,
  type TuiSelectOption,
} from "./tui-widgets.ts";

export interface InitWizardOptions {
  readonly repoRoot: string;
  readonly roleHubDir: string;
  readonly urworkHome?: string;
  readonly orcaBotsDir?: string;
  readonly outDir?: string;
  readonly orcaBin?: string;
  readonly orcaRunner?: OrcaCommandRunner;
  readonly giteaRunner?: BuiltinGiteaCommandRunner;
  readonly giteaFetch?: typeof fetch;
  readonly startBuiltinGitea?: boolean;
  readonly yes?: boolean;
  readonly dryRun?: boolean;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly isInteractive?: boolean;
  readonly overrides?: {
    readonly target?: string;
    readonly version?: string;
    readonly environment?: string;
    readonly advisorName?: string;
    readonly advisorAgent?: string;
    readonly advisorModel?: string;
    readonly advisorEffort?: string;
    readonly leadName?: string;
    readonly leadAgent?: string;
    readonly leadModel?: string;
    readonly leadEffort?: string;
    readonly pmoName?: string;
    readonly pmoAgent?: string;
    readonly pmoModel?: string;
    readonly pmoEffort?: string;
    readonly builderModel?: string;
    readonly reviewerModel?: string;
    readonly giteaMode?: "local-docker" | "remote" | "disabled";
    readonly giteaUrl?: string;
    readonly giteaOwner?: string;
    readonly giteaAdminUser?: string;
    readonly giteaAdminPassword?: string;
    readonly giteaToken?: string;
    readonly registerProject?: boolean;
    readonly projectId?: string;
    readonly projectName?: string;
    readonly projectAliases?: readonly string[];
    readonly installOrca?: boolean;
    readonly bindMcpTools?: boolean;
    readonly applyBotModels?: boolean;
    readonly forceMemory?: boolean;
  };
}

export interface InitWizardResult {
  readonly ok: boolean;
  readonly cancelled: boolean;
  readonly dryRun: boolean;
  readonly urworkHome: string;
  readonly configPath?: string;
  readonly secretsPath?: string;
  readonly outDir?: string;
  readonly projectorId?: string;
  readonly fallbackUsed?: boolean;
  readonly config?: UrworkGlobalConfig;
  readonly registeredProject?: ProjectRegistryEntry;
  readonly builtinGitea?: BuiltinGiteaBootstrapResult;
  readonly installReport?: OrcaInstallReport;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

interface HostDraft {
  target: string;
  version: string;
  environment: string;
}

interface BotsDraft {
  advisor: BotSlotConfig;
  lead: BotSlotConfig;
  pmo: BotSlotConfig;
}

interface ExecutionDraft {
  builderModel: string;
  reviewerModel: string;
}

interface ForgeDraft {
  mode: "local-docker" | "remote" | "disabled";
  baseUrl: string;
  owner: string;
  adminUser: string;
  adminPassword: string;
  token: string;
}

interface ProjectInstallDraft {
  registerProject: boolean;
  projectId: string;
  projectName: string;
  projectAliases: string[];
  installOrca: boolean;
  bindMcpTools: boolean;
  applyBotModels: boolean;
}

const CHANGE_AGENT_SENTINEL = "__urwork_change_agent__";
const TOTAL_STEPS = 6;

function buildConfigFromBase(
  existing: UrworkGlobalConfig | null,
  overrides: InitWizardOptions["overrides"],
  orcaBotsDir?: string,
): UrworkGlobalConfig {
  const base = existing ?? createDefaultGlobalConfig();
  const giteaMode = overrides?.giteaMode ?? base.forge.mode;
  const mergedOverrides: GlobalConfigOverrides = {
    host: {
      ...base.host,
      ...(overrides?.target ? { target: overrides.target } : {}),
      ...(overrides?.version ? { version: overrides.version } : {}),
      ...(overrides?.environment ? { environment: overrides.environment } : {}),
      ...(orcaBotsDir ? { orcaBotsDir } : {}),
    },
    bots: {
      advisor: {
        ...base.bots.advisor,
        ...(overrides?.advisorName ? { name: overrides.advisorName } : {}),
        ...(overrides?.advisorAgent ? { agent: overrides.advisorAgent } : {}),
        ...(overrides?.advisorModel ? { model: overrides.advisorModel } : {}),
        ...(overrides?.advisorEffort ? { effort: overrides.advisorEffort } : {}),
      },
      lead: {
        ...base.bots.lead,
        ...(overrides?.leadName ? { name: overrides.leadName } : {}),
        ...(overrides?.leadAgent ? { agent: overrides.leadAgent } : {}),
        ...(overrides?.leadModel ? { model: overrides.leadModel } : {}),
        ...(overrides?.leadEffort ? { effort: overrides.leadEffort } : {}),
      },
      pmo: {
        ...base.bots.pmo,
        ...(overrides?.pmoName ? { name: overrides.pmoName } : {}),
        ...(overrides?.pmoAgent ? { agent: overrides.pmoAgent } : {}),
        ...(overrides?.pmoModel ? { model: overrides.pmoModel } : {}),
        ...(overrides?.pmoEffort ? { effort: overrides.pmoEffort } : {}),
      },
    },
    execution: {
      ...base.execution,
      ...(overrides?.builderModel ? { builderModel: overrides.builderModel } : {}),
      ...(overrides?.reviewerModel ? { reviewerModel: overrides.reviewerModel } : {}),
    },
    forge: {
      ...base.forge,
      provider: giteaMode === "disabled" ? "none" : "gitea",
      mode: giteaMode,
      ...(overrides?.giteaUrl ? { baseUrl: overrides.giteaUrl } : {}),
      ...(overrides?.giteaOwner ? { owner: overrides.giteaOwner } : {}),
      ...(overrides?.giteaAdminUser
        ? { adminUser: overrides.giteaAdminUser }
        : {}),
    },
  };
  return createDefaultGlobalConfig(mergedOverrides);
}

function buildConfigFromDrafts(
  host: HostDraft,
  bots: BotsDraft,
  execution: ExecutionDraft,
  forge: ForgeDraft,
  tokenEnvVar: string,
  orcaBotsDir?: string,
): UrworkGlobalConfig {
  return createDefaultGlobalConfig({
    host: {
      target: host.target,
      version: host.version,
      environment: host.environment,
      ...(orcaBotsDir ? { orcaBotsDir } : {}),
    },
    bots,
    execution,
    forge: {
      provider: forge.mode === "disabled" ? "none" : "gitea",
      mode: forge.mode,
      ...(forge.mode !== "disabled"
        ? {
            baseUrl: forge.baseUrl,
            owner: forge.owner,
            ...(forge.mode === "local-docker"
              ? { adminUser: forge.adminUser }
              : {}),
          }
        : {}),
      tokenEnvVar,
    },
  });
}

function formatModelSelectOptions(
  entries: readonly ModelCatalogEntry[],
  crossFamilyAgainst?: { readonly role: string; readonly model: string },
): readonly TuiSelectOption[] {
  return entries.map((entry) => {
    const sourceTag =
      entry.source === "orca-live"
        ? entry.isDefault
          ? " · Orca默认"
          : ""
        : entry.source === "orca-probe"
          ? " · 未登录·参考"
          : entry.source === "preset"
            ? " · 预设"
            : " · 自定义";
    const badge = `[${entry.family}${sourceTag}]`;
    const hintParts: string[] = [];
    if (entry.label !== entry.id) hintParts.push(entry.id);
    if (entry.description) hintParts.push(entry.description);
    const hint = hintParts.join(" · ");

    let disabled: string | undefined;
    if (crossFamilyAgainst) {
      const check = checkCrossFamily({
        authorRole: crossFamilyAgainst.role,
        authorModel: crossFamilyAgainst.model,
        reviewerRole: "candidate",
        reviewerModel: entry.id,
      });
      if (!check.passed) {
        disabled = `跨家族校验未通过: 与 ${crossFamilyAgainst.role} (${crossFamilyAgainst.model}) 同属 ${check.authorFamily}`;
      }
    }

    return {
      value: entry.id,
      label: entry.label,
      badge,
      ...(hint ? { hint } : {}),
      ...(disabled ? { disabled } : {}),
    };
  });
}

/**
 * Interactive zero-dependency TUI initialization wizard + scriptable `--yes` mode.
 */
export async function runInitWizard(
  opts: InitWizardOptions,
): Promise<InitWizardResult> {
  const inStream = opts.input ?? process.stdin;
  const outStream = opts.output ?? process.stdout;
  const interactive =
    opts.isInteractive ??
    (!opts.yes && Boolean((inStream as { readonly isTTY?: boolean }).isTTY));
  const dryRun = opts.dryRun ?? false;
  const urworkHome = resolveUrworkHome(opts.urworkHome);
  const absRepoRoot = resolve(opts.repoRoot);
  const existing = loadGlobalConfig(urworkHome);
  const initialConfig = buildConfigFromBase(
    existing,
    opts.overrides,
    opts.orcaBotsDir,
  );
  const scan = scanRepoCharter(absRepoRoot);

  let config = initialConfig;
  let giteaToken = opts.overrides?.giteaToken;
  let giteaAdminUser =
    opts.overrides?.giteaAdminUser ??
    initialConfig.forge.adminUser ??
    BUILTIN_GITEA_DEFAULT_ADMIN_USER;
  let giteaAdminPassword =
    opts.overrides?.giteaAdminPassword ?? BUILTIN_GITEA_DEFAULT_ADMIN_PASSWORD;
  let registerProject = opts.overrides?.registerProject ?? true;
  let projectId = opts.overrides?.projectId ?? basename(absRepoRoot);
  let projectName = opts.overrides?.projectName ?? basename(absRepoRoot);
  let projectAliases = opts.overrides?.projectAliases ?? [basename(absRepoRoot)];
  let installOrca = opts.overrides?.installOrca ?? false;
  let bindMcpTools = opts.overrides?.bindMcpTools ?? true;
  let applyBotModels = opts.overrides?.applyBotModels ?? false;

  if (interactive) {
    const tui = new TuiSession({ input: inStream, output: outStream });
    const s = tui.style;
    try {
      const [doctor, savedEnvs] = await Promise.all([
        inspectOrcaEnvironment({
          ...(opts.orcaBin ? { orcaBin: opts.orcaBin } : {}),
          environment: initialConfig.host.environment,
          ...(opts.orcaRunner ? { runner: opts.orcaRunner } : {}),
        }),
        listOrcaEnvironments({
          ...(opts.orcaBin ? { orcaBin: opts.orcaBin } : {}),
          ...(opts.orcaRunner ? { runner: opts.orcaRunner } : {}),
        }),
      ]);

      const catalogCache = new Map<string, OrcaAgentModelCatalog>();
      const getAgentCatalog = async (
        agentId: string,
        environment: string,
      ): Promise<OrcaAgentModelCatalog> => {
        const key = `${environment}::${agentId}`;
        const hit = catalogCache.get(key);
        if (hit) return hit;
        const catalog = await listOrcaAgentModels({
          agent: agentId,
          ...(opts.orcaBin ? { orcaBin: opts.orcaBin } : {}),
          environment,
          ...(opts.orcaRunner ? { runner: opts.orcaRunner } : {}),
        });
        catalogCache.set(key, catalog);
        return catalog;
      };

      if (doctor.reachable && doctor.installedAgents.length > 0) {
        await Promise.all(
          doctor.installedAgents.map((a) =>
            getAgentCatalog(a.id, initialConfig.host.environment),
          ),
        );
      }

      const envSummary =
        savedEnvs.length > 0
          ? savedEnvs.map((e) => e.name).join(", ")
          : "仅本机 (local)";
      const orcaStatusLine = doctor.reachable
        ? s.green(
            `已连接 v${doctor.appVersion ?? "unknown"} · Agents=[${doctor.installedAgents.map((a) => a.id).join(", ")}] · 已有Bots=[${doctor.bots.map((b) => b.name).join(", ") || "无"}]`,
          )
        : s.yellow("未连接本机守护进程（将使用预置跨家族模型库与通用默认配置）");

      tui.writeLine();
      tui.box("urwork 交互式 TUI 配置向导 (PMO-as-Code / Option C)", [
        `全局目录 : ${urworkHome} (${existing ? "已加载现有配置" : "首次初始化"})`,
        `当前仓库 : ${absRepoRoot} (domain=${scan.detectedDomain}, branch=${scan.gitBranch ?? "unknown"}, AGENTS.md=${scan.hasAgentsMd ? "yes" : "no"})`,
        `Orca 状态: ${orcaStatusLine}`,
        `可用环境 : ${envSummary}`,
      ]);

      const hostDraft: HostDraft = {
        target: config.host.target,
        version: config.host.version,
        environment: config.host.environment,
      };
      const botsDraft: BotsDraft = {
        advisor: { ...config.bots.advisor },
        lead: { ...config.bots.lead },
        pmo: { ...config.bots.pmo },
      };
      const execDraft: ExecutionDraft = {
        builderModel: config.execution.builderModel,
        reviewerModel: config.execution.reviewerModel,
      };
      const forgeDraft: ForgeDraft = {
        mode: config.forge.mode,
        baseUrl: config.forge.baseUrl ?? BUILTIN_GITEA_DEFAULT_URL,
        owner: config.forge.owner ?? BUILTIN_GITEA_DEFAULT_ADMIN_USER,
        adminUser: giteaAdminUser,
        adminPassword: giteaAdminPassword,
        token: giteaToken ?? "",
      };
      const projectInstallDraft: ProjectInstallDraft = {
        registerProject,
        projectId,
        projectName,
        projectAliases: [...projectAliases],
        installOrca: opts.overrides?.installOrca ?? true,
        bindMcpTools: opts.overrides?.bindMcpTools ?? true,
        applyBotModels: opts.overrides?.applyBotModels ?? true,
      };

      const configureHost = async () => {
        tui.stepHeader(
          1,
          TOTAL_STEPS,
          "执行宿主与 Orca 环境",
          "选择投影目标、版本策略与连接环境",
        );
        hostDraft.target = await tui.select({
          message: "目标执行宿主",
          initialValue: hostDraft.target,
          options: [
            {
              value: "orca",
              label: "orca",
              badge: "[推荐]",
              hint: "启用版本化双清单投影 + 原生 Orca 能力赋权",
            },
            {
              value: "generic",
              label: "generic",
              badge: "[通用]",
              hint: "跨平台标准治理投影",
            },
          ],
          allowCustom: {
            label: "自定义宿主名称",
            defaultValue: hostDraft.target,
          },
        });

        const detectedTag = doctor.appVersion
          ? `当前已探测 v${doctor.appVersion}`
          : "运行时自动探测";
        hostDraft.version = await tui.select({
          message: "宿主版本策略",
          initialValue: hostDraft.version,
          options: [
            {
              value: "auto",
              label: "auto",
              badge: "[推荐]",
              hint: detectedTag,
            },
            {
              value: "1.4",
              label: "1.4",
              hint: "锁定 Orca 1.4.x 投影规范",
            },
          ],
          allowCustom: {
            label: "指定具体版本号 (如 1.4.311)",
            defaultValue: hostDraft.version,
          },
        });

        const envOptions: TuiSelectOption[] = [
          {
            value: "local",
            label: "local (本机 Orca 守护进程)",
            hint: "默认本机运行",
          },
          ...savedEnvs.map((env: OrcaSavedEnvironment) => ({
            value: env.name,
            label: `${env.name}`,
            badge: "[已配对]",
            hint: `环境 ID: ${env.id}`,
          })),
        ];
        if (
          hostDraft.environment &&
          !envOptions.some((o) => o.value === hostDraft.environment)
        ) {
          envOptions.push({
            value: hostDraft.environment,
            label: hostDraft.environment,
            badge: "[当前]",
          });
        }
        hostDraft.environment = await tui.select({
          message: "Orca 环境选择器",
          initialValue: hostDraft.environment,
          options: envOptions,
          allowCustom: {
            label: "输入自定义环境选择器或配对名",
            defaultValue: hostDraft.environment,
          },
        });
      };

      const buildAgentOptions = (currentAgent: string): readonly TuiSelectOption[] => {
        const base: TuiSelectOption[] =
          doctor.installedAgents.length > 0
            ? doctor.installedAgents.map((a) => ({
                value: a.id,
                label: a.name,
                hint: a.default ? `${a.id} · Orca 默认 Agent` : a.id,
              }))
            : [
                { value: "antigravity", label: "Antigravity", hint: "antigravity" },
                { value: "claude", label: "Claude", hint: "claude" },
                { value: "codex", label: "Codex", hint: "codex" },
                { value: "opencode2", label: "OpenCode 2", hint: "opencode2" },
                { value: "gemini", label: "Gemini CLI", hint: "gemini" },
              ];
        if (currentAgent && !base.some((o) => o.value === currentAgent)) {
          return [
            ...base,
            { value: currentAgent, label: currentAgent, badge: "[当前]" },
          ];
        }
        return base;
      };

      const pickBotSlot = async (
        role: GovernanceRoleId,
        current: BotSlotConfig,
        crossFamilyAgainst?: { readonly role: string; readonly model: string },
      ): Promise<BotSlotConfig> => {
        const existingBotsHint =
          doctor.bots.length > 0
            ? `本机已有 Bot: ${doctor.bots.map((b) => b.name).join(", ")}`
            : "将用于 ~/.orca/bots/<name> 投影";
        const name = await tui.text({
          message: `${role.toUpperCase()} Bot 名称`,
          defaultValue: current.name,
          hint: existingBotsHint,
          validate: (val) => {
            const t = val.trim();
            if (!t) return "Bot 名称不能为空";
            if (t.includes("/") || t.includes("\\") || t.includes("..")) {
              return "Bot 名称不能包含路径分隔符";
            }
            return undefined;
          },
        });

        let selectedAgent = current.agent;
        while (true) {
          selectedAgent = await tui.select({
            message: `${role.toUpperCase()} Agent CLI`,
            initialValue: selectedAgent,
            options: buildAgentOptions(selectedAgent),
            allowCustom: {
              label: "输入自定义 Agent CLI ID",
              defaultValue: selectedAgent,
              validate: (v) => (v.trim() ? undefined : "Agent CLI 不能为空"),
            },
          });

          const catalog = await getAgentCatalog(selectedAgent, hostDraft.environment);
          if (catalog.warning && catalog.models.length > 0) {
            tui.writeLine(
              s.yellow(`  ⓘ ${selectedAgent}: ${catalog.warning}（仍已展示探测模型清单）`),
            );
          } else if (catalog.warning && catalog.models.length === 0) {
            tui.writeLine(
              s.yellow(`  ⓘ ${selectedAgent}: ${catalog.warning}（已回退至预置跨家族模型列表）`),
            );
          }

          const entries = mergeModelCatalog({
            liveModels: catalog.models,
            includeFallbacks: catalog.models.length === 0,
            ...(selectedAgent === current.agent
              ? { currentModel: current.model }
              : {}),
          });
          const formatted = formatModelSelectOptions(entries, crossFamilyAgainst);
          const hasEnabledModel = formatted.some((o) => !o.disabled);
          const optionsWithBack: readonly TuiSelectOption[] =
            hasEnabledModel || !crossFamilyAgainst
              ? formatted
              : [
                  {
                    value: CHANGE_AGENT_SENTINEL,
                    label: "↺ 返回更换 Agent CLI（当前 CLI 模型均与目标同源）",
                    badge: "[切换CLI]",
                  },
                  ...formatted,
                ];

          const defaultValid =
            selectedAgent === current.agent
              ? optionsWithBack.find(
                  (o) => o.value === current.model && !o.disabled,
                )
              : undefined;
          const firstValid = optionsWithBack.find((o) => !o.disabled);
          const initialModel = defaultValid?.value ?? firstValid?.value;

          const pickedModel = await tui.select({
            message: crossFamilyAgainst
              ? `${role.toUpperCase()} 模型 (强制与 ${crossFamilyAgainst.role} [${normalizeModelFamily(crossFamilyAgainst.model)}] 不同家族)`
              : `${role.toUpperCase()} 模型`,
            ...(initialModel ? { initialValue: initialModel } : {}),
            options: optionsWithBack,
            allowCustom: {
              label: "手动输入模型 ID",
              ...(selectedAgent === current.agent
                ? { defaultValue: current.model }
                : {}),
              validate: (val) => {
                if (!val.trim()) return "模型 ID 不能为空";
                if (crossFamilyAgainst) {
                  const fam = checkCrossFamily({
                    authorRole: role,
                    authorModel: val.trim(),
                    reviewerRole: crossFamilyAgainst.role,
                    reviewerModel: crossFamilyAgainst.model,
                  });
                  if (!fam.passed) {
                    return `[跨家族校验未通过] ${fam.reason}，请更换 ${role.toUpperCase()} 模型！`;
                  }
                }
                return undefined;
              },
            },
          });

          if (pickedModel === CHANGE_AGENT_SENTINEL) {
            continue;
          }

          const chosenEntry = entries.find((e) => e.id === pickedModel);
          const efforts = resolveModelEfforts(chosenEntry, current.effort);
          const defaultEffort =
            pickedModel === current.model && current.effort
              ? current.effort
              : (chosenEntry?.defaultEffort ?? current.effort ?? "high");
          const effort = await tui.select({
            message: `${role.toUpperCase()} 推理强度`,
            initialValue: defaultEffort,
            options: efforts.map((ef) => ({
              value: ef.value,
              label: ef.label,
              ...(ef.description ? { hint: ef.description } : {}),
            })),
            allowCustom: {
              label: "输入自定义推理强度",
              defaultValue: defaultEffort,
              validate: (v) => (v.trim() ? undefined : "推理强度不能为空"),
            },
          });

          return {
            name,
            agent: selectedAgent,
            model: pickedModel,
            effort,
            enabled: true,
          };
        }
      };

      const configureGovernanceBots = async () => {
        tui.stepHeader(
          2,
          TOTAL_STEPS,
          "常驻治理 Bot 配置",
          "Advisor 与 PMO 强制分属不同模型家族，Lead 统筹交付",
        );
        botsDraft.advisor = await pickBotSlot("advisor", botsDraft.advisor);
        botsDraft.lead = await pickBotSlot("lead", botsDraft.lead);
        botsDraft.pmo = await pickBotSlot("pmo", botsDraft.pmo, {
          role: "advisor",
          model: botsDraft.advisor.model,
        });
      };

      const configureExecutionModels = async () => {
        tui.stepHeader(
          3,
          TOTAL_STEPS,
          "后台执行与盲审模型",
          "Builder 主力编码与 Adversarial Reviewer 盲审强制跨模型家族",
        );

        const allLiveModels: ModelCatalogEntry[] = [];
        for (const cat of catalogCache.values()) {
          allLiveModels.push(...cat.models);
        }

        const builderCatalog = mergeModelCatalog({
          liveModels: allLiveModels,
          includeFallbacks: true,
          currentModel: execDraft.builderModel,
        });
        execDraft.builderModel = await tui.select({
          message: "Builder 主力编码模型",
          initialValue: execDraft.builderModel,
          options: formatModelSelectOptions(builderCatalog),
          allowCustom: {
            label: "手动输入 Builder 模型 ID",
            defaultValue: execDraft.builderModel,
            validate: (v) => (v.trim() ? undefined : "Builder 模型不能为空"),
          },
        });

        const reviewerCatalog = mergeModelCatalog({
          liveModels: allLiveModels,
          includeFallbacks: true,
          currentModel: execDraft.reviewerModel,
        });
        const reviewerOptions = formatModelSelectOptions(reviewerCatalog, {
          role: "builder",
          model: execDraft.builderModel,
        });
        const validSavedReviewer = reviewerOptions.find(
          (o) => o.value === execDraft.reviewerModel && !o.disabled,
        );
        const firstValidReviewer = reviewerOptions.find((o) => !o.disabled);
        const initialReviewer = validSavedReviewer?.value ?? firstValidReviewer?.value;

        execDraft.reviewerModel = await tui.select({
          message: `Adversarial Reviewer 盲审模型 (须与 Builder [${normalizeModelFamily(execDraft.builderModel)}] 异家族)`,
          ...(initialReviewer ? { initialValue: initialReviewer } : {}),
          options: reviewerOptions,
          allowCustom: {
            label: "手动输入 Reviewer 模型 ID",
            defaultValue: initialReviewer ?? execDraft.reviewerModel,
            validate: (val) => {
              if (!val.trim()) return "Reviewer 模型不能为空";
              const check = checkCrossFamily({
                authorRole: "builder",
                authorModel: execDraft.builderModel,
                reviewerRole: "reviewer",
                reviewerModel: val.trim(),
              });
              if (!check.passed) {
                return `[跨家族校验未通过] ${check.reason}，请更换 Reviewer 模型！`;
              }
              return undefined;
            },
          },
        });
      };

      const configureForge = async () => {
        tui.stepHeader(
          4,
          TOTAL_STEPS,
          "Gitea Forge 结果账本配置",
          "默认内置启动配套 Gitea 并自动签发全角色 Key，也可接入外部已有 Gitea",
        );
        forgeDraft.mode = await tui.select<"local-docker" | "remote" | "disabled">({
          message: "Gitea 运行模式",
          initialValue: forgeDraft.mode,
          options: [
            {
              value: "local-docker",
              label: "local-docker (系统内置配套 Gitea)",
              badge: "[默认推荐]",
              hint: "自动拉起 http://localhost:13000，创建 urwork/urwork 管理员并生成全角色 API Key",
            },
            {
              value: "remote",
              label: "remote (外部 Gitea 实例)",
              badge: "[外部凭证]",
              hint: "连接已有外部 Gitea 服务并手动提供 API Token",
            },
            {
              value: "disabled",
              label: "disabled",
              hint: "暂不启用 Forge 结果账本",
            },
          ],
        });

        if (forgeDraft.mode === "local-docker") {
          const defaultBuiltinUrl =
            forgeDraft.baseUrl && forgeDraft.baseUrl.includes("localhost")
              ? forgeDraft.baseUrl
              : BUILTIN_GITEA_DEFAULT_URL;
          forgeDraft.baseUrl = await tui.text({
            message: "内置 Gitea 本地访问路径",
            defaultValue: defaultBuiltinUrl,
            validate: (val) =>
              /^https?:\/\//i.test(val.trim())
                ? undefined
                : "访问路径必须以 http:// 或 https:// 开头",
          });
          forgeDraft.adminUser = await tui.text({
            message: "人类管理员用户名 (同时作为默认仓库 Owner)",
            defaultValue: forgeDraft.adminUser || BUILTIN_GITEA_DEFAULT_ADMIN_USER,
            validate: (val) =>
              val.trim() ? undefined : "管理员用户名不能为空",
          });
          forgeDraft.owner = forgeDraft.adminUser;
          forgeDraft.adminPassword = await tui.text({
            message: "人类管理员初始密码",
            defaultValue:
              forgeDraft.adminPassword || BUILTIN_GITEA_DEFAULT_ADMIN_PASSWORD,
            hint: "默认 urwork，回车直接使用；多角色 API Key 将自动创建无需手填",
            mask: true,
            validate: (val) =>
              val.trim().length >= 4 ? undefined : "初始密码至少 4 位",
          });
          forgeDraft.token = "";
        } else if (forgeDraft.mode === "remote") {
          forgeDraft.baseUrl = await tui.text({
            message: "Gitea URL",
            defaultValue: forgeDraft.baseUrl,
            validate: (val) =>
              /^https?:\/\//i.test(val.trim())
                ? undefined
                : "Gitea URL 必须以 http:// 或 https:// 开头",
          });
          forgeDraft.owner = await tui.text({
            message: "Gitea Owner / 组织名",
            defaultValue: forgeDraft.owner,
            validate: (val) =>
              val.trim() ? undefined : "Gitea Owner 不能为空",
          });
          forgeDraft.token = await tui.text({
            message: "Gitea API Token",
            defaultValue: forgeDraft.token,
            hint: "外部 Gitea 访问令牌，将加密权限存入 secrets.env",
            mask: true,
          });
        }
      };

      const configureProjectAndInstall = async () => {
        tui.stepHeader(
          5,
          TOTAL_STEPS,
          "当前仓库注册与本机 Orca 安装",
          "登记全局 projects.json 索引，并将编译后的双清单投影同步到 ~/.orca/bots",
        );
        projectInstallDraft.registerProject = await tui.confirm({
          message: "将当前仓库登记到全局 projects.json?",
          defaultValue: projectInstallDraft.registerProject,
        });
        if (projectInstallDraft.registerProject) {
          projectInstallDraft.projectId = await tui.text({
            message: "项目 ID",
            defaultValue: projectInstallDraft.projectId,
            validate: (v) => (v.trim() ? undefined : "项目 ID 不能为空"),
          });
          projectInstallDraft.projectName = await tui.text({
            message: "项目名称",
            defaultValue: projectInstallDraft.projectName,
            validate: (v) => (v.trim() ? undefined : "项目名称不能为空"),
          });
          const aliasRaw = await tui.text({
            message: "口语别名（逗号分隔，供全局定位）",
            defaultValue: projectInstallDraft.projectAliases.join(","),
          });
          projectInstallDraft.projectAliases = aliasRaw
            .split(",")
            .map((a) => a.trim())
            .filter(Boolean);
        }

        projectInstallDraft.installOrca = await tui.confirm({
          message: "立即编译版本化投影并安装到本机 Orca (~/.orca/bots)?",
          defaultValue: projectInstallDraft.installOrca,
        });
        if (projectInstallDraft.installOrca) {
          projectInstallDraft.bindMcpTools = await tui.confirm({
            message: "若本机 Orca 存在同名 Bot，自动绑定 urwork MCP 工具?",
            defaultValue: projectInstallDraft.bindMcpTools,
          });
          projectInstallDraft.applyBotModels = await tui.confirm({
            message: "若本机 Orca 存在同名 Bot，同步更新其模型与推理强度?",
            defaultValue: projectInstallDraft.applyBotModels,
          });
        }
      };

      await configureHost();
      await configureGovernanceBots();
      await configureExecutionModels();
      await configureForge();
      await configureProjectAndInstall();

      while (true) {
        config = buildConfigFromDrafts(
          hostDraft,
          botsDraft,
          execDraft,
          forgeDraft,
          config.forge.tokenEnvVar,
          opts.orcaBotsDir,
        );

        const govCheck = checkCrossFamily({
          authorRole: "pmo",
          authorModel: botsDraft.pmo.model,
          reviewerRole: "advisor",
          reviewerModel: botsDraft.advisor.model,
        });
        const execCheck = checkCrossFamily({
          authorRole: "builder",
          authorModel: execDraft.builderModel,
          reviewerRole: "reviewer",
          reviewerModel: execDraft.reviewerModel,
        });

        tui.stepHeader(
          6,
          TOTAL_STEPS,
          "配置摘要与最终确认",
          "确认写入配置，或选择返回修改任意步骤",
        );
        tui.box("urwork 配置确认摘要", [
          `宿主投影 : ${config.host.target}@${config.host.version} (env=${config.host.environment})`,
          `Advisor  : ${config.bots.advisor.name} | cli=${config.bots.advisor.agent} | ${config.bots.advisor.model} [${normalizeModelFamily(config.bots.advisor.model)}] (${config.bots.advisor.effort ?? "default"})`,
          `Lead     : ${config.bots.lead.name} | cli=${config.bots.lead.agent} | ${config.bots.lead.model} [${normalizeModelFamily(config.bots.lead.model)}] (${config.bots.lead.effort ?? "default"})`,
          `PMO      : ${config.bots.pmo.name} | cli=${config.bots.pmo.agent} | ${config.bots.pmo.model} [${normalizeModelFamily(config.bots.pmo.model)}] (${config.bots.pmo.effort ?? "default"})`,
          `治理防同源: ${govCheck.passed ? s.green(`通过 (Advisor=${govCheck.reviewerFamily} != PMO=${govCheck.authorFamily})`) : s.red(`未通过: ${govCheck.reason}`)}`,
          `执行模型 : Builder=${execDraft.builderModel} [${execCheck.authorFamily}] | Reviewer=${execDraft.reviewerModel} [${execCheck.reviewerFamily}] · ${execCheck.passed ? s.green("跨家族通过") : s.red(execCheck.reason)}`,
          `Gitea    : ${
            forgeDraft.mode === "local-docker"
              ? `内置自动启动 (${forgeDraft.baseUrl}, 管理员=${forgeDraft.adminUser}, 自动生成 5 角色 API Key)`
              : forgeDraft.mode === "remote"
                ? `外部实例 (${forgeDraft.baseUrl}, owner=${forgeDraft.owner}, token=${forgeDraft.token ? "已填写" : "稍后配置"})`
                : "disabled"
          }`,
          `仓库注册 : ${projectInstallDraft.registerProject ? `${projectInstallDraft.projectId} (${projectInstallDraft.projectName})` : "跳过"}`,
          `Orca 安装: ${projectInstallDraft.installOrca ? `是 (bindMCP=${projectInstallDraft.bindMcpTools ? "是" : "否"}, applyModels=${projectInstallDraft.applyBotModels ? "是" : "否"})` : "仅保存配置与 dist/ 投影"}`,
        ]);

        const saveDisabled =
          !govCheck.passed || !execCheck.passed
            ? "存在跨家族冲突，请先返回修改相关步骤"
            : undefined;

        const action = await tui.select<"save" | "edit" | "cancel">({
          message: "下一步操作",
          initialValue: saveDisabled ? "edit" : "save",
          lineAliases: {
            y: "save",
            yes: "save",
            n: "cancel",
            no: "cancel",
          },
          options: [
            {
              value: "save",
              label: "确认保存配置并执行",
              badge: "[应用]",
              ...(saveDisabled ? { disabled: saveDisabled } : {}),
            },
            {
              value: "edit",
              label: "返回修改某一步配置",
              badge: "[编辑]",
            },
            {
              value: "cancel",
              label: "取消退出（不修改任何文件）",
            },
          ],
        });

        if (action === "cancel") {
          return {
            ok: true,
            cancelled: true,
            dryRun,
            urworkHome,
            config,
            errors: [],
            warnings: [],
          };
        }

        if (action === "save") {
          giteaToken = forgeDraft.token || undefined;
          giteaAdminUser = forgeDraft.adminUser;
          giteaAdminPassword = forgeDraft.adminPassword;
          registerProject = projectInstallDraft.registerProject;
          projectId = projectInstallDraft.projectId;
          projectName = projectInstallDraft.projectName;
          projectAliases = projectInstallDraft.projectAliases;
          installOrca = projectInstallDraft.installOrca;
          bindMcpTools = projectInstallDraft.bindMcpTools;
          applyBotModels = projectInstallDraft.applyBotModels;
          break;
        }

        const section = await tui.select<
          "host" | "bots" | "execution" | "forge" | "project"
        >({
          message: "选择要修改的配置步骤",
          options: [
            { value: "host", label: "1. 执行宿主与 Orca 环境" },
            { value: "bots", label: "2. 常驻治理 Bot（Advisor / Lead / PMO）" },
            { value: "execution", label: "3. 后台执行与盲审模型（Builder / Reviewer）" },
            { value: "forge", label: "4. Gitea Forge 账本设置" },
            { value: "project", label: "5. 当前仓库注册与 Orca 安装选项" },
          ],
        });

        if (section === "host") await configureHost();
        else if (section === "bots") await configureGovernanceBots();
        else if (section === "execution") await configureExecutionModels();
        else if (section === "forge") await configureForge();
        else await configureProjectAndInstall();
      }
    } catch (err) {
      if (err instanceof TuiCancelledError) {
        return {
          ok: true,
          cancelled: true,
          dryRun,
          urworkHome,
          config,
          errors: [],
          warnings: [],
        };
      }
      throw err;
    } finally {
      tui.close();
    }
  }

  const validation = validateGlobalConfig(config);
  if (!validation.valid) {
    return {
      ok: false,
      cancelled: false,
      dryRun,
      urworkHome,
      config,
      errors: validation.errors,
      warnings: validation.warnings,
    };
  }

  let configPath: string | undefined;
  let secretsPath: string | undefined;
  let registeredProject: ProjectRegistryEntry | undefined;
  let builtinGitea: BuiltinGiteaBootstrapResult | undefined;
  const runtimeWarnings = [...validation.warnings];

  if (registerProject) {
    registeredProject = {
      id: projectId,
      name: projectName,
      aliases: projectAliases,
      repoPath: absRepoRoot,
      domain: scan.detectedDomain,
      defaultBranch: scan.gitBranch ?? "main",
      ...(config.forge.baseUrl && config.forge.owner
        ? {
            forgeUrl: `${config.forge.baseUrl.replace(/\/+$/, "")}/${config.forge.owner}/${projectId}`,
          }
        : {}),
      summary: `${scan.detectedDomain} project managed by urwork`,
    };
  }

  const shouldStartBuiltinGitea =
    !dryRun &&
    config.forge.mode === "local-docker" &&
    (opts.startBuiltinGitea ?? true);

  if (!dryRun) {
    configPath = saveGlobalConfig(config, urworkHome);
    if (registeredProject) {
      upsertProjectRegistryEntry(registeredProject, urworkHome);
    }
    if (
      config.forge.mode === "remote" &&
      giteaToken &&
      giteaToken.trim().length > 0
    ) {
      secretsPath = saveSecretEnvVar(
        config.forge.tokenEnvVar,
        giteaToken.trim(),
        urworkHome,
      );
    }
  }

  if (shouldStartBuiltinGitea) {
    try {
      builtinGitea = await ensureBuiltinGitea({
        repoRoot: absRepoRoot,
        urworkHome,
        baseUrl: config.forge.baseUrl ?? BUILTIN_GITEA_DEFAULT_URL,
        adminUser: giteaAdminUser,
        adminPassword: giteaAdminPassword,
        ...(registerProject ? { projectRepo: projectId } : {}),
        writeRepoEnvFile: true,
        ...(opts.giteaRunner ? { runner: opts.giteaRunner } : {}),
        ...(opts.giteaFetch ? { fetchFn: opts.giteaFetch } : {}),
      });
      secretsPath = builtinGitea.secretsPath;
    } catch (bootErr) {
      runtimeWarnings.push(
        `内置 Gitea 自动启动跳过或失败 (${(bootErr as Error).message})；确认 Docker/OrbStack 可用后执行 'urwork forge up' 即可一键补齐。`,
      );
    }
  }

  const outDir = resolve(opts.outDir ?? resolve(absRepoRoot, "dist", config.host.target));
  const botNames = {
    advisor: config.bots.advisor.name,
    lead: config.bots.lead.name,
    pmo: config.bots.pmo.name,
  };
  const compiledOutput = await compileHostProjections({
    repoRoot: absRepoRoot,
    roleHubDir: opts.roleHubDir,
    target: config.host.target,
    versionArg: config.host.version,
    environment: config.host.environment,
    urworkHome,
    botNames,
    ...(opts.orcaBin ? { orcaBin: opts.orcaBin } : {}),
    ...(opts.orcaRunner ? { orcaRunner: opts.orcaRunner } : {}),
  });

  if (!dryRun) {
    writeCompiledProjectionDir({
      repoRoot: absRepoRoot,
      outDir,
      output: compiledOutput,
      botNames,
    });
  }

  let installReport: OrcaInstallReport | undefined;
  if (installOrca) {
    installReport = await installProjectionToOrca({
      repoRoot: absRepoRoot,
      config,
      output: compiledOutput,
      ...(opts.orcaBotsDir
        ? { orcaBotsDir: opts.orcaBotsDir }
        : { orcaBotsDir: resolveOrcaBotsDir(config.host.orcaBotsDir) }),
      bindMcpTools,
      applyBotModels,
      ...(opts.overrides?.forceMemory !== undefined
        ? { forceMemory: opts.overrides.forceMemory }
        : {}),
      dryRun,
      ...(opts.orcaBin ? { orcaBin: opts.orcaBin } : {}),
      ...(opts.orcaRunner ? { runner: opts.orcaRunner } : {}),
    });
  }

  return {
    ok: true,
    cancelled: false,
    dryRun,
    urworkHome,
    ...(configPath ? { configPath } : {}),
    ...(secretsPath ? { secretsPath } : {}),
    outDir,
    projectorId: compiledOutput.manifest.projectorId,
    fallbackUsed: compiledOutput.manifest.fallbackUsed,
    config,
    ...(registeredProject ? { registeredProject } : {}),
    ...(builtinGitea ? { builtinGitea } : {}),
    ...(installReport ? { installReport } : {}),
    errors: [],
    warnings: runtimeWarnings,
  };
}
