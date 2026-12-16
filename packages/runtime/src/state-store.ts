import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import {
  formatEvolutionJsonlLine,
  validateGlobalConfig,
  type EvolutionLedgerEntry,
  type ProjectRegistryEntry,
  type UrworkGlobalConfig,
} from "@urwork/core";

export interface RuntimeLeaseRecord {
  readonly leaseId: string;
  readonly roleId: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly pid?: number;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly status: "running" | "completed" | "aborted" | "timed_out";
}

export interface RuntimeStateFile {
  readonly schemaVersion: "0.1";
  readonly leases: Record<string, RuntimeLeaseRecord>;
}

const STATE_REL_PATH = ".urwork/state/leases.json";

export function readLeaseState(repoRoot: string): RuntimeStateFile {
  const path = resolve(repoRoot, STATE_REL_PATH);
  if (!existsSync(path)) {
    return { schemaVersion: "0.1", leases: {} };
  }
  const parsed = JSON.parse(readFileSync(path, "utf8")) as RuntimeStateFile;
  return {
    schemaVersion: "0.1",
    leases: parsed.leases ?? {},
  };
}

export function upsertLeaseRecord(
  repoRoot: string,
  record: RuntimeLeaseRecord,
): RuntimeStateFile {
  const statePath = resolve(repoRoot, STATE_REL_PATH);
  mkdirSync(dirname(statePath), { recursive: true });
  const current = readLeaseState(repoRoot);
  const next: RuntimeStateFile = {
    schemaVersion: "0.1",
    leases: {
      ...current.leases,
      [record.leaseId]: record,
    },
  };
  const tmpPath = `${statePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(tmpPath, statePath);
  return next;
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
  const tmpPath = `${registryPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
  renameSync(tmpPath, registryPath);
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
  return JSON.parse(readFileSync(configPath, "utf8")) as UrworkGlobalConfig;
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
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  renameSync(tmpPath, configPath);
  return configPath;
}

export function upsertProjectRegistryEntry(
  entry: ProjectRegistryEntry,
  urworkHome?: string,
): ProjectRegistryEntry[] {
  const registryPath = resolve(resolveUrworkHome(urworkHome), "projects.json");
  const current = loadProjectRegistry(registryPath);
  const idx = current.findIndex((p) => p.id === entry.id);
  const next =
    idx === -1
      ? [...current, entry]
      : current.map((p, i) => (i === idx ? entry : p));
  saveProjectRegistry(registryPath, next);
  return next;
}

export function saveSecretEnvVar(
  key: string,
  value: string,
  urworkHome?: string,
): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(`Invalid environment variable key '${key}'`);
  }
  if (/[\r\n]/.test(value)) {
    throw new Error(`Secret value for '${key}' cannot contain newlines`);
  }

  const secretsPath = resolve(resolveUrworkHome(urworkHome), "secrets.env");
  mkdirSync(dirname(secretsPath), { recursive: true });

  const lines = existsSync(secretsPath)
    ? readFileSync(secretsPath, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.length > 0 && !line.startsWith(`${key}=`))
    : ["# Managed by urwork init (mode 600; never commit)"];

  lines.push(`${key}=${value}`);
  const tmpPath = `${secretsPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${lines.join("\n")}\n`, "utf8");
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, secretsPath);
  chmodSync(secretsPath, 0o600);
  return secretsPath;
}
