import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  CompiledBotBundle,
  LeaseBudget,
  LeaseResult,
  RuntimeDriver,
  WorkspaceHandle,
} from "@urwork/core";
import { createGitWorktree, removeGitWorktree } from "./git-worktree.ts";
import { upsertLeaseRecord } from "./state-store.ts";

export type CliProviderName = "claude" | "codex" | "gemini" | "opencode";

export interface CliCommandSpec {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface DirectCliDriverOptions {
  readonly provider?: CliProviderName;
  readonly customCommand?: (ctx: {
    readonly workspace: WorkspaceHandle;
    readonly bundle: CompiledBotBundle;
    readonly artifactDir: string;
    readonly systemPromptPath: string;
    readonly taskPromptPath: string;
  }) => CliCommandSpec;
}

interface ActiveLeaseHandle {
  readonly process: ChildProcess;
  markAborted: () => void;
}

function buildDefaultCliCommand(
  provider: CliProviderName,
  bundle: CompiledBotBundle,
  systemPromptPath: string,
): CliCommandSpec {
  switch (provider) {
    case "claude":
      return {
        cmd: "claude",
        args: ["-p", bundle.taskPrompt, "--system-prompt-file", systemPromptPath],
      };
    case "codex":
      return {
        cmd: "codex",
        args: ["exec", `${bundle.systemPrompt}\n\n${bundle.taskPrompt}`],
      };
    case "gemini":
      return {
        cmd: "gemini",
        args: ["-p", `${bundle.systemPrompt}\n\n${bundle.taskPrompt}`],
      };
    case "opencode":
      return {
        cmd: "opencode",
        args: ["run", `${bundle.systemPrompt}\n\n${bundle.taskPrompt}`],
      };
  }
}

function tailLines(chunks: readonly string[], maxLines = 40): string {
  const combined = chunks.join("").trim();
  if (!combined) return "";
  const lines = combined.split(/\r?\n/);
  return lines.slice(-maxLines).join("\n");
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform !== "win32") {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
}

/**
 * Phase 1 headless execution driver: spawns agent CLIs or custom runners in
 * isolated worktrees with Principal Git env vars, OS PID tracking, and hard timeouts.
 */
export class DirectCliDriver implements RuntimeDriver {
  readonly name = "direct-cli";
  private readonly provider: CliProviderName;
  private readonly customCommand?: DirectCliDriverOptions["customCommand"];
  private readonly activeLeases = new Map<string, ActiveLeaseHandle>();

  constructor(opts: DirectCliDriverOptions = {}) {
    this.provider = opts.provider ?? "codex";
    if (opts.customCommand !== undefined) {
      this.customCommand = opts.customCommand;
    }
  }

  async prepareWorkspace(opts: {
    readonly repoRoot: string;
    readonly baseRef: string;
    readonly branch: string;
    readonly readonlyLinks?: readonly string[];
  }): Promise<WorkspaceHandle> {
    const safeName = opts.branch.replaceAll("/", "__");
    const worktreePath = resolve(opts.repoRoot, ".urwork/worktrees", safeName);
    return createGitWorktree({
      repoRoot: opts.repoRoot,
      baseRef: opts.baseRef,
      branch: opts.branch,
      worktreePath,
      readonlyLinks: opts.readonlyLinks ?? [],
    });
  }

  async runLease(
    workspace: WorkspaceHandle,
    bundle: CompiledBotBundle,
    budget: LeaseBudget,
  ): Promise<LeaseResult> {
    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    const artifactDir = resolve(
      workspace.worktreePath,
      ".urwork/runtime/leases",
      bundle.leaseId,
    );
    mkdirSync(artifactDir, { recursive: true });

    const systemPromptPath = resolve(artifactDir, "system-prompt.md");
    const taskPromptPath = resolve(artifactDir, "task-prompt.md");
    const bundlePath = resolve(artifactDir, "bundle.json");
    writeFileSync(systemPromptPath, bundle.systemPrompt, "utf8");
    writeFileSync(taskPromptPath, bundle.taskPrompt, "utf8");
    writeFileSync(bundlePath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");

    const command = this.customCommand
      ? this.customCommand({
          workspace,
          bundle,
          artifactDir,
          systemPromptPath,
          taskPromptPath,
        })
      : buildDefaultCliCommand(this.provider, bundle, systemPromptPath);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: bundle.principal.gitName,
      GIT_AUTHOR_EMAIL: bundle.principal.gitEmail,
      GIT_COMMITTER_NAME: bundle.principal.gitName,
      GIT_COMMITTER_EMAIL: bundle.principal.gitEmail,
      URWORK_LEASE_ID: bundle.leaseId,
      URWORK_ROLE_ID: bundle.roleId,
      URWORK_WORKTREE_PATH: workspace.worktreePath,
      ...(command.env ?? {}),
    };

    return await new Promise<LeaseResult>((resolvePromise, rejectPromise) => {
      const child = spawn(command.cmd, [...command.args], {
        cwd: workspace.worktreePath,
        env,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });

      const stderrChunks: string[] = [];
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

      if (child.pid !== undefined) {
        upsertLeaseRecord(workspace.repoRoot, {
          leaseId: bundle.leaseId,
          roleId: bundle.roleId,
          worktreePath: workspace.worktreePath,
          branch: workspace.branch,
          pid: child.pid,
          startedAt: startedIso,
          status: "running",
        });
      }

      this.activeLeases.set(bundle.leaseId, {
        process: child,
        markAborted: () => {
          aborted = true;
        },
      });

      child.stderr.on("data", (chunk: Buffer | string) => {
        stderrChunks.push(chunk.toString());
      });

      const timeoutMs = Math.max(50, Math.round(budget.maxWallClockSec * 1000));
      const deadlineTimer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child, "SIGTERM");
        forceKillTimer = setTimeout(() => {
          killProcessTree(child, "SIGKILL");
        }, 1500);
      }, timeoutMs);

      const finish = (exitCode: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        this.activeLeases.delete(bundle.leaseId);

        const durationMs = Date.now() - startedMs;
        const receiptCandidate = resolve(
          workspace.worktreePath,
          ".urwork/receipt.json",
        );
        const escalateCandidate = resolve(
          workspace.worktreePath,
          ".urwork/escalate.json",
        );
        const stderrTail = tailLines(stderrChunks);

        upsertLeaseRecord(workspace.repoRoot, {
          leaseId: bundle.leaseId,
          roleId: bundle.roleId,
          worktreePath: workspace.worktreePath,
          branch: workspace.branch,
          ...(child.pid !== undefined ? { pid: child.pid } : {}),
          startedAt: startedIso,
          finishedAt: new Date().toISOString(),
          status: aborted ? "aborted" : timedOut ? "timed_out" : "completed",
        });

        resolvePromise({
          leaseId: bundle.leaseId,
          exitCode,
          timedOut,
          aborted,
          durationMs,
          ...(existsSync(receiptCandidate)
            ? { receiptPath: receiptCandidate }
            : {}),
          ...(existsSync(escalateCandidate)
            ? { escalatePath: escalateCandidate }
            : {}),
          ...(stderrTail ? { stderrTail } : {}),
        });
      };

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        this.activeLeases.delete(bundle.leaseId);
        rejectPromise(err);
      });

      child.on("close", (code, signal) => {
        const finalCode = code ?? (signal ? 128 : 1);
        finish(finalCode);
      });
    });
  }

  async abortLease(leaseId: string): Promise<void> {
    const active = this.activeLeases.get(leaseId);
    if (!active) return;
    active.markAborted();
    killProcessTree(active.process, "SIGTERM");
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(() => {
        killProcessTree(active.process, "SIGKILL");
        resolveWait();
      }, 1000);
      active.process.once("close", () => {
        clearTimeout(timer);
        resolveWait();
      });
    });
  }

  async cleanupWorkspace(workspace: WorkspaceHandle): Promise<void> {
    removeGitWorktree(workspace);
  }
}
