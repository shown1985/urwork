import { execFileSync, spawn, type ChildProcess } from "node:child_process";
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
import { getProcessFingerprint } from "./process-guard.ts";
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

const MAX_CAPTURED_STDOUT_CHARS = 256 * 1024;
const MAX_CAPTURED_STDERR_CHARS = 64 * 1024;

function appendBounded(current: string, chunk: string, maxChars: number): string {
  const next = current + chunk;
  if (next.length <= maxChars) return next;
  return next.slice(-maxChars);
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

function tailLines(raw: string, maxLines = 40): string {
  const combined = raw.trim();
  if (!combined) return "";
  const lines = combined.split(/\r?\n/);
  return lines.slice(-maxLines).join("\n");
}

/**
 * In-process tree termination for a child spawned by THIS parent process.
 * Always signals `-pid` unconditionally on POSIX (even if the leader already exited
 * while grandchildren still hold stdout/stderr pipes open) and uses `taskkill /T /F` on Windows.
 */
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform !== "win32") {
      process.kill(-child.pid, signal);
    } else if (signal === "SIGKILL") {
      try {
        execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          timeout: 3000,
        });
      } catch {
        child.kill(signal);
      }
    } else {
      child.kill(signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process or process group already exited.
    }
  }
}

/**
 * Phase 1 headless execution driver: spawns any configured agent CLI or custom runner
 * in isolated worktrees with Principal Git env vars, bounded stdout/stderr draining,
 * OS PID + owner fingerprinting, and hard timeouts.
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
    readonly checkoutRef?: string;
    readonly detach?: boolean;
    readonly readonlyLinks?: readonly string[];
  }): Promise<WorkspaceHandle> {
    const safeName = opts.branch.replaceAll(/[^a-zA-Z0-9._-]/g, "__");
    const worktreePath = resolve(opts.repoRoot, ".urwork/worktrees", safeName);
    return createGitWorktree({
      repoRoot: opts.repoRoot,
      baseRef: opts.baseRef,
      branch: opts.branch,
      worktreePath,
      ...(opts.checkoutRef !== undefined ? { checkoutRef: opts.checkoutRef } : {}),
      ...(opts.detach !== undefined ? { detach: opts.detach } : {}),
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
    const timeoutMs = Math.max(50, Math.round(budget.maxWallClockSec * 1000));
    const deadlineIso = new Date(startedMs + timeoutMs).toISOString();
    const ownerFingerprint = getProcessFingerprint(process.pid);

    const artifactDir = resolve(
      workspace.repoRoot,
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

      let stdoutBuffer = "";
      let stderrBuffer = "";
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
      const pidFingerprint =
        child.pid !== undefined ? getProcessFingerprint(child.pid) : undefined;

      if (child.pid !== undefined) {
        upsertLeaseRecord(workspace.repoRoot, {
          leaseId: bundle.leaseId,
          roleId: bundle.roleId,
          worktreePath: workspace.worktreePath,
          branch: workspace.branch,
          driver: "direct-cli",
          pid: child.pid,
          ...(pidFingerprint ? { pidFingerprint } : {}),
          ownerPid: process.pid,
          ...(ownerFingerprint ? { ownerFingerprint } : {}),
          startedAt: startedIso,
          deadlineAt: deadlineIso,
          status: "running",
        });
      }

      this.activeLeases.set(bundle.leaseId, {
        process: child,
        markAborted: () => {
          aborted = true;
        },
      });

      // Actively drain stdout so large CLI output can never deadlock the pipe.
      child.stdout.on("data", (chunk: Buffer | string) => {
        stdoutBuffer = appendBounded(
          stdoutBuffer,
          chunk.toString(),
          MAX_CAPTURED_STDOUT_CHARS,
        );
      });

      child.stderr.on("data", (chunk: Buffer | string) => {
        stderrBuffer = appendBounded(
          stderrBuffer,
          chunk.toString(),
          MAX_CAPTURED_STDERR_CHARS,
        );
      });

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
        const stdoutTail = stdoutBuffer.trim();
        const stderrTail = tailLines(stderrBuffer);

        upsertLeaseRecord(workspace.repoRoot, {
          leaseId: bundle.leaseId,
          roleId: bundle.roleId,
          worktreePath: workspace.worktreePath,
          branch: workspace.branch,
          driver: "direct-cli",
          ...(child.pid !== undefined ? { pid: child.pid } : {}),
          ...(pidFingerprint ? { pidFingerprint } : {}),
          ownerPid: process.pid,
          ...(ownerFingerprint ? { ownerFingerprint } : {}),
          startedAt: startedIso,
          deadlineAt: deadlineIso,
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
          ...(stdoutTail ? { stdoutTail } : {}),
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
