import { resolve } from "node:path";
import type {
  CompiledBotBundle,
  LeaseBudget,
  LeaseResult,
  RuntimeDriver,
  WorkspaceHandle,
} from "../../core/src/types.ts";
import { createGitWorktree, removeGitWorktree } from "./git-worktree.ts";

/**
 * Phase 1 default headless driver: spawns agent CLIs directly (`claude -p`,
 * `codex exec`, `opencode run`, `gemini -p`) with native OS PID/exit-code
 * semantics and zero IDE/ADE dependency.
 */
export class DirectCliDriver implements RuntimeDriver {
  readonly name = "direct-cli";

  async prepareWorkspace(opts: {
    repoRoot: string;
    baseRef: string;
    branch: string;
    readonlyLinks?: readonly string[];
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
    _workspace: WorkspaceHandle,
    _bundle: CompiledBotBundle,
    _budget: LeaseBudget,
  ): Promise<LeaseResult> {
    throw new Error(
      "DirectCliDriver.runLease is scheduled for Phase 1 implementation (see docs/roadmap.md).",
    );
  }

  async abortLease(_leaseId: string): Promise<void> {
    // Phase 1: send SIGTERM -> deadline -> SIGKILL to tracked process group.
  }

  async cleanupWorkspace(workspace: WorkspaceHandle): Promise<void> {
    removeGitWorktree(workspace);
  }
}
