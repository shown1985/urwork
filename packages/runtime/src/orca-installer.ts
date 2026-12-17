import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import type {
  GovernanceRoleId,
  ProjectionOutput,
  UrworkGlobalConfig,
} from "@urwork/core";
import {
  agentSupportsOrcaModelFlag,
  defaultOrcaRunner,
  inspectOrcaEnvironment,
  resolveOrcaBinary,
  type OrcaCommandOutput,
  type OrcaCommandRunner,
} from "./orca-driver.ts";

export interface OrcaInstalledBotReport {
  readonly role: GovernanceRoleId;
  readonly botName: string;
  readonly botDir: string;
  readonly filesWritten: readonly string[];
  readonly memoryAction: "written" | "preserved_existing" | "skipped_dry_run";
  readonly registeredInOrca: boolean;
  readonly mcpBound: boolean;
  readonly modelApplied: boolean;
  readonly warnings: readonly string[];
}

export interface OrcaInstallReport {
  readonly dryRun: boolean;
  readonly projectorId: string;
  readonly fallbackUsed: boolean;
  readonly orcaBotsDir: string;
  readonly orcaReachable: boolean;
  readonly bots: readonly OrcaInstalledBotReport[];
  readonly nextCommands: readonly string[];
  readonly projectLeadCharterPath?: string;
}

export function resolveOrcaBotsDir(override?: string): string {
  if (override && override.trim().length > 0) return resolve(override.trim());
  return resolve(homedir(), ".orca/bots");
}

function quoteCommandToken(token: string): string {
  return /\s/.test(token) ? `'${token.replace(/'/g, "'\\''")}'` : token;
}

export function resolveUrworkNodeBinary(override?: string): string {
  const trimmed = override?.trim();
  if (trimmed && trimmed.length > 0) return trimmed;
  return process.execPath || "node";
}

export function buildUrworkMcpCommand(
  repoRoot: string,
  nodeBin?: string,
  role?: GovernanceRoleId,
): string {
  const mcpEntry = resolve(repoRoot, "packages/cli/src/mcp-stdio.ts");
  const base = `${quoteCommandToken(resolveUrworkNodeBinary(nodeBin))} ${quoteCommandToken(mcpEntry)}`;
  return role ? `${base} --role ${role}` : base;
}

/**
 * Resolves the on-disk folder of an Orca bot by scanning `<botsDir>/<slug>/bot.json`
 * (`name` field) first so bots whose folder slug differs from their display name
 * (e.g. `~/.orca/bots/new-bot` with `name: "贾维斯"`) are matched accurately.
 */
export function resolveOrcaBotFolder(
  botsDir: string,
  botName: string,
  liveBotIds?: ReadonlySet<string>,
): string {
  const target = botName.trim().toLowerCase();
  if (target && existsSync(botsDir)) {
    let fallbackMatch: string | undefined;
    try {
      for (const entry of readdirSync(botsDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const candidateDir = resolve(botsDir, entry.name);
        const metaPath = resolve(candidateDir, "bot.json");
        let metaSt: Stats;
        try {
          metaSt = lstatSync(metaPath);
        } catch {
          continue;
        }
        if (metaSt.isSymbolicLink() || !metaSt.isFile()) continue;
        try {
          const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as {
            readonly id?: unknown;
            readonly name?: unknown;
          };
          if (
            typeof parsed.name === "string" &&
            parsed.name.trim().toLowerCase() === target
          ) {
            if (
              liveBotIds &&
              typeof parsed.id === "string" &&
              liveBotIds.has(parsed.id)
            ) {
              return candidateDir;
            }
            fallbackMatch = candidateDir;
          }
        } catch {
          // Ignore malformed bot.json in unrelated folders.
        }
      }
    } catch {
      // Ignore unreadable directory errors and fall back to direct path.
    }
    if (fallbackMatch) return fallbackMatch;
  }
  return resolve(botsDir, botName);
}

const PROJECTION_ONLY_FILENAMES = new Set([
  ".urwork-projection.json",
  "SOUL.md",
  "MEMORY.urwork-projected.md",
]);

function cleanupSupersededPreStagedFolder(
  botsDir: string,
  botName: string,
  resolvedBotDir: string,
): void {
  if (!existsSync(resolve(resolvedBotDir, "bot.json"))) return;
  const preStagedDir = resolve(botsDir, botName);
  if (!existsSync(preStagedDir)) return;
  try {
    if (statSync(preStagedDir).ino === statSync(resolvedBotDir).ino) {
      return;
    }
    if (
      existsSync(resolve(preStagedDir, "bot.json")) ||
      !existsSync(resolve(preStagedDir, ".urwork-projection.json"))
    ) {
      return;
    }
    const entries = readdirSync(preStagedDir);
    if (entries.every((name) => PROJECTION_ONLY_FILENAMES.has(name))) {
      rmSync(preStagedDir, { recursive: true, force: true });
    }
  } catch {
    // Best-effort orphan folder cleanup.
  }
}

function rolePurposeSummary(role: GovernanceRoleId): string {
  if (role === "advisor") {
    return "urwork 跨项目首席参谋与反官僚预审官（生产零写权限）";
  }
  if (role === "coordinator") {
    return "urwork 跨项目任务分派官（COO，负责路由派单、工单跟踪与只读验收核查，生产零写权限）";
  }
  if (role === "lead") {
    return "urwork 业务仓统筹交付面（分诊、契约冻结与受管派单）";
  }
  return "urwork 异步 QA 立法审计官（基于进化账本提交双轨改进 PR）";
}

interface OrcaErrorEnvelope {
  readonly ok?: boolean;
  readonly error?: {
    readonly code?: unknown;
    readonly message?: unknown;
  };
}

function tryParseOrcaEnvelope(raw: string): OrcaErrorEnvelope | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as OrcaErrorEnvelope;
    }
    return null;
  } catch {
    return null;
  }
}

function parseOrcaOutputEnvelope(out: OrcaCommandOutput): OrcaErrorEnvelope | null {
  return tryParseOrcaEnvelope(out.stdout) ?? tryParseOrcaEnvelope(out.stderr);
}

export function isOrcaFailure(out: OrcaCommandOutput): boolean {
  if (out.exitCode !== 0) return true;
  const parsed = parseOrcaOutputEnvelope(out);
  return parsed?.ok === false;
}

export function isOrcaToolNameTaken(out: OrcaCommandOutput): boolean {
  if (!isOrcaFailure(out)) return false;
  const parsed = parseOrcaOutputEnvelope(out);
  const code =
    typeof parsed?.error?.code === "string"
      ? parsed.error.code.trim().toLowerCase()
      : "";
  if (code === "toolnametaken") return true;
  return /toolNameTaken|already has a tool named/i.test(
    `${out.stdout}\n${out.stderr}`,
  );
}

function assertNotSymlink(targetPath: string, label: string): void {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(
        `Refusing to write through symbolic link at '${label}' (${targetPath}); remove the symlink first (fail-closed).`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw err;
  }
}

export async function installProjectionToOrca(opts: {
  readonly repoRoot: string;
  readonly config: UrworkGlobalConfig;
  readonly output: ProjectionOutput;
  readonly orcaBotsDir?: string;
  readonly bindMcpTools?: boolean;
  readonly applyBotModels?: boolean;
  readonly forceMemory?: boolean;
  readonly writeProjectLeadCharter?: boolean;
  readonly dryRun?: boolean;
  readonly orcaBin?: string;
  readonly nodeBin?: string;
  readonly runner?: OrcaCommandRunner;
}): Promise<OrcaInstallReport> {
  const dryRun = opts.dryRun ?? false;
  const bindMcpTools = opts.bindMcpTools ?? true;
  const applyBotModels = opts.applyBotModels ?? false;
  const forceMemory = opts.forceMemory ?? false;
  const runner = opts.runner ?? defaultOrcaRunner;
  const orcaBin = resolveOrcaBinary(opts.orcaBin);
  const botsDir = resolveOrcaBotsDir(
    opts.orcaBotsDir ?? opts.config.host.orcaBotsDir,
  );
  const absRepoRoot = resolve(opts.repoRoot);
  const resolvedNodeBin =
    opts.nodeBin ??
    (opts.config.host.environment === "local"
      ? resolveUrworkNodeBinary()
      : "node");

  const doctor = await inspectOrcaEnvironment({
    orcaBin,
    environment: opts.config.host.environment,
    runner,
  });

  const localLiveBots = doctor.bots.filter((b) => b.isLocalToEnvironment);
  const liveBotNames = new Set(
    localLiveBots.map((b) => b.name.toLowerCase()),
  );
  const liveBotIds = new Set(localLiveBots.map((b) => b.id));

  const roles: readonly GovernanceRoleId[] = [
    "advisor",
    "coordinator",
    "lead",
    "pmo",
  ];
  const botReports: OrcaInstalledBotReport[] = [];
  const nextCommands: string[] = [];

  for (const role of roles) {
    const slot = opts.config.bots[role];
    if (!slot.enabled) continue;

    const botDir = resolveOrcaBotFolder(botsDir, slot.name, liveBotIds);
    const roleMcpCommand = buildUrworkMcpCommand(absRepoRoot, resolvedNodeBin, role);
    const prefix = `bots/${role}/`;
    let roleFiles = opts.output.files.filter((f) =>
      f.relativePath.startsWith(prefix),
    );
    if (role === "lead" && roleFiles.length === 0) {
      const leadCharter = opts.output.files.find(
        (f) => f.relativePath === "project-lead/LEAD.md",
      );
      if (leadCharter) {
        roleFiles = [
          {
            ...leadCharter,
            relativePath: "bots/lead/SOUL.md",
          },
        ];
      }
    }

    const filesWritten: string[] = [];
    const warnings: string[] = [];
    const hasExistingMemory = existsSync(resolve(botDir, "MEMORY.md"));
    let memoryAction: OrcaInstalledBotReport["memoryAction"] = dryRun
      ? "skipped_dry_run"
      : "written";

    let forceMemoryWarningPushed = false;
    for (const file of roleFiles) {
      const relName = file.relativePath.slice(prefix.length);
      if (relName === "AGENTS.md" || relName === "CLAUDE.md" || relName === "bot.json") {
        continue;
      }

      let destRel = relName;
      if (relName === "MEMORY.md" || relName === "MEMORY.urwork-projected.md") {
        destRel = "MEMORY.urwork-projected.md";
        if (forceMemory && !forceMemoryWarningPushed) {
          forceMemoryWarningPushed = true;
          warnings.push(
            "forceMemory=true is ignored for Orca bots to protect Orca's runtime-writable MEMORY.md; wrote projection to MEMORY.urwork-projected.md instead.",
          );
        }
        if (hasExistingMemory) {
          memoryAction = "preserved_existing";
        } else if (!dryRun) {
          memoryAction = "written";
        }
      }

      const destPath = resolve(botDir, destRel);
      filesWritten.push(destRel);
      if (!dryRun) {
        mkdirSync(dirname(destPath), { recursive: true });
        writeFileSync(destPath, file.content, "utf8");
      }
    }

    const metadataRel = ".urwork-projection.json";
    filesWritten.push(metadataRel);
    if (!dryRun) {
      mkdirSync(botDir, { recursive: true });
      writeFileSync(
        resolve(botDir, metadataRel),
        `${JSON.stringify(
          {
            schemaVersion: "0.1",
            role,
            botName: slot.name,
            projectorId: opts.output.manifest.projectorId,
            fallbackUsed: opts.output.manifest.fallbackUsed,
            installedAt: new Date().toISOString(),
            files: filesWritten,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      cleanupSupersededPreStagedFolder(botsDir, slot.name, botDir);
    }

    const registeredInOrca = liveBotNames.has(slot.name.toLowerCase());
    let mcpBound = false;
    let modelApplied = false;

    const supportsModelFlag = agentSupportsOrcaModelFlag(slot.agent);

    if (registeredInOrca) {
      if (bindMcpTools && !dryRun) {
        const addArgs = [
          "bot",
          "tools",
          "add",
          roleMcpCommand,
          "--name",
          "urwork",
          "--bot",
          slot.name,
          "--environment",
          opts.config.host.environment,
          "--json",
        ];
        let addOut = await runner(orcaBin, addArgs);
        let rmFailed = false;
        if (isOrcaToolNameTaken(addOut)) {
          const rmOut = await runner(orcaBin, [
            "bot",
            "tools",
            "rm",
            "urwork",
            "--bot",
            slot.name,
            "--environment",
            opts.config.host.environment,
            "--json",
          ]);
          if (!isOrcaFailure(rmOut)) {
            addOut = await runner(orcaBin, addArgs);
          } else {
            rmFailed = true;
            warnings.push(
              `orca bot tools rm urwork failed for '${slot.name}' before rebind: ${rmOut.stderr || rmOut.stdout}`,
            );
          }
        }
        if (!rmFailed) {
          if (!isOrcaFailure(addOut)) {
            mcpBound = true;
          } else {
            warnings.push(
              `orca bot tools add failed for '${slot.name}': ${addOut.stderr || addOut.stdout}`,
            );
          }
        }
      }

      if (applyBotModels && supportsModelFlag && !dryRun) {
        const buildSetArgs = (includeEffort: boolean): string[] => {
          const args = ["bot", "set", "--bot", slot.name, "--model", slot.model];
          if (includeEffort && slot.effort) {
            args.push("--effort", slot.effort);
          }
          args.push("--environment", opts.config.host.environment, "--json");
          return args;
        };

        let setOut = await runner(orcaBin, buildSetArgs(true));
        if (setOut.exitCode !== 0 && slot.effort) {
          setOut = await runner(orcaBin, buildSetArgs(false));
        }
        if (setOut.exitCode === 0) {
          modelApplied = true;
        } else {
          warnings.push(
            `orca bot set failed for '${slot.name}': ${setOut.stderr || setOut.stdout}`,
          );
        }
      }
    } else {
      const modelAndEffortFlags = supportsModelFlag
        ? ` --model "${slot.model}"${slot.effort ? ` --effort "${slot.effort}"` : ""}`
        : "";
      nextCommands.push(
        [
          `# Bot '${slot.name}' (${role}) 尚未在 Orca 运行时注册（可在 Orca UI 新建，或在任意已有 Bot 聊天中发起提案卡片）：`,
          `${orcaBin} bot create --offer --name "${slot.name}" --agent "${slot.agent}"${modelAndEffortFlags} --purpose "${rolePurposeSummary(role)}" --environment ${opts.config.host.environment}`,
          `${orcaBin} bot tools add "${roleMcpCommand}" --name urwork --bot "${slot.name}" --environment ${opts.config.host.environment}`,
        ].join("\n"),
      );
    }

    botReports.push({
      role,
      botName: slot.name,
      botDir,
      filesWritten,
      memoryAction,
      registeredInOrca,
      mcpBound,
      modelApplied,
      warnings,
    });
  }

  let projectLeadCharterPath: string | undefined;
  if (opts.writeProjectLeadCharter && !dryRun) {
    const leadCharterFile =
      opts.output.files.find((f) => f.relativePath === "project-lead/LEAD.md") ??
      opts.output.files.find((f) => f.relativePath === "bots/lead/SOUL.md");
    if (leadCharterFile) {
      const urworkDir = resolve(absRepoRoot, ".urwork");
      const charterPath = resolve(urworkDir, "lead-charter.md");
      assertNotSymlink(urworkDir, ".urwork");
      assertNotSymlink(charterPath, ".urwork/lead-charter.md");
      mkdirSync(urworkDir, { recursive: true });
      writeFileSync(charterPath, leadCharterFile.content, "utf8");
      projectLeadCharterPath = charterPath;
    }
  }

  return {
    dryRun,
    projectorId: opts.output.manifest.projectorId,
    fallbackUsed: opts.output.manifest.fallbackUsed,
    orcaBotsDir: botsDir,
    orcaReachable: doctor.reachable,
    bots: botReports,
    nextCommands,
    ...(projectLeadCharterPath ? { projectLeadCharterPath } : {}),
  };
}
