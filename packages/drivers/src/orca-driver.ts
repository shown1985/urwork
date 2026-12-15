import type {
  CompiledBotBundle,
  LeaseBudget,
  LeaseResult,
  RuntimeDriver,
  WorkspaceHandle,
} from "../../core/src/types.ts";

/**
 * Optional Orca workshop adapter.
 * Translates upper-layer urwork Blueprints & Leases one-way into Orca
 * orchestration (`run-create` -> `worker-start` -> `worker-release`) without
 * leaking Orca concepts back into @urwork/core.
 */
export class OrcaDriver implements RuntimeDriver {
  readonly name = "orca";

  async prepareWorkspace(_opts: {
    repoRoot: string;
    baseRef: string;
    branch: string;
    readonlyLinks?: readonly string[];
  }): Promise<WorkspaceHandle> {
    throw new Error(
      "OrcaDriver.prepareWorkspace is scheduled for Phase 1 implementation (see docs/roadmap.md).",
    );
  }

  async runLease(
    _workspace: WorkspaceHandle,
    _bundle: CompiledBotBundle,
    _budget: LeaseBudget,
  ): Promise<LeaseResult> {
    throw new Error(
      "OrcaDriver.runLease is scheduled for Phase 1 implementation (see docs/roadmap.md).",
    );
  }

  async abortLease(_leaseId: string): Promise<void> {
    // Phase 1: call `orca orchestration worker-release`.
  }

  async cleanupWorkspace(_workspace: WorkspaceHandle): Promise<void> {
    // Phase 1: clean up managed worktree via `orca` or native git.
  }
}
