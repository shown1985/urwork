import { execFileSync, spawn } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, resolve, sep } from "node:path";
import {
  normalizeModelFamily,
  type CompiledBotBundle,
  type LeaseBudget,
  type LeaseResult,
  type ModelCatalogEntry,
  type ModelEffortOption,
  type ProjectRegistryEntry,
  type RuntimeDriver,
  type WorkspaceHandle,
} from "@urwork/core";
import { ensureWorktreeNodeModules, removeGitWorktree } from "./git-worktree.ts";
import { getProcessFingerprint } from "./process-guard.ts";
import {
  resolveProjectSelection,
  resolveUrworkHome,
  upsertLeaseRecord,
} from "./state-store.ts";

export interface OrcaCommandOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type OrcaCommandRunner = (
  bin: string,
  args: readonly string[],
  cwd?: string,
) => Promise<OrcaCommandOutput>;

export interface OrcaDriverOptions {
  readonly orcaBin?: string;
  readonly environment?: string;
  readonly agent?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly onServer?: string;
  readonly keepOpen?: boolean;
  readonly syncWorkspaceCard?: boolean;
  readonly runId?: string;
  readonly pollIntervalMs?: number;
  readonly autoRelease?: boolean;
  readonly runner?: OrcaCommandRunner;
}

export interface OrcaDoctorReport {
  readonly orcaBin: string;
  readonly environment: string;
  readonly reachable: boolean;
  readonly appVersion: string | null;
  readonly capabilities: readonly string[];
  readonly installedAgents: readonly {
    readonly id: string;
    readonly name: string;
    readonly default: boolean;
  }[];
  readonly mcpServers: readonly unknown[];
  readonly bots: readonly {
    readonly id: string;
    readonly name: string;
    readonly agent?: string;
    readonly serverName?: string;
    readonly isLocalToEnvironment: boolean;
  }[];
  readonly errors: readonly string[];
}

interface ActiveDispatchEntry {
  readonly dispatchId: string;
  aborted: boolean;
  wake?: () => void;
}

interface OrcaJsonEnvelope {
  readonly ok?: boolean;
  readonly result?: Record<string, unknown>;
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly data?: Record<string, unknown>;
  };
}

export interface OrcaAgentModelCatalog {
  readonly agent: string;
  readonly available: boolean;
  readonly supportsModelFlag?: boolean;
  readonly origin?: string;
  readonly models: readonly ModelCatalogEntry[];
  readonly warning?: string;
}

export interface AsyncLeaseStartResult {
  readonly leaseId: string;
  readonly dispatchId: string;
  readonly runId: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly agent: string;
  readonly requestedModel: string | null;
  readonly modelApplied: boolean;
  readonly effectiveModelNote: string;
  readonly warnings: readonly string[];
  readonly startedAt: string;
  readonly deadlineAt: string;
}

export interface ModelPassThroughAssessment {
  readonly requestedModel: string | null;
  readonly modelApplied: boolean;
  readonly effectiveModelNote: string;
  readonly warnings: readonly string[];
}

export function assessModelPassThrough(opts: {
  readonly driver: "orca" | "direct-cli";
  readonly agent: string;
  readonly requestedModel?: string;
  readonly effort?: string;
}): ModelPassThroughAssessment {
  const requestedModel = opts.requestedModel?.trim() || null;
  if (!requestedModel) {
    return {
      requestedModel: null,
      modelApplied: false,
      effectiveModelNote: `未指定 --model，将沿用 ${opts.agent} 默认模型配置。`,
      warnings: [],
    };
  }

  if (opts.driver === "direct-cli") {
    const note = `DirectCliDriver 不支持透传 --model '${requestedModel}' 给 '${opts.agent}'，将沿用本地 CLI 默认配置。`;
    return {
      requestedModel,
      modelApplied: false,
      effectiveModelNote: note,
      warnings: [note],
    };
  }

  if (!agentSupportsOrcaModelFlag(opts.agent)) {
    const warning = `Agent '${opts.agent}' 不支持 Orca --model 透传（请求模型 '${requestedModel}' 未下发，将沿用 '${opts.agent}' 自身配置）；如需强制指定模型请切换支持 --model 的 Agent（如 antigravity/claude/codex）或启用 --strict-model 拦截。`;
    return {
      requestedModel,
      modelApplied: false,
      effectiveModelNote: warning,
      warnings: [warning],
    };
  }

  return {
    requestedModel,
    modelApplied: true,
    effectiveModelNote: `已通过 Orca --model 透传 '${requestedModel}'${opts.effort ? ` (effort=${opts.effort})` : ""} 至 '${opts.agent}'。`,
    warnings: [],
  };
}

const ORCA_MODEL_FLAG_CAPABLE_AGENTS = new Set([
  "antigravity",
  "claude",
  "claude-agent-teams",
  "codex",
  "copilot",
  "cursor",
  "dsh",
  "grok",
  "muse",
  "omp",
  "pi",
]);

export function agentSupportsOrcaModelFlag(
  agentId: string,
  catalog?: OrcaAgentModelCatalog,
): boolean {
  if (catalog?.supportsModelFlag !== undefined) {
    return catalog.supportsModelFlag;
  }
  return ORCA_MODEL_FLAG_CAPABLE_AGENTS.has(agentId.trim().toLowerCase());
}

export interface OrcaSavedEnvironment {
  readonly id: string;
  readonly name: string;
}

function hasBinaryOnPath(binName: string, pathEnv?: string): boolean {
  const dirs = (pathEnv ?? process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    try {
      accessSync(resolve(dir, binName), fsConstants.X_OK);
      return true;
    } catch {
      // Keep scanning PATH.
    }
  }
  return false;
}

export function resolveOrcaBinary(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (override && override.trim().length > 0) return override.trim();
  const envBin = env.ORCA_CLI_COMMAND;
  if (envBin && envBin.trim().length > 0) return envBin.trim();
  if (env.ORCA_DEV_REPO_ROOT) return "orca-dev";
  if (platform === "linux" && !env.ORCA_TERMINAL_HANDLE) {
    return "orca-ide";
  }
  if (
    platform === "darwin" &&
    !hasBinaryOnPath("orca", env.PATH) &&
    existsSync("/Applications/Orca.app/Contents/Resources/bin/orca")
  ) {
    return "/Applications/Orca.app/Contents/Resources/bin/orca";
  }
  return "orca";
}

const MAX_ORCA_RUNNER_OUTPUT_BYTES = 10 * 1024 * 1024;

export function createBoundedOrcaRunner(
  timeoutMs = 30_000,
): OrcaCommandRunner {
  return (
    bin: string,
    args: readonly string[],
    cwd?: string,
  ): Promise<OrcaCommandOutput> => {
    return new Promise((resolvePromise) => {
      let settled = false;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;

      const child = spawn(bin, [...args], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });

      const readOutput = (chunks: readonly Buffer[]) =>
        Buffer.concat(chunks).toString("utf8");

      const appendChunk = (
        chunks: Buffer[],
        currentBytes: number,
        chunk: Buffer | string,
      ): number => {
        if (currentBytes >= MAX_ORCA_RUNNER_OUTPUT_BYTES) return currentBytes;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        const remaining = MAX_ORCA_RUNNER_OUTPUT_BYTES - currentBytes;
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        chunks.push(slice);
        return currentBytes + slice.length;
      };

      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdoutBytes = appendChunk(stdoutChunks, stdoutBytes, chunk);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderrBytes = appendChunk(stderrChunks, stderrBytes, chunk);
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (child.pid && process.platform !== "win32") {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              // Process already exited.
            }
          }
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
        const stderr = readOutput(stderrChunks);
        resolvePromise({
          exitCode: 124,
          stdout: readOutput(stdoutChunks),
          stderr:
            stderr ||
            `Timed out after ${timeoutMs}ms executing '${bin} ${args.join(" ")}'`,
        });
      }, timeoutMs);
      timer.unref();

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const stderr = readOutput(stderrChunks);
        resolvePromise({
          exitCode: 1,
          stdout: readOutput(stdoutChunks),
          stderr: stderr || err.message,
        });
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise({
          exitCode: code ?? 1,
          stdout: readOutput(stdoutChunks),
          stderr: readOutput(stderrChunks),
        });
      });
    });
  };
}

export const defaultOrcaRunner: OrcaCommandRunner = createBoundedOrcaRunner(30_000);
const defaultOrcaProbeRunner: OrcaCommandRunner = createBoundedOrcaRunner(8_000);

function parseOrcaJson(raw: string): OrcaJsonEnvelope | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as OrcaJsonEnvelope;
  } catch {
    return null;
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

function extractWorktreePath(result: Record<string, unknown> | undefined): string | undefined {
  if (!result) return undefined;
  const direct = asString(result.path) ?? asString(result.worktreePath);
  if (direct) return direct;
  const nested = result.worktree as Record<string, unknown> | undefined;
  return nested ? asString(nested.path) : undefined;
}

function extractMessageBlocksText(blocks: readonly unknown[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    const block = b as Record<string, unknown>;
    const bType = asString(block.type);
    if (bType && bType !== "text") continue;
    const txt = asString(block.text) ?? asString(block.content);
    if (txt) parts.push(txt);
  }
  return parts.join("\n");
}

function extractWorkerMessageText(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object") return undefined;
  const rec = entry as Record<string, unknown>;
  if (Array.isArray(rec.blocks)) {
    const blockText = extractMessageBlocksText(rec.blocks);
    if (blockText) return blockText;
  }
  if (Array.isArray(rec.content)) {
    const contentText = extractMessageBlocksText(rec.content);
    if (contentText) return contentText;
  }
  return (
    asString(rec.text) ??
    asString(rec.content) ??
    asString(rec.output) ??
    asString(rec.message)
  );
}

function stringifyWorkerEntry(entry: unknown): string {
  return extractWorkerMessageText(entry) ?? JSON.stringify(entry);
}

export function extractWorkerTail(rawStdout: string, maxLines = 40): string {
  const limit = Math.max(1, maxLines);
  const parsed = parseOrcaJson(rawStdout);
  const res = parsed?.result;
  if (res) {
    const text = asString(res.output) ?? asString(res.text);
    if (text) return text.split(/\r?\n/).slice(-limit).join("\n");
    if (Array.isArray(res.lines)) {
      return res.lines.map(String).slice(-limit).join("\n");
    }

    const terminal =
      res.terminal && typeof res.terminal === "object"
        ? (res.terminal as Record<string, unknown>)
        : undefined;
    if (terminal) {
      const termText = asString(terminal.output) ?? asString(terminal.text);
      if (termText) return termText.split(/\r?\n/).slice(-limit).join("\n");
      if (Array.isArray(terminal.lines)) {
        return terminal.lines.map(String).slice(-limit).join("\n");
      }
    }

    const transcript =
      res.transcript && typeof res.transcript === "object"
        ? (res.transcript as Record<string, unknown>)
        : undefined;
    if (transcript && Array.isArray(transcript.messages)) {
      const assistantTexts: string[] = [];
      const allTexts: string[] = [];
      for (const msg of transcript.messages) {
        const extracted = extractWorkerMessageText(msg);
        if (!extracted) continue;
        allTexts.push(extracted);
        if (
          msg &&
          typeof msg === "object" &&
          asString((msg as Record<string, unknown>).role) === "assistant"
        ) {
          assistantTexts.push(extracted);
        }
      }
      const chosen = assistantTexts.length > 0 ? assistantTexts : allTexts;
      if (chosen.length > 0) {
        return chosen.join("\n").split(/\r?\n/).slice(-limit).join("\n");
      }
    }

    const listCandidate =
      (Array.isArray(res.entries) && res.entries) ||
      (Array.isArray(res.rows) && res.rows) ||
      (Array.isArray(res.items) && res.items) ||
      (Array.isArray(res.messages) && res.messages) ||
      null;
    if (listCandidate) {
      const joined = listCandidate.map(stringifyWorkerEntry).join("\n");
      return joined.split(/\r?\n/).slice(-limit).join("\n");
    }
  }
  if (parsed && typeof parsed.ok === "boolean") {
    const errMsg = parsed.ok === false ? asString(parsed.error?.message) : undefined;
    return errMsg ? errMsg.split(/\r?\n/).slice(-limit).join("\n") : "";
  }
  return rawStdout.trim().split(/\r?\n/).slice(-limit).join("\n");
}

function formatOrcaError(
  commandLabel: string,
  out: OrcaCommandOutput,
  parsed: OrcaJsonEnvelope | null,
): string {
  const apiMsg = parsed?.error?.message;
  const apiCode = parsed?.error?.code;
  const detail = apiMsg
    ? `${apiCode ? `[${apiCode}] ` : ""}${apiMsg}`
    : out.stderr.trim() || out.stdout.trim() || `exit ${out.exitCode}`;
  return `Orca ${commandLabel} failed: ${detail}`;
}

/**
 * Production Orca workshop adapter implementing RuntimeDriver's 5 primitives over
 * Orca v1.4.311+ orchestration & worktree CLI without leaking Orca concepts into @urwork/core.
 */
export class OrcaDriver implements RuntimeDriver {
  readonly name = "orca";
  private readonly orcaBin: string;
  private readonly environment: string;
  private readonly agent: string;
  private readonly model?: string;
  private readonly effort?: string;
  private readonly onServer?: string;
  private readonly keepOpen: boolean;
  private readonly syncWorkspaceCard: boolean;
  private boundRunId?: string;
  private readonly pollIntervalMs: number;
  private readonly autoRelease: boolean;
  private readonly runner: OrcaCommandRunner;
  private readonly activeDispatches = new Map<string, ActiveDispatchEntry>();

  constructor(opts: OrcaDriverOptions = {}) {
    this.orcaBin = resolveOrcaBinary(opts.orcaBin);
    this.environment = opts.environment ?? "local";
    this.agent = opts.agent ?? "antigravity";
    if (opts.model !== undefined) this.model = opts.model;
    if (opts.effort !== undefined) this.effort = opts.effort;
    if (opts.onServer !== undefined) this.onServer = opts.onServer;
    this.keepOpen = opts.keepOpen ?? false;
    this.syncWorkspaceCard = opts.syncWorkspaceCard ?? true;
    if (opts.runId !== undefined) this.boundRunId = opts.runId;
    this.pollIntervalMs = opts.pollIntervalMs ?? 1500;
    this.autoRelease = opts.autoRelease ?? true;
    this.runner = opts.runner ?? defaultOrcaRunner;
  }

  private async runJson(
    args: readonly string[],
    label: string,
    cwd?: string,
  ): Promise<Record<string, unknown>> {
    const out = await this.runner(this.orcaBin, args, cwd);
    const parsed = parseOrcaJson(out.stdout);
    if (out.exitCode !== 0 || parsed?.ok === false) {
      throw new Error(formatOrcaError(label, out, parsed));
    }
    return parsed?.result ?? {};
  }

  async prepareWorkspace(opts: {
    readonly repoRoot: string;
    readonly baseRef: string;
    readonly branch: string;
    readonly checkoutRef?: string;
    readonly detach?: boolean;
    readonly readonlyLinks?: readonly string[];
  }): Promise<WorkspaceHandle> {
    const resolvedRepoRoot = resolve(opts.repoRoot);
    let absRepoRoot = resolvedRepoRoot;
    if (existsSync(resolvedRepoRoot)) {
      try {
        absRepoRoot = realpathSync(resolvedRepoRoot);
      } catch {
        absRepoRoot = resolvedRepoRoot;
      }
    }
    const safeName = opts.branch.replaceAll(/[^a-zA-Z0-9._-]/g, "-");
    const targetRef = opts.checkoutRef ?? opts.baseRef;
    const orcaBranchName = opts.detach
      ? `review/${safeName}-${Date.now().toString(36)}`
      : opts.branch;

    const createArgs = [
      "worktree",
      "create",
      "--environment",
      this.environment,
      "--name",
      safeName,
      "--repo",
      `path:${absRepoRoot}`,
      "--base-branch",
      targetRef,
      "--branch",
      orcaBranchName,
      "--json",
    ];

    let result: Record<string, unknown>;
    try {
      result = await this.runJson(createArgs, "worktree create", absRepoRoot);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("repo_not_found")) {
        throw err;
      }
      await this.runJson(
        [
          "repo",
          "add",
          "--environment",
          this.environment,
          "--path",
          absRepoRoot,
          "--json",
        ],
        "repo add",
        absRepoRoot,
      );
      result = await this.runJson(createArgs, "worktree create", absRepoRoot);
    }

    const worktreePath = extractWorktreePath(result);
    if (!worktreePath) {
      throw new Error(
        `Orca worktree create succeeded without returning a path for branch '${opts.branch}'`,
      );
    }

    if (opts.detach && existsSync(resolve(worktreePath, ".git"))) {
      execFileSync("git", ["checkout", "--detach", targetRef], {
        cwd: worktreePath,
        stdio: "pipe",
      });
      try {
        execFileSync("git", ["branch", "-D", orcaBranchName], {
          cwd: absRepoRoot,
          stdio: "pipe",
        });
      } catch {
        // Best-effort cleanup of ephemeral registration branch ref.
      }
    }

    ensureWorktreeNodeModules(absRepoRoot, worktreePath);

    const mounted: string[] = [];
    for (const relPath of opts.readonlyLinks ?? []) {
      const src = resolve(absRepoRoot, relPath);
      const dst = resolve(worktreePath, relPath);
      if (existsSync(src) && !existsSync(dst)) {
        mkdirSync(dirname(dst), { recursive: true });
        symlinkSync(src, dst);
        mounted.push(relPath);
      }
    }

    return {
      id: opts.branch,
      repoRoot: absRepoRoot,
      worktreePath,
      branch: opts.detach ? `detached:${targetRef}` : opts.branch,
      baseRef: opts.baseRef,
      readonlyLinks: mounted,
    };
  }

  private async ensureRunId(cwd: string): Promise<string> {
    if (this.boundRunId) return this.boundRunId;
    const result = await this.runJson(
      [
        "orchestration",
        "run-create",
        "--environment",
        this.environment,
        "--objective",
        "urwork lease orchestration",
        "--json",
      ],
      "orchestration run-create",
      cwd,
    );
    const runId = asString(result.runId);
    if (!runId) {
      throw new Error("Orca orchestration run-create did not return a runId");
    }
    this.boundRunId = runId;
    return runId;
  }

  async startLeaseAsync(
    workspace: WorkspaceHandle,
    bundle: CompiledBotBundle,
    budget: LeaseBudget,
    opts: { readonly detached?: boolean } = {},
  ): Promise<AsyncLeaseStartResult> {
    const detached = opts.detached ?? true;
    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    const timeoutMs = Math.max(50, Math.round(budget.maxWallClockSec * 1000));
    const deadlineIso = new Date(startedMs + timeoutMs).toISOString();
    const ownerFingerprint = detached ? undefined : getProcessFingerprint(process.pid);
    const artifactDir = resolve(
      workspace.repoRoot,
      ".urwork/runtime/leases",
      bundle.leaseId,
    );
    mkdirSync(artifactDir, { recursive: true });

    const specPath = resolve(artifactDir, "spec.md");
    const specContent = [
      `# Task Lease: ${bundle.roleId} (${bundle.leaseId})`,
      "",
      `Principal: ${bundle.principal.gitName} <${bundle.principal.gitEmail}>`,
      `Model Tier: ${bundle.modelTier}`,
      "",
      bundle.systemPrompt.trim(),
      "",
      bundle.taskPrompt.trim(),
      "",
      "Placement: this machine (local), OrcaDriver lease.",
      "",
    ].join("\n");
    writeFileSync(specPath, specContent, "utf8");

    const modelPassThrough = assessModelPassThrough({
      driver: "orca",
      agent: this.agent,
      ...(this.model ? { requestedModel: this.model } : {}),
      ...(this.effort ? { effort: this.effort } : {}),
    });

    const runId = await this.ensureRunId(workspace.repoRoot);
    const startArgs = [
      "orchestration",
      "worker-start",
      "--environment",
      this.environment,
      "--run",
      runId,
      "--task-title",
      `${bundle.roleId}:${bundle.leaseId}`,
      "--spec-file",
      specPath,
      "--worktree",
      `path:${workspace.worktreePath}`,
      "--agent",
      this.agent,
    ];
    if (this.model && modelPassThrough.modelApplied) {
      startArgs.push("--model", this.model);
      if (this.effort) {
        startArgs.push("--effort", this.effort);
      }
    }
    if (this.onServer) {
      startArgs.push("--on", this.onServer);
    }
    if (this.keepOpen) {
      startArgs.push("--keep-open");
    }
    startArgs.push("--json");

    const startRes = await this.runJson(
      startArgs,
      "orchestration worker-start",
      workspace.worktreePath,
    );
    const dispatchId = asString(startRes.dispatchId);
    if (!dispatchId) {
      throw new Error(
        `Orca orchestration worker-start did not return a dispatchId for lease '${bundle.leaseId}'`,
      );
    }

    upsertLeaseRecord(workspace.repoRoot, {
      leaseId: bundle.leaseId,
      roleId: bundle.roleId,
      worktreePath: workspace.worktreePath,
      branch: workspace.branch,
      driver: "orca",
      dispatchId,
      ownershipMode: detached ? "detached" : "supervised",
      ...(!detached
        ? {
            ownerPid: process.pid,
            ...(ownerFingerprint ? { ownerFingerprint } : {}),
          }
        : {}),
      startedAt: startedIso,
      deadlineAt: deadlineIso,
      status: "running",
    });

    if (this.syncWorkspaceCard) {
      await this.tryUpdateWorkspaceCard(workspace, {
        status: "in-progress",
        comment: `urwork lease ${bundle.leaseId} (${bundle.roleId})`,
      });
    }

    return {
      leaseId: bundle.leaseId,
      dispatchId,
      runId,
      worktreePath: workspace.worktreePath,
      branch: workspace.branch,
      agent: this.agent,
      requestedModel: modelPassThrough.requestedModel,
      modelApplied: modelPassThrough.modelApplied,
      effectiveModelNote: modelPassThrough.effectiveModelNote,
      warnings: modelPassThrough.warnings,
      startedAt: startedIso,
      deadlineAt: deadlineIso,
    };
  }

  async runLease(
    workspace: WorkspaceHandle,
    bundle: CompiledBotBundle,
    budget: LeaseBudget,
  ): Promise<LeaseResult> {
    const started = await this.startLeaseAsync(workspace, bundle, budget, {
      detached: false,
    });
    const startedMs = Date.parse(started.startedAt) || Date.now();
    const startedIso = started.startedAt;
    const timeoutMs = Math.max(50, Math.round(budget.maxWallClockSec * 1000));
    const deadlineIso = started.deadlineAt;
    const ownerFingerprint = getProcessFingerprint(process.pid);
    const dispatchId = started.dispatchId;

    const activeEntry: ActiveDispatchEntry = {
      dispatchId,
      aborted: false,
    };
    this.activeDispatches.set(bundle.leaseId, activeEntry);

    let timedOut = false;
    let settledSucceeded = false;
    let settled = false;

    try {
      while (!settled && !activeEntry.aborted) {
        if (Date.now() - startedMs >= timeoutMs) {
          timedOut = true;
          await this.runner(
            this.orcaBin,
            [
              "orchestration",
              "worker-stop",
              "--environment",
              this.environment,
              "--dispatch",
              dispatchId,
              "--json",
            ],
            workspace.repoRoot,
          );
          break;
        }

        const showRes = await this.runJson(
          [
            "orchestration",
            "worker-show",
            "--environment",
            this.environment,
            "--dispatch",
            dispatchId,
            "--json",
          ],
          "orchestration worker-show",
          workspace.repoRoot,
        );
        const state = asString(showRes.state);
        const outcome = asString(showRes.outcome);

        if (state === "succeeded" || outcome === "succeeded") {
          settledSucceeded = true;
          settled = true;
          break;
        }
        if (state === "failed" || state === "stopped") {
          settledSucceeded = false;
          settled = true;
          break;
        }

        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(() => {
            delete activeEntry.wake;
            resolveWait();
          }, this.pollIntervalMs);
          activeEntry.wake = () => {
            clearTimeout(timer);
            delete activeEntry.wake;
            resolveWait();
          };
        });
      }
    } finally {
      this.activeDispatches.delete(bundle.leaseId);
    }

    const aborted = activeEntry.aborted;
    const exitCode = aborted
      ? 130
      : timedOut
        ? 124
        : settledSucceeded
          ? 0
          : 1;

    let stdoutTail: string | undefined;
    let stderrTail: string | undefined;
    const isReviewerLease = bundle.hierarchyLevel === "adversarial-reviewer";
    const tailLineLimit = isReviewerLease ? 240 : 40;
    if (exitCode !== 0 || isReviewerLease) {
      const readOut = await this.runner(
        this.orcaBin,
        [
          "orchestration",
          "worker-read",
          "--environment",
          this.environment,
          "--dispatch",
          dispatchId,
          "--limit",
          String(tailLineLimit),
          "--json",
        ],
        workspace.repoRoot,
      );
      const extracted = extractWorkerTail(
        readOut.stdout || readOut.stderr,
        tailLineLimit,
      );
      if (extracted) {
        if (exitCode !== 0) stderrTail = extracted;
        else stdoutTail = extracted;
      }
    }

    if (this.autoRelease && settled) {
      await this.runner(
        this.orcaBin,
        [
          "orchestration",
          "worker-release",
          "--environment",
          this.environment,
          "--dispatch",
          dispatchId,
          "--json",
        ],
        workspace.repoRoot,
      );
    }

    if (this.syncWorkspaceCard) {
      await this.tryUpdateWorkspaceCard(
        workspace,
        exitCode === 0
          ? {
              status: "in-review",
              comment: `urwork lease ${bundle.leaseId} ready for review`,
            }
          : {
              comment: `urwork lease ${bundle.leaseId} ended (exit=${exitCode})`,
            },
      );
    }

    upsertLeaseRecord(workspace.repoRoot, {
      leaseId: bundle.leaseId,
      roleId: bundle.roleId,
      worktreePath: workspace.worktreePath,
      branch: workspace.branch,
      driver: "orca",
      dispatchId,
      ownershipMode: "supervised",
      ownerPid: process.pid,
      ...(ownerFingerprint ? { ownerFingerprint } : {}),
      startedAt: startedIso,
      deadlineAt: deadlineIso,
      finishedAt: new Date().toISOString(),
      status: aborted ? "aborted" : timedOut ? "timed_out" : "completed",
    });

    const receiptCandidate = resolve(
      workspace.worktreePath,
      ".urwork/receipt.json",
    );
    const escalateCandidate = resolve(
      workspace.worktreePath,
      ".urwork/escalate.json",
    );

    return {
      leaseId: bundle.leaseId,
      exitCode,
      timedOut,
      aborted,
      durationMs: Date.now() - startedMs,
      ...(existsSync(receiptCandidate)
        ? { receiptPath: receiptCandidate }
        : {}),
      ...(existsSync(escalateCandidate)
        ? { escalatePath: escalateCandidate }
        : {}),
      ...(stdoutTail ? { stdoutTail } : {}),
      ...(stderrTail ? { stderrTail } : {}),
    };
  }

  async abortLease(leaseId: string): Promise<void> {
    const active = this.activeDispatches.get(leaseId);
    if (!active) return;
    active.aborted = true;
    active.wake?.();
    await this.runner(this.orcaBin, [
      "orchestration",
      "worker-stop",
      "--environment",
      this.environment,
      "--dispatch",
      active.dispatchId,
      "--json",
    ]);
  }

  async attachReferences(
    workspace: WorkspaceHandle,
    urls: readonly string[],
  ): Promise<void> {
    const clean = urls.map((u) => u.trim()).filter(Boolean);
    if (clean.length === 0) return;
    await this.runJson(
      [
        "reference",
        "add",
        ...clean,
        "--environment",
        this.environment,
        "--worktree",
        `path:${workspace.worktreePath}`,
        "--json",
      ],
      "reference add",
      workspace.repoRoot,
    );
  }

  async updateWorkspaceCard(
    workspace: WorkspaceHandle,
    opts: {
      readonly status?: "todo" | "in-progress" | "in-review" | "completed";
      readonly comment?: string;
      readonly displayName?: string;
    },
  ): Promise<void> {
    const args = [
      "worktree",
      "set",
      "--environment",
      this.environment,
      "--worktree",
      `path:${workspace.worktreePath}`,
    ];
    if (opts.status !== undefined) {
      args.push("--workspace-status", opts.status);
    }
    if (opts.comment !== undefined) {
      args.push("--comment", opts.comment);
    }
    if (opts.displayName !== undefined) {
      args.push("--display-name", opts.displayName);
    }
    args.push("--json");
    await this.runJson(args, "worktree set", workspace.repoRoot);
  }

  private async tryUpdateWorkspaceCard(
    workspace: WorkspaceHandle,
    opts: {
      readonly status?: "todo" | "in-progress" | "in-review" | "completed";
      readonly comment?: string;
      readonly displayName?: string;
    },
  ): Promise<void> {
    try {
      await this.updateWorkspaceCard(workspace, opts);
    } catch {
      // Best-effort Kanban metadata sync must never abort or fail a lease.
    }
  }

  async attachHuman(workspace: WorkspaceHandle): Promise<void> {
    await this.runJson(
      [
        "worktree",
        "activate",
        "--environment",
        this.environment,
        "--worktree",
        `path:${workspace.worktreePath}`,
        "--json",
      ],
      "worktree activate",
      workspace.repoRoot,
    );
  }

  async cleanupWorkspace(workspace: WorkspaceHandle): Promise<void> {
    const normPath = workspace.worktreePath.replaceAll("\\", "/");
    if (normPath.includes("/.urwork/worktrees/")) {
      removeGitWorktree(workspace);
      return;
    }
    await this.runJson(
      [
        "worktree",
        "rm",
        "--environment",
        this.environment,
        "--worktree",
        `path:${workspace.worktreePath}`,
        "--force",
        "--json",
      ],
      "worktree rm",
      workspace.repoRoot,
    );
  }
}

export async function inspectOrcaEnvironment(
  opts: {
    readonly orcaBin?: string;
    readonly environment?: string;
    readonly runner?: OrcaCommandRunner;
  } = {},
): Promise<OrcaDoctorReport> {
  const orcaBin = resolveOrcaBinary(opts.orcaBin);
  const environment = opts.environment ?? "local";
  const runner = opts.runner ?? defaultOrcaProbeRunner;
  const errors: string[] = [];

  const envFlags = ["--environment", environment, "--json"];

  const statusOut = await runner(orcaBin, ["status", ...envFlags]);
  const statusParsed = parseOrcaJson(statusOut.stdout);
  const runtimeObj = statusParsed?.result?.runtime as
    | Record<string, unknown>
    | undefined;
  const reachable =
    statusOut.exitCode === 0 &&
    statusParsed?.ok === true &&
    runtimeObj?.reachable === true;
  const appVersion = asString(runtimeObj?.appVersion) ?? null;
  const rawCapabilities = Array.isArray(runtimeObj?.capabilities)
    ? runtimeObj.capabilities.filter((c): c is string => typeof c === "string")
    : [];
  const capabilities = Array.from(
    new Set(
      rawCapabilities.filter((c) =>
        /^(bots\.|mcp-|orchestration\.|agent\.launch\.|browser\.)/.test(c),
      ),
    ),
  ).sort();
  if (
    statusOut.exitCode !== 0 ||
    statusParsed === null ||
    statusParsed.ok === false
  ) {
    errors.push(formatOrcaError("status", statusOut, statusParsed));
    return {
      orcaBin,
      environment,
      reachable: false,
      appVersion: null,
      capabilities: [],
      installedAgents: [],
      mcpServers: [],
      bots: [],
      errors,
    };
  }

  const [agentsOut, mcpOut, botOut] = await Promise.all([
    runner(orcaBin, ["agent", "installed", ...envFlags]),
    runner(orcaBin, ["mcp", "list", ...envFlags]),
    runner(orcaBin, ["bot", "list", ...envFlags]),
  ]);

  const agentsParsed = parseOrcaJson(agentsOut.stdout);
  const rawAgents = Array.isArray(agentsParsed?.result?.agents)
    ? (agentsParsed.result.agents as Record<string, unknown>[])
    : [];
  const installedAgents = rawAgents
    .map((a) => ({
      id: asString(a.id) ?? "unknown",
      name: asString(a.name) ?? asString(a.id) ?? "unknown",
      default: Boolean(a.default),
    }))
    .filter((a) => a.id !== "unknown");
  if (agentsOut.exitCode !== 0 || agentsParsed?.ok === false) {
    errors.push(formatOrcaError("agent installed", agentsOut, agentsParsed));
  }

  const mcpParsed = parseOrcaJson(mcpOut.stdout);
  const mcpServers = Array.isArray(mcpParsed?.result?.servers)
    ? (mcpParsed.result.servers as unknown[])
    : [];
  if (mcpOut.exitCode !== 0 || mcpParsed?.ok === false) {
    errors.push(formatOrcaError("mcp list", mcpOut, mcpParsed));
  }

  const botParsed = parseOrcaJson(botOut.stdout);
  const rawBots = Array.isArray(botParsed?.result?.bots)
    ? (botParsed.result.bots as Record<string, unknown>[])
    : [];
  const bots = rawBots.map((b) => {
    const server = b.server as Record<string, unknown> | undefined;
    const agent = asString(b.agent);
    const serverOn = server ? asString(server.on) : undefined;
    const serverName =
      (server ? asString(server.name) : undefined) ?? serverOn;
    const onClient = asString(b.onClient);
    const isLocalToEnvironment =
      !serverOn &&
      !onClient &&
      (!serverName || serverName.toLowerCase() === environment.toLowerCase());
    return {
      id: asString(b.id) ?? "unknown",
      name: asString(b.name) ?? "unnamed",
      ...(agent ? { agent } : {}),
      ...(serverName ? { serverName } : {}),
      isLocalToEnvironment,
    };
  });
  if (botOut.exitCode !== 0 || botParsed?.ok === false) {
    errors.push(formatOrcaError("bot list", botOut, botParsed));
  }

  return {
    orcaBin,
    environment,
    reachable,
    appVersion,
    capabilities,
    installedAgents,
    mcpServers,
    bots,
    errors,
  };
}

function normalizeOrcaModelEntries(
  rawModels: unknown,
  agent: string,
  source: "orca-live" | "orca-probe",
): ModelCatalogEntry[] {
  if (!Array.isArray(rawModels)) return [];
  const entries: ModelCatalogEntry[] = [];
  for (const item of rawModels) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = asString(rec.id) ?? asString(rec.resolvedModel);
    if (!id) continue;
    const label = asString(rec.label) ?? id;
    const description = asString(rec.description);
    const defaultEffort =
      asString(rec.defaultEffort) ?? asString(rec.declaredDefaultEffort);
    const rawEfforts = Array.isArray(rec.efforts)
      ? (rec.efforts as Record<string, unknown>[])
      : [];
    const efforts: ModelEffortOption[] = rawEfforts
      .map((e) => {
        const val = asString(e.value);
        if (!val) return null;
        const lbl = asString(e.label) ?? val;
        const desc = asString(e.description);
        return {
          value: val,
          label: lbl,
          ...(desc ? { description: desc } : {}),
        };
      })
      .filter((e): e is ModelEffortOption => e !== null);

    entries.push({
      id,
      label,
      family: normalizeModelFamily(id),
      ...(description ? { description } : {}),
      ...(rec.isDefault === true ? { isDefault: true } : {}),
      ...(efforts.length > 0 ? { efforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      source,
      agent,
    });
  }
  return entries;
}

function parseOpenCodeModelsOutput(
  rawStdout: string,
  agent: string,
): ModelCatalogEntry[] {
  const seen = new Set<string>();
  const entries: ModelCatalogEntry[] = [];
  for (const rawLine of rawStdout.split(/\r?\n/)) {
    const id = rawLine.trim();
    if (!id || seen.has(id) || /\s/.test(id)) continue;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@#+-]*$/.test(id)) continue;
    seen.add(id);
    entries.push({
      id,
      label: id,
      family: normalizeModelFamily(id),
      source: "orca-live",
      agent,
    });
  }
  return entries;
}

function runBoundedCliProbe(
  bin: string,
  args: readonly string[],
  timeoutMs = 6000,
): Promise<OrcaCommandOutput> {
  return createBoundedOrcaRunner(timeoutMs)(bin, args);
}

/**
 * Queries `orca agent models --agent <id> --json`, preserving probed models even when
 * a provider account is signed out (`error.data.models`), and falling back to local
 * `opencode2 models` / `opencode models` discovery when Orca does not expose an OpenCode catalog.
 */
export async function listOrcaAgentModels(opts: {
  readonly agent: string;
  readonly orcaBin?: string;
  readonly environment?: string;
  readonly runner?: OrcaCommandRunner;
  readonly cliRunner?: OrcaCommandRunner;
}): Promise<OrcaAgentModelCatalog> {
  const orcaBin = resolveOrcaBinary(opts.orcaBin);
  const environment = opts.environment ?? "local";
  const runner = opts.runner ?? defaultOrcaProbeRunner;
  const out = await runner(orcaBin, [
    "agent",
    "models",
    "--agent",
    opts.agent,
    "--environment",
    environment,
    "--json",
  ]);
  const parsed = parseOrcaJson(out.stdout);

  if (out.exitCode === 0 && parsed?.ok === true) {
    const res = parsed.result;
    const origin = res ? asString(res.origin) : undefined;
    const models = normalizeOrcaModelEntries(
      res?.models,
      opts.agent,
      "orca-live",
    );
    return {
      agent: opts.agent,
      available: true,
      supportsModelFlag: true,
      ...(origin ? { origin } : {}),
      models,
    };
  }

  const errCode = asString(parsed?.error?.code);
  const errData = parsed?.error?.data;
  const probeModels = normalizeOrcaModelEntries(
    errData?.models,
    opts.agent,
    "orca-probe",
  );
  const probeOrigin = errData ? asString(errData.origin) : undefined;
  const warning =
    asString(parsed?.error?.message) ??
    asString(out.stderr) ??
    `Unable to inspect models for agent '${opts.agent}'`;
  const normAgent = opts.agent.trim().toLowerCase();
  const knownCapable = ORCA_MODEL_FLAG_CAPABLE_AGENTS.has(normAgent);
  const rejectsModelFlag =
    (errCode === "capability_unsupported" &&
      /does not support --model/i.test(warning)) ||
    (probeModels.length === 0 && !knownCapable);

  // When running on local environment and Orca lacks a launch model catalog for opencode2/opencode,
  // probe the local OpenCode CLI (`opencode2 models` / `opencode models`) directly.
  if (
    probeModels.length === 0 &&
    (normAgent === "opencode2" || normAgent === "opencode") &&
    environment.toLowerCase() === "local" &&
    (opts.cliRunner !== undefined || opts.runner === undefined)
  ) {
    const candidates =
      normAgent === "opencode2"
        ? ["opencode2", "opencode"]
        : ["opencode", "opencode2"];
    const cliRunner =
      opts.cliRunner ?? ((bin, args) => runBoundedCliProbe(bin, args));
    for (const candidateBin of candidates) {
      if (!opts.cliRunner && !hasBinaryOnPath(candidateBin)) continue;
      const cliOut = await cliRunner(candidateBin, ["models"]);
      if (cliOut.exitCode === 0 && cliOut.stdout.trim().length > 0) {
        const cliModels = parseOpenCodeModelsOutput(cliOut.stdout, opts.agent);
        if (cliModels.length > 0) {
          return {
            agent: opts.agent,
            available: true,
            supportsModelFlag: !rejectsModelFlag && knownCapable,
            origin: "local-cli",
            models: cliModels,
            ...(rejectsModelFlag ? { warning } : {}),
          };
        }
      }
    }
  }

  return {
    agent: opts.agent,
    available: false,
    supportsModelFlag: !rejectsModelFlag && knownCapable,
    ...(probeOrigin ? { origin: probeOrigin } : {}),
    models: probeModels,
    warning,
  };
}

/**
 * Lists saved paired remote Orca environments (`orca environment list --json`).
 */
export async function listOrcaEnvironments(
  opts: {
    readonly orcaBin?: string;
    readonly runner?: OrcaCommandRunner;
  } = {},
): Promise<readonly OrcaSavedEnvironment[]> {
  const orcaBin = resolveOrcaBinary(opts.orcaBin);
  const runner = opts.runner ?? defaultOrcaProbeRunner;
  try {
    const out = await runner(orcaBin, ["environment", "list", "--json"]);
    const parsed = parseOrcaJson(out.stdout);
    if (out.exitCode !== 0 || parsed?.ok !== true) return [];
    const raw = parsed.result?.environments;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const rec = item as Record<string, unknown>;
        const id = asString(rec.id);
        const name = asString(rec.name) ?? id;
        return id && name ? { id, name } : null;
      })
      .filter((e): e is OrcaSavedEnvironment => e !== null);
  } catch {
    return [];
  }
}

export interface ResolveProjectLeadTargetOptions {
  readonly projectQuery?: string;
  readonly cwd?: string;
  readonly urworkHome?: string;
  readonly orcaBin?: string;
  readonly environment?: string;
  readonly since?: string;
  readonly runner?: OrcaCommandRunner;
}

export interface ProjectLeadWorktreeInfo {
  readonly path: string;
  readonly branch?: string;
  readonly isMainWorktree?: boolean;
  readonly worktreeId?: string;
  readonly workspaceStatus?: string;
}

export interface ProjectLeadSessionTarget {
  readonly address: string;
  readonly orcaSessionId?: string;
  readonly agent?: string;
  readonly model?: string;
  readonly state?: string;
  readonly paneKey?: string;
  readonly updatedAt?: number | string;
  readonly title?: string;
}

export interface ProjectLeadRouteResult {
  readonly ok: boolean;
  readonly ready: boolean;
  readonly status:
    | "routed"
    | "no_active_session"
    | "orca_unreachable"
    | "ambiguous"
    | "not_found"
    | "registry_error";
  readonly project?: ProjectRegistryEntry;
  readonly matchReason?: "cwd" | "exact" | "alias";
  readonly candidates?: readonly ProjectRegistryEntry[];
  readonly worktree?: ProjectLeadWorktreeInfo;
  readonly target?: ProjectLeadSessionTarget;
  readonly delegateCommandTemplate?: string;
  readonly reportingProtocol?: string;
  readonly recommendedStartCommand?: string;
  readonly reason?: string;
}

function normalizeComparablePath(inputPath: string): string {
  const abs = resolve(inputPath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function quoteShellToken(token: string): string {
  return /\s/.test(token) ? `'${token.replace(/'/g, "'\\''")}'` : token;
}

function looksLikeFilesystemPath(raw: string): boolean {
  return (
    raw.startsWith("/") ||
    raw.startsWith("./") ||
    raw.startsWith("../") ||
    raw.includes("/") ||
    raw.includes("\\") ||
    /^[A-Za-z]:[\\/]/.test(raw)
  );
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return 0;
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

const NON_ROUTABLE_SESSION_STATES = new Set([
  "exited",
  "closed",
  "failed",
  "stopped",
  "error",
  "killed",
  "archived",
]);

function sessionStateRank(state: string | undefined): number {
  const norm = state?.trim().toLowerCase();
  if (norm === "working" || norm === "running") return 3;
  if (norm === "idle" || norm === "waiting" || norm === "ready") return 2;
  if (norm === "done") return 0;
  return 1;
}

function selectProjectWithPathNormalization(
  entries: readonly ProjectRegistryEntry[],
  opts: { readonly query?: string; readonly cwd?: string },
) {
  const query = opts.query?.trim();
  const normalizedEntries = entries.map((entry) => ({
    original: entry,
    normalized: {
      ...entry,
      repoPath: normalizeComparablePath(entry.repoPath),
    },
  }));
  const byNormalizedPath = new Map<string, ProjectRegistryEntry[]>();
  for (const pair of normalizedEntries) {
    const existing = byNormalizedPath.get(pair.normalized.repoPath);
    if (existing) {
      existing.push(pair.original);
    } else {
      byNormalizedPath.set(pair.normalized.repoPath, [pair.original]);
    }
  }

  const resolveCanonicalMatch = (
    matchedPath: string,
    matchReason: "cwd" | "exact" | "alias",
    fallback: ProjectRegistryEntry,
  ) => {
    const matchingOriginals = byNormalizedPath.get(matchedPath) ?? [fallback];
    if (matchingOriginals.length > 1) {
      return {
        status: "ambiguous" as const,
        candidates: matchingOriginals,
        reason: `Multiple registered projects resolve to canonical path '${matchedPath}'`,
      };
    }
    return {
      status: "matched" as const,
      project: matchingOriginals[0] ?? fallback,
      matchReason,
    };
  };

  if (query) {
    const resolvedQueryPath = normalizeComparablePath(query);
    const matchesRegisteredRepo = normalizedEntries.some(
      (pair) =>
        resolvedQueryPath === pair.normalized.repoPath ||
        resolvedQueryPath.startsWith(`${pair.normalized.repoPath}${sep}`),
    );
    if (looksLikeFilesystemPath(query) || matchesRegisteredRepo) {
      const byCwd = resolveProjectSelection(
        normalizedEntries.map((pair) => pair.normalized),
        { cwd: resolvedQueryPath },
      );
      if (byCwd.status === "matched") {
        return resolveCanonicalMatch(
          byCwd.project.repoPath,
          byCwd.matchReason,
          byCwd.project,
        );
      }
      if (looksLikeFilesystemPath(query)) {
        return {
          status: "not_found" as const,
          candidates: [] as readonly ProjectRegistryEntry[],
          reason: `No registered project matches path '${query}'`,
        };
      }
    }
    const byQuery = resolveProjectSelection(entries, { query });
    if (byQuery.status === "matched") {
      return resolveCanonicalMatch(
        normalizeComparablePath(byQuery.project.repoPath),
        byQuery.matchReason,
        byQuery.project,
      );
    }
    return byQuery;
  }

  if (opts.cwd) {
    const normCwd = normalizeComparablePath(opts.cwd);
    const byNormCwd = resolveProjectSelection(
      normalizedEntries.map((pair) => pair.normalized),
      { cwd: normCwd },
    );
    if (byNormCwd.status === "matched") {
      return resolveCanonicalMatch(
        byNormCwd.project.repoPath,
        byNormCwd.matchReason,
        byNormCwd.project,
      );
    }
    const byRawCwd = resolveProjectSelection(entries, { cwd: opts.cwd });
    if (byRawCwd.status === "matched") {
      return resolveCanonicalMatch(
        normalizeComparablePath(byRawCwd.project.repoPath),
        byRawCwd.matchReason,
        byRawCwd.project,
      );
    }
    return byRawCwd;
  }

  return resolveProjectSelection(entries, {});
}

const VALID_PROJECT_DOMAINS = new Set(["software", "medical", "office"]);

function loadValidatedProjectRegistry(
  registryPath: string,
): ProjectRegistryEntry[] {
  if (!existsSync(registryPath)) {
    return [];
  }
  const parsed: unknown = JSON.parse(readFileSync(registryPath, "utf8"));
  if (!Array.isArray(parsed)) {
    throw new Error("Expected root JSON array in projects.json");
  }
  const validated: ProjectRegistryEntry[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(
        `Invalid project registry entry at index ${i}: expected object`,
      );
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || rec.id.trim().length === 0) {
      throw new Error(
        `Invalid project registry entry at index ${i}: 'id' must be a non-empty string`,
      );
    }
    if (typeof rec.name !== "string" || rec.name.trim().length === 0) {
      throw new Error(
        `Invalid project registry entry at index ${i}: 'name' must be a non-empty string`,
      );
    }
    if (typeof rec.repoPath !== "string" || rec.repoPath.trim().length === 0) {
      throw new Error(
        `Invalid project registry entry at index ${i}: 'repoPath' must be a non-empty string`,
      );
    }
    if (
      typeof rec.defaultBranch !== "string" ||
      rec.defaultBranch.trim().length === 0
    ) {
      throw new Error(
        `Invalid project registry entry at index ${i}: 'defaultBranch' must be a non-empty string`,
      );
    }
    if (
      !Array.isArray(rec.aliases) ||
      !rec.aliases.every((a) => typeof a === "string")
    ) {
      throw new Error(
        `Invalid project registry entry at index ${i}: 'aliases' must be an array of strings`,
      );
    }
    if (
      typeof rec.domain !== "string" ||
      !VALID_PROJECT_DOMAINS.has(rec.domain)
    ) {
      throw new Error(
        `Invalid project registry entry at index ${i}: 'domain' must be one of "software" | "medical" | "office"`,
      );
    }
    if (typeof rec.summary !== "string") {
      throw new Error(
        `Invalid project registry entry at index ${i}: 'summary' must be a string`,
      );
    }
    if (rec.forgeUrl !== undefined && typeof rec.forgeUrl !== "string") {
      throw new Error(
        `Invalid project registry entry at index ${i}: 'forgeUrl' must be a string when present`,
      );
    }
    validated.push(item as ProjectRegistryEntry);
  }
  return validated;
}

/**
 * Deterministic Route A router: resolves a registered project from `$URWORK_HOME/projects.json`
 * and locates the newest active top-level Agent session on that project's `main` worktree
 * via `orca worktree ps --since <since> --environment <env> --json`.
 */
export async function resolveProjectLeadTarget(
  opts: ResolveProjectLeadTargetOptions = {},
): Promise<ProjectLeadRouteResult> {
  const registryPath = resolve(
    resolveUrworkHome(opts.urworkHome),
    "projects.json",
  );
  let entries: ProjectRegistryEntry[];
  try {
    entries = loadValidatedProjectRegistry(registryPath);
  } catch (err) {
    return {
      ok: false,
      ready: false,
      status: "registry_error",
      reason: `Failed to parse project registry '${registryPath}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const selection = selectProjectWithPathNormalization(entries, {
    ...(opts.projectQuery !== undefined ? { query: opts.projectQuery } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
  });

  if (selection.status !== "matched") {
    return {
      ok: false,
      ready: false,
      status: selection.status,
      reason: selection.reason,
      candidates: selection.candidates,
    };
  }

  const project = selection.project;
  const orcaBin = resolveOrcaBinary(opts.orcaBin);
  const orcaToken = quoteShellToken(orcaBin);
  const environment = opts.environment ?? "local";
  const since = opts.since ?? "7d";
  const runner = opts.runner ?? defaultOrcaProbeRunner;
  const recommendedStartCommand = `${orcaToken} worktree activate --worktree "path:${project.repoPath}" --environment ${environment}`;

  const psOut = await runner(orcaBin, [
    "worktree",
    "ps",
    "--since",
    since,
    "--environment",
    environment,
    "--json",
  ]);
  const parsed = parseOrcaJson(psOut.stdout);
  if (psOut.exitCode !== 0 || !parsed || parsed.ok === false) {
    return {
      ok: false,
      ready: false,
      status: "orca_unreachable",
      project,
      matchReason: selection.matchReason,
      reason: formatOrcaError("worktree ps", psOut, parsed),
      recommendedStartCommand,
    };
  }

  const rawWorktrees = Array.isArray(parsed.result?.worktrees)
    ? (parsed.result.worktrees as Record<string, unknown>[])
    : [];
  const normalizedRepoPath = normalizeComparablePath(project.repoPath);
  const defaultBranch = project.defaultBranch?.trim();
  const defaultBranchRef = defaultBranch
    ? `refs/heads/${defaultBranch}`
    : undefined;

  const matchedRawWorktree = rawWorktrees.find((wt) => {
    if (!wt || typeof wt !== "object") return false;
    const workspaceKind = asString(wt.workspaceKind);
    if (workspaceKind && workspaceKind !== "git") return false;
    const wtPath = asString(wt.path);
    if (!wtPath) return false;
    if (normalizeComparablePath(wtPath) !== normalizedRepoPath) return false;
    if (wt.isMainWorktree === false) return false;
    const branch = asString(wt.branch);
    if (branch === undefined) return false;
    const matchesDefaultBranch = defaultBranch
      ? branch === defaultBranchRef || branch === defaultBranch
      : branch === "refs/heads/main" || branch === "main";
    return matchesDefaultBranch;
  });

  if (!matchedRawWorktree) {
    return {
      ok: true,
      ready: false,
      status: "no_active_session",
      project,
      matchReason: selection.matchReason,
      reason: `未在 Orca 工作区列表（since=${since}）中找到项目 '${project.id}' 的 main 主工作区 (${project.repoPath})。请先在 Orca 打开该项目 main 工作区并启动主 Agent 会话。`,
      recommendedStartCommand,
    };
  }

  const wtBranch = asString(matchedRawWorktree.branch);
  const wtId = asString(matchedRawWorktree.worktreeId) ?? asString(matchedRawWorktree.id);
  const wtStatus = asString(matchedRawWorktree.workspaceStatus);
  const worktreeInfo: ProjectLeadWorktreeInfo = {
    path: asString(matchedRawWorktree.path) ?? project.repoPath,
    ...(wtBranch ? { branch: wtBranch } : {}),
    ...(typeof matchedRawWorktree.isMainWorktree === "boolean"
      ? { isMainWorktree: matchedRawWorktree.isMainWorktree }
      : {}),
    ...(wtId ? { worktreeId: wtId } : {}),
    ...(wtStatus ? { workspaceStatus: wtStatus } : {}),
  };

  const rawAgents = Array.isArray(matchedRawWorktree.agents)
    ? (matchedRawWorktree.agents as Record<string, unknown>[])
    : [];

  const candidates = rawAgents
    .filter((a) => {
      if (!a || typeof a !== "object") return false;
      if (a.parentPaneKey !== null && a.parentPaneKey !== undefined) {
        return false;
      }
      const state = asString(a.state)?.trim().toLowerCase();
      if (state && NON_ROUTABLE_SESSION_STATES.has(state)) {
        return false;
      }
      const addr = asString(a.address);
      const sessId = asString(a.orcaSessionId);
      return Boolean(addr || sessId);
    })
    .map((a) => {
      const sessId = asString(a.orcaSessionId);
      const address =
        asString(a.address) ?? (sessId ? `orca_session_id:${sessId}` : "");
      const agentName = asString(a.agent);
      const model = asString(a.model);
      const state = asString(a.state);
      const paneKey = asString(a.paneKey);
      const title = asString(a.title);
      const updatedAtRaw =
        typeof a.updatedAt === "number" || typeof a.updatedAt === "string"
          ? a.updatedAt
          : undefined;
      return {
        updatedAtMs: parseTimestampMs(a.updatedAt),
        stateRank: sessionStateRank(state),
        target: {
          address,
          ...(sessId ? { orcaSessionId: sessId } : {}),
          ...(agentName ? { agent: agentName } : {}),
          ...(model ? { model } : {}),
          ...(state ? { state } : {}),
          ...(paneKey ? { paneKey } : {}),
          ...(updatedAtRaw !== undefined ? { updatedAt: updatedAtRaw } : {}),
          ...(title ? { title } : {}),
        } satisfies ProjectLeadSessionTarget,
      };
    })
    .sort((a, b) => {
      if (b.updatedAtMs !== a.updatedAtMs) {
        return b.updatedAtMs - a.updatedAtMs;
      }
      return b.stateRank - a.stateRank;
    });

  const best = candidates[0];
  if (!best) {
    return {
      ok: true,
      ready: false,
      status: "no_active_session",
      project,
      matchReason: selection.matchReason,
      worktree: worktreeInfo,
      reason: `项目 '${project.id}' 的 main 工作区已就绪，但最近 ${since} 内无活跃的顶层主 Agent 会话（已排除子 pane）。请在该工作区启动主 Agent 对话后再路由。`,
      recommendedStartCommand,
    };
  }

  const delegateCommandTemplate = `${orcaToken} orchestration send --to "${best.target.address}" --environment ${environment} --type question --subject "<立项指令书标题>" --body-file <brief.md>`;
  const reportingProtocol =
    "严格使用 `--type question`（绝不使用 `handoff` + `NO_REPLY`）：目标项目 main 主 Agent（Lead）收到指令后必须在隔离的子 Worktree 内调度跨家族 Builder 与 Adversarial Reviewer 完成交付，并通过 `orca orchestration reply` 回传分支、提交 SHA、变更文件与门禁验收证据，由 Coordinator（COO）完成独立只读核查后向人类 Owner 汇总汇报（若由 Owner 在项目 main 直接发起则直接向 Owner 汇报）。";

  return {
    ok: true,
    ready: true,
    status: "routed",
    project,
    matchReason: selection.matchReason,
    worktree: worktreeInfo,
    target: best.target,
    delegateCommandTemplate,
    reportingProtocol,
  };
}
