import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  checkCrossFamily,
  compileGovernanceProjection,
  evaluateIntake,
  evaluateUpgradeFuse,
  validateWriteScope,
  verifyCompiledProjectionHash,
  type DomainId,
  type EvolutionLedgerEntry,
  type ExecutionTrack,
  type GovernanceRoleId,
  type IntakeQuadrant,
  type TriageLevel,
} from "@urwork/core";
import {
  GiteaForgeAdapter,
  STANDARD_URWORK_LABELS,
  appendEvolutionLedger,
  defaultUrworkMilestones,
  getChangedFiles,
  loadIntakeConfig,
  loadRoleHubManifest,
  readLeaseState,
  readSafeRelativeFile,
  scanRepoCharter,
} from "@urwork/runtime";
import { URWORK_MCP_TOOLS } from "./mcp-catalog.ts";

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

function formatRuntimeSnapshot(repoRoot: string): string {
  const state = readLeaseState(repoRoot);
  const entries = Object.values(state.leases);
  const running = entries.filter((l) => l.status === "running");
  const lines = [
    `## Runtime Snapshot (${new Date().toISOString()})`,
    `- Active leases: ${running.length}`,
    `- Total recorded leases: ${entries.length}`,
  ];
  for (const lease of running.slice(0, 10)) {
    lines.push(
      `  - ${lease.leaseId} (${lease.roleId}) @ ${lease.branch} [pid=${lease.pid ?? "n/a"}]`,
    );
  }
  return lines.join("\n");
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

  const cmd = argv[0] ?? "status";
  const rest = argv.slice(1);

  if (cmd === "status") {
    const manifest = loadRoleHubManifest(roleHubDir);
    const govRoles =
      manifest.governance?.roles.map((r) => r.id).join(", ") ?? "none";
    out("urwork v0.1.0 — PMO-as-Code (Option C microkernel + Gitea base)");
    out(`Repo Root  : ${repoRoot}`);
    out(
      `Role Hub   : v${manifest.hubVersion} (governance: [${govRoles}]; domains: ${manifest.domains.map((d) => d.id).join(", ")})`,
    );
    out(`Commands   : ${URWORK_MCP_TOOLS.map((t) => t.command).join(", ")}`);
    out(
      "Runtime    : git-worktree (ready), direct-cli (ready), forge:gitea (ready), orca (skeleton)",
    );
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
    if (sub !== "init") {
      err(
        "Usage: urwork forge init --url <giteaUrl> --owner <owner> --repo <repo> [--release <title>]",
      );
      return 1;
    }

    const baseUrl =
      getStringFlag(subArgs, "--url") ?? process.env.URWORK_GITEA_URL;
    const owner = getStringFlag(subArgs, "--owner");
    const repo = getStringFlag(subArgs, "--repo");
    const token =
      getStringFlag(subArgs, "--token") ?? process.env.URWORK_GITEA_TOKEN;
    const activeRelease =
      getStringFlag(subArgs, "--release") ?? "Release v0.1 (Active)";

    if (!baseUrl || !owner || !repo || !token) {
      err(
        "Missing required forge parameters (--url / URWORK_GITEA_URL, --owner, --repo, and --token / URWORK_GITEA_TOKEN)",
      );
      return 1;
    }

    const adapter = new GiteaForgeAdapter({ baseUrl, owner, repo, token });
    await adapter.ensureLabels(STANDARD_URWORK_LABELS);
    const milestones = await adapter.ensureMilestones(
      defaultUrworkMilestones(activeRelease),
    );
    out(
      JSON.stringify(
        {
          ok: true,
          provider: "gitea",
          baseUrl,
          owner,
          repo,
          labelsEnsured: STANDARD_URWORK_LABELS.length,
          milestones,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (cmd === "compile") {
    const target = getStringFlag(rest, "--target") ?? "orca";
    if (target !== "orca") {
      err(`Unsupported compile target: ${target} (only 'orca' is supported)`);
      return 1;
    }

    const outDir = resolve(
      getStringFlag(rest, "--out") ?? resolve(repoRoot, "dist/orca"),
    );
    const checkOnly = rest.includes("--check");
    const manifest = loadRoleHubManifest(roleHubDir);
    const roles: readonly GovernanceRoleId[] = manifest.governance
      ? manifest.governance.roles.map((r) => r.id)
      : ["advisor", "lead", "pmo"];

    if (checkOnly) {
      const results = roles.map((role) => {
        const memPath = resolve(outDir, "bots", role, "MEMORY.md");
        if (!existsSync(memPath)) {
          return { role, valid: false, reason: `Missing ${memPath}` };
        }
        const check = verifyCompiledProjectionHash(readFileSync(memPath, "utf8"));
        return { role, ...check };
      });
      const allValid = results.every((r) => r.valid);
      out(JSON.stringify({ ok: allValid, outDir, results }, null, 2));
      return allValid ? 0 : 1;
    }

    const intakeConfigPath =
      manifest.governance?.configFile ?? "governance/intake.config.json";
    const intakeConfigJson = existsSync(resolve(roleHubDir, intakeConfigPath))
      ? readSafeRelativeFile(roleHubDir, intakeConfigPath)
      : undefined;
    const runtimeSnapshot = formatRuntimeSnapshot(repoRoot);

    const written: { readonly role: GovernanceRoleId; readonly dir: string; readonly hash: string }[] = [];
    for (const role of roles) {
      const roleEntry = manifest.governance?.roles.find((r) => r.id === role);
      const soulRel = roleEntry?.soulFile ?? `governance/${role}/SOUL.md`;
      const soulContent = readSafeRelativeFile(roleHubDir, soulRel);
      const projection = compileGovernanceProjection({
        role,
        soulContent,
        ...(role === "lead" && intakeConfigJson
          ? { intakeConfigJson }
          : {}),
        runtimeSnapshot,
      });
      const botDir = resolve(outDir, "bots", role);
      mkdirSync(botDir, { recursive: true });
      writeFileSync(resolve(botDir, "SOUL.md"), projection.soulMd, "utf8");
      writeFileSync(resolve(botDir, "MEMORY.md"), projection.memoryMd, "utf8");
      written.push({ role, dir: botDir, hash: projection.contentHash });
    }

    out(JSON.stringify({ ok: true, target: "orca", outDir, bots: written }, null, 2));
    return 0;
  }

  err(`Unknown command: ${cmd}`);
  err(
    "Usage: urwork <status|roles|scan|intake|gate|check-family|ledger|forge|compile> [options]",
  );
  return 1;
}
