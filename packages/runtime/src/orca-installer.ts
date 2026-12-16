import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import type {
  GovernanceRoleId,
  ProjectionOutput,
  UrworkGlobalConfig,
} from "@urwork/core";
import {
  defaultOrcaRunner,
  inspectOrcaEnvironment,
  resolveOrcaBinary,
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
}

export function resolveOrcaBotsDir(override?: string): string {
  if (override && override.trim().length > 0) return resolve(override.trim());
  return resolve(homedir(), ".orca/bots");
}

export async function installProjectionToOrca(opts: {
  readonly repoRoot: string;
  readonly config: UrworkGlobalConfig;
  readonly output: ProjectionOutput;
  readonly orcaBotsDir?: string;
  readonly bindMcpTools?: boolean;
  readonly applyBotModels?: boolean;
  readonly forceMemory?: boolean;
  readonly dryRun?: boolean;
  readonly orcaBin?: string;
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
  const mcpEntry = resolve(absRepoRoot, "packages/cli/src/mcp-stdio.ts");
  const mcpCommand = `node ${mcpEntry}`;

  const doctor = await inspectOrcaEnvironment({
    orcaBin,
    environment: opts.config.host.environment,
    runner,
  });

  const liveBotNames = new Set(
    doctor.bots.map((b) => b.name.toLowerCase()),
  );

  const roles: readonly GovernanceRoleId[] = ["advisor", "lead", "pmo"];
  const botReports: OrcaInstalledBotReport[] = [];
  const nextCommands: string[] = [];

  for (const role of roles) {
    const slot = opts.config.bots[role];
    if (!slot.enabled) continue;

    const botDir = resolve(botsDir, slot.name);
    const prefix = `bots/${role}/`;
    const roleFiles = opts.output.files.filter((f) =>
      f.relativePath.startsWith(prefix),
    );
    const filesWritten: string[] = [];
    const warnings: string[] = [];
    let memoryAction: OrcaInstalledBotReport["memoryAction"] = dryRun
      ? "skipped_dry_run"
      : "written";

    for (const file of roleFiles) {
      const relName = file.relativePath.slice(prefix.length);
      let destRel = relName;
      if (relName === "MEMORY.md") {
        const existingMem = resolve(botDir, "MEMORY.md");
        if (existsSync(existingMem) && !forceMemory) {
          destRel = "MEMORY.urwork-projected.md";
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
    }

    const registeredInOrca = liveBotNames.has(slot.name.toLowerCase());
    let mcpBound = false;
    let modelApplied = false;

    if (registeredInOrca) {
      if (bindMcpTools && !dryRun) {
        const addOut = await runner(orcaBin, [
          "bot",
          "tools",
          "add",
          mcpCommand,
          "--name",
          "urwork",
          "--bot",
          slot.name,
          "--environment",
          opts.config.host.environment,
          "--json",
        ]);
        if (addOut.exitCode === 0) {
          mcpBound = true;
        } else {
          warnings.push(
            `orca bot tools add failed for '${slot.name}': ${addOut.stderr || addOut.stdout}`,
          );
        }
      }

      if (applyBotModels && !dryRun) {
        const setArgs = [
          "bot",
          "set",
          "--bot",
          slot.name,
          "--model",
          slot.model,
        ];
        if (slot.effort) {
          setArgs.push("--effort", slot.effort);
        }
        setArgs.push(
          "--environment",
          opts.config.host.environment,
          "--json",
        );
        const setOut = await runner(orcaBin, setArgs);
        if (setOut.exitCode === 0) {
          modelApplied = true;
        } else {
          warnings.push(
            `orca bot set failed for '${slot.name}': ${setOut.stderr || setOut.stdout}`,
          );
        }
      }
    } else {
      nextCommands.push(
        `# Bot '${slot.name}' (${role}) is not registered in Orca yet. After creating it in Orca (${slot.agent} / ${slot.model}), bind urwork MCP:\n${orcaBin} bot tools add "${mcpCommand}" --name urwork --bot "${slot.name}" --environment ${opts.config.host.environment}`,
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

  return {
    dryRun,
    projectorId: opts.output.manifest.projectorId,
    fallbackUsed: opts.output.manifest.fallbackUsed,
    orcaBotsDir: botsDir,
    orcaReachable: doctor.reachable,
    bots: botReports,
    nextCommands,
  };
}
