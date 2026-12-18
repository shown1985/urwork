import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, resolve } from "node:path";
import {
  BUILTIN_GITEA_DEFAULT_ADMIN_PASSWORD,
  BUILTIN_GITEA_DEFAULT_ADMIN_USER,
  BUILTIN_GITEA_DEFAULT_URL,
  URWORK_FORGE_ROLE_PRINCIPALS,
  deriveProjectForgeCollaboratorRoles,
  type ForgeRolePrincipalSpec,
} from "@urwork/core";
import {
  GiteaForgeAdapter,
  STANDARD_URWORK_LABELS,
  defaultUrworkMilestones,
} from "./gitea.ts";
import { loadProjectTeamConfig } from "../project-team-store.ts";
import {
  buildForgePrincipalTokenMap,
  loadSecretEnvVars,
  saveSecretEnvVars,
} from "../state-store.ts";

export interface BuiltinCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type BuiltinGiteaCommandRunner = (
  bin: string,
  args: readonly string[],
  cwd?: string,
) => Promise<BuiltinCommandResult>;

function buildAugmentedPath(): string {
  const existing = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const extras =
    process.platform === "darwin"
      ? [
          "/usr/local/bin",
          "/opt/homebrew/bin",
          resolve(homedir(), ".orbstack/bin"),
          "/Applications/OrbStack.app/Contents/MacOS/xbin",
        ]
      : ["/usr/local/bin", "/usr/bin", "/bin"];
  const seen = new Set(existing);
  for (const extra of extras) {
    if (!seen.has(extra)) {
      existing.push(extra);
      seen.add(extra);
    }
  }
  return existing.join(delimiter);
}

export const defaultBuiltinGiteaRunner: BuiltinGiteaCommandRunner = (
  bin,
  args,
  cwd,
) =>
  new Promise((resolvePromise) => {
    execFile(
      bin,
      [...args],
      {
        cwd,
        maxBuffer: 5 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: buildAugmentedPath(),
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ exitCode: 0, stdout, stderr });
          return;
        }
        const code =
          typeof (error as { readonly code?: unknown }).code === "number"
            ? ((error as { readonly code: number }).code)
            : 1;
        resolvePromise({
          exitCode: code,
          stdout: stdout ?? "",
          stderr: stderr || error.message,
        });
      },
    );
  });

export interface BuiltinGiteaRoleProvisionReport {
  readonly role: ForgeRolePrincipalSpec["role"];
  readonly username: string;
  readonly tokenEnvVar: string;
  readonly repoPermission: "read" | "write";
  readonly tokenReady: boolean;
}

export interface BuiltinGiteaRepoInitReport {
  readonly owner: string;
  readonly repo: string;
  readonly htmlUrl: string;
  readonly cloneUrl: string;
  readonly created: boolean;
  readonly collaboratorsGranted: number;
  readonly labelsEnsured: number;
  readonly milestonesEnsured: number;
}

export interface BuiltinGiteaBootstrapResult {
  readonly ok: boolean;
  readonly baseUrl: string;
  readonly giteaVersion: string;
  readonly dockerRuntimeStarted: boolean;
  readonly containerStarted: boolean;
  readonly tokensReused: boolean;
  readonly adminUser: string;
  readonly adminPasswordHint: string;
  readonly secretsPath: string;
  readonly repoEnvFilePath?: string;
  readonly rolePrincipals: readonly BuiltinGiteaRoleProvisionReport[];
  readonly initializedRepo?: BuiltinGiteaRepoInitReport;
}

export interface EnsureBuiltinGiteaOptions {
  readonly repoRoot: string;
  readonly composeFilePath?: string;
  readonly urworkHome?: string;
  readonly baseUrl?: string;
  readonly containerName?: string;
  readonly adminUser?: string;
  readonly adminPassword?: string;
  readonly projectRepo?: string;
  readonly activeRelease?: string;
  readonly collaboratorRoles?: readonly ForgeRolePrincipalSpec[];
  readonly forceRotateTokens?: boolean;
  readonly writeRepoEnvFile?: boolean;
  readonly maxWaitMs?: number;
  readonly pollIntervalMs?: number;
  readonly runner?: BuiltinGiteaCommandRunner;
  readonly fetchFn?: typeof fetch;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function probeGiteaVersion(
  baseUrl: string,
  fetchFn: typeof fetch,
): Promise<string | null> {
  try {
    const res = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/api/v1/version`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { readonly version?: string };
    return typeof body.version === "string" && body.version.length > 0
      ? body.version
      : "unknown";
  } catch {
    return null;
  }
}

async function verifyTokenMatchesUser(
  baseUrl: string,
  token: string | undefined,
  expectedLogin: string,
  fetchFn: typeof fetch,
): Promise<boolean> {
  if (!token || !token.trim()) return false;
  try {
    const res = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/api/v1/user`, {
      method: "GET",
      headers: {
        Authorization: `token ${token.trim()}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) return false;
    const body = (await res.json()) as {
      readonly login?: string;
      readonly username?: string;
    };
    const login = (body.login ?? body.username ?? "").toLowerCase();
    return login === expectedLogin.toLowerCase();
  } catch {
    return false;
  }
}

async function ensureGiteaContainerUser(opts: {
  readonly runner: BuiltinGiteaCommandRunner;
  readonly containerName: string;
  readonly username: string;
  readonly email: string;
  readonly password: string;
  readonly isAdmin: boolean;
}): Promise<void> {
  const listOut = await opts.runner("docker", [
    "exec",
    opts.containerName,
    "gitea",
    "admin",
    "user",
    "list",
  ]);
  const existsPattern = new RegExp(
    `(?:^|\\s)${escapeRegExp(opts.username)}(?:\\s|$)`,
    "m",
  );
  if (listOut.exitCode === 0 && existsPattern.test(listOut.stdout)) {
    const chg = await opts.runner("docker", [
      "exec",
      opts.containerName,
      "gitea",
      "admin",
      "user",
      "change-password",
      "--username",
      opts.username,
      "--password",
      opts.password,
      "--must-change-password=false",
    ]);
    if (chg.exitCode !== 0) {
      // Fallback for Gitea versions where change-password omits --must-change-password
      const chgFallback = await opts.runner("docker", [
        "exec",
        opts.containerName,
        "gitea",
        "admin",
        "user",
        "change-password",
        "--username",
        opts.username,
        "--password",
        opts.password,
      ]);
      if (chgFallback.exitCode !== 0) {
        throw new Error(
          `Failed to update password for Gitea user '${opts.username}': ${chgFallback.stderr || chgFallback.stdout}`,
        );
      }
    }
    return;
  }

  const createArgs = [
    "exec",
    opts.containerName,
    "gitea",
    "admin",
    "user",
    "create",
    "--username",
    opts.username,
    "--email",
    opts.email,
    "--password",
    opts.password,
    "--must-change-password=false",
  ];
  if (opts.isAdmin) {
    createArgs.push("--admin");
  }
  const createOut = await opts.runner("docker", createArgs);
  if (createOut.exitCode !== 0) {
    throw new Error(
      `Failed to create Gitea user '${opts.username}': ${createOut.stderr || createOut.stdout}`,
    );
  }
}

async function mintBasicAuthToken(opts: {
  readonly baseUrl: string;
  readonly username: string;
  readonly password: string;
  readonly tokenName?: string;
  readonly fetchFn: typeof fetch;
}): Promise<string> {
  const cleanUrl = opts.baseUrl.replace(/\/+$/, "");
  const tokenName = opts.tokenName ?? "urwork-phase1";
  const basic = Buffer.from(
    `${opts.username}:${opts.password}`,
    "utf8",
  ).toString("base64");
  const authHeaders = {
    Authorization: `Basic ${basic}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const tokensUrl = `${cleanUrl}/api/v1/users/${encodeURIComponent(opts.username)}/tokens`;

  const listRes = await opts.fetchFn(tokensUrl, {
    method: "GET",
    headers: authHeaders,
  });
  if (listRes.ok) {
    const list = (await listRes.json()) as {
      readonly id?: number;
      readonly name?: string;
    }[];
    const existing = Array.isArray(list)
      ? list.find((t) => t.name === tokenName && typeof t.id === "number")
      : undefined;
    if (existing?.id !== undefined) {
      await opts.fetchFn(`${tokensUrl}/${existing.id}`, {
        method: "DELETE",
        headers: authHeaders,
      });
    }
  }

  const createRes = await opts.fetchFn(tokensUrl, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      name: tokenName,
      scopes: ["all"],
    }),
  });
  if (!createRes.ok) {
    const errText = await createRes.text();
    throw new Error(
      `Failed to mint Gitea API token for '${opts.username}' (${createRes.status}): ${errText}`,
    );
  }
  const created = (await createRes.json()) as { readonly sha1?: string };
  if (!created.sha1) {
    throw new Error(
      `Gitea token creation response for '${opts.username}' did not include sha1`,
    );
  }
  return created.sha1;
}

/**
 * Automatically starts the built-in companion Gitea container (starting OrbStack on macOS
 * if Docker is asleep), provisions the `urwork` human admin account + all 7 role Principal
 * API keys, writes them to `secrets.env` (0600), and optionally initializes the target repo
 * with collaborator permissions, labels, and milestones.
 */
export async function ensureBuiltinGitea(
  opts: EnsureBuiltinGiteaOptions,
): Promise<BuiltinGiteaBootstrapResult> {
  const absRepoRoot = resolve(opts.repoRoot);
  const composeFile = resolve(
    opts.composeFilePath ?? resolve(absRepoRoot, "infra/gitea/docker-compose.yml"),
  );
  const baseUrl = (opts.baseUrl ?? BUILTIN_GITEA_DEFAULT_URL).replace(/\/+$/, "");
  const containerName = opts.containerName ?? "urwork-gitea";
  const adminUser = (opts.adminUser ?? BUILTIN_GITEA_DEFAULT_ADMIN_USER).trim();
  const adminPassword = opts.adminPassword ?? BUILTIN_GITEA_DEFAULT_ADMIN_PASSWORD;
  const runner = opts.runner ?? defaultBuiltinGiteaRunner;
  const fetchFn = opts.fetchFn ?? fetch;
  const maxWaitMs = opts.maxWaitMs ?? 45_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 1000;

  let dockerRuntimeStarted = false;
  let containerStarted = false;
  let giteaVersion = await probeGiteaVersion(baseUrl, fetchFn);

  if (!giteaVersion) {
    if (!existsSync(composeFile)) {
      throw new Error(
        `Built-in Gitea compose file not found at '${composeFile}'`,
      );
    }

    let dockerCheck = await runner("docker", ["info"], absRepoRoot);
    if (dockerCheck.exitCode !== 0 && process.platform === "darwin") {
      const orbStart = await runner("orb", ["start"], absRepoRoot);
      if (orbStart.exitCode === 0) {
        dockerRuntimeStarted = true;
        dockerCheck = await runner("docker", ["info"], absRepoRoot);
      }
    }
    if (dockerCheck.exitCode !== 0) {
      throw new Error(
        `Docker daemon is not running and could not be auto-started: ${dockerCheck.stderr || dockerCheck.stdout}`,
      );
    }

    const upOut = await runner(
      "docker",
      ["compose", "-f", composeFile, "up", "-d"],
      absRepoRoot,
    );
    if (upOut.exitCode !== 0) {
      throw new Error(
        `Failed to start built-in Gitea container: ${upOut.stderr || upOut.stdout}`,
      );
    }
    containerStarted = true;

    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      giteaVersion = await probeGiteaVersion(baseUrl, fetchFn);
      if (giteaVersion) break;
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
    if (!giteaVersion) {
      throw new Error(
        `Built-in Gitea did not become healthy at ${baseUrl} within ${maxWaitMs}ms`,
      );
    }
  }

  const currentSecrets = loadSecretEnvVars({
    ...(opts.urworkHome ? { urworkHome: opts.urworkHome } : {}),
    repoRoot: absRepoRoot,
    includeProcessEnv: false,
  });

  let tokensReused = false;
  let adminToken = currentSecrets.URWORK_GITEA_TOKEN ?? "";
  const secretEntriesToSave: Record<string, string> = {
    URWORK_GITEA_URL: baseUrl,
    URWORK_GITEA_ADMIN_USER: adminUser,
  };

  if (!opts.forceRotateTokens && adminToken) {
    const adminOk = await verifyTokenMatchesUser(
      baseUrl,
      adminToken,
      adminUser,
      fetchFn,
    );
    if (adminOk) {
      const roleChecks = await Promise.all(
        URWORK_FORGE_ROLE_PRINCIPALS.map((spec) =>
          verifyTokenMatchesUser(
            baseUrl,
            currentSecrets[spec.tokenEnvVar],
            spec.username,
            fetchFn,
          ),
        ),
      );
      if (roleChecks.every(Boolean)) {
        tokensReused = true;
        secretEntriesToSave.URWORK_GITEA_TOKEN = adminToken;
        for (const spec of URWORK_FORGE_ROLE_PRINCIPALS) {
          secretEntriesToSave[spec.tokenEnvVar] =
            currentSecrets[spec.tokenEnvVar]!;
        }
      }
    }
  }

  if (!tokensReused) {
    await ensureGiteaContainerUser({
      runner,
      containerName,
      username: adminUser,
      email: `${adminUser}@urwork.local`,
      password: adminPassword,
      isAdmin: true,
    });
    adminToken = await mintBasicAuthToken({
      baseUrl,
      username: adminUser,
      password: adminPassword,
      fetchFn,
    });
    secretEntriesToSave.URWORK_GITEA_TOKEN = adminToken;

    for (const spec of URWORK_FORGE_ROLE_PRINCIPALS) {
      const rolePassword = randomBytes(18).toString("hex");
      await ensureGiteaContainerUser({
        runner,
        containerName,
        username: spec.username,
        email: spec.email,
        password: rolePassword,
        isAdmin: false,
      });
      const roleToken = await mintBasicAuthToken({
        baseUrl,
        username: spec.username,
        password: rolePassword,
        fetchFn,
      });
      secretEntriesToSave[spec.tokenEnvVar] = roleToken;
    }
  }

  const secretsPath = saveSecretEnvVars(secretEntriesToSave, opts.urworkHome);
  let repoEnvFilePath: string | undefined;
  if (opts.writeRepoEnvFile) {
    repoEnvFilePath = saveSecretEnvVars(
      secretEntriesToSave,
      opts.urworkHome,
      resolve(absRepoRoot, ".urwork/runtime/gitea-bots.env"),
    );
  }

  let initializedRepo: BuiltinGiteaRepoInitReport | undefined;
  if (opts.projectRepo && opts.projectRepo.trim().length > 0) {
    const adapter = new GiteaForgeAdapter({
      baseUrl,
      owner: adminUser,
      repo: opts.projectRepo.trim(),
      token: adminToken,
      principalTokens: buildForgePrincipalTokenMap(secretEntriesToSave),
    });
    const ensured = await adapter.ensureRepository();
    const projectTeam = opts.collaboratorRoles
      ? null
      : loadProjectTeamConfig(absRepoRoot).config;
    const effectiveCollaboratorRoles =
      opts.collaboratorRoles ??
      deriveProjectForgeCollaboratorRoles(projectTeam);
    const collabs = await adapter.ensureRoleCollaborators(
      effectiveCollaboratorRoles,
    );
    await adapter.ensureLabels(STANDARD_URWORK_LABELS);
    const milestones = await adapter.ensureMilestones(
      defaultUrworkMilestones(opts.activeRelease ?? "Release v0.1 (Active)"),
    );
    initializedRepo = {
      owner: ensured.owner,
      repo: ensured.name,
      htmlUrl: ensured.htmlUrl,
      cloneUrl: ensured.cloneUrl,
      created: ensured.created,
      collaboratorsGranted: collabs.length,
      labelsEnsured: STANDARD_URWORK_LABELS.length,
      milestonesEnsured: milestones.length,
    };
  }

  return {
    ok: true,
    baseUrl,
    giteaVersion,
    dockerRuntimeStarted,
    containerStarted,
    tokensReused,
    adminUser,
    adminPasswordHint: tokensReused
      ? "(沿用现有密码与有效 Token)"
      : adminPassword,
    secretsPath,
    ...(repoEnvFilePath ? { repoEnvFilePath } : {}),
    rolePrincipals: URWORK_FORGE_ROLE_PRINCIPALS.map((spec) => ({
      role: spec.role,
      username: spec.username,
      tokenEnvVar: spec.tokenEnvVar,
      repoPermission: spec.repoPermission,
      tokenReady: Boolean(secretEntriesToSave[spec.tokenEnvVar]),
    })),
    ...(initializedRepo ? { initializedRepo } : {}),
  };
}
