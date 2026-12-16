import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_PROTECTED_READONLY_PATHS,
  checkCrossFamily,
  compileTaskBundle,
  createDefaultGlobalConfig,
  evaluateIntake,
  evaluateUpgradeFuse,
  findSkillEntry,
  validateWriteScope,
  verifyProjectionManifest,
  type DomainId,
  type EvolutionLedgerEntry,
  type ExecutionTrack,
  type IntakeQuadrant,
  type ProjectionManifest,
  type TriageLevel,
  type WorkspaceHandle,
} from "@urwork/core";
import {
  DirectCliDriver,
  GiteaForgeAdapter,
  OrcaDriver,
  STANDARD_URWORK_LABELS,
  appendEvolutionLedger,
  defaultUrworkMilestones,
  getChangedFiles,
  inspectOrcaEnvironment,
  installProjectionToOrca,
  loadGlobalConfig,
  loadIntakeConfig,
  loadRoleHubManifest,
  readSafeRelativeFile,
  resolveOrcaBotsDir,
  scanRepoCharter,
  type CliProviderName,
} from "@urwork/runtime";
import { runInitWizard } from "./init-tui.ts";
import { URWORK_MCP_TOOLS } from "./mcp-catalog.ts";
import {
  compileHostProjections,
  writeCompiledProjectionDir,
} from "./projection-io.ts";
import { TuiCancelledError, TuiSession } from "./tui-widgets.ts";

export interface CliContext {
  readonly repoRoot?: string;
  readonly roleHubDir?: string;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
}

function getStringFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function getAllStringFlags(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) {
      const next = args[i + 1];
      if (next !== undefined) {
        values.push(
          ...next
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean),
        );
      }
      i += 1;
    }
  }
  return values;
}

function getNumberFlag(args: readonly string[], flag: string): number | undefined {
  const raw = getStringFlag(args, flag);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function resolveGiteaContext(subArgs: readonly string[]) {
  const urworkHome = getStringFlag(subArgs, "--home");
  const savedCfg = loadGlobalConfig(urworkHome);
  const baseUrl =
    getStringFlag(subArgs, "--url") ??
    process.env.URWORK_GITEA_URL ??
    savedCfg?.forge.baseUrl;
  const owner =
    getStringFlag(subArgs, "--owner") ??
    process.env.URWORK_GITEA_OWNER ??
    savedCfg?.forge.owner;
  const repo =
    getStringFlag(subArgs, "--repo") ??
    process.env.URWORK_GITEA_REPO ??
    savedCfg?.forge.defaultRepo;
  const tokenEnvName = savedCfg?.forge.tokenEnvVar ?? "URWORK_GITEA_TOKEN";
  const token =
    getStringFlag(subArgs, "--token") ??
    process.env[tokenEnvName] ??
    process.env.URWORK_GITEA_TOKEN;

  if (!baseUrl || !owner || !repo || !token) {
    return {
      ok: false as const,
      error:
        "Missing required forge parameters (--url / URWORK_GITEA_URL, --owner, --repo, and --token / URWORK_GITEA_TOKEN)",
    };
  }

  return {
    ok: true as const,
    baseUrl,
    owner,
    repo,
    adapter: new GiteaForgeAdapter({ baseUrl, owner, repo, token }),
  };
}

export async function runCliCommand(
  argv: readonly string[],
  ctx: CliContext = {},
): Promise<number> {
  const defaultRepoRoot = resolve(import.meta.dirname, "../../..");
  const repoRoot = resolve(ctx.repoRoot ?? defaultRepoRoot);
  const roleHubDir = resolve(ctx.roleHubDir ?? resolve(repoRoot, "role-hub"));
  const out = ctx.stdout ?? ((line: string) => console.log(line));
  const err = ctx.stderr ?? ((line: string) => console.error(line));

  let effectiveArgs = argv;
  if (
    effectiveArgs.length === 0 &&
    !ctx.stdout &&
    Boolean(process.stdin.isTTY) &&
    Boolean(process.stdout.isTTY)
  ) {
    const hasConfig = Boolean(loadGlobalConfig());
    if (!hasConfig) {
      effectiveArgs = ["init"];
    } else {
      const launcher = new TuiSession({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        launcher.box("urwork 控制台 (PMO-as-Code)", [
          `当前工作区: ${repoRoot}`,
          "提示: 支持 ↑/↓ 方向键选择向导或操作，按 Esc / Ctrl+C 退出",
        ]);
        const picked = await launcher.select({
          message: "请选择要执行的操作",
          options: [
            {
              value: "init",
              label: "配置 / 修改模型、Bot 与 Gitea（TUI 向导 · 推荐）",
            },
            {
              value: "install",
              label: "重新编译投影并安装到本机 Orca",
            },
            {
              value: "status",
              label: "查看内核状态与本机 Orca 环境诊断",
            },
            {
              value: "exit",
              label: "退出",
            },
          ],
        });
        if (picked === "exit") {
          return 0;
        }
        if (picked === "status") {
          const stExit = await runCliCommand(["status"], ctx);
          out("");
          await runCliCommand(["orca", "doctor"], ctx);
          return stExit;
        }
        effectiveArgs = [picked];
      } catch (launcherErr) {
        if (launcherErr instanceof TuiCancelledError) {
          return 0;
        }
        throw launcherErr;
      } finally {
        launcher.close();
      }
    }
  }

  const cmd = effectiveArgs[0] ?? "status";
  const rest = effectiveArgs.slice(1);

  if (cmd === "status") {
    const manifest = loadRoleHubManifest(roleHubDir);
    const govRoles =
      manifest.governance?.roles.map((r) => r.id).join(", ") ?? "none";
    out("urwork v0.1.0 — PMO-as-Code (Option C microkernel + Gitea + Orca)");
    out(`Repo Root  : ${repoRoot}`);
    out(
      `Role Hub   : v${manifest.hubVersion} (governance: [${govRoles}]; domains: ${manifest.domains.map((d) => d.id).join(", ")})`,
    );
    out(`Commands   : ${URWORK_MCP_TOOLS.map((t) => t.command).join(", ")}`);
    out(
      "Runtime    : git-worktree (ready), direct-cli (ready), forge:gitea (ready), orca (ready), mcp:stdio (ready)",
    );
    out("TUI Wizard : npm run tui (或 npm run init) — 首选交互式向导配置模型与环境");
    return 0;
  }

  if (cmd === "roles") {
    const manifest = loadRoleHubManifest(roleHubDir);
    if (manifest.governance) {
      out(`[governance] 跨领域常驻治理面 (${manifest.governance.configFile})`);
      for (const role of manifest.governance.roles) {
        out(`  - ${role.id}: ${role.name} (${role.soulFile})`);
      }
    }
    for (const domain of manifest.domains) {
      out(`\n[${domain.id}] ${domain.name} (${domain.groupFile})`);
      for (const skill of domain.skills) {
        out(`  - ${skill.id} (${skill.tier}): ${skill.summary}`);
      }
    }
    return 0;
  }

  if (cmd === "scan") {
    const targetRepo = resolve(getStringFlag(rest, "--repo") ?? repoRoot);
    const result = scanRepoCharter(targetRepo);
    out(JSON.stringify(result, null, 2));
    return 0;
  }

  if (cmd === "intake" || cmd === "triage") {
    const config = loadIntakeConfig(roleHubDir);
    const quadrant = getStringFlag(rest, "--quadrant") as
      | IntakeQuadrant
      | undefined;
    const overrideTrack = getStringFlag(rest, "--track") as
      | ExecutionTrack
      | undefined;
    const overrideLevel = getStringFlag(rest, "--level") as
      | TriageLevel
      | undefined;

    const decision = evaluateIntake(
      {
        ...(quadrant ? { quadrant } : {}),
        estimatedFiles: getNumberFlag(rest, "--files") ?? 1,
        recordCount: getNumberFlag(rest, "--records") ?? 0,
        repeatedItems: getNumberFlag(rest, "--repeated") ?? 0,
        hasContractChange: rest.includes("--contract"),
        sharedSchemaChange: rest.includes("--shared-schema"),
        crossModule: rest.includes("--cross-module"),
        crossDomain: rest.includes("--cross-domain"),
        majorArchitectureChange: rest.includes("--major-arch"),
        isBugfix: rest.includes("--bugfix"),
        requiresDiffReview: rest.includes("--diff-review"),
        breaksFrozenContract: rest.includes("--breaks-contract"),
        ...(overrideTrack ? { overrideTrack } : {}),
        ...(overrideLevel ? { overrideLevel } : {}),
      },
      config,
    );
    out(JSON.stringify(decision, null, 2));
    return 0;
  }

  if (cmd === "gate") {
    const targetRepo = resolve(getStringFlag(rest, "--repo") ?? repoRoot);
    const baseRef = getStringFlag(rest, "--base");
    const track =
      (getStringFlag(rest, "--track") as ExecutionTrack | undefined) ??
      "track-1";
    const allowlist = getAllStringFlags(rest, "--allow");
    const readonlyPaths = getAllStringFlags(rest, "--readonly");
    const modulesCount = getNumberFlag(rest, "--modules") ?? 1;

    const changedFiles = getChangedFiles(targetRepo, baseRef);
    const scopeGuard = validateWriteScope({
      changedFiles,
      writeAllowlist: allowlist.length > 0 ? allowlist : ["**"],
      ...(readonlyPaths.length > 0 ? { readonlyPaths } : {}),
    });
    const upgradeFuse = evaluateUpgradeFuse({
      track,
      changedFiles,
      touchedModulesCount: modulesCount,
    });

    const passed = scopeGuard.passed && !upgradeFuse.triggered;
    out(
      JSON.stringify(
        {
          passed,
          track,
          changedFiles,
          scopeGuard,
          upgradeFuse,
        },
        null,
        2,
      ),
    );
    return passed ? 0 : 1;
  }

  if (cmd === "check-family") {
    const authorModel = getStringFlag(rest, "--author-model");
    const reviewerModel = getStringFlag(rest, "--reviewer-model");
    if (!authorModel || !reviewerModel) {
      err(
        "Usage: urwork check-family --author-model <model> --reviewer-model <model> [--author-role <role>] [--reviewer-role <role>]",
      );
      return 1;
    }
    const result = checkCrossFamily({
      authorRole: getStringFlag(rest, "--author-role") ?? "author",
      authorModel,
      reviewerRole: getStringFlag(rest, "--reviewer-role") ?? "reviewer",
      reviewerModel,
    });
    out(JSON.stringify(result, null, 2));
    return result.passed ? 0 : 1;
  }

  if (cmd === "ledger") {
    const sub = rest[0];
    const subArgs = rest.slice(1);
    if (sub !== "append") {
      err("Usage: urwork ledger append --project <id> --issue <id> --type <event> --domain <domain> --track <project_agents|global_role_hub> --summary <text>");
      return 1;
    }

    const projectId = getStringFlag(subArgs, "--project");
    const issueId = getStringFlag(subArgs, "--issue");
    const eventType = getStringFlag(subArgs, "--type");
    const domain = getStringFlag(subArgs, "--domain") as DomainId | undefined;
    const proposedTrack = getStringFlag(subArgs, "--track") as
      | "project_agents"
      | "global_role_hub"
      | undefined;
    const summary = getStringFlag(subArgs, "--summary");

    if (
      !projectId ||
      !issueId ||
      !eventType ||
      !domain ||
      !proposedTrack ||
      !summary
    ) {
      err(
        "Missing required flags: --project, --issue, --type, --domain, --track, --summary",
      );
      return 1;
    }

    const skillId = getStringFlag(subArgs, "--skill");
    const rootCause = getStringFlag(subArgs, "--root-cause");
    const ledgerFile = resolve(
      getStringFlag(subArgs, "--file") ??
        resolve(repoRoot, "ledger/evolution.jsonl"),
    );

    const entry: EvolutionLedgerEntry = {
      schemaVersion: "0.1",
      timestamp: new Date().toISOString(),
      projectId,
      issueId,
      eventType,
      domain,
      ...(skillId ? { skillId } : {}),
      summary,
      ...(rootCause ? { rootCause } : {}),
      proposedTrack,
    };

    appendEvolutionLedger(ledgerFile, entry);
    out(JSON.stringify({ ok: true, ledgerFile, entry }, null, 2));
    return 0;
  }

  if (cmd === "forge") {
    const sub = rest[0];
    const subArgs = rest.slice(1);
    if (sub !== "init" && sub !== "issue" && sub !== "pr" && sub !== "review") {
      err(
        "Usage: urwork forge <init|issue|pr|review> [options]",
      );
      return 1;
    }

    const gitea = resolveGiteaContext(subArgs);
    if (!gitea.ok) {
      err(gitea.error);
      return 1;
    }

    if (sub === "init") {
      const activeRelease =
        getStringFlag(subArgs, "--release") ?? "Release v0.1 (Active)";
      await gitea.adapter.ensureLabels(STANDARD_URWORK_LABELS);
      const milestones = await gitea.adapter.ensureMilestones(
        defaultUrworkMilestones(activeRelease),
      );
      out(
        JSON.stringify(
          {
            ok: true,
            provider: "gitea",
            baseUrl: gitea.baseUrl,
            owner: gitea.owner,
            repo: gitea.repo,
            labelsEnsured: STANDARD_URWORK_LABELS.length,
            milestones,
          },
          null,
          2,
        ),
      );
      return 0;
    }

    if (sub === "issue") {
      const title = getStringFlag(subArgs, "--title");
      if (!title) {
        err("Usage: urwork forge issue --repo <repo> --title <title> [--body <text>]");
        return 1;
      }
      const body = getStringFlag(subArgs, "--body") ?? "";
      const labels = getAllStringFlags(subArgs, "--label");
      const milestoneTitle = getStringFlag(subArgs, "--milestone");
      const created = await gitea.adapter.createIssue({
        title,
        body,
        ...(labels.length > 0 ? { labels } : {}),
        ...(milestoneTitle ? { milestoneTitle } : {}),
      });
      out(JSON.stringify({ ok: true, issue: created }, null, 2));
      return 0;
    }

    if (sub === "pr") {
      const sourceBranch = getStringFlag(subArgs, "--source");
      const targetBranch = getStringFlag(subArgs, "--target");
      const title = getStringFlag(subArgs, "--title");
      if (!sourceBranch || !targetBranch || !title) {
        err(
          "Usage: urwork forge pr --repo <repo> --source <branch> --target <branch> --title <title> [--body <text>]",
        );
        return 1;
      }
      const body = getStringFlag(subArgs, "--body") ?? "";
      const labels = getAllStringFlags(subArgs, "--label");
      const milestoneTitle = getStringFlag(subArgs, "--milestone");
      const created = await gitea.adapter.createPullRequest({
        sourceBranch,
        targetBranch,
        title,
        body,
        ...(labels.length > 0 ? { labels } : {}),
        ...(milestoneTitle ? { milestoneTitle } : {}),
      });
      out(JSON.stringify({ ok: true, pr: created }, null, 2));
      return 0;
    }

    // sub === "review"
    const prNumber = getNumberFlag(subArgs, "--pr");
    const verdict = getStringFlag(subArgs, "--verdict");
    const body = getStringFlag(subArgs, "--body");
    if (
      prNumber === undefined ||
      (verdict !== "PASS" && verdict !== "REJECT") ||
      body === undefined
    ) {
      err(
        "Usage: urwork forge review --repo <repo> --pr <number> --verdict <PASS|REJECT> --body <text> [--author-model <m> --reviewer-model <m>]",
      );
      return 1;
    }

    const authorModel = getStringFlag(subArgs, "--author-model");
    const reviewerModel = getStringFlag(subArgs, "--reviewer-model");
    const crossFamily =
      authorModel && reviewerModel
        ? checkCrossFamily({
            authorRole: "author",
            authorModel,
            reviewerRole: "reviewer",
            reviewerModel,
          })
        : undefined;

    if (crossFamily && !crossFamily.passed) {
      out(
        JSON.stringify(
          { ok: false, error: crossFamily.reason, crossFamily },
          null,
          2,
        ),
      );
      return 1;
    }

    const principalId = getStringFlag(subArgs, "--principal-id");
    const principalUser = getStringFlag(subArgs, "--principal-user");
    const principal =
      principalId || principalUser
        ? {
            id: principalId ?? principalUser ?? "reviewer",
            gitName: principalUser ?? principalId ?? "urwork-reviewer",
            gitEmail: "reviewer@urwork.local",
            ...(principalUser ? { forgeUsername: principalUser } : {}),
          }
        : undefined;

    const review = await gitea.adapter.submitReview({
      prNumber,
      verdict,
      body,
      ...(principal ? { principal } : {}),
    });
    out(
      JSON.stringify(
        {
          ok: true,
          prNumber,
          verdict,
          reviewId: review.id,
          ...(crossFamily ? { crossFamily } : {}),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (cmd === "orca") {
    const sub = rest[0];
    const subArgs = rest.slice(1);
    if (sub !== "doctor") {
      err("Usage: urwork orca doctor [--bin <path>] [--env <selector>]");
      return 1;
    }

    const orcaBin = getStringFlag(subArgs, "--bin");
    const environment = getStringFlag(subArgs, "--env");
    const report = await inspectOrcaEnvironment({
      ...(orcaBin ? { orcaBin } : {}),
      ...(environment ? { environment } : {}),
    });
    out(JSON.stringify(report, null, 2));
    return report.reachable ? 0 : 1;
  }

  if (cmd === "compile") {
    const target = getStringFlag(rest, "--target") ?? "orca";
    const versionArg = getStringFlag(rest, "--version");
    const outDir = resolve(
      getStringFlag(rest, "--out") ?? resolve(repoRoot, "dist", target),
    );
    const checkOnly = rest.includes("--check");

    if (checkOnly) {
      const manifestPath = resolve(outDir, "projection.manifest.json");
      if (!existsSync(manifestPath)) {
        out(
          JSON.stringify(
            {
              ok: false,
              outDir,
              reason: `Missing projection.manifest.json at ${manifestPath}`,
            },
            null,
            2,
          ),
        );
        return 1;
      }

      const projManifest = JSON.parse(
        readFileSync(manifestPath, "utf8"),
      ) as ProjectionManifest;
      const check = verifyProjectionManifest(projManifest, (relPath) => {
        const filePath = resolve(outDir, relPath);
        return existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
      });
      out(
        JSON.stringify(
          {
            ok: check.valid,
            outDir,
            projectorId: projManifest.projectorId,
            fallbackUsed: projManifest.fallbackUsed,
            results: check.results,
          },
          null,
          2,
        ),
      );
      return check.valid ? 0 : 1;
    }

    const urworkHome = getStringFlag(rest, "--home");
    const output = await compileHostProjections({
      repoRoot,
      roleHubDir,
      target,
      ...(versionArg ? { versionArg } : {}),
      ...(urworkHome ? { urworkHome } : {}),
    });

    const saved = loadGlobalConfig(urworkHome);
    const botNames = saved
      ? {
          advisor: saved.bots.advisor.name,
          lead: saved.bots.lead.name,
          pmo: saved.bots.pmo.name,
        }
      : undefined;

    const { manifestFile, setupCommandsFile } = writeCompiledProjectionDir({
      repoRoot,
      outDir,
      output,
      ...(botNames ? { botNames } : {}),
    });

    out(
      JSON.stringify(
        {
          ok: true,
          target,
          projectorId: output.manifest.projectorId,
          fallbackUsed: output.manifest.fallbackUsed,
          detectedVersion: output.manifest.detectedVersion ?? null,
          outDir,
          manifestFile,
          ...(setupCommandsFile ? { setupCommandsFile } : {}),
          fileCount: output.files.length,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (cmd === "init" || cmd === "tui" || cmd === "config" || cmd === "setup") {
    const yes = rest.includes("--yes") || rest.includes("-y");
    const dryRun = rest.includes("--dry-run");
    const urworkHome = getStringFlag(rest, "--home");
    const orcaBotsDir = getStringFlag(rest, "--bots-dir");
    const outDir = getStringFlag(rest, "--out");
    const target = getStringFlag(rest, "--target");
    const version = getStringFlag(rest, "--version");
    const environment = getStringFlag(rest, "--env");
    const advisorName = getStringFlag(rest, "--advisor-name");
    const advisorAgent = getStringFlag(rest, "--advisor-agent");
    const advisorModel = getStringFlag(rest, "--advisor-model");
    const advisorEffort = getStringFlag(rest, "--advisor-effort");
    const leadName = getStringFlag(rest, "--lead-name");
    const leadAgent = getStringFlag(rest, "--lead-agent");
    const leadModel = getStringFlag(rest, "--lead-model");
    const leadEffort = getStringFlag(rest, "--lead-effort");
    const pmoName = getStringFlag(rest, "--pmo-name");
    const pmoAgent = getStringFlag(rest, "--pmo-agent");
    const pmoModel = getStringFlag(rest, "--pmo-model");
    const pmoEffort = getStringFlag(rest, "--pmo-effort");
    const builderModel = getStringFlag(rest, "--builder-model");
    const reviewerModel = getStringFlag(rest, "--reviewer-model");
    const giteaMode = getStringFlag(rest, "--gitea-mode") as
      | "local-docker"
      | "remote"
      | "disabled"
      | undefined;
    const giteaUrl = getStringFlag(rest, "--gitea-url");
    const giteaOwner = getStringFlag(rest, "--gitea-owner");
    const giteaToken = getStringFlag(rest, "--gitea-token");
    const projectId = getStringFlag(rest, "--project-id");
    const projectName = getStringFlag(rest, "--project-name");
    const projectAliasesRaw = getAllStringFlags(rest, "--project-alias");
    const registerProject = !rest.includes("--no-register-project");
    const installOrca = rest.includes("--no-install-orca")
      ? false
      : rest.includes("--install-orca")
        ? true
        : undefined;
    const bindMcpTools = rest.includes("--no-bind-mcp")
      ? false
      : rest.includes("--bind-mcp")
        ? true
        : undefined;
    const applyBotModels = rest.includes("--apply-models");
    const forceMemory = rest.includes("--force-memory");

    const result = await runInitWizard({
      repoRoot,
      roleHubDir,
      ...(urworkHome ? { urworkHome } : {}),
      ...(orcaBotsDir ? { orcaBotsDir } : {}),
      ...(outDir ? { outDir } : {}),
      yes,
      dryRun,
      overrides: {
        ...(target ? { target } : {}),
        ...(version ? { version } : {}),
        ...(environment ? { environment } : {}),
        ...(advisorName ? { advisorName } : {}),
        ...(advisorAgent ? { advisorAgent } : {}),
        ...(advisorModel ? { advisorModel } : {}),
        ...(advisorEffort ? { advisorEffort } : {}),
        ...(leadName ? { leadName } : {}),
        ...(leadAgent ? { leadAgent } : {}),
        ...(leadModel ? { leadModel } : {}),
        ...(leadEffort ? { leadEffort } : {}),
        ...(pmoName ? { pmoName } : {}),
        ...(pmoAgent ? { pmoAgent } : {}),
        ...(pmoModel ? { pmoModel } : {}),
        ...(pmoEffort ? { pmoEffort } : {}),
        ...(builderModel ? { builderModel } : {}),
        ...(reviewerModel ? { reviewerModel } : {}),
        ...(giteaMode ? { giteaMode } : {}),
        ...(giteaUrl ? { giteaUrl } : {}),
        ...(giteaOwner ? { giteaOwner } : {}),
        ...(giteaToken ? { giteaToken } : {}),
        registerProject,
        ...(projectId ? { projectId } : {}),
        ...(projectName ? { projectName } : {}),
        ...(projectAliasesRaw.length > 0
          ? { projectAliases: projectAliasesRaw }
          : {}),
        ...(installOrca !== undefined ? { installOrca } : {}),
        ...(bindMcpTools !== undefined ? { bindMcpTools } : {}),
        applyBotModels,
        forceMemory,
      },
    });

    if (yes || !process.stdin.isTTY) {
      out(JSON.stringify(result, null, 2));
    } else if (result.cancelled) {
      out("已取消初始化，未修改任何文件。");
    } else if (!result.ok) {
      err(`初始化校验失败：${result.errors.join("; ")}`);
    } else {
      out("\n✓ urwork 初始化完成！");
      if (result.configPath) out(`  - 全局配置 : ${result.configPath}`);
      if (result.secretsPath) out(`  - 密钥文件 : ${result.secretsPath} (mode 600)`);
      if (result.outDir) out(`  - 编译投影 : ${result.outDir} (${result.projectorId})`);
      if (result.installReport) {
        out(`  - Orca目录 : ${result.installReport.orcaBotsDir}`);
        for (const bot of result.installReport.bots) {
          out(
            `    · ${bot.botName} (${bot.role}): registered=${bot.registeredInOrca}, mcpBound=${bot.mcpBound}, memory=${bot.memoryAction}`,
          );
        }
        if (result.installReport.nextCommands.length > 0) {
          out("\n如尚未在 Orca 中创建上述 Bot，创建后可执行以下命令绑定 MCP：");
          for (const cmdLine of result.installReport.nextCommands) {
            out(cmdLine);
          }
        }
      }
    }

    return result.ok ? 0 : 1;
  }

  if (cmd === "install") {
    const urworkHome = getStringFlag(rest, "--home");
    const savedConfig = loadGlobalConfig(urworkHome);
    const targetOverride = getStringFlag(rest, "--target");
    const envOverride = getStringFlag(rest, "--env");
    const orcaBin = getStringFlag(rest, "--bin");
    const botsDirOverride = getStringFlag(rest, "--bots-dir");
    const dryRun = rest.includes("--dry-run");
    const bindMcpTools = !rest.includes("--no-bind-mcp");
    const applyBotModels = rest.includes("--apply-models");
    const forceMemory = rest.includes("--force-memory");

    const baseConfig = savedConfig ?? createDefaultGlobalConfig();
    const config = createDefaultGlobalConfig({
      host: {
        ...baseConfig.host,
        ...(targetOverride ? { target: targetOverride } : {}),
        ...(envOverride ? { environment: envOverride } : {}),
        ...(botsDirOverride ? { orcaBotsDir: botsDirOverride } : {}),
      },
      bots: baseConfig.bots,
      execution: baseConfig.execution,
      forge: baseConfig.forge,
    });

    const outDir = resolve(
      getStringFlag(rest, "--out") ??
        resolve(repoRoot, "dist", config.host.target),
    );
    const botNames = {
      advisor: config.bots.advisor.name,
      lead: config.bots.lead.name,
      pmo: config.bots.pmo.name,
    };
    const output = await compileHostProjections({
      repoRoot,
      roleHubDir,
      target: config.host.target,
      versionArg: config.host.version,
      environment: config.host.environment,
      ...(urworkHome ? { urworkHome } : {}),
      botNames,
      ...(orcaBin ? { orcaBin } : {}),
    });

    if (!dryRun) {
      writeCompiledProjectionDir({ repoRoot, outDir, output, botNames });
    }

    const report = await installProjectionToOrca({
      repoRoot,
      config,
      output,
      orcaBotsDir: resolveOrcaBotsDir(
        botsDirOverride ?? config.host.orcaBotsDir,
      ),
      bindMcpTools,
      applyBotModels,
      forceMemory,
      dryRun,
      ...(orcaBin ? { orcaBin } : {}),
    });

    out(JSON.stringify({ ok: true, outDir, ...report }, null, 2));
    return 0;
  }

  if (cmd === "dispatch") {
    const targetRepo = resolve(getStringFlag(rest, "--repo") ?? repoRoot);
    const baseRef = getStringFlag(rest, "--base") ?? "main";
    const branch = getStringFlag(rest, "--branch") ?? `feat/urwork-${Date.now()}`;
    const role = getStringFlag(rest, "--role") ?? "software-builder";
    const driverName =
      (getStringFlag(rest, "--driver") as "orca" | "direct-cli" | undefined) ??
      "orca";
    const urworkHome = getStringFlag(rest, "--home");
    const savedCfg = loadGlobalConfig(urworkHome);
    const isReviewer = role.includes("reviewer");

    const environment =
      getStringFlag(rest, "--env") ?? savedCfg?.host.environment ?? "local";
    const orcaBin = getStringFlag(rest, "--bin");
    const agent =
      getStringFlag(rest, "--agent") ??
      savedCfg?.bots.lead.agent ??
      "antigravity";
    const model =
      getStringFlag(rest, "--model") ??
      (isReviewer
        ? savedCfg?.execution.reviewerModel
        : savedCfg?.execution.builderModel);
    const effort = getStringFlag(rest, "--effort");
    const onServer = getStringFlag(rest, "--on");
    const keepOpen = rest.includes("--keep-open");
    const dryRun = rest.includes("--dry-run");
    const maxWallClockSec = getNumberFlag(rest, "--max-sec") ?? 900;
    const refs = getAllStringFlags(rest, "--ref");
    const allowRaw = getAllStringFlags(rest, "--allow");
    const writeAllowlist = allowRaw.length > 0 ? allowRaw : ["**"];
    const readonlyRaw = getAllStringFlags(rest, "--readonly");
    const readonlyPaths =
      readonlyRaw.length > 0 ? readonlyRaw : [...DEFAULT_PROTECTED_READONLY_PATHS];
    const authorModel = getStringFlag(rest, "--author-model");

    const crossFamily =
      authorModel && model
        ? checkCrossFamily({
            authorRole: "author",
            authorModel,
            reviewerRole: role,
            reviewerModel: model,
          })
        : undefined;

    if (crossFamily && !crossFamily.passed) {
      out(
        JSON.stringify(
          { ok: false, error: crossFamily.reason, crossFamily },
          null,
          2,
        ),
      );
      return 1;
    }

    const manifest = loadRoleHubManifest(roleHubDir);
    const skillId =
      getStringFlag(rest, "--skill") ??
      (isReviewer
        ? "software/two-stage-diff-review"
        : "software/scoped-implementation");
    const matchedSkill = findSkillEntry(manifest, skillId);
    const soulMd = matchedSkill
      ? readSafeRelativeFile(roleHubDir, matchedSkill.domain.soulFile)
      : `# Role: ${role}`;
    const skillMd = matchedSkill
      ? readSafeRelativeFile(roleHubDir, matchedSkill.skill.file)
      : `# Skill: ${skillId}`;

    const repoAgentsPath = resolve(targetRepo, "AGENTS.md");
    const agentsMdSlice = existsSync(repoAgentsPath)
      ? readFileSync(repoAgentsPath, "utf8").split(/\r?\n/).slice(0, 120).join("\n")
      : "No repo AGENTS.md found.";

    const specFileArg = getStringFlag(rest, "--spec-file");
    const specSlice =
      specFileArg && existsSync(resolve(specFileArg))
        ? readFileSync(resolve(specFileArg), "utf8")
        : (getStringFlag(rest, "--spec") ?? `Execute scoped work on branch ${branch}`);

    const handoffPath = resolve(targetRepo, ".urwork/HANDOFF.md");
    const handoffMd = existsSync(handoffPath)
      ? readFileSync(handoffPath, "utf8")
      : undefined;

    const leaseId = `lease-${Date.now()}`;
    const compiled = compileTaskBundle({
      leaseId,
      roleId: role,
      hierarchyLevel: isReviewer ? "adversarial-reviewer" : "builder",
      modelTier: isReviewer ? "tier-2" : "tier-3",
      principal: {
        id: isReviewer ? "urwork-reviewer" : "urwork-builder",
        gitName: isReviewer ? "urwork-reviewer" : "urwork-builder",
        gitEmail: isReviewer
          ? "reviewer@urwork.local"
          : "builder@urwork.local",
      },
      soulMd,
      agentsMdSlice,
      skillMd,
      specSlice,
      ...(handoffMd ? { handoffMd } : {}),
      writeAllowlist,
      readonlyPaths,
    });

    if (dryRun) {
      out(
        JSON.stringify(
          {
            ok: true,
            dryRun: true,
            driver: driverName,
            repoRoot: targetRepo,
            baseRef,
            branch,
            role,
            skillId,
            agent,
            model: model ?? null,
            effort: effort ?? null,
            onServer: onServer ?? null,
            keepOpen,
            refs,
            writeAllowlist,
            readonlyPaths,
            crossFamily: crossFamily ?? null,
            estimatedTokens: compiled.estimatedTokens,
          },
          null,
          2,
        ),
      );
      return 0;
    }

    const driver =
      driverName === "direct-cli"
        ? new DirectCliDriver({
            ...(agent === "claude" ||
            agent === "codex" ||
            agent === "gemini" ||
            agent === "opencode"
              ? { provider: agent as CliProviderName }
              : {}),
          })
        : new OrcaDriver({
            ...(orcaBin ? { orcaBin } : {}),
            environment,
            agent,
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            ...(onServer ? { onServer } : {}),
            keepOpen,
          });

    const workspace = await driver.prepareWorkspace({
      repoRoot: targetRepo,
      baseRef,
      branch,
    });

    if (driver instanceof OrcaDriver && refs.length > 0) {
      await driver.attachReferences(workspace, refs);
    }

    const leaseResult = await driver.runLease(workspace, compiled.bundle, {
      maxAttemptsPerGate: 2,
      maxWallClockSec,
    });
    const changedFiles = getChangedFiles(workspace.worktreePath, baseRef);
    const scopeGuard = validateWriteScope({
      changedFiles,
      writeAllowlist,
      readonlyPaths,
    });
    const ok = leaseResult.exitCode === 0 && scopeGuard.passed;

    out(
      JSON.stringify(
        {
          ok,
          driver: driverName,
          workspace,
          leaseResult,
          changedFiles,
          scopeGuard,
        },
        null,
        2,
      ),
    );
    return ok ? 0 : 1;
  }

  if (cmd === "attach") {
    const worktree = getStringFlag(rest, "--worktree");
    if (!worktree) {
      err("Usage: urwork attach --worktree <path> [--repo <path>] [--env <selector>] [--bin <path>]");
      return 1;
    }
    const targetRepo = resolve(getStringFlag(rest, "--repo") ?? repoRoot);
    const environment = getStringFlag(rest, "--env") ?? "local";
    const orcaBin = getStringFlag(rest, "--bin");
    const driver = new OrcaDriver({
      ...(orcaBin ? { orcaBin } : {}),
      environment,
    });
    const handle: WorkspaceHandle = {
      id: worktree,
      repoRoot: targetRepo,
      worktreePath: resolve(worktree),
      branch: "attached",
      baseRef: "HEAD",
      readonlyLinks: [],
    };
    await driver.attachHuman(handle);
    out(JSON.stringify({ ok: true, worktree: handle.worktreePath }, null, 2));
    return 0;
  }

  if (cmd === "cleanup") {
    const worktree = getStringFlag(rest, "--worktree");
    if (!worktree) {
      err("Usage: urwork cleanup --worktree <path> [--repo <path>] [--branch <name>] [--driver <orca|direct-cli>]");
      return 1;
    }
    const targetRepo = resolve(getStringFlag(rest, "--repo") ?? repoRoot);
    const branch = getStringFlag(rest, "--branch") ?? "cleanup";
    const driverName =
      (getStringFlag(rest, "--driver") as "orca" | "direct-cli" | undefined) ??
      "orca";
    const environment = getStringFlag(rest, "--env") ?? "local";
    const orcaBin = getStringFlag(rest, "--bin");
    const driver =
      driverName === "direct-cli"
        ? new DirectCliDriver()
        : new OrcaDriver({ ...(orcaBin ? { orcaBin } : {}), environment });
    const handle: WorkspaceHandle = {
      id: branch,
      repoRoot: targetRepo,
      worktreePath: resolve(worktree),
      branch,
      baseRef: "HEAD",
      readonlyLinks: [],
    };
    await driver.cleanupWorkspace(handle);
    out(
      JSON.stringify(
        { ok: true, driver: driverName, worktree: handle.worktreePath },
        null,
        2,
      ),
    );
    return 0;
  }

  err(`Unknown command: ${cmd}`);
  err(
    "Usage: urwork <tui|config|init|status|roles|scan|intake|gate|check-family|ledger|forge|orca|compile|install|dispatch|attach|cleanup> [options]",
  );
  return 1;
}
