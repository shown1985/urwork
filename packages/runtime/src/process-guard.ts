import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export type ProcessIdentityState =
  | "alive_same"
  | "reused_pid"
  | "dead"
  | "unknown";

let cachedBootScope: string | null | undefined;

function getBootScope(): string | undefined {
  if (cachedBootScope !== undefined) {
    return cachedBootScope ?? undefined;
  }
  try {
    if (process.platform === "linux") {
      const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      cachedBootScope = bootId || null;
      return cachedBootScope ?? undefined;
    }
    if (process.platform === "darwin") {
      const out = execFileSync("sysctl", ["-n", "kern.boottime"], {
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 500,
      })
        .toString("utf8")
        .trim();
      const secMatch = out.match(/sec\s*=\s*(\d+)/);
      cachedBootScope = secMatch?.[1] ?? (out || null);
      return cachedBootScope ?? undefined;
    }
  } catch {
    // Best-effort boot scope.
  }
  cachedBootScope = null;
  return undefined;
}

/**
 * Pure helper exported for deterministic unit testing across Debian/Ubuntu /proc/stat formats,
 * including process names containing spaces and parentheses such as "(a) b)".
 */
export function parseLinuxProcStatStartTime(statContent: string): string | undefined {
  const closeIdx = statContent.lastIndexOf(")");
  if (closeIdx === -1) return undefined;
  const rest = statContent.slice(closeIdx + 1).trim();
  if (!rest) return undefined;
  const fields = rest.split(/\s+/);
  // Field 3 (state) is index 0 -> field 22 (starttime) is index 19.
  const startTime = fields[19];
  return startTime && /^\d+$/.test(startTime) ? startTime : undefined;
}

/**
 * Cross-platform OS process creation-time fingerprint:
 * - Linux (Debian / Ubuntu): /proc/<pid>/stat field 22 + kernel boot_id (zero subprocess)
 * - macOS (darwin): `ps -p <pid> -o lstart=` with fixed LC_ALL=C & TZ=UTC + kern.boottime
 * - Windows (win32): PowerShell Get-Process UTC StartTime (returns undefined if unavailable -> fail-closed)
 */
export function getProcessFingerprint(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;

  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const startTime = parseLinuxProcStatStartTime(stat);
      if (!startTime) return undefined;
      const boot = getBootScope() ?? "noboot";
      return `linux:${boot}:${startTime}`;
    }

    if (process.platform === "darwin") {
      const lstart = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 500,
      })
        .toString("utf8")
        .trim()
        .replace(/\s+/g, " ");
      if (!lstart) return undefined;
      const boot = getBootScope() ?? "noboot";
      return `darwin:${boot}:${lstart}`;
    }

    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().ToString('o') }`,
        ],
        {
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 1500,
        },
      )
        .toString("utf8")
        .trim();
      return out ? `win32:${out}` : undefined;
    }
  } catch {
    return undefined;
  }

  return undefined;
}

/**
 * Checks whether a PID (or POSIX process group when negative) is alive.
 * Strictly treats EPERM as alive so processes owned by another user are never misclassified as dead.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid === 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  if (process.platform === "win32") {
    return isPidAlive(pgid);
  }
  return isPidAlive(-pgid);
}

/**
 * Inspects whether `pid` is still the exact same process instance recorded earlier.
 * Fail-closed: if `expectedFingerprint` is provided and current fingerprint cannot be fetched
 * while the PID is alive, returns "unknown" (never "alive_same").
 */
export function inspectProcessIdentity(
  pid: number,
  expectedFingerprint?: string,
): ProcessIdentityState {
  if (!Number.isInteger(pid) || pid <= 0) return "dead";
  if (!isPidAlive(pid)) return "dead";

  if (!expectedFingerprint) {
    return "unknown";
  }

  const current = getProcessFingerprint(pid);
  if (!current) {
    // Re-check liveness in case the process exited right as we queried its fingerprint.
    return isPidAlive(pid) ? "unknown" : "dead";
  }

  return current === expectedFingerprint ? "alive_same" : "reused_pid";
}

/**
 * Cross-process safe process-tree signaling (used ONLY for external orphan cleanup,
 * NOT for in-process DirectCliDriver deadlines where the parent owns the ChildProcess).
 *
 * Fail-closed: never signals unless `expectedFingerprint` is present and matches the live process,
 * OR (on POSIX) the leader exited while its process group is still alive and `allowGroupOnlyWhenLeaderDead`
 * is explicitly disabled by default (requires matched leader identity to avoid PGID ambiguity).
 */
export function signalVerifiedProcessTree(opts: {
  readonly pid: number;
  readonly expectedFingerprint?: string;
  readonly signal: NodeJS.Signals;
}): boolean {
  const { pid, expectedFingerprint, signal } = opts;
  if (!Number.isInteger(pid) || pid <= 0 || !expectedFingerprint) {
    return false;
  }

  const identity = inspectProcessIdentity(pid, expectedFingerprint);
  if (identity !== "alive_same") {
    return false;
  }

  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 3000,
      });
      return true;
    }

    try {
      process.kill(-pid, signal);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") {
        process.kill(pid, signal);
        return true;
      }
      return false;
    }
  } catch {
    return false;
  }
}
