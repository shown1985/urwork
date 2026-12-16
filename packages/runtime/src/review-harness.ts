import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { delimiter, resolve } from "node:path";
import {
  computeContentHash,
  extractDefinedSpecIds,
  extractReviewReceiptJson,
  parseCommandSegment,
  parseReviewReceipt,
  splitShellSegments,
  verifyReviewReceipt,
  type DiffHunkSpec,
  type ForgeInlineComment,
  type Gate0RepoCommandFacts,
  type TriageLevel,
  type VerifyReviewResult,
  type VirtualFileEntry,
} from "@urwork/core";
import {
  getCommittedChangedFiles,
  getDiffHunks,
  getHeadSha,
  inspectWorktreeCleanliness,
  readGitFileAtRef,
} from "./git-worktree.ts";

function normalizePosix(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function isExecutableOnPath(commandName: string): boolean {
  if (!commandName || commandName.includes("/") || commandName.includes("\\")) {
    return false;
  }
  // Common POSIX shell builtins that are valid without existing in PATH.
  if (
    commandName === "cd" ||
    commandName === "export" ||
    commandName === "set" ||
    commandName === "test" ||
    commandName === "["
  ) {
    return true;
  }

  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
      : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = resolve(dir, `${commandName}${ext}`);
      try {
        accessSync(
          candidate,
          process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK,
        );
        return true;
      } catch {
        // Keep scanning PATH.
      }
    }
  }
  return false;
}

/**
 * Collects deterministic repo-local command facts for Track 2 Gate 0:
 * - Hard facts: nearest package.json#scripts and relative script file existence.
 * - Soft warnings only: PATH availability (never blocks minimal-PATH GUI MCP servers).
 */
export function probeGate0RepoCommandFacts(
  repoRoot: string,
  gateCommands: readonly string[],
): Gate0RepoCommandFacts {
  const pkgPath = resolve(repoRoot, "package.json");
  let packageScripts: string[] | undefined;
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        readonly scripts?: Record<string, unknown>;
      };
      if (parsed.scripts && typeof parsed.scripts === "object") {
        packageScripts = Object.keys(parsed.scripts);
      }
    } catch {
      // Ignore unparseable package.json here.
    }
  }

  const existingRelativeScripts: string[] = [];
  const pathWarnings: string[] = [];
  const warnedExecutables = new Set<string>();

  for (const cmd of gateCommands) {
    for (const seg of splitShellSegments(cmd)) {
      const parsed = parseCommandSegment(seg);
      if (!parsed) continue;
      if (parsed.relativeScriptPath) {
        const absScript = resolve(repoRoot, parsed.relativeScriptPath);
        if (existsSync(absScript)) {
          existingRelativeScripts.push(parsed.relativeScriptPath);
        }
      } else if (
        !warnedExecutables.has(parsed.executable) &&
        !isExecutableOnPath(parsed.executable)
      ) {
        warnedExecutables.add(parsed.executable);
        pathWarnings.push(
          `Executable '${parsed.executable}' was not found on current PATH (warning only; may exist on remote/container execution host).`,
        );
      }
    }
  }

  return {
    ...(packageScripts ? { packageScripts } : {}),
    existingRelativeScripts,
    pathWarnings,
  };
}

export interface VerifyWorkspaceReviewOptions {
  readonly worktreePath: string;
  readonly baseRef: string;
  readonly headRef?: string;
  readonly expectedHeadSha?: string;
  readonly level: TriageLevel;
  /** Primary receipt source (agent stdout or direct JSON string). */
  readonly rawReceiptText?: string;
  /** Secondary fallback file path if stdout had no JSON receipt. */
  readonly receiptFilePath?: string;
  readonly specPath?: string;
  readonly specContent?: string;
  readonly expectedAcIds?: readonly string[];
  readonly expectedSpecHash?: string;
  readonly expectedHandoffHash?: string;
  readonly handoffContent?: string;
  readonly authorModel?: string;
  readonly reviewerModel?: string;
  /** Optional persistence destination OUTSIDE the worktree (e.g. repoRoot/.urwork/state/reviews/<id>.json). */
  readonly persistToPath?: string;
}

export interface WorkspaceReviewReport {
  readonly verification: VerifyReviewResult;
  readonly headSha: string;
  readonly baseRef: string;
  readonly changedFiles: readonly string[];
  readonly diffHunks: readonly DiffHunkSpec[];
  readonly warnings: readonly string[];
  readonly persistedReceiptPath?: string;
}

/**
 * Verifies a review receipt against committed git objects (`git show <ref>:<path>`)
 * inside a clean worktree. Never trusts mutable working-tree text for anchor checks.
 */
export function verifyWorkspaceReview(
  opts: VerifyWorkspaceReviewOptions,
): WorkspaceReviewReport {
  const headRef = opts.headRef ?? "HEAD";
  const headSha = getHeadSha(opts.worktreePath, headRef);
  const cleanliness = inspectWorktreeCleanliness(opts.worktreePath);
  const warnings: string[] = [];

  if (cleanliness.untrackedFiles.length > 0) {
    warnings.push(
      `Untracked files observed in review worktree (non-blocking warning): ${cleanliness.untrackedFiles.join(", ")}`,
    );
  }

  const headMoved =
    opts.expectedHeadSha !== undefined &&
    headSha.toLowerCase() !== opts.expectedHeadSha.toLowerCase();
  const workspaceMutated = cleanliness.trackedDirty.length > 0 || headMoved;
  const mutatedFiles = [
    ...cleanliness.trackedDirty,
    ...(headMoved ? [`HEAD(${opts.expectedHeadSha}->${headSha})`] : []),
  ];

  const changedFiles = getCommittedChangedFiles(
    opts.worktreePath,
    opts.baseRef,
    headRef,
  );
  const diffHunks = getDiffHunks(opts.worktreePath, opts.baseRef, headRef);

  // Resolve receipt text: primary (stdout / rawText) -> secondary file fallback.
  let rawReceiptText: string | null = null;
  if (opts.rawReceiptText && extractReviewReceiptJson(opts.rawReceiptText)) {
    rawReceiptText = opts.rawReceiptText;
  } else if (opts.receiptFilePath && existsSync(opts.receiptFilePath)) {
    rawReceiptText = readFileSync(opts.receiptFilePath, "utf8");
  } else if (opts.rawReceiptText) {
    rawReceiptText = opts.rawReceiptText;
  }

  const headFiles: Record<string, VirtualFileEntry> = {};
  const baseFiles: Record<string, VirtualFileEntry> = {};

  const loadInto = (relPath: string, side: "head" | "base") => {
    const norm = normalizePosix(relPath);
    if (!norm) return;
    const target = side === "head" ? headFiles : baseFiles;
    if (norm in target) return;
    const ref = side === "head" ? headRef : opts.baseRef;
    const res = readGitFileAtRef(opts.worktreePath, ref, norm);
    if (res.exists) {
      target[norm] = { content: res.content };
    }
  };

  for (const f of changedFiles) {
    loadInto(f, "head");
    loadInto(f, "base");
  }
  loadInto("AGENTS.md", "head");

  // Resolve SPEC content & virtual path so missing-implementation findings can always anchor to SPEC.
  let effectiveSpecPath = opts.specPath ? normalizePosix(opts.specPath) : undefined;
  let effectiveSpecContent = opts.specContent;
  if (effectiveSpecPath && effectiveSpecContent === undefined) {
    const gitSpec = readGitFileAtRef(opts.worktreePath, headRef, effectiveSpecPath);
    if (gitSpec.exists && gitSpec.content !== null) {
      effectiveSpecContent = gitSpec.content;
    } else {
      const absSpec = resolve(opts.worktreePath, effectiveSpecPath);
      if (existsSync(absSpec)) {
        effectiveSpecContent = readFileSync(absSpec, "utf8");
      }
    }
  }
  if (effectiveSpecContent !== undefined) {
    const mountPath = effectiveSpecPath ?? ".urwork/specs/active-spec.md";
    effectiveSpecPath = mountPath;
    headFiles[mountPath] = { content: effectiveSpecContent };
  }

  if (opts.handoffContent !== undefined) {
    headFiles[".urwork/HANDOFF.md"] = { content: opts.handoffContent };
  }

  // Pre-parse receipt to load any referenced ripple/base files from git object storage.
  const preParsed = parseReviewReceipt(rawReceiptText);
  if (preParsed.ok) {
    for (const f of preParsed.receipt.findings) {
      loadInto(f.file, f.side ?? "head");
      if (f.via) {
        loadInto(f.via.file, "head");
        loadInto(f.via.file, "base");
      }
    }
    for (const w of preParsed.receipt.witness ?? []) {
      loadInto(w.file, w.side ?? "head");
    }
  }

  const expectedAcIds =
    opts.expectedAcIds ??
    (effectiveSpecContent
      ? extractDefinedSpecIds(effectiveSpecContent).filter((id) =>
          id.startsWith("AC-"),
        )
      : undefined);

  const actualSpecHash =
    effectiveSpecContent !== undefined
      ? computeContentHash(effectiveSpecContent)
      : undefined;
  const actualHandoffHash =
    opts.handoffContent !== undefined
      ? computeContentHash(opts.handoffContent)
      : undefined;

  const verification = verifyReviewReceipt({
    rawReceiptText,
    level: opts.level,
    currentHeadSha: headSha,
    changedFiles,
    diffHunks,
    headFiles,
    baseFiles,
    ...(effectiveSpecPath ? { specPath: effectiveSpecPath } : {}),
    ...(expectedAcIds && expectedAcIds.length > 0 ? { expectedAcIds } : {}),
    ...(opts.expectedSpecHash ? { expectedSpecHash: opts.expectedSpecHash } : {}),
    ...(actualSpecHash ? { actualSpecHash } : {}),
    ...(opts.expectedHandoffHash
      ? { expectedHandoffHash: opts.expectedHandoffHash }
      : {}),
    ...(actualHandoffHash ? { actualHandoffHash } : {}),
    workspaceMutated,
    ...(mutatedFiles.length > 0 ? { mutatedFiles } : {}),
    ...(opts.authorModel ? { authorModel: opts.authorModel } : {}),
    ...(opts.reviewerModel ? { reviewerModel: opts.reviewerModel } : {}),
  });

  let persistedReceiptPath: string | undefined;
  if (opts.persistToPath) {
    mkdirSync(resolve(opts.persistToPath, ".."), { recursive: true });
    writeFileSync(
      opts.persistToPath,
      `${JSON.stringify(
        {
          recordedAt: new Date().toISOString(),
          headSha,
          baseRef: opts.baseRef,
          outcome: verification.outcome,
          integrityPassed: verification.integrityPassed,
          reviewApproved: verification.reviewApproved,
          receipt: verification.receipt ?? null,
          violations: verification.violations,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    persistedReceiptPath = opts.persistToPath;
  }

  return {
    verification,
    headSha,
    baseRef: opts.baseRef,
    changedFiles,
    diffHunks,
    warnings,
    ...(persistedReceiptPath ? { persistedReceiptPath } : {}),
  };
}

/**
 * Formats a verified review receipt for Forge PR submission:
 * - Only head-side findings whose line falls inside PR diff hunks become inline comments.
 * - Base-side, SPEC, and ripple findings are rendered clearly in the top-level review body.
 */
export function formatReviewForForge(
  verification: VerifyReviewResult,
  diffHunks: readonly DiffHunkSpec[],
): {
  readonly verdict: "PASS" | "REJECT";
  readonly body: string;
  readonly comments: readonly ForgeInlineComment[];
} {
  const verdict = verification.recomputedVerdict ?? "REJECT";
  const receipt = verification.receipt;
  const hunkByFile = new Map(diffHunks.map((h) => [normalizePosix(h.file), h]));

  const comments: ForgeInlineComment[] = [];
  const bodyLines: string[] = [
    `Zero-Trust Review Verdict: **${verdict}** (\`${receipt?.headSha ?? "unknown"}\`)`,
  ];

  if (receipt && receipt.findings.length > 0) {
    const bodyOnlyFindings: string[] = [];
    for (const f of receipt.findings) {
      if (f.severity !== "blocking") {
        bodyOnlyFindings.push(`- [note] \`${f.file}\`: ${f.summary}`);
        continue;
      }
      const line = f.lines?.[0];
      const hunk = hunkByFile.get(normalizePosix(f.file));
      const inNewHunk =
        (f.side ?? "head") === "head" &&
        line !== undefined &&
        hunk !== undefined &&
        hunk.newRanges.some(([s, e]) => line >= s && line <= e);

      if (inNewHunk) {
        comments.push({
          path: f.file,
          line,
          body: `[blocking] ${f.summary}`,
        });
      } else {
        const loc = f.lines ? `:${f.lines[0]}-${f.lines[1]}` : "";
        const sideTag = f.side === "base" ? " (base)" : "";
        const viaTag = f.via ? ` via ${f.via.file}:${f.via.line}` : "";
        bodyOnlyFindings.push(
          `- [blocking] \`${f.file}${loc}\`${sideTag}${viaTag}: ${f.summary}`,
        );
      }
    }
    if (bodyOnlyFindings.length > 0) {
      bodyLines.push("", "### Findings", ...bodyOnlyFindings);
    }
  } else if (verdict === "PASS" && receipt?.witness && receipt.witness.length > 0) {
    bodyLines.push(
      "",
      `Verified ${receipt.witness.length} in-hunk witness anchor(s).`,
    );
  }

  return {
    verdict,
    body: bodyLines.join("\n"),
    comments,
  };
}
