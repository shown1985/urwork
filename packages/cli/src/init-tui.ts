import { basename, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  checkCrossFamily,
  createDefaultGlobalConfig,
  validateGlobalConfig,
  type BotSlotConfig,
  type GlobalConfigOverrides,
  type ProjectRegistryEntry,
  type UrworkGlobalConfig,
} from "@urwork/core";
import {
  inspectOrcaEnvironment,
  installProjectionToOrca,
  loadGlobalConfig,
  resolveOrcaBotsDir,
  resolveUrworkHome,
  saveGlobalConfig,
  saveSecretEnvVar,
  scanRepoCharter,
  upsertProjectRegistryEntry,
  type OrcaCommandRunner,
  type OrcaInstallReport,
} from "@urwork/runtime";
import {
  compileHostProjections,
  writeCompiledProjectionDir,
} from "./projection-io.ts";

export interface InitWizardOptions {
  readonly repoRoot: string;
  readonly roleHubDir: string;
  readonly urworkHome?: string;
  readonly orcaBotsDir?: string;
  readonly outDir?: string;
  readonly orcaBin?: string;
  readonly orcaRunner?: OrcaCommandRunner;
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
  readonly installReport?: OrcaInstallReport;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

function makeStyle(stream: NodeJS.WritableStream) {
  const tty = Boolean((stream as { readonly isTTY?: boolean }).isTTY);
  const useColor = tty && !process.env.NO_COLOR;
  const wrap = (code: string, text: string) =>
    useColor ? `\x1b[${code}m${text}\x1b[0m` : text;
  return {
    bold: (t: string) => wrap("1", t),
    cyan: (t: string) => wrap("36", t),
    green: (t: string) => wrap("32", t),
    yellow: (t: string) => wrap("33", t),
    red: (t: string) => wrap("31", t),
    dim: (t: string) => wrap("2", t),
  };
}

interface LinePrompter {
  question(prompt: string): Promise<string>;
  close(): void;
}

function createLinePrompter(
  inStream: NodeJS.ReadableStream,
  outStream: NodeJS.WritableStream,
): LinePrompter {
  const rl = createInterface({
    input: inStream,
    output: outStream,
    terminal: Boolean((inStream as { readonly isTTY?: boolean }).isTTY),
  });
  const lines: string[] = [];
  const waiters: { resolve: (line: string) => void; reject: (err: Error) => void }[] = [];
  let closed = false;

  rl.on("line", (line) => {
    const waiter = waiters.shift();
    if (waiter) {
      waiter.resolve(line);
    } else {
      lines.push(line);
    }
  });

  rl.on("close", () => {
    closed = true;
    while (waiters.length > 0) {
      waiters.shift()!.reject(new Error("Input stream closed before completing wizard"));
    }
  });

  return {
    question(prompt: string): Promise<string> {
      outStream.write(prompt);
      if (lines.length > 0) {
        return Promise.resolve(lines.shift()!);
      }
      if (closed) {
        return Promise.reject(new Error("Input stream closed before completing wizard"));
      }
      return new Promise<string>((resolveWait, rejectWait) => {
        waiters.push({ resolve: resolveWait, reject: rejectWait });
      });
    },
    close() {
      rl.close();
    },
  };
}

async function askDefault(
  rl: LinePrompter,
  label: string,
  defaultValue: string,
): Promise<string> {
  const suffix = defaultValue ? ` [${defaultValue}]` : "";
  const answer = (await rl.question(`${label}${suffix}: `)).trim();
  return answer.length > 0 ? answer : defaultValue;
}

async function askYesNo(
  rl: LinePrompter,
  label: string,
  defaultYes: boolean,
): Promise<boolean> {
  const hint = defaultYes ? "Y/n" : "y/N";
  while (true) {
    const raw = (await rl.question(`${label} [${hint}]: `)).trim().toLowerCase();
    if (!raw) return defaultYes;
    if (raw === "y" || raw === "yes") return true;
    if (raw === "n" || raw === "no") return false;
  }
}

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
    },
  };
  return createDefaultGlobalConfig(mergedOverrides);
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
  const s = makeStyle(outStream);
  const writeLine = (line = "") => {
    outStream.write(`${line}\n`);
  };

  let config = initialConfig;
  let giteaToken = opts.overrides?.giteaToken;
  let registerProject = opts.overrides?.registerProject ?? true;
  const scan = scanRepoCharter(absRepoRoot);
  let projectId = opts.overrides?.projectId ?? basename(absRepoRoot);
  let projectName = opts.overrides?.projectName ?? basename(absRepoRoot);
  let projectAliases = opts.overrides?.projectAliases ?? [basename(absRepoRoot)];
  let installOrca = opts.overrides?.installOrca ?? false;
  let bindMcpTools = opts.overrides?.bindMcpTools ?? true;
  let applyBotModels = opts.overrides?.applyBotModels ?? false;

  if (interactive) {
    const rl = createLinePrompter(inStream, outStream);
    try {
      const doctor = await inspectOrcaEnvironment({
        ...(opts.orcaBin ? { orcaBin: opts.orcaBin } : {}),
        environment: initialConfig.host.environment,
        ...(opts.orcaRunner ? { runner: opts.orcaRunner } : {}),
      });
      writeLine();
      writeLine(s.bold(s.cyan("=== urwork 初始化向导 (PMO-as-Code / Option C) ===")));
      writeLine(s.dim(`全局配置目录 : ${urworkHome}`));
      writeLine(
        s.dim(
          `当前仓库扫描 : ${absRepoRoot} (domain=${scan.detectedDomain}, branch=${scan.gitBranch ?? "unknown"}, AGENTS.md=${scan.hasAgentsMd ? "yes" : "no"})`,
        ),
      );
      writeLine(
        doctor.reachable
          ? s.green(
              `Orca 就绪状态: 已连接 v${doctor.appVersion ?? "unknown"} · Agents=[${doctor.installedAgents.map((a) => a.id).join(", ")}] · 已有Bots=[${doctor.bots.map((b) => b.name).join(", ") || "无"}]`,
            )
          : s.yellow("Orca 就绪状态: 未连接本机守护进程（将保留默认/通用投影配置）"),
      );
      writeLine();

      writeLine(s.bold("1. 执行宿主与环境"));
      const target = await askDefault(rl, "  目标执行宿主 (orca / generic)", config.host.target);
      const version = await askDefault(rl, "  宿主版本 ('auto' 自动探测或指定版本号)", config.host.version);
      const environment = await askDefault(rl, "  Orca 环境选择器", config.host.environment);

      writeLine();
      writeLine(s.bold("2. 常驻治理 Bot 配置（Advisor 与 PMO 强制跨模型家族）"));
      const advisorSlot: BotSlotConfig = {
        name: await askDefault(rl, "  Advisor Bot 名称", config.bots.advisor.name),
        agent: await askDefault(rl, "  Advisor Agent CLI", config.bots.advisor.agent),
        model: await askDefault(rl, "  Advisor 模型 ID", config.bots.advisor.model),
        effort: await askDefault(rl, "  Advisor 推理强度", config.bots.advisor.effort ?? "high"),
        enabled: true,
      };
      const leadSlot: BotSlotConfig = {
        name: await askDefault(rl, "  Lead Bot 名称", config.bots.lead.name),
        agent: await askDefault(rl, "  Lead Agent CLI", config.bots.lead.agent),
        model: await askDefault(rl, "  Lead 模型 ID", config.bots.lead.model),
        effort: await askDefault(rl, "  Lead 推理强度", config.bots.lead.effort ?? "high"),
        enabled: true,
      };

      const pmoName = await askDefault(rl, "  PMO Bot 名称", config.bots.pmo.name);
      const pmoAgent = await askDefault(rl, "  PMO Agent CLI", config.bots.pmo.agent);
      let pmoModel = config.bots.pmo.model;
      while (true) {
        pmoModel = await askDefault(rl, "  PMO 模型 ID (须与 Advisor 不同家族)", pmoModel);
        const famCheck = checkCrossFamily({
          authorRole: "pmo",
          authorModel: pmoModel,
          reviewerRole: "advisor",
          reviewerModel: advisorSlot.model,
        });
        if (famCheck.passed) break;
        writeLine(s.red(`  [跨家族校验未通过] ${famCheck.reason}，请更换 PMO 模型！`));
      }
      const pmoEffort = await askDefault(rl, "  PMO 推理强度", config.bots.pmo.effort ?? "medium");

      writeLine();
      writeLine(s.bold("3. 后台执行模型（Builder 与盲审 Reviewer 强制跨家族）"));
      const builderModel = await askDefault(rl, "  Builder 主力编码模型", config.execution.builderModel);
      let reviewerModel = config.execution.reviewerModel;
      while (true) {
        reviewerModel = await askDefault(rl, "  Adversarial Reviewer 盲审模型", reviewerModel);
        const execCheck = checkCrossFamily({
          authorRole: "builder",
          authorModel: builderModel,
          reviewerRole: "reviewer",
          reviewerModel,
        });
        if (execCheck.passed) break;
        writeLine(s.red(`  [跨家族校验未通过] ${execCheck.reason}，请更换 Reviewer 模型！`));
      }

      writeLine();
      writeLine(s.bold("4. Gitea Forge 结果账本配置"));
      let giteaModeRaw = await askDefault(
        rl,
        "  Gitea 模式 (local-docker / remote / disabled)",
        config.forge.mode,
      );
      while (
        giteaModeRaw !== "local-docker" &&
        giteaModeRaw !== "remote" &&
        giteaModeRaw !== "disabled"
      ) {
        writeLine(s.red("  请输入 local-docker、remote 或 disabled"));
        giteaModeRaw = await askDefault(
          rl,
          "  Gitea 模式 (local-docker / remote / disabled)",
          config.forge.mode,
        );
      }

      let giteaUrl = config.forge.baseUrl ?? "http://127.0.0.1:13000";
      let giteaOwner = config.forge.owner ?? "shown1985";
      if (giteaModeRaw !== "disabled") {
        while (true) {
          giteaUrl = await askDefault(rl, "  Gitea URL", giteaUrl);
          if (/^https?:\/\//i.test(giteaUrl)) break;
          writeLine(s.red("  Gitea URL 必须以 http:// 或 https:// 开头"));
        }
        giteaOwner = await askDefault(rl, "  Gitea Owner / 组织名", giteaOwner);
        const tokenInput = await askDefault(
          rl,
          "  Gitea API Token (可选，留空稍后写入 secrets.env)",
          giteaToken ?? "",
        );
        if (tokenInput) giteaToken = tokenInput;
      }

      writeLine();
      writeLine(s.bold("5. 当前仓库注册与本机 Orca 安装"));
      registerProject = await askYesNo(rl, "  将当前仓库登记到全局 projects.json?", registerProject);
      if (registerProject) {
        projectId = await askDefault(rl, "  项目 ID", projectId);
        projectName = await askDefault(rl, "  项目名称", projectName);
        const aliasRaw = await askDefault(
          rl,
          "  口语别名（逗号分隔，供全局定位）",
          projectAliases.join(","),
        );
        projectAliases = aliasRaw
          .split(",")
          .map((a) => a.trim())
          .filter(Boolean);
      }

      installOrca = await askYesNo(
        rl,
        "  立即编译版本化投影并安装到本机 Orca (~/.orca/bots)?",
        true,
      );
      if (installOrca) {
        bindMcpTools = await askYesNo(
          rl,
          "  若本机 Orca 存在同名 Bot，自动绑定 urwork MCP 工具?",
          true,
        );
        applyBotModels = await askYesNo(
          rl,
          "  若本机 Orca 存在同名 Bot，同步更新其模型与推理强度?",
          false,
        );
      }

      config = createDefaultGlobalConfig({
        host: {
          target,
          version,
          environment,
          ...(opts.orcaBotsDir ? { orcaBotsDir: opts.orcaBotsDir } : {}),
        },
        bots: {
          advisor: advisorSlot,
          lead: leadSlot,
          pmo: {
            name: pmoName,
            agent: pmoAgent,
            model: pmoModel,
            effort: pmoEffort,
            enabled: true,
          },
        },
        execution: { builderModel, reviewerModel },
        forge: {
          provider: giteaModeRaw === "disabled" ? "none" : "gitea",
          mode: giteaModeRaw,
          ...(giteaModeRaw !== "disabled"
            ? { baseUrl: giteaUrl, owner: giteaOwner }
            : {}),
          tokenEnvVar: config.forge.tokenEnvVar,
        },
      });

      writeLine();
      writeLine(s.bold("配置摘要："));
      writeLine(
        `  Host=${config.host.target}@${config.host.version} (${config.host.environment}) | Bots=[${config.bots.advisor.name}, ${config.bots.lead.name}, ${config.bots.pmo.name}]`,
      );
      writeLine(
        `  Execution=[builder:${config.execution.builderModel}, reviewer:${config.execution.reviewerModel}] | Forge=${config.forge.mode}${config.forge.baseUrl ? ` (${config.forge.baseUrl})` : ""}`,
      );
      const confirmed = await askYesNo(rl, "确认写入配置并执行?", true);
      if (!confirmed) {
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
    } finally {
      rl.close();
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

  if (!dryRun) {
    configPath = saveGlobalConfig(config, urworkHome);
    if (registeredProject) {
      upsertProjectRegistryEntry(registeredProject, urworkHome);
    }
    if (giteaToken && giteaToken.trim().length > 0) {
      secretsPath = saveSecretEnvVar(
        config.forge.tokenEnvVar,
        giteaToken.trim(),
        urworkHome,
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
    ...(installReport ? { installReport } : {}),
    errors: [],
    warnings: validation.warnings,
  };
}
