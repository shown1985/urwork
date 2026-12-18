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
  type OrcaDoctorReport,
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
    readonly coordinatorName?: string;
    readonly coordinatorAgent?: string;
    readonly coordinatorModel?: string;
    readonly coordinatorEffort?: string;
    readonly coordinatorEnabled?: boolean;
    readonly leadName?: string;
    readonly leadAgent?: string;
    readonly leadModel?: string;
    readonly leadEffort?: string;
    readonly leadEnabled?: boolean;
    readonly pmoName?: string;
    readonly pmoAgent?: string;
    readonly pmoModel?: string;
    readonly pmoEffort?: string;
    readonly poAgent?: string;
    readonly poModel?: string;
    readonly poEffort?: string;
    readonly builderAgent?: string;
    readonly builderModel?: string;
    readonly builderEffort?: string;
    readonly reviewerAgent?: string;
    readonly reviewerModel?: string;
    readonly reviewerEffort?: string;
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
  coordinator: BotSlotConfig;
  lead: BotSlotConfig;
  pmo: BotSlotConfig;
}

interface ExecutionDraft {
  poAgent?: string;
  poModel?: string;
  poEffort?: string;
  builderAgent: string;
  builderModel: string;
  builderEffort?: string;
  reviewerAgent: string;
  reviewerModel: string;
  reviewerEffort?: string;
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
      coordinator: {
        ...base.bots.coordinator,
        ...(overrides?.coordinatorName
          ? { name: overrides.coordinatorName }
          : {}),
        ...(overrides?.coordinatorAgent
          ? { agent: overrides.coordinatorAgent }
          : {}),
        ...(overrides?.coordinatorModel
          ? { model: overrides.coordinatorModel }
          : {}),
        ...(overrides?.coordinatorEffort
          ? { effort: overrides.coordinatorEffort }
          : {}),
        ...(overrides?.coordinatorEnabled !== undefined
          ? { enabled: overrides.coordinatorEnabled }
          : {}),
      },
      lead: {
        ...base.bots.lead,
        ...(overrides?.leadName ? { name: overrides.leadName } : {}),
        ...(overrides?.leadAgent ? { agent: overrides.leadAgent } : {}),
        ...(overrides?.leadModel ? { model: overrides.leadModel } : {}),
        ...(overrides?.leadEffort ? { effort: overrides.leadEffort } : {}),
        ...(overrides?.leadEnabled !== undefined
          ? { enabled: overrides.leadEnabled }
          : {}),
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
      ...(overrides?.poAgent ? { poAgent: overrides.poAgent } : {}),
      ...(overrides?.poModel ? { poModel: overrides.poModel } : {}),
      ...(overrides?.poEffort ? { poEffort: overrides.poEffort } : {}),
      ...(overrides?.builderAgent ? { builderAgent: overrides.builderAgent } : {}),
      ...(overrides?.builderModel ? { builderModel: overrides.builderModel } : {}),
      ...(overrides?.builderEffort ? { builderEffort: overrides.builderEffort } : {}),
      ...(overrides?.reviewerAgent ? { reviewerAgent: overrides.reviewerAgent } : {}),
      ...(overrides?.reviewerModel ? { reviewerModel: overrides.reviewerModel } : {}),
      ...(overrides?.reviewerEffort ? { reviewerEffort: overrides.reviewerEffort } : {}),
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
      tui.writeLine(s.dim("正在探测本机 Orca 环境与可用模型目录..."));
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

      const doctorCache = new Map<string, OrcaDoctorReport>([
        [initialConfig.host.environment, doctor],
      ]);
      const getDoctorForEnv = async (
        environment: string,
      ): Promise<OrcaDoctorReport> => {
        const hit = doctorCache.get(environment);
        if (hit) return hit;
        const inspected = await inspectOrcaEnvironment({
          ...(opts.orcaBin ? { orcaBin: opts.orcaBin } : {}),
          environment,
          ...(opts.orcaRunner ? { runner: opts.orcaRunner } : {}),
        });
        doctorCache.set(environment, inspected);
        return inspected;
      };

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
      const initialResidentBots = doctor.bots.filter(
        (b) => b.isLocalToEnvironment,
      );
      const initialRemoteBotCount =
        doctor.bots.length - initialResidentBots.length;
      const envBotsLabel =
        initialConfig.host.environment === "local"
          ? "本机Bots"
          : `${initialConfig.host.environment} Bots`;
      const orcaStatusLine = doctor.reachable
        ? s.green(
            `已连接 v${doctor.appVersion ?? "unknown"} · Agents=[${doctor.installedAgents.map((a) => a.id).join(", ")}]`,
          )
        : s.yellow("未连接本机守护进程（将使用预置跨家族模型库与通用默认配置）");
      const botsSummaryLine = `${envBotsLabel} : [${initialResidentBots.map((b) => b.name).join(", ") || "无"}]${initialRemoteBotCount > 0 ? ` (已排除 ${initialRemoteBotCount} 个跨服务器 Bot)` : ""}`;

      tui.writeLine();
      tui.box("urwork 交互式 TUI 配置向导 (PMO-as-Code / Option C)", [
        `全局目录 : ${urworkHome} (${existing ? "已加载现有配置" : "首次初始化"})`,
        `当前仓库 : ${absRepoRoot} (domain=${scan.detectedDomain}, branch=${scan.gitBranch ?? "unknown"}, AGENTS.md=${scan.hasAgentsMd ? "yes" : "no"})`,
        `Orca 状态: ${orcaStatusLine}`,
        ...(doctor.reachable ? [botsSummaryLine] : []),
        `可用环境 : ${envSummary}`,
      ]);

      const hostDraft: HostDraft = {
        target: config.host.target,
        version: config.host.version,
        environment: config.host.environment,
      };
      const botsDraft: BotsDraft = {
        advisor: { ...config.bots.advisor },
        coordinator: { ...config.bots.coordinator },
        lead: { ...config.bots.lead },
        pmo: { ...config.bots.pmo },
      };
      const execDraft: ExecutionDraft = {
        ...(config.execution.poAgent ? { poAgent: config.execution.poAgent } : {}),
        ...(config.execution.poModel ? { poModel: config.execution.poModel } : {}),
        ...(config.execution.poEffort ? { poEffort: config.execution.poEffort } : {}),
        builderAgent: config.execution.builderAgent,
        builderModel: config.execution.builderModel,
        ...(config.execution.builderEffort
          ? { builderEffort: config.execution.builderEffort }
          : {}),
        reviewerAgent: config.execution.reviewerAgent,
        reviewerModel: config.execution.reviewerModel,
        ...(config.execution.reviewerEffort
          ? { reviewerEffort: config.execution.reviewerEffort }
          : {}),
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

      const buildAgentOptions = (
        envDoctor: OrcaDoctorReport,
        currentAgent: string,
      ): readonly TuiSelectOption[] => {
        const base: TuiSelectOption[] =
          envDoctor.installedAgents.length > 0
            ? envDoctor.installedAgents.map((a) => ({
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
      ): Promise<BotSlotConfig> => {
        const roleLabel =
          role === "advisor"
            ? "ADVISOR / CEO（幕僚）"
            : role === "coordinator"
              ? "COORDINATOR / COO（任务分派官）"
              : role === "pmo"
                ? "PMO（审计官）"
                : "LEAD（全局统筹）";
        const activeDoctor = await getDoctorForEnv(hostDraft.environment);
        const residentBots = activeDoctor.bots.filter(
          (b) => b.isLocalToEnvironment,
        );
        const envDisplayName =
          hostDraft.environment === "local" ? "本机" : hostDraft.environment;
        const existingBotsHint =
          residentBots.length > 0
            ? `${envDisplayName}已有 Bot: ${residentBots.map((b) => b.name).join(", ")}`
            : hostDraft.environment === "local"
              ? "本机暂无已注册 Bot，将用于 ~/.orca/bots/<name> 投影"
              : `${envDisplayName} 暂无已注册 Bot`;
        const name = await tui.text({
          message: `${roleLabel} Bot 名称`,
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

        const selectedAgent = await tui.select({
          message: `${roleLabel} Agent CLI`,
          initialValue: current.agent,
          options: buildAgentOptions(activeDoctor, current.agent),
          allowCustom: {
            label: "输入自定义 Agent CLI ID",
            defaultValue: current.agent,
            validate: (v) => (v.trim() ? undefined : "Agent CLI 不能为空"),
          },
        });

        const catalog = await getAgentCatalog(selectedAgent, hostDraft.environment);
        if (catalog.supportsModelFlag === false) {
          tui.writeLine(
            s.yellow(
              catalog.models.length > 0
                ? `  ⓘ ${selectedAgent}: 已从本机 CLI 读取 ${catalog.models.length} 个完整模型（Orca 启动时沿用 ${selectedAgent} 自身配置，下方选择用于登记跨家族校验）。`
                : `  ⓘ ${selectedAgent}: 启动时使用其自身配置的模型（不透传 --model/--effort）；下方所选模型仅登记底层家族。`,
            ),
          );
        } else if (catalog.warning && catalog.models.length > 0) {
          tui.writeLine(
            s.yellow(`  ⓘ ${selectedAgent}: ${catalog.warning}（仍已展示探测模型清单）`),
          );
        } else if (catalog.warning && catalog.models.length === 0) {
          tui.writeLine(
            s.yellow(`  ⓘ ${selectedAgent}: ${catalog.warning}（已回退至预置模型列表）`),
          );
        }

        const entries = mergeModelCatalog({
          liveModels: catalog.models,
          includeFallbacks: catalog.models.length === 0,
          ...(selectedAgent === current.agent
            ? { currentModel: current.model }
            : {}),
        });
        const formatted = formatModelSelectOptions(entries);
        const defaultValid =
          selectedAgent === current.agent
            ? formatted.find((o) => o.value === current.model && !o.disabled)
            : undefined;
        const firstValid = formatted.find((o) => !o.disabled);
        const initialModel = defaultValid?.value ?? firstValid?.value;

        const pickedModel = await tui.select({
          message: `${roleLabel} 模型`,
          ...(initialModel ? { initialValue: initialModel } : {}),
          options: formatted,
          allowCustom: {
            label: "手动输入模型 ID",
            ...(selectedAgent === current.agent
              ? { defaultValue: current.model }
              : {}),
            validate: (val) =>
              val.trim() ? undefined : "模型 ID 不能为空",
          },
        });

        let effort: string | undefined;
        if (catalog.supportsModelFlag !== false) {
          const chosenEntry = entries.find((e) => e.id === pickedModel);
          const efforts = resolveModelEfforts(chosenEntry, current.effort);
          const defaultEffort =
            pickedModel === current.model && current.effort
              ? current.effort
              : (chosenEntry?.defaultEffort ?? current.effort ?? "high");
          effort = await tui.select({
            message: `${roleLabel} 推理强度`,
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
        }

        return {
          name,
          agent: selectedAgent,
          model: pickedModel,
          ...(effort ? { effort } : {}),
          enabled: true,
        };
      };

      const configureGovernanceBots = async () => {
        tui.stepHeader(
          2,
          TOTAL_STEPS,
          "常驻治理 Bot 配置（3 全局 Bot：CEO Advisor + COO Coordinator + PMO + 项目 main 主 Agent）",
          "默认配置 3 个全局常驻 Bot（CEO 幕僚 + COO 任务分派官 + PMO 审计官），物理隔离高频派单与 CEO L1 私有记忆；Lead 由各已注册项目的 main 主 Agent 担任（通过 urwork route 路由）",
        );
        botsDraft.advisor = await pickBotSlot("advisor", botsDraft.advisor);
        botsDraft.coordinator = await pickBotSlot(
          "coordinator",
          botsDraft.coordinator,
        );
        botsDraft.pmo = await pickBotSlot("pmo", botsDraft.pmo);
        const enableGlobalLead = await tui.confirm({
          message:
            "是否额外启用可选的全局 Lead Bot（默认否，推荐由项目 main 主 Agent 担任）?",
          defaultValue: botsDraft.lead.enabled,
        });
        if (enableGlobalLead) {
          botsDraft.lead = await pickBotSlot("lead", botsDraft.lead);
        } else {
          botsDraft.lead = { ...botsDraft.lead, enabled: false };
        }
      };

      const configureExecutionModels = async () => {
        tui.stepHeader(
          3,
          TOTAL_STEPS,
          "全局默认执行与盲审模型池（可被项目 .urwork/team.json 覆写）",
          "此处配置 ~/.urwork/config.json 全局默认执行池（Builder 与 Adversarial Reviewer 强制跨模型家族）；单个项目后续可通过 .urwork/team.json 独立定制团队角色与模型",
        );

        const activeDoctor = await getDoctorForEnv(hostDraft.environment);

        const selectedBuilderAgent = await tui.select({
          message: "Builder Agent CLI",
          initialValue: execDraft.builderAgent,
          options: buildAgentOptions(activeDoctor, execDraft.builderAgent),
          allowCustom: {
            label: "输入自定义 Builder Agent CLI ID",
            defaultValue: execDraft.builderAgent,
            validate: (v) => (v.trim() ? undefined : "Builder Agent CLI 不能为空"),
          },
        });

        const builderCat = await getAgentCatalog(
          selectedBuilderAgent,
          hostDraft.environment,
        );
        if (builderCat.supportsModelFlag === false) {
          tui.writeLine(
            s.yellow(
              builderCat.models.length > 0
                ? `  ⓘ ${selectedBuilderAgent}: 已从本机 CLI 读取 ${builderCat.models.length} 个完整模型（Orca 启动时沿用 ${selectedBuilderAgent} 自身配置，下方选择用于登记跨家族校验）。`
                : `  ⓘ ${selectedBuilderAgent}: 启动时使用其自身配置的模型（不透传 --model/--effort）；下方所选模型仅登记家族用于跨家族校验。`,
            ),
          );
        } else if (builderCat.warning && builderCat.models.length > 0) {
          tui.writeLine(
            s.yellow(
              `  ⓘ ${selectedBuilderAgent}: ${builderCat.warning}（仍已展示探测模型清单）`,
            ),
          );
        } else if (builderCat.warning && builderCat.models.length === 0) {
          tui.writeLine(
            s.yellow(
              `  ⓘ ${selectedBuilderAgent}: ${builderCat.warning}（已回退至预置模型列表）`,
            ),
          );
        }

        const builderEntries = mergeModelCatalog({
          liveModels: builderCat.models,
          includeFallbacks: builderCat.models.length === 0,
          ...(selectedBuilderAgent === execDraft.builderAgent
            ? { currentModel: execDraft.builderModel }
            : {}),
        });
        const builderOptions = formatModelSelectOptions(builderEntries);
        const defaultBuilderValid =
          selectedBuilderAgent === execDraft.builderAgent
            ? builderOptions.find(
                (o) => o.value === execDraft.builderModel && !o.disabled,
              )
            : undefined;
        const firstBuilderValid = builderOptions.find((o) => !o.disabled);
        const initialBuilderModel =
          defaultBuilderValid?.value ?? firstBuilderValid?.value;

        const pickedBuilderModel = await tui.select({
          message: "Builder 主力编码模型",
          ...(initialBuilderModel ? { initialValue: initialBuilderModel } : {}),
          options: builderOptions,
          allowCustom: {
            label: "手动输入 Builder 模型 ID",
            ...(selectedBuilderAgent === execDraft.builderAgent
              ? { defaultValue: execDraft.builderModel }
              : {}),
            validate: (v) => (v.trim() ? undefined : "Builder 模型不能为空"),
          },
        });

        let pickedBuilderEffort: string | undefined;
        if (builderCat.supportsModelFlag !== false) {
          const chosenBuilderEntry = builderEntries.find(
            (e) => e.id === pickedBuilderModel,
          );
          const builderEfforts = resolveModelEfforts(
            chosenBuilderEntry,
            execDraft.builderEffort,
          );
          const defaultBuilderEffort =
            pickedBuilderModel === execDraft.builderModel &&
            execDraft.builderEffort
              ? execDraft.builderEffort
              : (chosenBuilderEntry?.defaultEffort ??
                execDraft.builderEffort ??
                "medium");
          pickedBuilderEffort = await tui.select({
            message: "Builder 推理强度",
            initialValue: defaultBuilderEffort,
            options: builderEfforts.map((ef) => ({
              value: ef.value,
              label: ef.label,
              ...(ef.description ? { hint: ef.description } : {}),
            })),
            allowCustom: {
              label: "输入自定义推理强度",
              defaultValue: defaultBuilderEffort,
              validate: (v) => (v.trim() ? undefined : "推理强度不能为空"),
            },
          });
        }

        execDraft.builderAgent = selectedBuilderAgent;
        execDraft.builderModel = pickedBuilderModel;
        if (pickedBuilderEffort) {
          execDraft.builderEffort = pickedBuilderEffort;
        } else {
          delete execDraft.builderEffort;
        }

        const RESELECT_REVIEWER_AGENT = "__RESELECT_REVIEWER_AGENT__";
        let candidateReviewerAgent = execDraft.reviewerAgent;

        while (true) {
          const selectedReviewerAgent = await tui.select({
            message: "Adversarial Reviewer Agent CLI",
            initialValue: candidateReviewerAgent,
            options: buildAgentOptions(activeDoctor, candidateReviewerAgent),
            allowCustom: {
              label: "输入自定义 Reviewer Agent CLI ID",
              defaultValue: candidateReviewerAgent,
              validate: (v) =>
                v.trim() ? undefined : "Reviewer Agent CLI 不能为空",
            },
          });

          const reviewerCat = await getAgentCatalog(
            selectedReviewerAgent,
            hostDraft.environment,
          );
          if (reviewerCat.supportsModelFlag === false) {
            tui.writeLine(
              s.yellow(
                reviewerCat.models.length > 0
                  ? `  ⓘ ${selectedReviewerAgent}: 已从本机 CLI 读取 ${reviewerCat.models.length} 个完整模型（Orca 启动时沿用 ${selectedReviewerAgent} 自身配置，下方选择用于登记跨家族校验）。`
                  : `  ⓘ ${selectedReviewerAgent}: 启动时使用其自身配置的模型（不透传 --model/--effort）；下方所选模型仅登记家族用于跨家族校验。`,
              ),
            );
          } else if (reviewerCat.warning && reviewerCat.models.length > 0) {
            tui.writeLine(
              s.yellow(
                `  ⓘ ${selectedReviewerAgent}: ${reviewerCat.warning}（仍已展示探测模型清单）`,
              ),
            );
          } else if (reviewerCat.warning && reviewerCat.models.length === 0) {
            tui.writeLine(
              s.yellow(
                `  ⓘ ${selectedReviewerAgent}: ${reviewerCat.warning}（已回退至预置模型列表）`,
              ),
            );
          }

          const reviewerEntries = mergeModelCatalog({
            liveModels: reviewerCat.models,
            includeFallbacks: reviewerCat.models.length === 0,
            ...(selectedReviewerAgent === execDraft.reviewerAgent
              ? { currentModel: execDraft.reviewerModel }
              : {}),
          });
          const baseReviewerOptions = formatModelSelectOptions(reviewerEntries, {
            role: "builder",
            model: execDraft.builderModel,
          });
          const hasSelectableReviewerModel = baseReviewerOptions.some(
            (o) => !o.disabled,
          );
          if (!hasSelectableReviewerModel) {
            tui.writeLine(
              s.yellow(
                `  ⓘ ${selectedReviewerAgent} 探测模型均与 Builder 同属 ${normalizeModelFamily(execDraft.builderModel)} 家族；可选择第一项重新切换 Reviewer Agent CLI，或手动输入异家族模型。`,
              ),
            );
          }

          const reviewerOptions: TuiSelectOption[] = hasSelectableReviewerModel
            ? [...baseReviewerOptions]
            : [
                {
                  value: RESELECT_REVIEWER_AGENT,
                  label: "← 重新选择 Adversarial Reviewer Agent CLI",
                  badge: "[切换CLI]",
                  hint: `${selectedReviewerAgent} 默认模型均与 Builder 同属 ${normalizeModelFamily(execDraft.builderModel)}`,
                },
                ...baseReviewerOptions,
              ];

          const validSavedReviewer =
            selectedReviewerAgent === execDraft.reviewerAgent
              ? reviewerOptions.find(
                  (o) => o.value === execDraft.reviewerModel && !o.disabled,
                )
              : undefined;
          const firstValidReviewer = reviewerOptions.find((o) => !o.disabled);
          const initialReviewer =
            validSavedReviewer?.value ?? firstValidReviewer?.value;

          const pickedReviewerModel = await tui.select({
            message: `Adversarial Reviewer 盲审模型 (须与 Builder [${normalizeModelFamily(execDraft.builderModel)}] 异家族)`,
            ...(initialReviewer ? { initialValue: initialReviewer } : {}),
            options: reviewerOptions,
            allowCustom: {
              label: "手动输入 Reviewer 模型 ID",
              ...(validSavedReviewer
                ? { defaultValue: validSavedReviewer.value }
                : {}),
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

          if (pickedReviewerModel === RESELECT_REVIEWER_AGENT) {
            candidateReviewerAgent = selectedReviewerAgent;
            continue;
          }

          let pickedReviewerEffort: string | undefined;
          if (reviewerCat.supportsModelFlag !== false) {
            const chosenReviewerEntry = reviewerEntries.find(
              (e) => e.id === pickedReviewerModel,
            );
            const reviewerEfforts = resolveModelEfforts(
              chosenReviewerEntry,
              execDraft.reviewerEffort,
            );
            const defaultReviewerEffort =
              pickedReviewerModel === execDraft.reviewerModel &&
              execDraft.reviewerEffort
                ? execDraft.reviewerEffort
                : (chosenReviewerEntry?.defaultEffort ??
                  execDraft.reviewerEffort ??
                  "high");
            pickedReviewerEffort = await tui.select({
              message: "Adversarial Reviewer 推理强度",
              initialValue: defaultReviewerEffort,
              options: reviewerEfforts.map((ef) => ({
                value: ef.value,
                label: ef.label,
                ...(ef.description ? { hint: ef.description } : {}),
              })),
              allowCustom: {
                label: "输入自定义推理强度",
                defaultValue: defaultReviewerEffort,
                validate: (v) => (v.trim() ? undefined : "推理强度不能为空"),
              },
            });
          }

          execDraft.reviewerAgent = selectedReviewerAgent;
          execDraft.reviewerModel = pickedReviewerModel;
          if (pickedReviewerEffort) {
            execDraft.reviewerEffort = pickedReviewerEffort;
          } else {
            delete execDraft.reviewerEffort;
          }
          break;
        }

        const configurePo = await tui.confirm({
          message:
            "是否单独配置全局默认 PO 模型（默认否，优先由项目 .urwork/team.json 或 Builder 兜底）?",
          defaultValue: Boolean(execDraft.poModel),
        });
        if (configurePo) {
          const initialPoAgent = execDraft.poAgent ?? execDraft.builderAgent;
          const selectedPoAgent = await tui.select({
            message: "PO 默认 Agent CLI",
            initialValue: initialPoAgent,
            options: buildAgentOptions(activeDoctor, initialPoAgent),
            allowCustom: {
              label: "输入自定义 PO Agent CLI ID",
              defaultValue: initialPoAgent,
              validate: (v) => (v.trim() ? undefined : "PO Agent CLI 不能为空"),
            },
          });

          const poCat = await getAgentCatalog(
            selectedPoAgent,
            hostDraft.environment,
          );
          const poEntries = mergeModelCatalog({
            liveModels: poCat.models,
            includeFallbacks: poCat.models.length === 0,
            ...(selectedPoAgent === execDraft.poAgent && execDraft.poModel
              ? { currentModel: execDraft.poModel }
              : {}),
          });
          const poOptions = formatModelSelectOptions(poEntries);
          const defaultPoValid =
            selectedPoAgent === execDraft.poAgent && execDraft.poModel
              ? poOptions.find(
                  (o) => o.value === execDraft.poModel && !o.disabled,
                )
              : undefined;
          const firstPoValid = poOptions.find((o) => !o.disabled);
          const initialPoModel = defaultPoValid?.value ?? firstPoValid?.value;

          const pickedPoModel = await tui.select({
            message: "PO 全局默认模型",
            ...(initialPoModel ? { initialValue: initialPoModel } : {}),
            options: poOptions,
            allowCustom: {
              label: "手动输入 PO 模型 ID",
              ...(execDraft.poModel ? { defaultValue: execDraft.poModel } : {}),
              validate: (v) => (v.trim() ? undefined : "PO 模型不能为空"),
            },
          });

          let pickedPoEffort: string | undefined;
          if (poCat.supportsModelFlag !== false) {
            const chosenPoEntry = poEntries.find((e) => e.id === pickedPoModel);
            const poEfforts = resolveModelEfforts(
              chosenPoEntry,
              execDraft.poEffort,
            );
            const defaultPoEffort =
              pickedPoModel === execDraft.poModel && execDraft.poEffort
                ? execDraft.poEffort
                : (chosenPoEntry?.defaultEffort ?? execDraft.poEffort ?? "high");
            pickedPoEffort = await tui.select({
              message: "PO 推理强度",
              initialValue: defaultPoEffort,
              options: poEfforts.map((ef) => ({
                value: ef.value,
                label: ef.label,
                ...(ef.description ? { hint: ef.description } : {}),
              })),
              allowCustom: {
                label: "输入自定义推理强度",
                defaultValue: defaultPoEffort,
                validate: (v) => (v.trim() ? undefined : "推理强度不能为空"),
              },
            });
          }

          execDraft.poAgent = selectedPoAgent;
          execDraft.poModel = pickedPoModel;
          if (pickedPoEffort) {
            execDraft.poEffort = pickedPoEffort;
          } else {
            delete execDraft.poEffort;
          }
        } else {
          delete execDraft.poAgent;
          delete execDraft.poModel;
          delete execDraft.poEffort;
        }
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
          `宿主投影    : ${config.host.target}@${config.host.version} (env=${config.host.environment})`,
          `Advisor     : ${config.bots.advisor.name} | cli=${config.bots.advisor.agent} | ${config.bots.advisor.model} [${normalizeModelFamily(config.bots.advisor.model)}] (${config.bots.advisor.effort ?? "default"})`,
          `Coordinator : ${
            config.bots.coordinator.enabled
              ? `${config.bots.coordinator.name} | cli=${config.bots.coordinator.agent} | ${config.bots.coordinator.model} [${normalizeModelFamily(config.bots.coordinator.model)}] (${config.bots.coordinator.effort ?? "default"})`
              : "已禁用"
          }`,
          `PMO         : ${config.bots.pmo.name} | cli=${config.bots.pmo.agent} | ${config.bots.pmo.model} [${normalizeModelFamily(config.bots.pmo.model)}] (${config.bots.pmo.effort ?? "default"})`,
          `Lead        : ${
            config.bots.lead.enabled
              ? `${config.bots.lead.name} | cli=${config.bots.lead.agent} | ${config.bots.lead.model} [${normalizeModelFamily(config.bots.lead.model)}] (${config.bots.lead.effort ?? "default"})`
              : "项目 main 主 Agent（不创建全局 Lead Bot；路由指令 urwork route）"
          }`,
          `PO (全局默认): ${
            execDraft.poModel
              ? `cli=${execDraft.poAgent ?? execDraft.builderAgent} | ${execDraft.poModel} [${normalizeModelFamily(execDraft.poModel)}] (${execDraft.poEffort ?? "default"})`
              : "未单独配置（优先由项目 .urwork/team.json 或 Builder 兜底）"
          }`,
          `Builder     : cli=${execDraft.builderAgent} | ${execDraft.builderModel} [${execCheck.authorFamily}] (${execDraft.builderEffort ?? "default"})`,
          `Reviewer    : cli=${execDraft.reviewerAgent} | ${execDraft.reviewerModel} [${execCheck.reviewerFamily}] (${execDraft.reviewerEffort ?? "default"}) · ${execCheck.passed ? s.green("跨家族通过") : s.red(execCheck.reason)}`,
          `Gitea       : ${
            forgeDraft.mode === "local-docker"
              ? `内置自动启动 (${forgeDraft.baseUrl}, 管理员=${forgeDraft.adminUser}, 自动生成 7 角色 API Key)`
              : forgeDraft.mode === "remote"
                ? `外部实例 (${forgeDraft.baseUrl}, owner=${forgeDraft.owner}, token=${forgeDraft.token ? "已填写" : "稍后配置"})`
                : "disabled"
          }`,
          `仓库注册    : ${projectInstallDraft.registerProject ? `${projectInstallDraft.projectId} (${projectInstallDraft.projectName})` : "跳过"}`,
          `Orca 安装   : ${projectInstallDraft.installOrca ? `是 (bindMCP=${projectInstallDraft.bindMcpTools ? "是" : "否"}, applyModels=${projectInstallDraft.applyBotModels ? "是" : "否"})` : "仅保存配置与 dist/ 投影"}`,
        ]);

        const saveDisabled = !execCheck.passed
          ? "Builder 与 Reviewer 存在同家族冲突，请返回修改步骤 3"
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
            {
              value: "bots",
              label:
                "2. 常驻治理 Bot（CEO Advisor / COO Coordinator / PMO + 可选全局 Lead）",
            },
            { value: "execution", label: "3. 后台执行与盲审 Agent / 模型（Builder / Reviewer）" },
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
    coordinator: config.bots.coordinator.name,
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
      includeCoordinatorBot: config.bots.coordinator.enabled,
      includeLeadBot: config.bots.lead.enabled,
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
