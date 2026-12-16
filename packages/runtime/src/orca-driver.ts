import type {
  CompiledBotBundle,
  LeaseBudget,
  LeaseResult,
  RuntimeDriver,
  WorkspaceHandle,
} from "@urwork/core";

/**
 * Optional Orca workshop adapter (Phase 1b/2).
 * Translates upper-layer urwork Blueprints & Leases one-way into Orca
 * orchestration (`worker-start` -> `worker-read` -> `worker-release`) without
 * leaking Orca concepts back into @urwork/core.
 */
export class OrcaDriver implements RuntimeDriver {
  readonly name = "orca";

  async prepareWorkspace(_opts: {
    readonly repoRoot: string;
    readonly baseRef: string;
    readonly branch: string;
    readonly readonlyLinks?: readonly string[];
  }): Promise<WorkspaceHandle> {
    throw new Error(
      "OrcaDriver.prepareWorkspace is scheduled for Phase 1b/2 implementation (see docs/roadmap.md).",
    );
  }

  async runLease(
    _workspace: WorkspaceHandle,
    _bundle: CompiledBotBundle,
    _budget: LeaseBudget,
  ): Promise<LeaseResult> {
    throw new Error(
      "OrcaDriver.runLease is scheduled for Phase 1b/2 implementation (see docs/roadmap.md).",
    );
  }

  async abortLease(_leaseId: string): Promise<void> {
    // Phase 1b/2: call `orca orchestration worker-release`.
  }

  async cleanupWorkspace(_workspace: WorkspaceHandle): Promise<void> {
    // Phase 1b/2: clean up managed worktree via `orca` or native git.
  }
}
