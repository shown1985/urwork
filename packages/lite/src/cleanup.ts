import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import {
  DEFAULT_PR_BASE_BRANCH,
  isValidGitBranchRef,
} from "./config.ts";
import {
  defaultCommandRunner,
  getPullRequestStatus,
  inspectPathNoSymlink,
  loadOptionalLiteConfig,
  redactSecrets,
} from "./forge.ts";
import type {
  LiteCommandRunner,
  LiteFetchFn,
  LiteForgeFailure,
  LiteOperationResult,
  LitePrStatusResult,
} from "./forge.ts";

export type LiteCleanupStage = "task" | "feature";

export interface LiteCleanupOptions {
  readonly stage: string;
  readonly worktreePath: string;
  readonly cwd: string;
  readonly into?: string;
  readonly prNumber?: number | string;
  readonly abandoned?: boolean;
  readonly configPath?: string;
  readonly repoDir?: string;
  readonly syncMain?: boolean;
  readonly gitOnly?: boolean;
  readonly orcaBin?: string;
  readonly dryRun?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: LiteFetchFn;
  readonly commandRunner?: LiteCommandRunner;
}

export interface LiteCleanupGates {
  readonly isLinkedWorktree: boolean;
  readonly cleanWorkingTree: boolean;
  readonly mergedIntoTarget?: boolean;
  readonly prMergedOrAbandoned?: boolean;
}

export interface LiteCleanupSuccess {
  readonly stage: LiteCleanupStage;
  readonly dryRun: boolean;
  readonly removed: boolean;
  readonly mode: "orca" | "git-only";
  readonly worktree: string;
  readonly mainRepo: string;
  readonly branch?: string;
  readonly headSha: string;
  readonly into?: string;
  readonly abandoned?: boolean;
  readonly prStatus?: LitePrStatusResult;
  readonly mainSyncHint?: string;
  readonly mainSynced?: boolean;
  readonly gates: LiteCleanupGates;
}

const VALID_STAGES = new Set<string>(["task", "feature"]);

function resolveDefaultOrcaBin(
  explicitBin: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (explicitBin !== undefined && explicitBin.trim().length > 0) {
    return explicitBin.trim();
  }
  const envBin = env["ORCA_CLI_COMMAND"];
  if (envBin !== undefined && envBin.trim().length > 0) {
    return envBin.trim();
  }
  return "orca";
}

function parsePositiveInt(raw: number | string): number | undefined {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 1 ? raw : undefined;
  }
  if (!/^\d+$/.test(raw)) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

async function inspectLinkedWorktree(opts: {
  readonly worktreePath: string;
  readonly cwd: string;
  readonly runner: LiteCommandRunner;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<
  | {
      readonly ok: true;
      readonly realWorktree: string;
      readonly mainRepo: string;
      readonly branch?: string;
      readonly headSha: string;
    }
  | LiteForgeFailure
> {
  const absWt = resolve(opts.cwd, opts.worktreePath);
  const info = inspectPathNoSymlink(absWt);
  if (info.error !== undefined) {
    return { ok: false, error: info.error };
  }
  if (info.isSymlink) {
    return {
      ok: false,
      error: `Refusing to operate on symlinked worktree path: ${absWt}`,
    };
  }
  if (!info.exists) {
    return {
      ok: false,
      error: `Worktree directory does not exist: ${absWt}`,
    };
  }
  if (!info.isDirectory) {
    return {
      ok: false,
      error: `Target --worktree path is not a directory: ${absWt}`,
    };
  }

  let realWorktree: string;
  try {
    realWorktree = realpathSync(absWt);
  } catch (err) {
    return {
      ok: false,
      error: `Failed to resolve realpath for '${absWt}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const topRes = await opts.runner(
    "git",
    ["-C", realWorktree, "rev-parse", "--show-toplevel"],
    { env: opts.env },
  );
  if (topRes.exitCode !== 0) {
    return {
      ok: false,
      error: `Path is not a git worktree: ${realWorktree}`,
    };
  }
  let realTop: string;
  try {
    realTop = realpathSync(topRes.stdout.trim());
  } catch {
    realTop = resolve(topRes.stdout.trim());
  }
  if (realTop !== realWorktree) {
    return {
      ok: false,
      error: `Target --worktree must be the git worktree root directory (expected '${realTop}', received '${realWorktree}')`,
    };
  }

  const gitDirRes = await opts.runner(
    "git",
    ["-C", realWorktree, "rev-parse", "--git-dir"],
    { env: opts.env },
  );
  const commonDirRes = await opts.runner(
    "git",
    ["-C", realWorktree, "rev-parse", "--git-common-dir"],
    { env: opts.env },
  );
  if (gitDirRes.exitCode !== 0 || commonDirRes.exitCode !== 0) {
    return {
      ok: false,
      error: `Failed to inspect git worktree metadata for '${realWorktree}'`,
    };
  }

  const rawGitDir = resolve(realWorktree, gitDirRes.stdout.trim());
  const rawCommonDir = resolve(realWorktree, commonDirRes.stdout.trim());
  let realGitDir: string;
  let realCommonDir: string;
  try {
    realGitDir = realpathSync(rawGitDir);
    realCommonDir = realpathSync(rawCommonDir);
  } catch (err) {
    return {
      ok: false,
      error: `Failed to resolve git metadata paths: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (realGitDir === realCommonDir) {
    return {
      ok: false,
      error: `Refusing to remove primary/main git worktree: ${realWorktree}`,
    };
  }

  const mainRepo = resolve(realCommonDir, "..");

  const headRes = await opts.runner(
    "git",
    ["-C", realWorktree, "rev-parse", "HEAD"],
    { env: opts.env },
  );
  if (headRes.exitCode !== 0 || headRes.stdout.trim().length === 0) {
    return {
      ok: false,
      error: `Failed to resolve HEAD commit for worktree '${realWorktree}'`,
    };
  }
  const headSha = headRes.stdout.trim();

  const branchRes = await opts.runner(
    "git",
    ["-C", realWorktree, "rev-parse", "--abbrev-ref", "HEAD"],
    { env: opts.env },
  );
  const rawBranch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "";
  const branch = rawBranch.length > 0 && rawBranch !== "HEAD" ? rawBranch : undefined;

  return {
    ok: true,
    realWorktree,
    mainRepo,
    ...(branch !== undefined ? { branch } : {}),
    headSha,
  };
}

export async function cleanupWorktree(
  opts: LiteCleanupOptions,
): Promise<LiteOperationResult<LiteCleanupSuccess>> {
  if (!VALID_STAGES.has(opts.stage)) {
    return {
      ok: false,
      error: `Invalid cleanup --stage '${opts.stage}': must be 'task' or 'feature'`,
    };
  }
  const stage = opts.stage as LiteCleanupStage;

  if (typeof opts.worktreePath !== "string" || opts.worktreePath.trim().length === 0) {
    return { ok: false, error: "Flag '--worktree' is required" };
  }

  const env = opts.env ?? process.env;
  const runner = opts.commandRunner ?? defaultCommandRunner;
  const fetchFn = opts.fetchFn ?? fetch;
  const dryRun = opts.dryRun === true;
  const gitOnly = opts.gitOnly === true;
  const mode: "orca" | "git-only" = gitOnly ? "git-only" : "orca";
  const orcaBin = resolveDefaultOrcaBin(opts.orcaBin, env);

  const inspected = await inspectLinkedWorktree({
    worktreePath: opts.worktreePath,
    cwd: opts.cwd,
    runner,
    env,
  });
  if (!inspected.ok) return inspected;

  const { realWorktree, mainRepo, branch, headSha } = inspected;

  // Check working tree cleanliness (shared hard gate for both stages).
  const statusRes = await runner(
    "git",
    ["-C", realWorktree, "status", "--porcelain"],
    { env },
  );
  if (statusRes.exitCode !== 0) {
    return {
      ok: false,
      error: `Failed to check worktree status: ${statusRes.stderr.trim() || "unknown error"}`,
    };
  }
  const isClean = statusRes.stdout.trim().length === 0;

  if (stage === "task") {
    if (opts.into === undefined || opts.into.trim().length === 0) {
      return {
        ok: false,
        error: "Cleanup stage 'task' requires --into <feature-branch>",
      };
    }
    const into = opts.into.trim();
    if (!isValidGitBranchRef(into)) {
      return {
        ok: false,
        error: `Invalid --into branch reference '${into}'`,
      };
    }
    if (
      into === "HEAD" ||
      (branch !== undefined && (into === branch || into === `refs/heads/${branch}`))
    ) {
      return {
        ok: false,
        error: `Target --into branch '${into}' cannot be the task worktree's own branch`,
      };
    }

    if (!isClean) {
      return {
        ok: false,
        error: `Refusing to remove dirty task worktree '${realWorktree}': commit or discard uncommitted changes first`,
        details: {
          stage: "task",
          worktree: realWorktree,
          gates: {
            isLinkedWorktree: true,
            cleanWorkingTree: false,
            mergedIntoTarget: false,
          },
        },
      };
    }

    const intoCheck = await runner(
      "git",
      ["-C", mainRepo, "rev-parse", "--verify", "--quiet", `${into}^{commit}`],
      { env },
    );
    if (intoCheck.exitCode !== 0) {
      return {
        ok: false,
        error: `Target --into branch '${into}' does not exist in repository '${mainRepo}'`,
      };
    }

    const ancestorCheck = await runner(
      "git",
      ["-C", mainRepo, "merge-base", "--is-ancestor", headSha, into],
      { env },
    );
    if (ancestorCheck.exitCode !== 0) {
      return {
        ok: false,
        error: `Refusing to remove unmerged task worktree '${realWorktree}': commit ${headSha} is not an ancestor of '${into}'`,
        details: {
          stage: "task",
          worktree: realWorktree,
          headSha,
          into,
          gates: {
            isLinkedWorktree: true,
            cleanWorkingTree: true,
            mergedIntoTarget: false,
          },
        },
      };
    }

    const gates: LiteCleanupGates = {
      isLinkedWorktree: true,
      cleanWorkingTree: true,
      mergedIntoTarget: true,
    };

    if (dryRun) {
      return {
        ok: true,
        stage: "task",
        dryRun: true,
        removed: false,
        mode,
        worktree: realWorktree,
        mainRepo,
        ...(branch !== undefined ? { branch } : {}),
        headSha,
        into,
        gates,
      };
    }

    if (!gitOnly) {
      const orcaRes = await runner(
        orcaBin,
        ["worktree", "rm", "--worktree", `path:${realWorktree}`, "--delete-branch", "--json"],
        { cwd: mainRepo, env },
      );
      if (orcaRes.exitCode !== 0) {
        return {
          ok: false,
          error: `Orca worktree removal failed: ${redactSecrets(orcaRes.stderr.trim() || orcaRes.stdout.trim(), [])}`,
          details: { stage: "task", worktree: realWorktree, gates },
        };
      }
    } else {
      const rmRes = await runner(
        "git",
        ["-C", mainRepo, "worktree", "remove", realWorktree],
        { env },
      );
      if (rmRes.exitCode !== 0) {
        return {
          ok: false,
          error: `git worktree remove failed: ${rmRes.stderr.trim() || rmRes.stdout.trim()}`,
          details: { stage: "task", worktree: realWorktree, gates },
        };
      }
      if (branch !== undefined) {
        // Try -d first; if mainRepo HEAD is on main while branch was merged into feature/<slug>,
        // fall back to -D because Gate 2 already verified branch HEAD is an ancestor of <into>.
        const delBranchRes = await runner(
          "git",
          ["-C", mainRepo, "branch", "-d", branch],
          { env },
        );
        if (delBranchRes.exitCode !== 0) {
          const forceBranchRes = await runner(
            "git",
            ["-C", mainRepo, "branch", "-D", branch],
            { env },
          );
          if (forceBranchRes.exitCode !== 0) {
            return {
              ok: false,
              error: `git branch delete '${branch}' failed: ${forceBranchRes.stderr.trim() || forceBranchRes.stdout.trim()}`,
              details: { stage: "task", worktree: realWorktree, branch, gates },
            };
          }
        }
      }
    }

    return {
      ok: true,
      stage: "task",
      dryRun: false,
      removed: true,
      mode,
      worktree: realWorktree,
      mainRepo,
      ...(branch !== undefined ? { branch } : {}),
      headSha,
      into,
      gates,
    };
  }

  // --- Stage "feature" ---
  const abandoned = opts.abandoned === true;
  const mainSyncHint = `git -C ${mainRepo} pull --ff-only`;

  if (opts.configPath !== undefined && opts.repoDir !== undefined) {
    return { ok: false, error: "Specify either --config or --repo, not both" };
  }

  let prStatus: LitePrStatusResult | undefined;
  if (!abandoned) {
    let prRef: string;
    if (opts.prNumber !== undefined) {
      const parsedPr = parsePositiveInt(opts.prNumber);
      if (parsedPr === undefined) {
        return {
          ok: false,
          error: `Flag '--pr' must be a positive integer, received '${String(opts.prNumber)}'`,
        };
      }
      prRef = String(parsedPr);
    } else if (branch !== undefined) {
      prRef = branch;
    } else {
      return {
        ok: false,
        error:
          "Feature worktree is on detached HEAD; pass --pr <number> or --abandoned",
      };
    }

    const statusResPr = await getPullRequestStatus({
      ref: prRef,
      cwd: opts.cwd,
      ...(opts.configPath !== undefined
        ? { configPath: opts.configPath }
        : { repoDir: opts.repoDir ?? mainRepo }),
      env,
      fetchFn,
      commandRunner: runner,
    });
    if (!statusResPr.ok) {
      return statusResPr;
    }
    prStatus = statusResPr;

    if (prStatus.state !== "merged") {
      return {
        ok: false,
        error: `Refusing to remove feature worktree '${realWorktree}': PR #${prStatus.number} is '${prStatus.state}' (must be 'merged', or pass --abandoned)`,
        details: {
          stage: "feature",
          worktree: realWorktree,
          prStatus,
          gates: {
            isLinkedWorktree: true,
            cleanWorkingTree: isClean,
            prMergedOrAbandoned: false,
          },
        },
      };
    }

    if (branch !== undefined && prStatus.headBranch !== branch) {
      return {
        ok: false,
        error: `Refusing to remove feature worktree '${realWorktree}': merged PR #${prStatus.number} head branch '${prStatus.headBranch}' does not match worktree branch '${branch}' (pass --abandoned to discard)`,
        details: {
          stage: "feature",
          worktree: realWorktree,
          branch,
          prStatus,
          gates: {
            isLinkedWorktree: true,
            cleanWorkingTree: isClean,
            prMergedOrAbandoned: false,
          },
        },
      };
    }

    const prHeadSha = prStatus.headSha.trim();
    if (prHeadSha.length === 0) {
      return {
        ok: false,
        error: `Refusing to remove feature worktree '${realWorktree}': merged PR #${prStatus.number} is missing head commit SHA (pass --abandoned to discard)`,
        details: {
          stage: "feature",
          worktree: realWorktree,
          headSha,
          prStatus,
          gates: {
            isLinkedWorktree: true,
            cleanWorkingTree: isClean,
            prMergedOrAbandoned: false,
          },
        },
      };
    }

    if (headSha.toLowerCase() !== prHeadSha.toLowerCase()) {
      const ancestorRes = await runner(
        "git",
        ["-C", mainRepo, "merge-base", "--is-ancestor", headSha, prHeadSha],
        { env },
      );
      if (ancestorRes.exitCode !== 0) {
        return {
          ok: false,
          error: `Refusing to remove feature worktree '${realWorktree}': local commit ${headSha} is not contained in merged PR #${prStatus.number} head ${prHeadSha} (pass --abandoned to discard unmerged local commits)`,
          details: {
            stage: "feature",
            worktree: realWorktree,
            headSha,
            prStatus,
            gates: {
              isLinkedWorktree: true,
              cleanWorkingTree: isClean,
              prMergedOrAbandoned: false,
            },
          },
        };
      }
    }
  }

  if (!isClean) {
    return {
      ok: false,
      error: `Refusing to remove dirty feature worktree '${realWorktree}': commit or discard uncommitted changes first`,
      details: {
        stage: "feature",
        worktree: realWorktree,
        ...(prStatus !== undefined ? { prStatus } : {}),
        gates: {
          isLinkedWorktree: true,
          cleanWorkingTree: false,
          prMergedOrAbandoned: true,
        },
      },
    };
  }

  const gates: LiteCleanupGates = {
    isLinkedWorktree: true,
    cleanWorkingTree: true,
    prMergedOrAbandoned: true,
  };

  if (dryRun) {
    return {
      ok: true,
      stage: "feature",
      dryRun: true,
      removed: false,
      mode,
      worktree: realWorktree,
      mainRepo,
      ...(branch !== undefined ? { branch } : {}),
      headSha,
      abandoned,
      ...(prStatus !== undefined ? { prStatus } : {}),
      mainSyncHint,
      mainSynced: false,
      gates,
    };
  }

  if (!gitOnly) {
    const orcaArgs = [
      "worktree",
      "rm",
      "--worktree",
      `path:${realWorktree}`,
      ...(!abandoned ? ["--delete-branch"] : []),
      "--json",
    ];
    const orcaRes = await runner(orcaBin, orcaArgs, { cwd: mainRepo, env });
    if (orcaRes.exitCode !== 0) {
      return {
        ok: false,
        error: `Orca worktree removal failed: ${redactSecrets(orcaRes.stderr.trim() || orcaRes.stdout.trim(), [])}`,
        details: { stage: "feature", worktree: realWorktree, gates },
      };
    }
    if (abandoned && branch !== undefined) {
      const refExists = await runner(
        "git",
        ["-C", mainRepo, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
        { env },
      );
      if (refExists.exitCode === 0) {
        const delRes = await runner(
          "git",
          ["-C", mainRepo, "branch", "-D", branch],
          { env },
        );
        if (delRes.exitCode !== 0) {
          return {
            ok: false,
            error: `git branch -D '${branch}' failed: ${delRes.stderr.trim() || delRes.stdout.trim()}`,
            details: { stage: "feature", worktree: realWorktree, branch, gates },
          };
        }
      }
    }
  } else {
    const rmRes = await runner(
      "git",
      ["-C", mainRepo, "worktree", "remove", realWorktree],
      { env },
    );
    if (rmRes.exitCode !== 0) {
      return {
        ok: false,
        error: `git worktree remove failed: ${rmRes.stderr.trim() || rmRes.stdout.trim()}`,
        details: { stage: "feature", worktree: realWorktree, gates },
      };
    }
    if (branch !== undefined) {
      if (abandoned) {
        const delRes = await runner(
          "git",
          ["-C", mainRepo, "branch", "-D", branch],
          { env },
        );
        if (delRes.exitCode !== 0) {
          return {
            ok: false,
            error: `git branch -D '${branch}' failed: ${delRes.stderr.trim() || delRes.stdout.trim()}`,
            details: { stage: "feature", worktree: realWorktree, branch, gates },
          };
        }
      } else {
        // Try safe -d first; fall back to -D only if squash-merged remotely (PR already verified merged).
        const softDel = await runner(
          "git",
          ["-C", mainRepo, "branch", "-d", branch],
          { env },
        );
        if (softDel.exitCode !== 0) {
          const forceDel = await runner(
            "git",
            ["-C", mainRepo, "branch", "-D", branch],
            { env },
          );
          if (forceDel.exitCode !== 0) {
            return {
              ok: false,
              error: `git branch delete '${branch}' failed: ${forceDel.stderr.trim() || forceDel.stdout.trim()}`,
              details: { stage: "feature", worktree: realWorktree, branch, gates },
            };
          }
        }
      }
    }
  }

  let mainSynced = false;
  if (opts.syncMain === true) {
    const loadedCfg = loadOptionalLiteConfig({
      cwd: opts.cwd,
      ...(opts.configPath !== undefined
        ? { configPath: opts.configPath }
        : { repoDir: opts.repoDir ?? mainRepo }),
    });
    const baseBranch =
      (loadedCfg.ok ? loadedCfg.config?.pr?.baseBranch : undefined) ??
      prStatus?.baseBranch ??
      DEFAULT_PR_BASE_BRANCH;

    const mainStatus = await runner(
      "git",
      ["-C", mainRepo, "status", "--porcelain"],
      { env },
    );
    if (mainStatus.exitCode !== 0 || mainStatus.stdout.trim().length > 0) {
      return {
        ok: false,
        error: `Worktree removed, but refused --sync-main because '${mainRepo}' has uncommitted changes`,
        details: { stage: "feature", worktree: realWorktree, removed: true, mainRepo, mainSyncHint },
      };
    }

    const mainBranchRes = await runner(
      "git",
      ["-C", mainRepo, "rev-parse", "--abbrev-ref", "HEAD"],
      { env },
    );
    const currentMainBranch = mainBranchRes.stdout.trim();
    if (mainBranchRes.exitCode !== 0 || currentMainBranch !== baseBranch) {
      return {
        ok: false,
        error: `Worktree removed, but refused --sync-main because '${mainRepo}' is on '${currentMainBranch}' instead of '${baseBranch}'`,
        details: { stage: "feature", worktree: realWorktree, removed: true, mainRepo, mainSyncHint },
      };
    }

    const pullRes = await runner(
      "git",
      ["-C", mainRepo, "pull", "--ff-only"],
      { env },
    );
    if (pullRes.exitCode !== 0) {
      return {
        ok: false,
        error: `Worktree removed, but --sync-main failed: ${redactSecrets(pullRes.stderr.trim() || pullRes.stdout.trim(), [])}`,
        details: { stage: "feature", worktree: realWorktree, removed: true, mainRepo, mainSyncHint },
      };
    }
    mainSynced = true;
  }

  return {
    ok: true,
    stage: "feature",
    dryRun: false,
    removed: true,
    mode,
    worktree: realWorktree,
    mainRepo,
    ...(branch !== undefined ? { branch } : {}),
    headSha,
    abandoned,
    ...(prStatus !== undefined ? { prStatus } : {}),
    mainSyncHint,
    mainSynced,
    gates,
  };
}
