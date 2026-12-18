import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import {
  URWORK_FORGE_ROLE_PRINCIPALS,
  createDefaultGlobalConfig,
  formatEvolutionJsonlLine,
  validateGlobalConfig,
  type EvolutionLedgerEntry,
  type GovernanceRoleId,
  type ProjectRegistryEntry,
  type UrworkGlobalConfig,
} from "@urwork/core";
import {
  getProcessFingerprint,
  inspectProcessIdentity,
  isPidAlive,
  signalVerifiedProcessTree,
} from "./process-guard.ts";

export type RuntimeLeaseStatus =
  | "running"
  | "completed"
  | "aborted"
  | "timed_out"
  | "orphaned"
  | "owner_lost";

export interface RuntimeLeaseRecord {
  readonly leaseId: string;
  readonly roleId: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly driver?: "direct-cli" | "orca";
  readonly pid?: number;
  readonly pidFingerprint?: string;
  readonly dispatchId?: string;
  readonly ownershipMode?: "supervised" | "detached";
  readonly ownerPid?: number;
  readonly ownerFingerprint?: string;
  readonly startedAt: string;
  readonly deadlineAt?: string;
  readonly finishedAt?: string;
  readonly status: RuntimeLeaseStatus;
  readonly note?: string;
}

export interface RuntimeTaskFuseRecord {
  readonly taskId: string;
  readonly consecutiveFailures: number;
  readonly surgicalAttemptsUsed: number;
  readonly reviewerFaults: number;
  readonly lastOutcome?: "approved" | "author_rejected" | "reviewer_fault" | "gate_failure" | "upgrade_fuse" | "surgical_unblock";
  readonly updatedAt: string;
}

export interface RuntimeStateFile {
  readonly schemaVersion: "0.2";
  readonly leases: Record<string, RuntimeLeaseRecord>;
  readonly tasks: Record<string, RuntimeTaskFuseRecord>;
}

export interface StateLockPayload {
  readonly lockId: string;
  readonly pid: number;
  readonly pidFingerprint?: string;
  readonly startedAt: string;
  readonly acquiredAtMs: number;
}

export interface StateLockOptions {
  /** Maximum time to wait for lock acquisition (default: 3000ms). */
  readonly waitTimeoutMs?: number;
  /** Sub-ms grace window only used if linkSync falls back to O_EXCL openSync("wx"). */
  readonly fallbackWriteGraceMs?: number;
}

export interface OrphanReconcileReport {
  readonly scannedRunning: number;
  readonly markedOrphaned: readonly string[];
  readonly markedOwnerLost: readonly string[];
  readonly terminatedPids: readonly number[];
  readonly hints: readonly string[];
}

const STATE_REL_PATH = ".urwork/state/leases.json";
const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  const clamped = Math.max(1, Math.round(ms));
  Atomics.wait(SLEEP_VIEW, 0, 0, clamped);
}

function isRetryableFsCode(code: string | undefined): boolean {
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

function safeUnlinkSync(filePath: string): void {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      unlinkSync(filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (process.platform === "win32" && isRetryableFsCode(code) && attempt < 2) {
        sleepSync(10);
        continue;
      }
      return;
    }
  }
}

function atomicRenameSync(srcPath: string, dstPath: string): void {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      renameSync(srcPath, dstPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && isRetryableFsCode(code) && attempt < 3) {
        sleepSync(12 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

function parseLockPayload(lockPath: string): StateLockPayload | null {
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StateLockPayload>;
    if (
      typeof parsed.lockId === "string" &&
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return {
        lockId: parsed.lockId,
        pid: parsed.pid,
        ...(typeof parsed.pidFingerprint === "string"
          ? { pidFingerprint: parsed.pidFingerprint }
          : {}),
        startedAt:
          typeof parsed.startedAt === "string"
            ? parsed.startedAt
            : new Date(0).toISOString(),
        acquiredAtMs:
          typeof parsed.acquiredAtMs === "number" ? parsed.acquiredAtMs : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function tryPublishLock(lockPath: string, payload: StateLockPayload): boolean {
  const dir = dirname(lockPath);
  mkdirSync(dir, { recursive: true });
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = `${lockPath}.${process.pid}.${payload.lockId}.tmp`;

  try {
    writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    try {
      // Atomic publish: lockPath appears with complete JSON payload (zero empty-file window).
      linkSync(tmpPath, lockPath);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        return false;
      }
      // Cross-platform fallback for filesystems that disallow hard links (e.g. FAT32/network shares).
      if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV" || code === "EACCES") {
        let fd: number | undefined;
        try {
          fd = openSync(lockPath, "wx", 0o600);
          writeSync(fd, serialized, 0, "utf8");
          return true;
        } catch (openErr) {
          if ((openErr as NodeJS.ErrnoException).code === "EEXIST") {
            return false;
          }
          throw openErr;
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
      }
      throw err;
    }
  } finally {
    safeUnlinkSync(tmpPath);
  }
}

function isLockHolderDeadOrReused(holder: StateLockPayload): boolean {
  if (holder.pidFingerprint) {
    const id = inspectProcessIdentity(holder.pid, holder.pidFingerprint);
    return id === "dead" || id === "reused_pid";
  }
  return !isPidAlive(holder.pid);
}

/**
 * Cross-platform exclusive state lock (Windows, macOS, Debian, Ubuntu).
 * - Publishes complete lock payload atomically via `linkSync` (with `openSync("wx")` fallback).
 * - Uses `Atomics.wait` jitter backoff (zero CPU spin).
 * - NEVER breaks a lock held by a live process; only reclaims locks whose holder is dead or PID-reused.
 * Note: Because it uses synchronous `Atomics.wait`, long contention in an async server (e.g. MCP stdio)
 * blocks the event loop for up to `waitTimeoutMs` (critical section itself is ~2ms).
 */
export function withStateLockSync<T>(
  targetFilePath: string,
  fn: () => T,
  opts: StateLockOptions = {},
): T {
  const lockPath = `${targetFilePath}.lock`;
  const waitTimeoutMs = opts.waitTimeoutMs ?? 3000;
  const fallbackWriteGraceMs = opts.fallbackWriteGraceMs ?? 250;
  const myLockId = randomUUID();
  const myFingerprint = getProcessFingerprint(process.pid);
  const myPayload: StateLockPayload = {
    lockId: myLockId,
    pid: process.pid,
    ...(myFingerprint ? { pidFingerprint: myFingerprint } : {}),
    startedAt: new Date().toISOString(),
    acquiredAtMs: Date.now(),
  };

  const deadline = Date.now() + waitTimeoutMs;
  let acquired = false;

  while (true) {
    if (tryPublishLock(lockPath, myPayload)) {
      acquired = true;
      break;
    }

    // Inspect existing lock: only reclaim if holder is confirmed dead or PID-reused.
    const holder = parseLockPayload(lockPath);
    if (holder) {
      if (isLockHolderDeadOrReused(holder)) {
        // Re-read lockId immediately before unlinking to minimize reclaim race.
        const confirm = parseLockPayload(lockPath);
        if (confirm && confirm.lockId === holder.lockId && isLockHolderDeadOrReused(confirm)) {
          safeUnlinkSync(lockPath);
          continue;
        }
      }
    } else {
      // Unparseable/empty lock (possible only during wx fallback write window or truncated crash).
      try {
        const ageMs = Date.now() - statSync(lockPath).mtimeMs;
        if (ageMs >= fallbackWriteGraceMs) {
          // Still unparseable after grace period -> corrupted stale lock file.
          if (!parseLockPayload(lockPath)) {
            safeUnlinkSync(lockPath);
            continue;
          }
        }
      } catch {
        // Lock disappeared between read and stat; retry immediately.
        continue;
      }
    }

    if (Date.now() >= deadline) {
      const current = parseLockPayload(lockPath);
      const holderDesc = current
        ? `pid=${current.pid}, lockId=${current.lockId}, startedAt=${current.startedAt}`
        : "unparseable lock file";
      throw new Error(
        `Timed out after ${waitTimeoutMs}ms waiting for state lock '${lockPath}' (held by live process: ${holderDesc})`,
      );
    }

    const jitterMs = 10 + Math.floor(Math.random() * 25);
    sleepSync(Math.min(jitterMs, Math.max(1, deadline - Date.now())));
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      const current = parseLockPayload(lockPath);
      if (current && current.lockId === myLockId) {
        safeUnlinkSync(lockPath);
      }
    }
  }
}

function readLeaseStateUnlocked(statePath: string): RuntimeStateFile {
  if (!existsSync(statePath)) {
    return { schemaVersion: "0.2", leases: {}, tasks: {} };
  }
  const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Partial<RuntimeStateFile>;
  return {
    schemaVersion: "0.2",
    leases: parsed.leases ?? {},
    tasks: parsed.tasks ?? {},
  };
}

function writeLeaseStateUnlocked(statePath: string, next: RuntimeStateFile): void {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  atomicRenameSync(tmpPath, statePath);
}

export function readLeaseState(repoRoot: string): RuntimeStateFile {
  const path = resolve(repoRoot, STATE_REL_PATH);
  return readLeaseStateUnlocked(path);
}

export function upsertLeaseRecord(
  repoRoot: string,
  record: RuntimeLeaseRecord,
  lockOpts?: StateLockOptions,
): RuntimeStateFile {
  const statePath = resolve(repoRoot, STATE_REL_PATH);
  return withStateLockSync(
    statePath,
    () => {
      const current = readLeaseStateUnlocked(statePath);
      const next: RuntimeStateFile = {
        schemaVersion: "0.2",
        leases: {
          ...current.leases,
          [record.leaseId]: record,
        },
        tasks: current.tasks,
      };
      writeLeaseStateUnlocked(statePath, next);
      return next;
    },
    lockOpts,
  );
}

export function readTaskFuseRecord(
  repoRoot: string,
  taskId: string,
): RuntimeTaskFuseRecord | undefined {
  return readLeaseState(repoRoot).tasks[taskId];
}

/**
 * Atomically updates task-level dual-fuse counters under the same state lock:
 * - `reviewer_fault`: increments `reviewerFaults` ONLY (never consumes Builder failure or surgical budget)
 * - `author_rejected` / `gate_failure`: increments `consecutiveFailures`
 * - `surgical_unblock`: increments `surgicalAttemptsUsed` while preserving `consecutiveFailures` so any post-surgery failure escalates to `needs_human`
 * - `approved`: resets `consecutiveFailures` and `reviewerFaults` to 0
 * - `upgrade_fuse`: records outcome without consuming surgical budget
 */
export function recordTaskFuseOutcome(
  repoRoot: string,
  opts: {
    readonly taskId: string;
    readonly outcome: NonNullable<RuntimeTaskFuseRecord["lastOutcome"]>;
  },
  lockOpts?: StateLockOptions,
): RuntimeTaskFuseRecord {
  const statePath = resolve(repoRoot, STATE_REL_PATH);
  return withStateLockSync(
    statePath,
    () => {
      const current = readLeaseStateUnlocked(statePath);
      const prev: RuntimeTaskFuseRecord = current.tasks[opts.taskId] ?? {
        taskId: opts.taskId,
        consecutiveFailures: 0,
        surgicalAttemptsUsed: 0,
        reviewerFaults: 0,
        updatedAt: new Date().toISOString(),
      };

      let consecutiveFailures = prev.consecutiveFailures;
      let surgicalAttemptsUsed = prev.surgicalAttemptsUsed;
      let reviewerFaults = prev.reviewerFaults;

      switch (opts.outcome) {
        case "approved":
          consecutiveFailures = 0;
          reviewerFaults = 0;
          break;
        case "reviewer_fault":
          reviewerFaults += 1;
          break;
        case "author_rejected":
        case "gate_failure":
          consecutiveFailures += 1;
          break;
        case "surgical_unblock":
          surgicalAttemptsUsed += 1;
          break;
        case "upgrade_fuse":
          break;
      }

      const updated: RuntimeTaskFuseRecord = {
        taskId: opts.taskId,
        consecutiveFailures,
        surgicalAttemptsUsed,
        reviewerFaults,
        lastOutcome: opts.outcome,
        updatedAt: new Date().toISOString(),
      };

      writeLeaseStateUnlocked(statePath, {
        schemaVersion: "0.2",
        leases: current.leases,
        tasks: {
          ...current.tasks,
          [opts.taskId]: updated,
        },
      });
      return updated;
    },
    lockOpts,
  );
}

export function tryConsumeSurgicalAttempt(
  repoRoot: string,
  taskId: string,
  maxSurgical = 1,
  lockOpts?: StateLockOptions,
):
  | { readonly ok: true; readonly record: RuntimeTaskFuseRecord }
  | { readonly ok: false; readonly record: RuntimeTaskFuseRecord } {
  const statePath = resolve(repoRoot, STATE_REL_PATH);
  return withStateLockSync(
    statePath,
    () => {
      const current = readLeaseStateUnlocked(statePath);
      const prev: RuntimeTaskFuseRecord = current.tasks[taskId] ?? {
        taskId,
        consecutiveFailures: 0,
        surgicalAttemptsUsed: 0,
        reviewerFaults: 0,
        updatedAt: new Date().toISOString(),
      };
      if (prev.surgicalAttemptsUsed >= maxSurgical) {
        return { ok: false, record: prev };
      }
      const updated: RuntimeTaskFuseRecord = {
        ...prev,
        surgicalAttemptsUsed: prev.surgicalAttemptsUsed + 1,
        lastOutcome: "surgical_unblock",
        updatedAt: new Date().toISOString(),
      };
      writeLeaseStateUnlocked(statePath, {
        schemaVersion: "0.2",
        leases: current.leases,
        tasks: {
          ...current.tasks,
          [taskId]: updated,
        },
      });
      return { ok: true, record: updated };
    },
    lockOpts,
  );
}

function isLeaseOwnerDead(lease: RuntimeLeaseRecord): boolean {
  if (lease.ownershipMode === "detached") {
    if (!lease.deadlineAt) return false;
    const deadlineMs = Date.parse(lease.deadlineAt);
    return Number.isFinite(deadlineMs) && Date.now() > deadlineMs;
  }
  if (lease.ownerPid !== undefined) {
    if (lease.ownerFingerprint) {
      const id = inspectProcessIdentity(lease.ownerPid, lease.ownerFingerprint);
      return id === "dead" || id === "reused_pid";
    }
    return !isPidAlive(lease.ownerPid);
  }
  // Legacy records without ownerPid: only treat local PID records as dead if their worker PID is dead.
  if (lease.pid !== undefined) {
    if (lease.pidFingerprint) {
      const id = inspectProcessIdentity(lease.pid, lease.pidFingerprint);
      return id === "dead" || id === "reused_pid";
    }
    return !isPidAlive(lease.pid);
  }
  return false;
}

/**
 * Inspects running leases and reconciles ONLY those whose supervising owner process is dead.
 * Never interferes with leases whose owner is alive (respecting custom per-lease budgets).
 * - Orca leases (no local worker PID) are marked `owner_lost` with an explicit stop hint.
 * - Local PID leases are marked `orphaned`; signals are sent ONLY when `terminateOrphans: true`
 *   AND the worker's `pidFingerprint` matches (fail-closed against PID reuse).
 */
export function reconcileOrphanLeases(
  repoRoot: string,
  opts: {
    readonly terminateOrphans?: boolean;
    readonly dryRun?: boolean;
  } = {},
): OrphanReconcileReport {
  const statePath = resolve(repoRoot, STATE_REL_PATH);
  if (!existsSync(statePath)) {
    return {
      scannedRunning: 0,
      markedOrphaned: [],
      markedOwnerLost: [],
      terminatedPids: [],
      hints: [],
    };
  }

  const run = (): OrphanReconcileReport => {
    const current = readLeaseStateUnlocked(statePath);
    const leases = { ...current.leases };
    let scannedRunning = 0;
    const markedOrphaned: string[] = [];
    const markedOwnerLost: string[] = [];
    const terminatedPids: number[] = [];
    const hints: string[] = [];
    let mutated = false;

    for (const [leaseId, lease] of Object.entries(current.leases)) {
      if (lease.status !== "running") continue;
      scannedRunning += 1;

      if (!isLeaseOwnerDead(lease)) {
        continue;
      }

      const isOrcaLease = lease.driver === "orca" || (lease.dispatchId !== undefined && lease.pid === undefined);
      if (isOrcaLease) {
        markedOwnerLost.push(leaseId);
        const isDetachedExpired = lease.ownershipMode === "detached";
        const hint = lease.dispatchId
          ? isDetachedExpired
            ? `Detached Orca lease '${leaseId}' exceeded deadline (${lease.deadlineAt}); stop manually if still active: orca orchestration worker-stop --dispatch ${lease.dispatchId}`
            : `Orca lease '${leaseId}' owner lost; stop manually if still active: orca orchestration worker-stop --dispatch ${lease.dispatchId}`
          : isDetachedExpired
            ? `Detached Orca lease '${leaseId}' exceeded deadline (${lease.deadlineAt}); inspect active workers in Orca.`
            : `Orca lease '${leaseId}' owner lost; inspect active workers in Orca.`;
        hints.push(hint);
        if (!opts.dryRun) {
          leases[leaseId] = {
            ...lease,
            status: "owner_lost",
            finishedAt: new Date().toISOString(),
            note: hint,
          };
          mutated = true;
        }
        continue;
      }

      // Local process lease whose owner is dead.
      let note = "Supervising owner process exited before lease settled.";
      if (lease.pid !== undefined) {
        const identity = inspectProcessIdentity(lease.pid, lease.pidFingerprint);
        if (identity === "alive_same") {
          if (opts.terminateOrphans && !opts.dryRun) {
            const killed = signalVerifiedProcessTree({
              pid: lease.pid,
              ...(lease.pidFingerprint ? { expectedFingerprint: lease.pidFingerprint } : {}),
              signal: "SIGTERM",
            });
            if (killed) {
              terminatedPids.push(lease.pid);
              note = `Orphaned worker pid=${lease.pid} signaled with verified fingerprint.`;
            }
          } else {
            hints.push(
              `Orphaned local lease '${leaseId}' still running (pid=${lease.pid}); run 'urwork status --repo "${repoRoot}" --reap-orphans' to terminate safely.`,
            );
          }
        } else if (identity === "reused_pid") {
          note = `Worker pid=${lease.pid} was reused by another process; skipped signaling (fail-closed).`;
        } else if (identity === "unknown") {
          note = `Worker pid=${lease.pid} identity unverifiable; skipped signaling (fail-closed).`;
          hints.push(note);
        }
      }

      markedOrphaned.push(leaseId);
      if (!opts.dryRun) {
        leases[leaseId] = {
          ...lease,
          status: "orphaned",
          finishedAt: new Date().toISOString(),
          note,
        };
        mutated = true;
      }
    }

    if (mutated && !opts.dryRun) {
      writeLeaseStateUnlocked(statePath, {
        schemaVersion: "0.2",
        leases,
        tasks: current.tasks,
      });
    }

    return {
      scannedRunning,
      markedOrphaned,
      markedOwnerLost,
      terminatedPids,
      hints,
    };
  };

  return opts.dryRun ? run() : withStateLockSync(statePath, run);
}

function normalizeWorktreePath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Settles all running detached async leases targeting `worktreePath` as `completed`.
 */
export function settleDetachedLeasesForWorktree(
  repoRoot: string,
  worktreePath: string,
  note: string,
  lockOpts?: StateLockOptions,
): string[] {
  const statePath = resolve(repoRoot, STATE_REL_PATH);
  if (!existsSync(statePath)) {
    return [];
  }
  return withStateLockSync(
    statePath,
    () => {
      const current = readLeaseStateUnlocked(statePath);
      const targetNorm = normalizeWorktreePath(worktreePath);
      const leases = { ...current.leases };
      const settled: string[] = [];
      const finishedAt = new Date().toISOString();

      for (const [leaseId, lease] of Object.entries(current.leases)) {
        if (lease.status !== "running") continue;
        if (lease.ownershipMode !== "detached") continue;
        if (normalizeWorktreePath(lease.worktreePath) !== targetNorm) continue;
        leases[leaseId] = {
          ...lease,
          status: "completed",
          finishedAt,
          note,
        };
        settled.push(leaseId);
      }

      if (settled.length > 0) {
        writeLeaseStateUnlocked(statePath, {
          schemaVersion: "0.2",
          leases,
          tasks: current.tasks,
        });
      }
      return settled;
    },
    lockOpts,
  );
}

export function loadProjectRegistry(registryPath: string): ProjectRegistryEntry[] {
  if (!existsSync(registryPath)) {
    return [];
  }
  const parsed = JSON.parse(
    readFileSync(registryPath, "utf8"),
  ) as ProjectRegistryEntry[];
  return Array.isArray(parsed) ? parsed : [];
}

export function saveProjectRegistry(
  registryPath: string,
  entries: readonly ProjectRegistryEntry[],
): void {
  mkdirSync(dirname(registryPath), { recursive: true });
  const tmpPath = `${registryPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
  atomicRenameSync(tmpPath, registryPath);
}

export type ProjectSelectionResult =
  | {
      readonly status: "matched";
      readonly project: ProjectRegistryEntry;
      readonly matchReason: "cwd" | "exact" | "alias";
    }
  | {
      readonly status: "ambiguous";
      readonly candidates: readonly ProjectRegistryEntry[];
      readonly reason: string;
    }
  | {
      readonly status: "not_found";
      readonly candidates: readonly ProjectRegistryEntry[];
      readonly reason: string;
    };

/**
 * Deterministic project router: binds strictly on cwd or exact id/name/alias.
 * Never silently guesses on ambiguous or partial matches before mutating state.
 */
export function resolveProjectSelection(
  entries: readonly ProjectRegistryEntry[],
  opts: { readonly query?: string; readonly cwd?: string },
): ProjectSelectionResult {
  if (opts.cwd) {
    const absCwd = resolve(opts.cwd);
    const cwdMatches = entries
      .filter((entry) => {
        const absRepo = resolve(entry.repoPath);
        return absCwd === absRepo || absCwd.startsWith(`${absRepo}${sep}`);
      })
      .sort((a, b) => b.repoPath.length - a.repoPath.length);
    if (cwdMatches[0]) {
      return {
        status: "matched",
        project: cwdMatches[0],
        matchReason: "cwd",
      };
    }
  }

  const rawQuery = opts.query?.trim();
  if (!rawQuery) {
    return entries.length === 0
      ? { status: "not_found", candidates: [], reason: "Project registry is empty" }
      : {
          status: "ambiguous",
          candidates: entries,
          reason: "No project specified and cwd is outside registered projects",
        };
  }

  const q = rawQuery.toLowerCase();

  const exactIdOrName = entries.filter(
    (e) => e.id.toLowerCase() === q || e.name.toLowerCase() === q,
  );
  if (exactIdOrName.length === 1 && exactIdOrName[0]) {
    return { status: "matched", project: exactIdOrName[0], matchReason: "exact" };
  }
  if (exactIdOrName.length > 1) {
    return {
      status: "ambiguous",
      candidates: exactIdOrName,
      reason: `Multiple projects share exact identifier '${rawQuery}'`,
    };
  }

  const exactAlias = entries.filter((e) =>
    e.aliases.some((alias) => alias.toLowerCase() === q),
  );
  if (exactAlias.length === 1 && exactAlias[0]) {
    return { status: "matched", project: exactAlias[0], matchReason: "alias" };
  }
  if (exactAlias.length > 1) {
    return {
      status: "ambiguous",
      candidates: exactAlias,
      reason: `Alias '${rawQuery}' matches multiple projects; explicit confirmation required`,
    };
  }

  const partial = entries.filter(
    (e) =>
      e.id.toLowerCase().includes(q) ||
      e.name.toLowerCase().includes(q) ||
      e.aliases.some((a) => a.toLowerCase().includes(q)),
  );
  if (partial.length > 0) {
    return {
      status: "ambiguous",
      candidates: partial,
      reason: `Query '${rawQuery}' is partial/ambiguous; explicit confirmation required`,
    };
  }

  return {
    status: "not_found",
    candidates: [],
    reason: `No registered project matches '${rawQuery}'`,
  };
}

export function appendEvolutionLedger(
  ledgerPath: string,
  entry: EvolutionLedgerEntry,
): void {
  const line = formatEvolutionJsonlLine(entry);
  mkdirSync(dirname(ledgerPath), { recursive: true });
  appendFileSync(ledgerPath, `${line}\n`, "utf8");
}

export function resolveUrworkHome(override?: string): string {
  if (override && override.trim().length > 0) return resolve(override.trim());
  const envHome = process.env.URWORK_HOME;
  if (envHome && envHome.trim().length > 0) return resolve(envHome.trim());
  return resolve(homedir(), ".urwork");
}

export function loadGlobalConfig(urworkHome?: string): UrworkGlobalConfig | null {
  const configPath = resolve(resolveUrworkHome(urworkHome), "config.json");
  if (!existsSync(configPath)) return null;
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<UrworkGlobalConfig>;
  const defaults = createDefaultGlobalConfig();

  const resolveSlot = (
    role: GovernanceRoleId,
  ): UrworkGlobalConfig["bots"]["advisor"] => {
    const def = defaults.bots[role];
    const slot = raw.bots?.[role] as
      | Partial<UrworkGlobalConfig["bots"]["advisor"]>
      | undefined;
    if (!slot) return def;
    return {
      name: slot.name ?? def.name,
      agent: slot.agent ?? def.agent,
      model: slot.model ?? def.model,
      ...(slot.effort !== undefined ? { effort: slot.effort } : {}),
      enabled: slot.enabled ?? def.enabled,
    };
  };

  const advisorSlot = resolveSlot("advisor");
  const leadSlot = resolveSlot("lead");
  const pmoSlot = resolveSlot("pmo");
  let coordinatorSlot = resolveSlot("coordinator");
  if (raw.bots?.coordinator === undefined) {
    const hasCooCollision = [advisorSlot, leadSlot, pmoSlot].some(
      (slot) => slot.enabled && slot.name.trim().toLowerCase() === "coo",
    );
    if (hasCooCollision) {
      coordinatorSlot = {
        ...coordinatorSlot,
        name: "urwork-coordinator",
      };
    }
  }
  const rawExec = raw.execution as
    | Partial<UrworkGlobalConfig["execution"]>
    | undefined;
  const execution: UrworkGlobalConfig["execution"] = rawExec
    ? {
        ...(rawExec.poAgent !== undefined ? { poAgent: rawExec.poAgent } : {}),
        ...(rawExec.poModel !== undefined ? { poModel: rawExec.poModel } : {}),
        ...(rawExec.poEffort !== undefined
          ? { poEffort: rawExec.poEffort }
          : {}),
        builderAgent: rawExec.builderAgent ?? leadSlot.agent,
        builderModel: rawExec.builderModel ?? defaults.execution.builderModel,
        ...(rawExec.builderEffort !== undefined
          ? { builderEffort: rawExec.builderEffort }
          : {}),
        reviewerAgent: rawExec.reviewerAgent ?? leadSlot.agent,
        reviewerModel:
          rawExec.reviewerModel ?? defaults.execution.reviewerModel,
        ...(rawExec.reviewerEffort !== undefined
          ? { reviewerEffort: rawExec.reviewerEffort }
          : {}),
      }
    : defaults.execution;

  const rawForge = raw.forge as Partial<UrworkGlobalConfig["forge"]> | undefined;
  const forge: UrworkGlobalConfig["forge"] = rawForge
    ? {
        provider: rawForge.provider ?? defaults.forge.provider,
        mode: rawForge.mode ?? defaults.forge.mode,
        ...(rawForge.baseUrl !== undefined ? { baseUrl: rawForge.baseUrl } : {}),
        ...(rawForge.owner !== undefined ? { owner: rawForge.owner } : {}),
        ...(rawForge.adminUser !== undefined
          ? { adminUser: rawForge.adminUser }
          : {}),
        ...(rawForge.defaultRepo !== undefined
          ? { defaultRepo: rawForge.defaultRepo }
          : {}),
        tokenEnvVar: rawForge.tokenEnvVar ?? defaults.forge.tokenEnvVar,
      }
    : defaults.forge;

  const rawHost = raw.host as Partial<UrworkGlobalConfig["host"]> | undefined;
  const host: UrworkGlobalConfig["host"] = rawHost
    ? {
        target: rawHost.target ?? defaults.host.target,
        version: rawHost.version ?? defaults.host.version,
        environment: rawHost.environment ?? defaults.host.environment,
        ...(rawHost.orcaBotsDir !== undefined
          ? { orcaBotsDir: rawHost.orcaBotsDir }
          : {}),
      }
    : defaults.host;

  return {
    schemaVersion: (raw.schemaVersion ?? "0.1") as "0.1",
    updatedAt: raw.updatedAt ?? defaults.updatedAt,
    host,
    bots: {
      advisor: advisorSlot,
      coordinator: coordinatorSlot,
      lead: leadSlot,
      pmo: pmoSlot,
    },
    execution,
    forge,
  };
}

export function saveGlobalConfig(
  config: UrworkGlobalConfig,
  urworkHome?: string,
): string {
  const validation = validateGlobalConfig(config);
  if (!validation.valid) {
    throw new Error(
      `Invalid urwork global config: ${validation.errors.join("; ")}`,
    );
  }
  const configPath = resolve(resolveUrworkHome(urworkHome), "config.json");
  mkdirSync(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  atomicRenameSync(tmpPath, configPath);
  return configPath;
}

export function upsertProjectRegistryEntry(
  entry: ProjectRegistryEntry,
  urworkHome?: string,
  opts?: { readonly matchCanonicalPath?: boolean },
): ProjectRegistryEntry[] {
  const registryPath = resolve(resolveUrworkHome(urworkHome), "projects.json");
  return withStateLockSync(registryPath, () => {
    if (opts?.matchCanonicalPath !== true) {
      const current = loadProjectRegistry(registryPath);
      const idx = current.findIndex((p) => p.id === entry.id);
      const next =
        idx === -1
          ? [...current, entry]
          : current.map((p, i) => (i === idx ? entry : p));
      saveProjectRegistry(registryPath, next);
      return next;
    }

    let current: ProjectRegistryEntry[] = [];
    if (existsSync(registryPath)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(registryPath, "utf8")) as unknown;
      } catch (err) {
        throw new Error(
          `Failed to parse project registry '${registryPath}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!Array.isArray(parsed)) {
        throw new Error(
          `Malformed project registry '${registryPath}': expected a JSON array`,
        );
      }
      current = parsed as ProjectRegistryEntry[];
    }

    const targetNorm = normalizeWorktreePath(entry.repoPath);
    for (const existing of current) {
      if (
        existing &&
        typeof existing === "object" &&
        existing.id === entry.id &&
        (typeof existing.repoPath !== "string" ||
          normalizeWorktreePath(existing.repoPath) !== targetNorm)
      ) {
        throw new Error(
          `Project id '${entry.id}' is already registered for a different repository (${existing.repoPath})`,
        );
      }
    }

    const matchingIndices: number[] = [];
    for (let i = 0; i < current.length; i += 1) {
      const existing = current[i];
      if (!existing || typeof existing !== "object") continue;
      if (
        existing.id === entry.id ||
        (typeof existing.repoPath === "string" &&
          normalizeWorktreePath(existing.repoPath) === targetNorm)
      ) {
        matchingIndices.push(i);
      }
    }

    if (matchingIndices.length > 1) {
      throw new Error(
        `Multiple project registry entries already exist for '${entry.id}' or canonical path '${targetNorm}'`,
      );
    }

    const next =
      matchingIndices.length === 1
        ? current.map((p, i) => (i === matchingIndices[0] ? entry : p))
        : [...current, entry];
    saveProjectRegistry(registryPath, next);
    return next;
  });
}

export function parseSecretEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && val.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

export function saveSecretEnvVars(
  entries: Readonly<Record<string, string>>,
  urworkHome?: string,
  targetPathOverride?: string,
): string {
  const keys = Object.keys(entries);
  for (const key of keys) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment variable key '${key}'`);
    }
    const value = entries[key] ?? "";
    if (/[\r\n]/.test(value)) {
      throw new Error(`Secret value for '${key}' cannot contain newlines`);
    }
  }

  const secretsPath = targetPathOverride
    ? resolve(targetPathOverride)
    : resolve(resolveUrworkHome(urworkHome), "secrets.env");
  mkdirSync(dirname(secretsPath), { recursive: true });

  return withStateLockSync(secretsPath, () => {
    const keySet = new Set(keys);
    const lines = existsSync(secretsPath)
      ? readFileSync(secretsPath, "utf8")
          .split(/\r?\n/)
          .filter((line) => {
            if (line.length === 0) return false;
            const eq = line.indexOf("=");
            if (eq <= 0) return true;
            return !keySet.has(line.slice(0, eq).trim());
          })
      : ["# Managed by urwork init (mode 600; never commit)"];

    for (const key of keys) {
      const value = entries[key];
      if (value !== undefined && value.length > 0) {
        lines.push(`${key}=${value}`);
      }
    }

    const tmpPath = `${secretsPath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmpPath, `${lines.join("\n")}\n`, "utf8");
    chmodSync(tmpPath, 0o600);
    atomicRenameSync(tmpPath, secretsPath);
    chmodSync(secretsPath, 0o600);
    return secretsPath;
  });
}

export function saveSecretEnvVar(
  key: string,
  value: string,
  urworkHome?: string,
): string {
  return saveSecretEnvVars({ [key]: value }, urworkHome);
}

/**
 * Loads secret environment variables with deterministic precedence:
 * `<urworkHome>/secrets.env` < `<repoRoot>/.urwork/runtime/gitea-bots.env` < `process.env`.
 */
export function loadSecretEnvVars(
  opts: {
    readonly urworkHome?: string;
    readonly repoRoot?: string;
    readonly includeProcessEnv?: boolean;
  } = {},
): Record<string, string> {
  const merged: Record<string, string> = {};
  const homeSecretsPath = resolve(
    resolveUrworkHome(opts.urworkHome),
    "secrets.env",
  );
  if (existsSync(homeSecretsPath)) {
    Object.assign(merged, parseSecretEnvFile(readFileSync(homeSecretsPath, "utf8")));
  }

  if (opts.repoRoot) {
    const repoEnvPath = resolve(opts.repoRoot, ".urwork/runtime/gitea-bots.env");
    if (existsSync(repoEnvPath)) {
      Object.assign(merged, parseSecretEnvFile(readFileSync(repoEnvPath, "utf8")));
    }
  }

  if (opts.includeProcessEnv !== false) {
    for (const [key, val] of Object.entries(process.env)) {
      if (typeof val === "string" && val.trim().length > 0) {
        merged[key] = val.trim();
      }
    }
  }

  return merged;
}

export function buildForgePrincipalTokenMap(
  secrets: Readonly<Record<string, string>>,
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const spec of URWORK_FORGE_ROLE_PRINCIPALS) {
    const tok = secrets[spec.tokenEnvVar];
    if (tok && tok.trim().length > 0) {
      map[spec.role] = tok.trim();
      map[spec.username] = tok.trim();
    }
  }
  return map;
}
