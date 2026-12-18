import { existsSync, lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_MAX_SURGICAL_ATTEMPTS,
  DEFAULT_PROTECTED_READONLY_PATHS,
  URWORK_FORGE_ROLE_PRINCIPALS,
  checkCrossFamily,
  compileTaskBundle,
  computeContentHash,
  createDefaultGlobalConfig,
  decideFuseTransition,
  deriveProjectForgeCollaboratorRoles,
  evaluateIntake,
  evaluateUpgradeFuse,
  findSkillEntry,
  resolveProjectRoleEffectiveConfig,
  runGate0StaticCheck,
  validateProjectTeamConfig,
  validateWriteScope,
  verifyProjectionManifest,
  type DomainId,
  type EvolutionLedgerEntry,
  type ExecutionTrack,
  type Gate0WaveSlice,
  type IntakeQuadrant,
  type ProjectTeamConfig,
  type ProjectionManifest,
  type TriageLevel,
  type WorkspaceHandle,
} from "@urwork/core";
import {
  DirectCliDriver,
  GiteaForgeAdapter,
  OrcaDriver,
  STANDARD_URWORK_LABELS,
  URWORK_GITEA_PURGE_CONFIRM_PHRASE,
  appendEvolutionLedger,
  assessModelPassThrough,
  buildForgePrincipalTokenMap,
  buildProjectOnboardingDraft,
  defaultUrworkMilestones,
  ensureBuiltinGitea,
  formatReviewForForge,
  getChangedFiles,
  getHeadSha,
  initializeProjectTeam,
  inspectOrcaEnvironment,
  installProjectionToOrca,
  loadGlobalConfig,
  loadIntakeConfig,
  loadProjectTeamConfig,
  loadRoleHubManifest,
  loadSecretEnvVars,
  probeGate0RepoCommandFacts,
  readGitFileAtRef,
  readLeaseState,
  readSafeRelativeFile,
  readTaskFuseRecord,
  reconcileOrphanLeases,
  recordTaskFuseOutcome,
  resolveOrcaBotsDir,
  resolveProjectLeadTarget,
  scanRepoCharter,
  settleDetachedLeasesForWorktree,
  tryConsumeSurgicalAttempt,
  uninstallUrwork,
  verifyWorkspaceReview,
  type BuiltinGiteaCommandRunner,
  type CliProviderName,
  type OrcaCommandRunner,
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
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly isTTY?: boolean;
  readonly orcaRunner?: OrcaCommandRunner;
  readonly dockerRunner?: BuiltinGiteaCommandRunner;
  readonly env?: NodeJS.ProcessEnv;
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

function getRawFlagValues(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) {
      const next = args[i + 1];
      if (next !== undefined && next.trim().length > 0) {
        values.push(next.trim());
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

function quotePosixArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function resolveGiteaContext(subArgs: readonly string[], repoRoot: string) {
  const urworkHome = getStringFlag(subArgs, "--home");
  const savedCfg = loadGlobalConfig(urworkHome);
  const secrets = loadSecretEnvVars({
    ...(urworkHome ? { urworkHome } : {}),
    repoRoot,
  });
  const explicitUrl = getStringFlag(subArgs, "--url");
  const explicitToken = getStringFlag(subArgs, "--token");
  const configuredUrl = secrets.URWORK_GITEA_URL ?? savedCfg?.forge.baseUrl;
  const baseUrl = explicitUrl ?? configuredUrl;
  const owner =
    getStringFlag(subArgs, "--owner") ??
    secrets.URWORK_GITEA_OWNER ??
    savedCfg?.forge.owner ??
    secrets.URWORK_GITEA_ADMIN_USER;
  const repo =
    getStringFlag(subArgs, "--repo") ??
    secrets.URWORK_GITEA_REPO ??
    savedCfg?.forge.defaultRepo;
  const tokenEnvName = savedCfg?.forge.tokenEnvVar ?? "URWORK_GITEA_TOKEN";
  const token =
    explicitToken ??
    secrets[tokenEnvName] ??
    secrets.URWORK_GITEA_TOKEN;
  const sameConfiguredInstance =
    !explicitUrl ||
    (configuredUrl !== undefined &&
      explicitUrl.replace(/\/+$/, "").toLowerCase() ===
        configuredUrl.replace(/\/+$/, "").toLowerCase());
  const principalTokens =
    !explicitToken && sameConfiguredInstance
      ? buildForgePrincipalTokenMap(secrets)
      : {};

  if (!baseUrl || !owner || !repo || !token) {
    return {
      ok: false as const,
      error:
        "Missing required forge parameters (--url / URWORK_GITEA_URL, --owner, --repo, and --token / URWORK_GITEA_TOKEN in secrets.env or env)",
    };
  }

  return {
    ok: true as const,
    baseUrl,
    owner,
    repo,
    principalTokens,
    adapter: new GiteaForgeAdapter({
      baseUrl,
      owner,
      repo,
      token,
      principalTokens,
    }),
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
    let repoArg: string | undefined;
    let reapOrphans = false;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === "--repo") {
        const next = rest[i + 1];
        if (next !== undefined) {
          repoArg = next;
          i += 1;
        }
        continue;
      }
      if (token && token.startsWith("--repo=")) {
        repoArg = token.slice("--repo=".length);
        continue;
      }
      if (token === "--reap-orphans") {
        reapOrphans = true;
      }
    }
    const targetRepo = resolve(repoArg && repoArg.length > 0 ? repoArg : repoRoot);
    out("urwork v0.1.0 — PMO-as-Code (Option C microkernel + Gitea + Orca)");
    out(`Repo Root  : ${targetRepo}`);
    out(
      `Role Hub   : v${manifest.hubVersion} (governance: [${govRoles}]; domains: ${manifest.domains.map((d) => d.id).join(", ")})`,
    );
    out(`Commands   : ${URWORK_MCP_TOOLS.map((t) => t.command).join(", ")}`);
    out(
      "Runtime    : git-worktree (ready), direct-cli (ready), forge:gitea (ready), orca (ready), mcp:stdio (ready)",
    );
    out("TUI Wizard : npm run tui (或 npm run init) — 首选交互式向导配置模型与环境");
    // Best-effort lease/orphan inspection: `npm run status` is a charter gate and must always exit 0.
    try {
      const report = reconcileOrphanLeases(targetRepo, {
        terminateOrphans: reapOrphans,
        dryRun: !reapOrphans,
      });
      const state = readLeaseState(targetRepo);
      const totalLeases = Object.keys(state.leases).length;
      const totalTasks = Object.keys(state.tasks).length;
      out(
        `Leases     : ${totalLeases} recorded (${report.scannedRunning} running, ${report.markedOrphaned.length} orphaned, ${report.markedOwnerLost.length} owner_lost${reapOrphans ? `, ${report.terminatedPids.length} terminated` : ""}); Tasks tracked: ${totalTasks}`,
      );
      for (const hint of report.hints) {
        out(`  ! ${hint}`);
      }
    } catch (scanErr) {
      out(
        `Leases     : (inspection warning: ${(scanErr as Error).message})`,
      );
    }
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
    const gateValueFlags = new Set([
      "--repo",
      "--state-repo",
      "--task",
      "--track",
      "--level",
      "--base",
      "--ref",
      "--modules",
      "--spec",
      "--spec-file",
      "--plan-file",
      "--gate-cmd",
      "--review-file",
      "--review-text",
      "--author-model",
      "--reviewer-model",
      "--allow",
      "--readonly",
      "--ac",
    ]);
    type GateStage = "post-build" | "gate0" | "review";
    const isValidGateStage = (value: string): value is GateStage =>
      value === "post-build" || value === "gate0" || value === "review";

    let stage: GateStage = "post-build";
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === undefined) continue;
      if (gateValueFlags.has(token)) {
        i += 1;
        continue;
      }
      if (token === "--stage") {
        const next = rest[i + 1];
        if (next === undefined || next.startsWith("--") || !isValidGateStage(next)) {
          const invalidStage = next ?? "";
          const error =
            next === undefined || next.startsWith("--")
              ? `Missing or malformed value for --stage${next ? ` (got '${next}')` : ""}. Expected one of: post-build, gate0, review.`
              : `Unknown gate stage '${next}'. Expected one of: post-build, gate0, review.`;
          out(
            JSON.stringify(
              {
                passed: false,
                stage: invalidStage,
                error,
              },
              null,
              2,
            ),
          );
          return 1;
        }
        stage = next;
        i += 1;
        continue;
      }
      if (token.startsWith("--stage=")) {
        const val = token.slice("--stage=".length);
        if (!isValidGateStage(val)) {
          const error =
            val.length === 0
              ? "Missing value for --stage=. Expected one of: post-build, gate0, review."
              : `Unknown gate stage '${val}'. Expected one of: post-build, gate0, review.`;
          out(
            JSON.stringify(
              {
                passed: false,
                stage: val,
                error,
              },
              null,
              2,
            ),
          );
          return 1;
        }
        stage = val;
        continue;
      }
    }

    const targetRepo = resolve(getStringFlag(rest, "--repo") ?? repoRoot);
    const taskId = getStringFlag(rest, "--task");
    const stateRepo = resolve(getStringFlag(rest, "--state-repo") ?? targetRepo);

    if (stage === "gate0") {
      const track =
        (getStringFlag(rest, "--track") as ExecutionTrack | undefined) ??
        "track-2";
      const level = getStringFlag(rest, "--level") as TriageLevel | undefined;
      const specFileArg = getStringFlag(rest, "--spec-file");
      const specMarkdown =
        specFileArg && existsSync(resolve(targetRepo, specFileArg))
          ? readFileSync(resolve(targetRepo, specFileArg), "utf8")
          : (getStringFlag(rest, "--spec") ?? "");
      const planFileArg = getStringFlag(rest, "--plan-file");
      let slices: Gate0WaveSlice[] = [];
      let planGateCommands: string[] = [];
      if (planFileArg) {
        const absPlan = resolve(targetRepo, planFileArg);
        if (!existsSync(absPlan)) {
          out(
            JSON.stringify(
              { passed: false, stage: "gate0", error: `Plan file not found: ${absPlan}` },
              null,
              2,
            ),
          );
          return 1;
        }
        const parsedPlan = JSON.parse(readFileSync(absPlan, "utf8")) as {
          readonly slices?: Gate0WaveSlice[];
          readonly gateCommands?: string[];
        };
        if (Array.isArray(parsedPlan.slices)) slices = parsedPlan.slices;
        if (Array.isArray(parsedPlan.gateCommands)) {
          planGateCommands = parsedPlan.gateCommands;
        }
      }
      const cliGateCommands = getRawFlagValues(rest, "--gate-cmd");
      const gateCommands = [...planGateCommands, ...cliGateCommands];
      const repoCommandFacts = probeGate0RepoCommandFacts(targetRepo, gateCommands);
      const result = runGate0StaticCheck({
        track,
        ...(level ? { level } : {}),
        ...(slices.length > 0 ? { slices } : {}),
        gateCommands,
        specMarkdown,
        repoCommandFacts,
      });
      out(JSON.stringify({ stage: "gate0", ...result }, null, 2));
      return result.passed ? 0 : 1;
    }

    if (stage === "review") {
      const baseRef = getStringFlag(rest, "--base") ?? "main";
      const headRef = getStringFlag(rest, "--ref") ?? "HEAD";
      const level =
        (getStringFlag(rest, "--level") as TriageLevel | undefined) ?? "L1";
      const reviewFileArg = getStringFlag(rest, "--review-file");
      const reviewTextArg = getStringFlag(rest, "--review-text");
      const specFileArg = getStringFlag(rest, "--spec-file");
      const authorModel = getStringFlag(rest, "--author-model");
      const reviewerModel = getStringFlag(rest, "--reviewer-model");
      const expectedAcIds = getAllStringFlags(rest, "--ac");

      const report = verifyWorkspaceReview({
        worktreePath: targetRepo,
        baseRef,
        headRef,
        level,
        ...(reviewTextArg !== undefined ? { rawReceiptText: reviewTextArg } : {}),
        ...(reviewFileArg
          ? { receiptFilePath: resolve(targetRepo, reviewFileArg) }
          : {}),
        ...(specFileArg ? { specPath: specFileArg } : {}),
        ...(expectedAcIds.length > 0 ? { expectedAcIds } : {}),
        ...(authorModel ? { authorModel } : {}),
        ...(reviewerModel ? { reviewerModel } : {}),
      });

      const taskFuse = taskId
        ? recordTaskFuseOutcome(stateRepo, {
            taskId,
            outcome: report.verification.outcome,
          })
        : undefined;
      const fuseDecision =
        taskFuse && report.verification.outcome === "author_rejected"
          ? decideFuseTransition({
              failureKind: "review_reject",
              consecutiveFailures: taskFuse.consecutiveFailures,
              surgicalAttemptsUsed: taskFuse.surgicalAttemptsUsed,
            })
          : undefined;

      out(
        JSON.stringify(
          {
            stage: "review",
            passed: report.verification.reviewApproved,
            integrityPassed: report.verification.integrityPassed,
            reviewApproved: report.verification.reviewApproved,
            outcome: report.verification.outcome,
            headSha: report.headSha,
            baseRef: report.baseRef,
            changedFiles: report.changedFiles,
            warnings: report.warnings,
            verification: report.verification,
            ...(taskFuse ? { taskFuse } : {}),
            ...(fuseDecision ? { fuseDecision } : {}),
          },
          null,
          2,
        ),
      );
      return report.verification.outcome === "approved"
        ? 0
        : report.verification.outcome === "reviewer_fault"
          ? 2
          : 1;
    }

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
    const settledLeases = passed
      ? settleDetachedLeasesForWorktree(
          stateRepo,
          targetRepo,
          "Settled via passing post-build gate.",
        )
      : [];
    const taskFuse =
      taskId && !passed
        ? recordTaskFuseOutcome(stateRepo, {
            taskId,
            outcome:
              !scopeGuard.passed || upgradeFuse.triggered
                ? "upgrade_fuse"
                : "gate_failure",
          })
        : undefined;
    const fuseDecision =
      taskFuse && !passed
        ? decideFuseTransition({
            failureKind: !scopeGuard.passed ? "scope_violation" : "upgrade_fuse",
            consecutiveFailures: taskFuse.consecutiveFailures,
            surgicalAttemptsUsed: taskFuse.surgicalAttemptsUsed,
          })
        : undefined;

    out(
      JSON.stringify(
        {
          passed,
          track,
          changedFiles,
          scopeGuard,
          upgradeFuse,
          ...(settledLeases.length > 0 ? { settledLeases } : {}),
          ...(taskFuse ? { taskFuse } : {}),
          ...(fuseDecision ? { fuseDecision } : {}),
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
    if (
      sub !== "up" &&
      sub !== "init" &&
      sub !== "issue" &&
      sub !== "pr" &&
      sub !== "review"
    ) {
      err("Usage: urwork forge <up|init|issue|pr|review> [options]");
      return 1;
    }

    if (sub === "up") {
      const urworkHome = getStringFlag(subArgs, "--home");
      const savedCfg = loadGlobalConfig(urworkHome);
      const baseUrl =
        getStringFlag(subArgs, "--url") ?? savedCfg?.forge.baseUrl;
      const adminUser =
        getStringFlag(subArgs, "--admin-user") ??
        getStringFlag(subArgs, "--owner") ??
        savedCfg?.forge.adminUser ??
        savedCfg?.forge.owner;
      const adminPassword = getStringFlag(subArgs, "--admin-pass");
      const projectRepo = getStringFlag(subArgs, "--repo");
      const activeRelease = getStringFlag(subArgs, "--release");
      const forceRotateTokens = subArgs.includes("--rotate-tokens");

      const booted = await ensureBuiltinGitea({
        repoRoot,
        ...(urworkHome ? { urworkHome } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(adminUser ? { adminUser } : {}),
        ...(adminPassword ? { adminPassword } : {}),
        ...(projectRepo ? { projectRepo } : {}),
        ...(activeRelease ? { activeRelease } : {}),
        forceRotateTokens,
        writeRepoEnvFile: true,
      });
      out(JSON.stringify(booted, null, 2));
      return 0;
    }

    let gitea = resolveGiteaContext(subArgs, repoRoot);
    if (
      !gitea.ok &&
      sub === "init" &&
      !getStringFlag(subArgs, "--url") &&
      !getStringFlag(subArgs, "--token")
    ) {
      const urworkHome = getStringFlag(subArgs, "--home");
      const savedCfg = loadGlobalConfig(urworkHome);
      if ((savedCfg?.forge.mode ?? "local-docker") === "local-docker") {
        await ensureBuiltinGitea({
          repoRoot,
          ...(urworkHome ? { urworkHome } : {}),
          ...(savedCfg?.forge.baseUrl ? { baseUrl: savedCfg.forge.baseUrl } : {}),
          ...(savedCfg?.forge.adminUser
            ? { adminUser: savedCfg.forge.adminUser }
            : {}),
          writeRepoEnvFile: true,
        });
        gitea = resolveGiteaContext(subArgs, repoRoot);
      }
    }
    if (!gitea.ok) {
      err(gitea.error);
      return 1;
    }

    if (sub === "init") {
      const activeRelease =
        getStringFlag(subArgs, "--release") ?? "Release v0.1 (Active)";
      const teamRepoArg = getStringFlag(subArgs, "--team-repo");
      const teamRepoRoot = resolve(teamRepoArg ?? repoRoot);
      const loadedTeam = loadProjectTeamConfig(teamRepoRoot);
      const collaboratorRoles = deriveProjectForgeCollaboratorRoles(
        loadedTeam.config,
      );
      const ensuredRepo = await gitea.adapter.ensureRepository();
      const collaborators =
        Object.keys(gitea.principalTokens).length > 0
          ? await gitea.adapter.ensureRoleCollaborators(collaboratorRoles)
          : [];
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
            repoCreated: ensuredRepo.created,
            collaboratorsGranted: collaborators.length,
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
        err("Usage: urwork forge issue --repo <repo> --title <title> [--body <text>] [--role <lead|po|...>]");
        return 1;
      }
      const body = getStringFlag(subArgs, "--body") ?? "";
      const labels = getAllStringFlags(subArgs, "--label");
      const milestoneTitle = getStringFlag(subArgs, "--milestone");
      const requestedRole = (getStringFlag(subArgs, "--role") ?? "lead")
        .trim()
        .toLowerCase();
      const principalSpec =
        URWORK_FORGE_ROLE_PRINCIPALS.find((p) => p.role === requestedRole) ??
        URWORK_FORGE_ROLE_PRINCIPALS.find((p) => p.role === "lead");
      const issuePrincipal =
        principalSpec && gitea.principalTokens[principalSpec.username]
          ? {
              id: principalSpec.role,
              gitName: principalSpec.username,
              gitEmail: principalSpec.email,
              forgeUsername: principalSpec.username,
            }
          : undefined;
      const created = await gitea.adapter.createIssue({
        title,
        body,
        ...(labels.length > 0 ? { labels } : {}),
        ...(milestoneTitle ? { milestoneTitle } : {}),
        ...(issuePrincipal ? { principal: issuePrincipal } : {}),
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
      const builderPrincipal = gitea.principalTokens["urwork-builder"]
        ? {
            id: "builder",
            gitName: "urwork-builder",
            gitEmail: "builder@urwork.local",
            forgeUsername: "urwork-builder",
          }
        : undefined;
      const created = await gitea.adapter.createPullRequest({
        sourceBranch,
        targetBranch,
        title,
        body,
        ...(labels.length > 0 ? { labels } : {}),
        ...(milestoneTitle ? { milestoneTitle } : {}),
        ...(builderPrincipal ? { principal: builderPrincipal } : {}),
      });
      out(JSON.stringify({ ok: true, pr: created }, null, 2));
      return 0;
    }

    // sub === "review"
    const prNumber = getNumberFlag(subArgs, "--pr");
    const reviewFileArg = getStringFlag(subArgs, "--review-file");
    const manualVerdict = getStringFlag(subArgs, "--verdict");
    const manualBody = getStringFlag(subArgs, "--body");
    const authorModel = getStringFlag(subArgs, "--author-model");
    const reviewerModel = getStringFlag(subArgs, "--reviewer-model");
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
        : gitea.principalTokens["urwork-reviewer"]
          ? {
              id: "reviewer",
              gitName: "urwork-reviewer",
              gitEmail: "reviewer@urwork.local",
              forgeUsername: "urwork-reviewer",
            }
          : undefined;

    if (reviewFileArg) {
      if (prNumber === undefined) {
        err(
          "Usage: urwork forge review --repo <repo> --pr <number> --review-file <path> --worktree <path> --base <ref> --author-model <m> --reviewer-model <m>",
        );
        return 1;
      }
      if (manualVerdict !== undefined) {
        out(
          JSON.stringify(
            {
              ok: false,
              error:
                "Do not pass --verdict alongside --review-file; verdict and body are derived deterministically from the verified receipt.",
            },
            null,
            2,
          ),
        );
        return 1;
      }
      const worktreePath = resolve(getStringFlag(subArgs, "--worktree") ?? repoRoot);
      const baseRef = getStringFlag(subArgs, "--base") ?? "main";
      const headRef = getStringFlag(subArgs, "--ref") ?? "HEAD";
      const level =
        (getStringFlag(subArgs, "--level") as TriageLevel | undefined) ?? "L1";
      const specFileArg = getStringFlag(subArgs, "--spec-file");

      const report = verifyWorkspaceReview({
        worktreePath,
        baseRef,
        headRef,
        level,
        receiptFilePath: resolve(worktreePath, reviewFileArg),
        ...(specFileArg ? { specPath: specFileArg } : {}),
        ...(authorModel ? { authorModel } : {}),
        ...(reviewerModel ? { reviewerModel } : {}),
      });

      if (!report.verification.integrityPassed || !report.verification.receipt) {
        out(
          JSON.stringify(
            {
              ok: false,
              outcome: report.verification.outcome,
              verification: report.verification,
            },
            null,
            2,
          ),
        );
        return 2;
      }

      const prInfo = await gitea.adapter.getPullRequest(prNumber);
      const prSha = prInfo.headSha.toLowerCase();
      const recSha = report.verification.receipt.headSha.toLowerCase();
      const shaMatches =
        prSha === recSha || (recSha.length >= 7 && prSha.startsWith(recSha));
      if (!shaMatches) {
        out(
          JSON.stringify(
            {
              ok: false,
              error: `PR #${prNumber} head SHA (${prInfo.headSha}) does not match verified receipt headSha (${report.verification.receipt.headSha}).`,
              prHeadSha: prInfo.headSha,
              receiptHeadSha: report.verification.receipt.headSha,
            },
            null,
            2,
          ),
        );
        return 1;
      }

      const formatted = formatReviewForForge(report.verification, report.diffHunks);
      const review = await gitea.adapter.submitReview({
        prNumber,
        verdict: formatted.verdict,
        body: formatted.body,
        ...(formatted.comments.length > 0 ? { comments: formatted.comments } : {}),
        ...(principal ? { principal } : {}),
      });
      out(
        JSON.stringify(
          {
            ok: true,
            prNumber,
            prHeadSha: prInfo.headSha,
            verdict: formatted.verdict,
            outcome: report.verification.outcome,
            inlineCommentCount: formatted.comments.length,
            reviewId: review.id,
            ...(report.verification.crossFamily
              ? { crossFamily: report.verification.crossFamily }
              : {}),
          },
          null,
          2,
        ),
      );
      return 0;
    }

    if (
      prNumber === undefined ||
      (manualVerdict !== "PASS" && manualVerdict !== "REJECT") ||
      manualBody === undefined
    ) {
      err(
        "Usage: urwork forge review --repo <repo> --pr <number> (--review-file <path> --worktree <path> --author-model <m> --reviewer-model <m> | --verdict <PASS|REJECT> --body <text>)",
      );
      return 1;
    }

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

    const review = await gitea.adapter.submitReview({
      prNumber,
      verdict: manualVerdict,
      body: manualBody,
      ...(principal ? { principal } : {}),
    });
    out(
      JSON.stringify(
        {
          ok: true,
          prNumber,
          verdict: manualVerdict,
          reviewId: review.id,
          ...(crossFamily ? { crossFamily } : {}),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (cmd === "route") {
    let projectQuery: string | undefined;
    let urworkHome: string | undefined;
    let envArg: string | undefined;
    let sinceArg: string | undefined;
    let orcaBin: string | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      const next = rest[i + 1];
      if (token === "--project" && next !== undefined) {
        projectQuery = next;
        i += 1;
      } else if (token === "--home" && next !== undefined) {
        urworkHome = next;
        i += 1;
      } else if (token === "--env" && next !== undefined) {
        envArg = next;
        i += 1;
      } else if (token === "--since" && next !== undefined) {
        sinceArg = next;
        i += 1;
      } else if (token === "--bin" && next !== undefined) {
        orcaBin = next;
        i += 1;
      }
    }
    const savedCfg = loadGlobalConfig(urworkHome);
    const environment = envArg ?? savedCfg?.host.environment ?? "local";
    const since = sinceArg ?? "7d";

    const result = await resolveProjectLeadTarget({
      ...(projectQuery ? { projectQuery } : { cwd: repoRoot }),
      ...(urworkHome ? { urworkHome } : {}),
      environment,
      since,
      ...(orcaBin ? { orcaBin } : {}),
    });
    out(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }

  if (cmd === "orca") {
    const sub = rest[0];
    const subArgs = rest.slice(1);
    if (sub !== "doctor") {
      err("Usage: urwork orca doctor [--bin <path>] [--env <selector>]");
      return 1;
    }

    let orcaBin: string | undefined;
    let environment: string | undefined;
    for (let i = 0; i < subArgs.length; i += 1) {
      const token = subArgs[i];
      const next = subArgs[i + 1];
      if (token === "--bin" && next !== undefined) {
        orcaBin = next;
        i += 1;
      } else if (token === "--env" && next !== undefined) {
        environment = next;
        i += 1;
      }
    }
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
          coordinator: saved.bots.coordinator.name,
          lead: saved.bots.lead.name,
          pmo: saved.bots.pmo.name,
        }
      : undefined;

    const { manifestFile, setupCommandsFile } = writeCompiledProjectionDir({
      repoRoot,
      outDir,
      output,
      ...(botNames ? { botNames } : {}),
      ...(saved
        ? {
            includeCoordinatorBot: saved.bots.coordinator.enabled,
            includeLeadBot: saved.bots.lead.enabled,
          }
        : {}),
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
    const coordinatorName = getStringFlag(rest, "--coordinator-name");
    const coordinatorAgent = getStringFlag(rest, "--coordinator-agent");
    const coordinatorModel = getStringFlag(rest, "--coordinator-model");
    const coordinatorEffort = getStringFlag(rest, "--coordinator-effort");
    const coordinatorEnabled = rest.includes("--enable-coordinator-bot")
      ? true
      : rest.includes("--disable-coordinator-bot")
        ? false
        : undefined;
    const leadName = getStringFlag(rest, "--lead-name");
    const leadAgent = getStringFlag(rest, "--lead-agent");
    const leadModel = getStringFlag(rest, "--lead-model");
    const leadEffort = getStringFlag(rest, "--lead-effort");
    const leadEnabled = rest.includes("--enable-lead-bot")
      ? true
      : rest.includes("--disable-lead-bot")
        ? false
        : undefined;
    const pmoName = getStringFlag(rest, "--pmo-name");
    const pmoAgent = getStringFlag(rest, "--pmo-agent");
    const pmoModel = getStringFlag(rest, "--pmo-model");
    const pmoEffort = getStringFlag(rest, "--pmo-effort");
    const poAgent = getStringFlag(rest, "--po-agent");
    const poModel = getStringFlag(rest, "--po-model");
    const poEffort = getStringFlag(rest, "--po-effort");
    const builderAgent = getStringFlag(rest, "--builder-agent");
    const builderModel = getStringFlag(rest, "--builder-model");
    const builderEffort = getStringFlag(rest, "--builder-effort");
    const reviewerAgent = getStringFlag(rest, "--reviewer-agent");
    const reviewerModel = getStringFlag(rest, "--reviewer-model");
    const reviewerEffort = getStringFlag(rest, "--reviewer-effort");
    const giteaMode = getStringFlag(rest, "--gitea-mode") as
      | "local-docker"
      | "remote"
      | "disabled"
      | undefined;
    const giteaUrl = getStringFlag(rest, "--gitea-url");
    const giteaOwner = getStringFlag(rest, "--gitea-owner");
    const giteaAdminUser = getStringFlag(rest, "--gitea-admin-user");
    const giteaAdminPassword = getStringFlag(rest, "--gitea-admin-pass");
    const giteaToken = getStringFlag(rest, "--gitea-token");
    const startBuiltinGitea = rest.includes("--no-start-gitea")
      ? false
      : rest.includes("--start-gitea")
        ? true
        : undefined;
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
      ...(startBuiltinGitea !== undefined ? { startBuiltinGitea } : {}),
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
        ...(coordinatorName ? { coordinatorName } : {}),
        ...(coordinatorAgent ? { coordinatorAgent } : {}),
        ...(coordinatorModel ? { coordinatorModel } : {}),
        ...(coordinatorEffort ? { coordinatorEffort } : {}),
        ...(coordinatorEnabled !== undefined ? { coordinatorEnabled } : {}),
        ...(leadName ? { leadName } : {}),
        ...(leadAgent ? { leadAgent } : {}),
        ...(leadModel ? { leadModel } : {}),
        ...(leadEffort ? { leadEffort } : {}),
        ...(leadEnabled !== undefined ? { leadEnabled } : {}),
        ...(pmoName ? { pmoName } : {}),
        ...(pmoAgent ? { pmoAgent } : {}),
        ...(pmoModel ? { pmoModel } : {}),
        ...(pmoEffort ? { pmoEffort } : {}),
        ...(poAgent ? { poAgent } : {}),
        ...(poModel ? { poModel } : {}),
        ...(poEffort ? { poEffort } : {}),
        ...(builderAgent ? { builderAgent } : {}),
        ...(builderModel ? { builderModel } : {}),
        ...(builderEffort ? { builderEffort } : {}),
        ...(reviewerAgent ? { reviewerAgent } : {}),
        ...(reviewerModel ? { reviewerModel } : {}),
        ...(reviewerEffort ? { reviewerEffort } : {}),
        ...(giteaMode ? { giteaMode } : {}),
        ...(giteaUrl ? { giteaUrl } : {}),
        ...(giteaOwner ? { giteaOwner } : {}),
        ...(giteaAdminUser ? { giteaAdminUser } : {}),
        ...(giteaAdminPassword ? { giteaAdminPassword } : {}),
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
      if (result.builtinGitea) {
        out(
          `  - 内置Gitea: ${result.builtinGitea.baseUrl} (v${result.builtinGitea.giteaVersion}) | 管理员: ${result.builtinGitea.adminUser} / 密码: ${result.builtinGitea.adminPasswordHint}`,
        );
        out(
          `  - 多角色Key: 已就绪 [${result.builtinGitea.rolePrincipals.map((r) => r.username).join(", ")}]`,
        );
        if (result.builtinGitea.initializedRepo) {
          out(
            `  - 业务仓库 : ${result.builtinGitea.initializedRepo.htmlUrl} (协作者=${result.builtinGitea.initializedRepo.collaboratorsGranted}, 标签=${result.builtinGitea.initializedRepo.labelsEnsured})`,
          );
        }
      }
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
      for (const w of result.warnings) {
        out(`  ! 提示: ${w}`);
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
    const writeProjectLeadCharter = rest.includes("--write-project-lead-charter");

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
      coordinator: config.bots.coordinator.name,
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
      writeCompiledProjectionDir({
        repoRoot,
        outDir,
        output,
        botNames,
        includeCoordinatorBot: config.bots.coordinator.enabled,
        includeLeadBot: config.bots.lead.enabled,
      });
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
      ...(writeProjectLeadCharter ? { writeProjectLeadCharter: true } : {}),
      dryRun,
      ...(orcaBin ? { orcaBin } : {}),
    });

    out(JSON.stringify({ ok: true, outDir, ...report }, null, 2));
    return 0;
  }

  if (cmd === "dispatch") {
    const targetRepo = resolve(getStringFlag(rest, "--repo") ?? repoRoot);
    const baseRef = getStringFlag(rest, "--base") ?? "main";
    const reviewRef = getStringFlag(rest, "--review-ref");
    const branch = getStringFlag(rest, "--branch") ?? `feat/urwork-${Date.now()}`;
    const role = getStringFlag(rest, "--role") ?? "software-builder";
    const level =
      (getStringFlag(rest, "--level") as TriageLevel | undefined) ?? "L1";
    const track = getStringFlag(rest, "--track") as ExecutionTrack | undefined;
    const taskId = getStringFlag(rest, "--task");
    const driverName =
      (getStringFlag(rest, "--driver") as "orca" | "direct-cli" | undefined) ??
      "orca";
    const urworkHome = getStringFlag(rest, "--home");
    const savedCfg = loadGlobalConfig(urworkHome);
    const dryRun = rest.includes("--dry-run");

    const loadedTeam = loadProjectTeamConfig(targetRepo);
    if (loadedTeam.error) {
      out(
        JSON.stringify(
          {
            ok: false,
            ...(dryRun ? { dryRun: true } : {}),
            repoRoot: targetRepo,
            projectTeamPath: loadedTeam.path,
            error: loadedTeam.error,
          },
          null,
          2,
        ),
      );
      return 1;
    }
    if (loadedTeam.config) {
      const teamValidation = validateProjectTeamConfig(
        loadedTeam.config,
        savedCfg ?? undefined,
      );
      if (!teamValidation.valid) {
        out(
          JSON.stringify(
            {
              ok: false,
              ...(dryRun ? { dryRun: true } : {}),
              repoRoot: targetRepo,
              projectTeamPath: loadedTeam.path,
              validation: teamValidation,
              error: `Invalid project team config (${loadedTeam.path}): ${teamValidation.errors.join("; ")}`,
            },
            null,
            2,
          ),
        );
        return 1;
      }
    }

    const resolvedRole = resolveProjectRoleEffectiveConfig({
      roleId: role,
      teamConfig: loadedTeam.config,
      globalConfig: savedCfg,
    });
    if (resolvedRole.roleDisabled) {
      out(
        JSON.stringify(
          {
            ok: false,
            ...(dryRun ? { dryRun: true } : {}),
            repoRoot: targetRepo,
            role,
            roleConfigSource: resolvedRole.source,
            ...(loadedTeam.exists ? { projectTeamPath: loadedTeam.path } : {}),
            error: `Role '${role}' is disabled in project team config (${loadedTeam.path}).`,
          },
          null,
          2,
        ),
      );
      return 1;
    }

    const manifest = loadRoleHubManifest(roleHubDir);
    const explicitSkillId = getStringFlag(rest, "--skill");
    const skillId =
      explicitSkillId ??
      resolvedRole.defaultSkill ??
      (resolvedRole.isReviewer
        ? "software/two-stage-diff-review"
        : "software/scoped-implementation");
    const matchedSkill = findSkillEntry(manifest, skillId);
    const isReviewer =
      resolvedRole.isReviewer ||
      Boolean(matchedSkill?.skill.id.includes("review")) ||
      skillId.includes("review");

    const environment =
      getStringFlag(rest, "--env") ?? savedCfg?.host.environment ?? "local";
    const orcaBin = getStringFlag(rest, "--bin");
    const agent = getStringFlag(rest, "--agent") ?? resolvedRole.agent;
    const model = getStringFlag(rest, "--model") ?? resolvedRole.model;
    const effort = getStringFlag(rest, "--effort") ?? resolvedRole.effort;
    const onServer = getStringFlag(rest, "--on");
    const keepOpen = rest.includes("--keep-open");
    const isAsync = rest.includes("--async");
    const strictModel = rest.includes("--strict-model");
    const isSurgical = rest.includes("--surgical");
    const maxWallClockSec = getNumberFlag(rest, "--max-sec") ?? 900;
    const refs = getAllStringFlags(rest, "--ref");
    const allowRaw = getAllStringFlags(rest, "--allow");
    const writeAllowlist = isReviewer
      ? []
      : allowRaw.length > 0
        ? allowRaw
        : ["**"];
    const readonlyRaw = getAllStringFlags(rest, "--readonly");
    const readonlyPaths = isReviewer
      ? ["**"]
      : readonlyRaw.length > 0
        ? readonlyRaw
        : [...DEFAULT_PROTECTED_READONLY_PATHS];
    const authorModel = getStringFlag(rest, "--author-model");

    const modelPassThrough = assessModelPassThrough({
      driver: driverName,
      agent,
      ...(model ? { requestedModel: model } : {}),
      ...(effort ? { effort } : {}),
    });

    if (
      strictModel &&
      modelPassThrough.requestedModel &&
      !modelPassThrough.modelApplied
    ) {
      const errorMsg = `Strict model pass-through (--strict-model) rejected dispatch: agent '${agent}' on driver '${driverName}' cannot pass through requested model '${modelPassThrough.requestedModel}'. Switch to a model-flag-capable agent (e.g. antigravity/claude/codex) or omit --strict-model.`;
      out(
        JSON.stringify(
          {
            ok: false,
            ...(dryRun ? { dryRun: true } : {}),
            strictModel: true,
            driver: driverName,
            agent,
            requestedModel: modelPassThrough.requestedModel,
            modelApplied: false,
            effectiveModelNote: modelPassThrough.effectiveModelNote,
            warnings: modelPassThrough.warnings,
            ...(isReviewer
              ? {
                  crossFamily: {
                    passed: false,
                    reason: errorMsg,
                  },
                }
              : {}),
            error: errorMsg,
          },
          null,
          2,
        ),
      );
      return 1;
    }

    if (isAsync && driverName === "direct-cli") {
      const errorMsg =
        "Non-blocking async dispatch (--async) is only supported with driver 'orca'; 'direct-cli' requires synchronous execution.";
      out(
        JSON.stringify(
          {
            ok: false,
            ...(dryRun ? { dryRun: true } : {}),
            mode: "async",
            driver: driverName,
            agent,
            requestedModel: modelPassThrough.requestedModel,
            modelApplied: modelPassThrough.modelApplied,
            effectiveModelNote: modelPassThrough.effectiveModelNote,
            warnings: modelPassThrough.warnings,
            ...(isReviewer
              ? {
                  crossFamily: {
                    passed: false,
                    reason: errorMsg,
                  },
                }
              : {}),
            error: errorMsg,
          },
          null,
          2,
        ),
      );
      return 1;
    }

    if (isAsync && isReviewer) {
      const errorMsg =
        "Async dispatch (--async) is not permitted for adversarial reviewer leases because review receipt verification, headSha binding, and fuse accounting require synchronous completion (or explicit `urwork gate --stage review` after manual review).";
      out(
        JSON.stringify(
          {
            ok: false,
            ...(dryRun ? { dryRun: true } : {}),
            mode: "async",
            driver: driverName,
            agent,
            requestedModel: modelPassThrough.requestedModel,
            modelApplied: modelPassThrough.modelApplied,
            effectiveModelNote: modelPassThrough.effectiveModelNote,
            warnings: modelPassThrough.warnings,
            crossFamily: {
              passed: false,
              reason: errorMsg,
            },
            error: errorMsg,
          },
          null,
          2,
        ),
      );
      return 1;
    }

    if (isReviewer && !modelPassThrough.modelApplied) {
      const errorMsg =
        modelPassThrough.requestedModel === null
          ? `Reviewer dispatch requires a verified effective model family; no --model was provided for agent '${agent}' on driver '${driverName}' so cross-family separation cannot be enforced.`
          : `Reviewer dispatch requires a verified effective model family; agent '${agent}' on driver '${driverName}' ignores --model at launch so cross-family separation cannot be enforced. Use a model-flag-capable reviewer agent on driver 'orca' (e.g. codex/antigravity/claude).`;
      out(
        JSON.stringify(
          {
            ok: false,
            ...(dryRun ? { dryRun: true } : {}),
            driver: driverName,
            agent,
            requestedModel: modelPassThrough.requestedModel,
            modelApplied: false,
            effectiveModelNote: modelPassThrough.effectiveModelNote,
            warnings: modelPassThrough.warnings,
            crossFamily: {
              passed: false,
              reason: errorMsg,
            },
            error: errorMsg,
          },
          null,
          2,
        ),
      );
      return 1;
    }

    if (isSurgical) {
      if (isReviewer) {
        out(
          JSON.stringify(
            {
              ok: false,
              error:
                "Surgical unblock (--surgical) cannot be combined with a read-only reviewer lease.",
            },
            null,
            2,
          ),
        );
        return 1;
      }
      if (!taskId) {
        out(
          JSON.stringify(
            {
              ok: false,
              error:
                "Surgical unblock dispatch (--surgical) requires --task <id> so the 1-attempt-per-task cap is enforced.",
            },
            null,
            2,
          ),
        );
        return 1;
      }
      if (dryRun) {
        const existingFuse = readTaskFuseRecord(targetRepo, taskId);
        if (
          (existingFuse?.surgicalAttemptsUsed ?? 0) >=
          DEFAULT_MAX_SURGICAL_ATTEMPTS
        ) {
          out(
            JSON.stringify(
              {
                ok: false,
                dryRun: true,
                surgical: true,
                action: "needs_human",
                error: `Surgical unblock cap (${DEFAULT_MAX_SURGICAL_ATTEMPTS}) exhausted for task '${taskId}'; escalate to human.`,
                taskFuse: existingFuse,
              },
              null,
              2,
            ),
          );
          return 1;
        }
      }
    }

    if (isReviewer && !dryRun) {
      if (!reviewRef) {
        out(
          JSON.stringify(
            {
              ok: false,
              error:
                "Reviewer dispatch requires --review-ref <builder-commit-or-branch> so the reviewer inspects committed changes detached from baseRef.",
            },
            null,
            2,
          ),
        );
        return 1;
      }
      if (!authorModel || !model) {
        out(
          JSON.stringify(
            {
              ok: false,
              error:
                "Reviewer dispatch requires both --author-model and --model (fail-closed cross-family separation).",
            },
            null,
            2,
          ),
        );
        return 1;
      }
    }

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
      specFileArg && existsSync(resolve(targetRepo, specFileArg))
        ? readFileSync(resolve(targetRepo, specFileArg), "utf8")
        : (getStringFlag(rest, "--spec") ?? `Execute scoped work on branch ${branch}`);

    const handoffPath = resolve(targetRepo, ".urwork/HANDOFF.md");
    let handoffMd: string | undefined;
    if (isReviewer && reviewRef) {
      const refHandoff = readGitFileAtRef(targetRepo, reviewRef, ".urwork/HANDOFF.md");
      if (refHandoff.exists && refHandoff.content) {
        handoffMd = refHandoff.content;
      }
    }
    if (!handoffMd && existsSync(handoffPath)) {
      handoffMd = readFileSync(handoffPath, "utf8");
    }

    const leaseId = `lease-${Date.now()}`;
    const compiled = compileTaskBundle({
      leaseId,
      roleId: role,
      hierarchyLevel: isReviewer ? "adversarial-reviewer" : "builder",
      modelTier: isReviewer || isSurgical ? "tier-2" : "tier-3",
      principal: {
        id: isReviewer
          ? "urwork-reviewer"
          : resolvedRole.isPo
            ? "urwork-po"
            : "urwork-builder",
        gitName: isReviewer
          ? "urwork-reviewer"
          : resolvedRole.isPo
            ? "urwork-po"
            : "urwork-builder",
        gitEmail: isReviewer
          ? "reviewer@urwork.local"
          : resolvedRole.isPo
            ? "po@urwork.local"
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
            mode: isAsync ? "async" : "sync",
            strictModel,
            driver: driverName,
            repoRoot: targetRepo,
            baseRef,
            ...(reviewRef ? { reviewRef } : {}),
            branch,
            role,
            roleConfigSource: resolvedRole.source,
            ...(loadedTeam.exists ? { projectTeamPath: loadedTeam.path } : {}),
            isReviewer,
            surgical: isSurgical,
            level,
            skillId,
            agent,
            model: model ?? null,
            requestedModel: modelPassThrough.requestedModel,
            modelApplied: modelPassThrough.modelApplied,
            effectiveModelNote: modelPassThrough.effectiveModelNote,
            warnings: modelPassThrough.warnings,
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

    const surgicalFuseRecord =
      isSurgical && taskId
        ? (() => {
            const consumed = tryConsumeSurgicalAttempt(
              targetRepo,
              taskId,
              DEFAULT_MAX_SURGICAL_ATTEMPTS,
            );
            return consumed;
          })()
        : undefined;

    if (surgicalFuseRecord && !surgicalFuseRecord.ok) {
      out(
        JSON.stringify(
          {
            ok: false,
            surgical: true,
            action: "needs_human",
            error: `Surgical unblock cap (${DEFAULT_MAX_SURGICAL_ATTEMPTS}) exhausted for task '${taskId}'; escalate to human.`,
            taskFuse: surgicalFuseRecord.record,
          },
          null,
          2,
        ),
      );
      return 1;
    }

    // Best-effort mark any owner-dead leases without killing processes.
    try {
      reconcileOrphanLeases(targetRepo, { terminateOrphans: false });
    } catch {
      // Non-fatal on dispatch startup.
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
      ...(isReviewer && reviewRef ? { checkoutRef: reviewRef, detach: true } : {}),
    });

    if (driver instanceof OrcaDriver && refs.length > 0) {
      await driver.attachReferences(workspace, refs);
    }

    if (isAsync && driver instanceof OrcaDriver) {
      const started = await driver.startLeaseAsync(workspace, compiled.bundle, {
        maxAttemptsPerGate: 2,
        maxWallClockSec,
      });
      const gateCmdParts = [
        `urwork gate --stage post-build --repo ${quotePosixArg(started.worktreePath)} --state-repo ${quotePosixArg(targetRepo)} --base ${quotePosixArg(baseRef)}`,
      ];
      if (track) gateCmdParts.push(`--track ${quotePosixArg(track)}`);
      if (taskId) gateCmdParts.push(`--task ${quotePosixArg(taskId)}`);
      for (const p of writeAllowlist) {
        gateCmdParts.push(`--allow ${quotePosixArg(p)}`);
      }
      for (const p of readonlyPaths) {
        gateCmdParts.push(`--readonly ${quotePosixArg(p)}`);
      }
      const postCompletionGateCommand = gateCmdParts.join(" ");
      out(
        JSON.stringify(
          {
            ok: true,
            mode: "async",
            driver: "orca",
            governancePending: true,
            postCompletionGateCommand,
            ...(isSurgical ? { surgical: true } : {}),
            ...(surgicalFuseRecord?.ok
              ? { taskFuse: surgicalFuseRecord.record }
              : {}),
            leaseId: started.leaseId,
            dispatchId: started.dispatchId,
            runId: started.runId,
            role,
            roleConfigSource: resolvedRole.source,
            ...(loadedTeam.exists ? { projectTeamPath: loadedTeam.path } : {}),
            worktreePath: started.worktreePath,
            branch: started.branch,
            agent: started.agent,
            requestedModel: started.requestedModel,
            modelApplied: started.modelApplied,
            effectiveModelNote: started.effectiveModelNote,
            warnings: started.warnings,
            startedAt: started.startedAt,
            deadlineAt: started.deadlineAt,
            workspace,
            nextHint: `Worker started asynchronously in Orca (dispatchId=${started.dispatchId}). Orca completion is NOT a governance pass until '${postCompletionGateCommand}' passes. Inspect status with 'orca orchestration worker-show --dispatch ${started.dispatchId} --environment ${environment} --json' or await Orca worker_done notification.`,
          },
          null,
          2,
        ),
      );
      return 0;
    }

    const expectedHeadSha = isReviewer ? getHeadSha(workspace.worktreePath) : undefined;
    const expectedSpecHash = computeContentHash(specSlice);
    const expectedHandoffHash = handoffMd ? computeContentHash(handoffMd) : undefined;

    const handleSignal = () => {
      void driver.abortLease(leaseId);
    };
    process.once("SIGINT", handleSignal);
    process.once("SIGTERM", handleSignal);

    let leaseResult;
    try {
      leaseResult = await driver.runLease(workspace, compiled.bundle, {
        maxAttemptsPerGate: 2,
        maxWallClockSec,
      });
    } finally {
      process.off("SIGINT", handleSignal);
      process.off("SIGTERM", handleSignal);
    }

    if (isReviewer) {
      const reviewReport = verifyWorkspaceReview({
        worktreePath: workspace.worktreePath,
        baseRef,
        ...(expectedHeadSha ? { expectedHeadSha } : {}),
        level,
        ...(leaseResult.stdoutTail ? { rawReceiptText: leaseResult.stdoutTail } : {}),
        receiptFilePath: resolve(workspace.worktreePath, ".urwork/reviews/receipt.json"),
        ...(specFileArg ? { specPath: specFileArg } : {}),
        specContent: specSlice,
        expectedSpecHash,
        ...(expectedHandoffHash ? { expectedHandoffHash } : {}),
        ...(handoffMd ? { handoffContent: handoffMd } : {}),
        ...(authorModel ? { authorModel } : {}),
        ...(model ? { reviewerModel: model } : {}),
        persistToPath: resolve(targetRepo, ".urwork/state/reviews", `${leaseId}.json`),
      });

      const taskFuse = taskId
        ? recordTaskFuseOutcome(targetRepo, {
            taskId,
            outcome: reviewReport.verification.outcome,
          })
        : undefined;
      const fuseDecision =
        taskFuse && reviewReport.verification.outcome === "author_rejected"
          ? decideFuseTransition({
              failureKind: "review_reject",
              consecutiveFailures: taskFuse.consecutiveFailures,
              surgicalAttemptsUsed: taskFuse.surgicalAttemptsUsed,
            })
          : undefined;

      const ok = leaseResult.exitCode === 0 && reviewReport.verification.reviewApproved;
      out(
        JSON.stringify(
          {
            ok,
            mode: "sync",
            driver: driverName,
            role,
            roleConfigSource: resolvedRole.source,
            ...(loadedTeam.exists ? { projectTeamPath: loadedTeam.path } : {}),
            requestedModel: modelPassThrough.requestedModel,
            modelApplied: modelPassThrough.modelApplied,
            effectiveModelNote: modelPassThrough.effectiveModelNote,
            warnings: modelPassThrough.warnings,
            outcome: reviewReport.verification.outcome,
            workspace,
            leaseResult,
            reviewReport,
            ...(taskFuse ? { taskFuse } : {}),
            ...(fuseDecision ? { fuseDecision } : {}),
          },
          null,
          2,
        ),
      );
      return reviewReport.verification.outcome === "approved" && leaseResult.exitCode === 0
        ? 0
        : reviewReport.verification.outcome === "reviewer_fault"
          ? 2
          : 1;
    }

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
          mode: "sync",
          driver: driverName,
          role,
          roleConfigSource: resolvedRole.source,
          ...(loadedTeam.exists ? { projectTeamPath: loadedTeam.path } : {}),
          requestedModel: modelPassThrough.requestedModel,
          modelApplied: modelPassThrough.modelApplied,
          effectiveModelNote: modelPassThrough.effectiveModelNote,
          warnings: modelPassThrough.warnings,
          ...(isSurgical ? { surgical: true } : {}),
          ...(surgicalFuseRecord?.ok
            ? { taskFuse: surgicalFuseRecord.record }
            : {}),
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

  if (cmd === "uninstall") {
    let dryRun = false;
    let yes = false;
    let purgeGiteaData = false;
    let skipGitea = false;
    let homeFlag: string | undefined;
    let botsDirFlag: string | undefined;
    let repoFlag: string | undefined;
    let envFlag: string | undefined;
    let binFlag: string | undefined;

    const valueFlags = new Set([
      "--home",
      "--bots-dir",
      "--repo",
      "--env",
      "--bin",
    ]);

    const assignValueFlag = (flag: string, value: string): void => {
      if (flag === "--home") homeFlag = value;
      else if (flag === "--bots-dir") botsDirFlag = value;
      else if (flag === "--repo") repoFlag = value;
      else if (flag === "--env") envFlag = value;
      else if (flag === "--bin") binFlag = value;
    };

    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === undefined) continue;
      if (token.length === 0) {
        err("Unexpected empty argument for uninstall.");
        return 1;
      }
      if (token === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (token === "--yes" || token === "-y") {
        yes = true;
        continue;
      }
      if (token === "--purge-gitea-data") {
        purgeGiteaData = true;
        continue;
      }
      if (token === "--skip-gitea") {
        skipGitea = true;
        continue;
      }

      if (valueFlags.has(token)) {
        const next = rest[i + 1];
        if (
          next === undefined ||
          next.trim().length === 0 ||
          next.startsWith("-")
        ) {
          err(`Flag '${token}' requires a non-empty value.`);
          return 1;
        }
        assignValueFlag(token, next.trim());
        i += 1;
        continue;
      }

      const eqIdx = token.indexOf("=");
      if (eqIdx > 0) {
        const flagName = token.slice(0, eqIdx);
        const flagVal = token.slice(eqIdx + 1).trim();
        if (valueFlags.has(flagName)) {
          if (flagVal.length === 0) {
            err(`Flag '${flagName}' requires a non-empty value.`);
            return 1;
          }
          assignValueFlag(flagName, flagVal);
          continue;
        }
      }

      if (token.startsWith("-")) {
        err(`Unknown flag for uninstall: '${token}'`);
      } else {
        err(`Unexpected positional argument for uninstall: '${token}'`);
      }
      return 1;
    }

    const isInteractive =
      !yes &&
      !dryRun &&
      (ctx.isTTY ??
        (Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY)));

    if (!dryRun && !yes && !isInteractive) {
      err(
        "Refusing to run destructive uninstall in non-interactive mode without --yes. Re-run with --dry-run to preview or --yes to execute.",
      );
      return 1;
    }

    const targetRepo = resolve(repoFlag ?? repoRoot);
    const baseOpts = {
      repoRoot: targetRepo,
      ...(homeFlag !== undefined ? { urworkHome: homeFlag } : {}),
      ...(botsDirFlag !== undefined ? { orcaBotsDir: botsDirFlag } : {}),
      ...(envFlag !== undefined ? { environment: envFlag } : {}),
      ...(binFlag !== undefined ? { orcaBin: binFlag } : {}),
      skipGitea,
      ...(ctx.orcaRunner ? { orcaRunner: ctx.orcaRunner } : {}),
      ...(ctx.dockerRunner ? { dockerRunner: ctx.dockerRunner } : {}),
      ...(ctx.env ? { env: ctx.env } : {}),
    };

    try {
      if (dryRun) {
        const report = await uninstallUrwork({
          ...baseOpts,
          dryRun: true,
          purgeGiteaData,
        });
        out(JSON.stringify(report, null, 2));
        return report.ok ? 0 : 1;
      }

      if (isInteractive) {
        const preview = await uninstallUrwork({
          ...baseOpts,
          dryRun: true,
          purgeGiteaData: false,
        });
        const tui = new TuiSession({
          input: ctx.input ?? process.stdin,
          output: ctx.output ?? process.stdout,
        });
        try {
          const botSummary =
            preview.orca.bots.length > 0
              ? preview.orca.bots
                  .map(
                    (b) =>
                      `${b.botName} (${b.isLiveBot ? "live·仅解绑" : "pre-staged"})`,
                  )
                  .join(", ")
              : "无";
          const autoSummary =
            preview.orca.automations.length > 0
              ? preview.orca.automations.map((a) => a.name).join(", ")
              : "无";
          const repoSummary =
            preview.repos.length > 0
              ? preview.repos
                  .map((r) => `${r.repoRoot} (${r.plannedPaths.length} 项)`)
                  .join("; ")
              : "无";
          tui.box("urwork 卸载预览 (Uninstall Preview)", [
            `URWORK_HOME : ${preview.urworkHome}`,
            `Gitea       : ${preview.gitea.action}${preview.gitea.baseUrl ? ` (${preview.gitea.baseUrl})` : ""}`,
            `Orca Bots   : ${botSummary}`,
            `Automations : ${autoSummary}`,
            `Repos       : ${repoSummary}`,
            `Home 清理   : ${preview.homeCleanup.plannedPaths.length} 项`,
          ]);

          const confirmed = await tui.confirm({
            message:
              "确认执行 urwork 卸载（默认保留本地 Gitea 数据卷与已注册 Orca Bot）?",
            defaultValue: false,
          });
          if (!confirmed) {
            tui.writeLine("已取消 urwork 卸载，未执行任何变更。");
            return 0;
          }

          const report = await uninstallUrwork({
            ...baseOpts,
            dryRun: false,
            purgeGiteaData: false,
            confirmPurgeGiteaData: async (info) => {
              tui.writeLine("");
              tui.writeLine(
                tui.style.yellow(
                  `[警告] 即将停止本地 Gitea 容器 '${info.containerName}'。若继续删除 Docker 数据卷 (${info.volumes.join(", ")})，所有本地 Gitea 仓库、Issue、PR 与用户数据将被永久销毁且不可恢复。`,
                ),
              );
              const answer = await tui.text({
                message: `如需同时永久删除本地 Gitea 数据卷请输入 '${URWORK_GITEA_PURGE_CONFIRM_PHRASE}'（直接回车保留数据）`,
                defaultValue: "",
                preserveWhitespace: true,
              });
              return answer === URWORK_GITEA_PURGE_CONFIRM_PHRASE;
            },
          });

          const cleanedRepoItems = report.repos.reduce(
            (sum, r) => sum + r.removedPaths.length,
            0,
          );
          tui.writeLine("");
          tui.box("urwork 卸载结果 (Uninstall Summary)", [
            `状态        : ${report.ok ? "完成" : "部分失败"}`,
            `Gitea       : ${report.gitea.action} (volumesPurged=${report.gitea.volumesPurged})`,
            `Orca Bots   : 处理 ${report.orca.bots.length} 个`,
            `Automations : 处理 ${report.orca.automations.length} 个`,
            `Repo 清理   : 已移除 ${cleanedRepoItems} 项`,
            `Home 清理   : 已移除 ${report.homeCleanup.removedPaths.length} 项`,
          ]);
          if (report.warnings.length > 0) {
            tui.writeLine(tui.style.yellow("Warnings:"));
            for (const w of report.warnings) {
              tui.writeLine(`  - ${w}`);
            }
          }
          if (report.manualActions.length > 0) {
            tui.writeLine(tui.style.cyan("Manual Actions:"));
            for (const m of report.manualActions) {
              tui.writeLine(`  - ${m}`);
            }
          }
          return report.ok ? 0 : 1;
        } catch (tuiErr) {
          if (tuiErr instanceof TuiCancelledError) {
            tui.writeLine("已取消 urwork 卸载，未执行任何变更。");
            return 0;
          }
          throw tuiErr;
        } finally {
          tui.close();
        }
      }

      const report = await uninstallUrwork({
        ...baseOpts,
        dryRun: false,
        purgeGiteaData,
      });
      out(JSON.stringify(report, null, 2));
      return report.ok ? 0 : 1;
    } catch (uninstallErr) {
      err(
        uninstallErr instanceof Error
          ? uninstallErr.message
          : String(uninstallErr),
      );
      return 1;
    }
  }

  if (cmd === "project") {
    const sub = rest[0];
    const subArgs = rest.slice(1);
    if (sub !== "draft" && sub !== "init") {
      err("Usage: urwork project <draft|init> [options]");
      return 1;
    }

    if (sub === "draft") {
      let repoFlag: string | undefined;
      let homeFlag: string | undefined;
      let projectIdFlag: string | undefined;
      let domainFlag: string | undefined;
      let envFlag: string | undefined;
      let binFlag: string | undefined;
      let noProbeOrca = false;

      const valueFlags = new Set([
        "--repo",
        "--home",
        "--project-id",
        "--domain",
        "--env",
        "--bin",
      ]);

      const assignFlag = (flag: string, value: string): void => {
        if (flag === "--repo") repoFlag = value;
        else if (flag === "--home") homeFlag = value;
        else if (flag === "--project-id") projectIdFlag = value;
        else if (flag === "--domain") domainFlag = value;
        else if (flag === "--env") envFlag = value;
        else if (flag === "--bin") binFlag = value;
      };

      for (let i = 0; i < subArgs.length; i += 1) {
        const token = subArgs[i];
        if (token === undefined) continue;
        if (token.length === 0) {
          err("Unexpected empty argument for project draft.");
          return 1;
        }
        if (token === "--no-probe-orca") {
          noProbeOrca = true;
          continue;
        }
        if (valueFlags.has(token)) {
          const next = subArgs[i + 1];
          if (
            next === undefined ||
            next.trim().length === 0 ||
            next.startsWith("-")
          ) {
            err(`Flag '${token}' requires a non-empty value.`);
            return 1;
          }
          assignFlag(token, next.trim());
          i += 1;
          continue;
        }
        const eqIdx = token.indexOf("=");
        if (eqIdx > 0) {
          const flagName = token.slice(0, eqIdx);
          const flagVal = token.slice(eqIdx + 1).trim();
          if (valueFlags.has(flagName)) {
            if (flagVal.length === 0 || flagVal.startsWith("-")) {
              err(`Flag '${flagName}' requires a non-empty value.`);
              return 1;
            }
            assignFlag(flagName, flagVal);
            continue;
          }
        }
        if (token.startsWith("-")) {
          err(`Unknown flag for project draft: '${token}'`);
        } else {
          err(`Unexpected positional argument for project draft: '${token}'`);
        }
        return 1;
      }

      const draft = await buildProjectOnboardingDraft({
        repoRoot: resolve(repoFlag ?? repoRoot),
        ...(homeFlag !== undefined ? { urworkHome: homeFlag } : {}),
        ...(projectIdFlag !== undefined ? { projectId: projectIdFlag } : {}),
        ...(domainFlag !== undefined
          ? { domainOverride: domainFlag as DomainId }
          : {}),
        ...(envFlag !== undefined ? { environment: envFlag } : {}),
        ...(binFlag !== undefined ? { orcaBin: binFlag } : {}),
        ...(ctx.orcaRunner ? { orcaRunner: ctx.orcaRunner } : {}),
        probeOrca: !noProbeOrca,
      });
      out(JSON.stringify(draft, null, 2));
      return draft.ok ? 0 : 1;
    }

    // sub === "init"
    let repoFlag: string | undefined;
    let homeFlag: string | undefined;
    let teamFileFlag: string | undefined;
    let projectIdFlag: string | undefined;
    let projectNameFlag: string | undefined;
    let domainFlag: string | undefined;
    let agentsFileFlag: string | undefined;
    let dryRun = false;
    let force = false;
    let aliasesProvided = false;
    const aliases: string[] = [];

    const valueFlags = new Set([
      "--repo",
      "--home",
      "--team-file",
      "--project-id",
      "--project-name",
      "--alias",
      "--domain",
      "--agents-file",
    ]);

    const assignFlag = (flag: string, value: string): void => {
      if (flag === "--repo") repoFlag = value;
      else if (flag === "--home") homeFlag = value;
      else if (flag === "--team-file") teamFileFlag = value;
      else if (flag === "--project-id") projectIdFlag = value;
      else if (flag === "--project-name") projectNameFlag = value;
      else if (flag === "--domain") domainFlag = value;
      else if (flag === "--agents-file") agentsFileFlag = value;
      else if (flag === "--alias") {
        aliasesProvided = true;
        aliases.push(
          ...value
            .split(",")
            .map((a) => a.trim())
            .filter(Boolean),
        );
      }
    };

    for (let i = 0; i < subArgs.length; i += 1) {
      const token = subArgs[i];
      if (token === undefined) continue;
      if (token.length === 0) {
        err("Unexpected empty argument for project init.");
        return 1;
      }
      if (token === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (token === "--force") {
        force = true;
        continue;
      }
      if (valueFlags.has(token)) {
        const next = subArgs[i + 1];
        if (
          next === undefined ||
          next.trim().length === 0 ||
          next.startsWith("-")
        ) {
          err(`Flag '${token}' requires a non-empty value.`);
          return 1;
        }
        assignFlag(token, next.trim());
        i += 1;
        continue;
      }
      const eqIdx = token.indexOf("=");
      if (eqIdx > 0) {
        const flagName = token.slice(0, eqIdx);
        const flagVal = token.slice(eqIdx + 1).trim();
        if (valueFlags.has(flagName)) {
          if (flagVal.length === 0 || flagVal.startsWith("-")) {
            err(`Flag '${flagName}' requires a non-empty value.`);
            return 1;
          }
          assignFlag(flagName, flagVal);
          continue;
        }
      }
      if (token.startsWith("-")) {
        err(`Unknown flag for project init: '${token}'`);
      } else {
        err(`Unexpected positional argument for project init: '${token}'`);
      }
      return 1;
    }

    const readRegularInputFile = (
      rawPath: string,
      flagName: string,
    ): { readonly ok: true; readonly content: string } | { readonly ok: false; readonly error: string } => {
      const absPath = resolve(rawPath);
      try {
        const stat = lstatSync(absPath);
        if (stat.isSymbolicLink()) {
          return {
            ok: false,
            error: `Refusing to read symlinked ${flagName} at '${absPath}'`,
          };
        }
        if (!stat.isFile()) {
          return {
            ok: false,
            error: `Expected ${flagName} to be a regular file at '${absPath}'`,
          };
        }
        return { ok: true, content: readFileSync(absPath, "utf8") };
      } catch (readErr) {
        return {
          ok: false,
          error: `Failed to read ${flagName} '${absPath}': ${readErr instanceof Error ? readErr.message : String(readErr)}`,
        };
      }
    };

    let teamConfig: ProjectTeamConfig | undefined;
    if (teamFileFlag !== undefined) {
      const fileRead = readRegularInputFile(teamFileFlag, "--team-file");
      if (!fileRead.ok) {
        out(JSON.stringify({ ok: false, error: fileRead.error }, null, 2));
        return 1;
      }
      try {
        const parsed = JSON.parse(fileRead.content) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          out(
            JSON.stringify(
              {
                ok: false,
                error: `Malformed --team-file JSON at '${resolve(teamFileFlag)}': expected a JSON object`,
              },
              null,
              2,
            ),
          );
          return 1;
        }
        teamConfig = parsed as ProjectTeamConfig;
      } catch (parseErr) {
        out(
          JSON.stringify(
            {
              ok: false,
              error: `Failed to parse --team-file JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
            },
            null,
            2,
          ),
        );
        return 1;
      }
    }

    let agentsMdContent: string | undefined;
    if (agentsFileFlag !== undefined) {
      const fileRead = readRegularInputFile(agentsFileFlag, "--agents-file");
      if (!fileRead.ok) {
        out(JSON.stringify({ ok: false, error: fileRead.error }, null, 2));
        return 1;
      }
      agentsMdContent = fileRead.content;
    }

    const res = initializeProjectTeam({
      repoRoot: resolve(repoFlag ?? repoRoot),
      ...(homeFlag !== undefined ? { urworkHome: homeFlag } : {}),
      ...(teamConfig !== undefined ? { teamConfig } : {}),
      ...(projectIdFlag !== undefined ? { projectId: projectIdFlag } : {}),
      ...(projectNameFlag !== undefined
        ? { projectName: projectNameFlag }
        : {}),
      ...(aliasesProvided ? { aliases } : {}),
      ...(domainFlag !== undefined
        ? { domainOverride: domainFlag as DomainId }
        : {}),
      ...(agentsMdContent !== undefined ? { agentsMdContent } : {}),
      force,
      dryRun,
    });
    out(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  err(`Unknown command: ${cmd}`);
  err(
    "Usage: urwork <tui|config|init|status|roles|scan|intake|gate|check-family|ledger|forge|project|route|orca|compile|install|uninstall|dispatch|attach|cleanup> [options]",
  );
  return 1;
}
