import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { WorkspaceHandle } from "@urwork/core";

export const INTERNAL_URWORK_PATHSPEC_EXCLUDES: readonly string[] = [
  ":(exclude).urwork/runtime",
  ":(exclude).urwork/reviews",
  ":(exclude).urwork/state",
  ":(exclude).urwork/worktrees",
];

function normalizePosix(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "");
}

function isInternalUrworkArtifact(filePath: string): boolean {
  const norm = normalizePosix(filePath);
  return (
    norm.startsWith(".urwork/runtime/") ||
    norm === ".urwork/runtime" ||
    norm.startsWith(".urwork/reviews/") ||
    norm === ".urwork/reviews" ||
    norm.startsWith(".urwork/state/") ||
    norm === ".urwork/state" ||
    norm.startsWith(".urwork/worktrees/") ||
    norm === ".urwork/worktrees"
  );
}

/**
 * Pure native git worktree manager (zero Orca dependency).
 * Supports baseline branch isolation, detached read-only review checkouts,
 * and zero-copy readonly symlink mounting for large unversioned datasets.
 */
/**
 * Materializes git-ignored `node_modules` links in a child worktree when the main
 * repo has `node_modules`, pointing workspace symlinks (`packages/*`) to the
 * child worktree's own directories rather than the main checkout.
 */
export function ensureWorktreeNodeModules(
  repoRoot: string,
  worktreePath: string,
): void {
  const absRepo = resolve(repoRoot);
  const absWt = resolve(worktreePath);
  if (absRepo === absWt || !existsSync(absWt)) return;

  const srcNm = resolve(absRepo, "node_modules");
  const dstNm = resolve(absWt, "node_modules");
  if (!existsSync(srcNm) || existsSync(dstNm)) return;

  try {
    execFileSync("git", ["check-ignore", "-q", "node_modules/"], {
      cwd: absWt,
      stdio: "ignore",
    });
  } catch {
    return;
  }

  const linkPackageEntry = (srcEntry: string, dstEntry: string): void => {
    const stat = lstatSync(srcEntry);
    if (stat.isSymbolicLink()) {
      const linkTarget = resolve(dirname(srcEntry), readlinkSync(srcEntry));
      const relToRepo = relative(absRepo, linkTarget);
      if (
        relToRepo &&
        !relToRepo.startsWith("..") &&
        !isAbsolute(relToRepo)
      ) {
        const wtTarget = resolve(absWt, relToRepo);
        if (existsSync(wtTarget)) {
          mkdirSync(dirname(dstEntry), { recursive: true });
          symlinkSync(wtTarget, dstEntry);
          return;
        }
      }
    }
    mkdirSync(dirname(dstEntry), { recursive: true });
    symlinkSync(srcEntry, dstEntry);
  };

  for (const dirent of readdirSync(srcNm, { withFileTypes: true })) {
    if (dirent.name === ".package-lock.json") continue;
    const srcTop = resolve(srcNm, dirent.name);
    const dstTop = resolve(dstNm, dirent.name);
    if (dirent.name.startsWith("@") && dirent.isDirectory()) {
      for (const sub of readdirSync(srcTop, { withFileTypes: true })) {
        linkPackageEntry(resolve(srcTop, sub.name), resolve(dstTop, sub.name));
      }
    } else {
      linkPackageEntry(srcTop, dstTop);
    }
  }
}

export function createGitWorktree(opts: {
  readonly repoRoot: string;
  readonly baseRef: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly checkoutRef?: string;
  readonly detach?: boolean;
  readonly readonlyLinks?: readonly string[];
}): WorkspaceHandle {
  mkdirSync(dirname(opts.worktreePath), { recursive: true });

  const gitArgs = opts.detach
    ? ["worktree", "add", "--detach", opts.worktreePath, opts.checkoutRef ?? opts.baseRef]
    : ["worktree", "add", "-b", opts.branch, opts.worktreePath, opts.checkoutRef ?? opts.baseRef];

  execFileSync("git", gitArgs, { cwd: opts.repoRoot, stdio: "pipe" });
  ensureWorktreeNodeModules(opts.repoRoot, opts.worktreePath);

  const mounted: string[] = [];
  for (const relPath of opts.readonlyLinks ?? []) {
    const src = resolve(opts.repoRoot, relPath);
    const dst = resolve(opts.worktreePath, relPath);
    if (existsSync(src) && !existsSync(dst)) {
      mkdirSync(dirname(dst), { recursive: true });
      symlinkSync(src, dst);
      mounted.push(relPath);
    }
  }

  return {
    id: opts.branch,
    repoRoot: opts.repoRoot,
    worktreePath: opts.worktreePath,
    branch: opts.detach ? `detached:${opts.checkoutRef ?? opts.baseRef}` : opts.branch,
    baseRef: opts.baseRef,
    readonlyLinks: mounted,
  };
}

export function removeGitWorktree(handle: WorkspaceHandle): void {
  execFileSync("git", ["worktree", "remove", "--force", handle.worktreePath], {
    cwd: handle.repoRoot,
    stdio: "pipe",
  });
}

function runGitLines(cwd: string, args: readonly string[]): string[] {
  const out = execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  })
    .toString("utf8")
    .trim();
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Collects changed files across committed diff vs baseRef, staged, unstaged,
 * and untracked non-ignored files inside a worktree while excluding urwork's
 * internal runtime/review/state directories (independent of target repo .gitignore).
 */
export function getChangedFiles(
  worktreePath: string,
  baseRef?: string,
): readonly string[] {
  const files = new Set<string>();
  const addFiltered = (list: readonly string[]) => {
    for (const f of list) {
      const norm = normalizePosix(f);
      if (norm && !isInternalUrworkArtifact(norm)) {
        files.add(norm);
      }
    }
  };

  if (baseRef) {
    addFiltered(
      runGitLines(worktreePath, [
        "diff",
        "--name-only",
        `${baseRef}...HEAD`,
        "--",
        ".",
        ...INTERNAL_URWORK_PATHSPEC_EXCLUDES,
      ]),
    );
  }
  addFiltered(
    runGitLines(worktreePath, [
      "diff",
      "--cached",
      "--name-only",
      "--",
      ".",
      ...INTERNAL_URWORK_PATHSPEC_EXCLUDES,
    ]),
  );
  addFiltered(
    runGitLines(worktreePath, [
      "diff",
      "--name-only",
      "--",
      ".",
      ...INTERNAL_URWORK_PATHSPEC_EXCLUDES,
    ]),
  );
  addFiltered(
    runGitLines(worktreePath, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "--",
      ".",
      ...INTERNAL_URWORK_PATHSPEC_EXCLUDES,
    ]),
  );
  return Array.from(files).sort();
}

export function getCommittedChangedFiles(
  worktreePath: string,
  baseRef: string,
  headRef = "HEAD",
): readonly string[] {
  return runGitLines(worktreePath, [
    "diff",
    "--name-only",
    `${baseRef}...${headRef}`,
    "--",
    ".",
    ...INTERNAL_URWORK_PATHSPEC_EXCLUDES,
  ])
    .map(normalizePosix)
    .filter((f) => f.length > 0 && !isInternalUrworkArtifact(f))
    .sort();
}

export interface WorktreeCleanStatus {
  readonly clean: boolean;
  readonly trackedDirty: readonly string[];
  readonly untrackedFiles: readonly string[];
}

/**
 * Inspects git status excluding urwork's internal directories so business repos
 * without `.urwork/` in `.gitignore` do not suffer false-positive dirty errors.
 */
export function inspectWorktreeCleanliness(worktreePath: string): WorktreeCleanStatus {
  const raw = execFileSync(
    "git",
    [
      "status",
      "--porcelain",
      "-uall",
      "--",
      ".",
      ...INTERNAL_URWORK_PATHSPEC_EXCLUDES,
    ],
    {
      cwd: worktreePath,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).toString("utf8");

  const trackedDirty: string[] = [];
  const untrackedFiles: string[] = [];

  for (const line of raw.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const statusCode = line.slice(0, 2);
    const rawPath = line.slice(3).trim();
    const effectivePath = normalizePosix(
      rawPath.includes(" -> ") ? (rawPath.split(" -> ").pop() ?? rawPath) : rawPath,
    );
    if (!effectivePath || isInternalUrworkArtifact(effectivePath)) continue;
    if (statusCode === "??") {
      untrackedFiles.push(effectivePath);
    } else {
      trackedDirty.push(effectivePath);
    }
  }

  return {
    clean: trackedDirty.length === 0 && untrackedFiles.length === 0,
    trackedDirty: trackedDirty.sort(),
    untrackedFiles: untrackedFiles.sort(),
  };
}

export interface GitFileReadResult {
  readonly exists: boolean;
  /** UTF-8 text content, or null if file is binary or missing. */
  readonly content: string | null;
  readonly isBinary: boolean;
}

/**
 * Reads a file directly from git object storage (`git show <ref>:<path>`)
 * rather than from the mutable working tree.
 */
export function readGitFileAtRef(
  worktreePath: string,
  ref: string,
  relPath: string,
): GitFileReadResult {
  const norm = normalizePosix(relPath);
  if (!norm || norm.startsWith("../") || norm.includes("/../")) {
    return { exists: false, content: null, isBinary: false };
  }
  try {
    const buf = execFileSync("git", ["show", `${ref}:${norm}`], {
      cwd: worktreePath,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 10 * 1024 * 1024,
    });
    // Check first 8KB for NUL bytes to identify binary objects deterministically.
    const probeLen = Math.min(buf.length, 8192);
    for (let i = 0; i < probeLen; i += 1) {
      if (buf[i] === 0) {
        return { exists: true, content: null, isBinary: true };
      }
    }
    return { exists: true, content: buf.toString("utf8"), isBinary: false };
  } catch {
    return { exists: false, content: null, isBinary: false };
  }
}

export interface FileDiffHunkSummary {
  readonly file: string;
  /** 1-based inclusive line ranges on the new (HEAD) side; empty for pure deletions. */
  readonly newRanges: readonly (readonly [number, number])[];
  /** 1-based inclusive line ranges on the old (base) side. */
  readonly oldRanges: readonly (readonly [number, number])[];
  readonly addedLines: number;
  readonly deletedLines: number;
  readonly deletedFile: boolean;
}

/**
 * Parses `git diff -U0 <baseRef>...<headRef>` into exact per-file hunk ranges.
 */
export function parseUnifiedDiffHunks(diffText: string): readonly FileDiffHunkSummary[] {
  const summaries: FileDiffHunkSummary[] = [];
  let current: {
    file: string;
    newRanges: [number, number][];
    oldRanges: [number, number][];
    addedLines: number;
    deletedLines: number;
    deletedFile: boolean;
  } | null = null;

  const flush = () => {
    if (current && current.file && !isInternalUrworkArtifact(current.file)) {
      summaries.push({
        file: current.file,
        newRanges: current.newRanges,
        oldRanges: current.oldRanges,
        addedLines: current.addedLines,
        deletedLines: current.deletedLines,
        deletedFile: current.deletedFile,
      });
    }
  };

  for (const line of diffText.split(/\r?\n/)) {
    const diffMatch = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (diffMatch) {
      flush();
      const bPath = normalizePosix(diffMatch[2] ?? "");
      current = {
        file: bPath,
        newRanges: [],
        oldRanges: [],
        addedLines: 0,
        deletedLines: 0,
        deletedFile: false,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("deleted file mode ")) {
      current.deletedFile = true;
      continue;
    }
    if (line.startsWith("+++ b/")) {
      current.file = normalizePosix(line.slice("+++ b/".length));
      continue;
    }
    const hunkMatch = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunkMatch) {
      const oldStart = Number(hunkMatch[1]);
      const oldCount = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      const newStart = Number(hunkMatch[3]);
      const newCount = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;

      if (oldCount > 0) {
        current.oldRanges.push([oldStart, oldStart + oldCount - 1]);
        current.deletedLines += oldCount;
      }
      if (newCount > 0) {
        current.newRanges.push([newStart, newStart + newCount - 1]);
        current.addedLines += newCount;
      }
    }
  }

  flush();
  return summaries;
}

export function getDiffHunks(
  worktreePath: string,
  baseRef: string,
  headRef = "HEAD",
): readonly FileDiffHunkSummary[] {
  const raw = execFileSync(
    "git",
    [
      "diff",
      "-U0",
      "--no-color",
      `${baseRef}...${headRef}`,
      "--",
      ".",
      ...INTERNAL_URWORK_PATHSPEC_EXCLUDES,
    ],
    {
      cwd: worktreePath,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 10 * 1024 * 1024,
    },
  ).toString("utf8");
  return parseUnifiedDiffHunks(raw);
}

export function getDiffExcerpt(
  worktreePath: string,
  baseRef?: string,
  maxLines = 60,
): string {
  const args = baseRef ? ["diff", `${baseRef}...HEAD`] : ["diff", "HEAD"];
  const raw = execFileSync("git", args, {
    cwd: worktreePath,
    stdio: ["ignore", "pipe", "pipe"],
  }).toString("utf8");
  const lines = raw.split(/\r?\n/);
  if (lines.length <= maxLines) return raw.trim();
  return [
    ...lines.slice(0, maxLines),
    `... (${lines.length - maxLines} lines omitted)`,
  ].join("\n");
}

export function getHeadSha(worktreePath: string, ref = "HEAD"): string {
  return execFileSync("git", ["rev-parse", ref], {
    cwd: worktreePath,
    stdio: ["ignore", "pipe", "pipe"],
  })
    .toString("utf8")
    .trim();
}

export function isAncestor(
  repoRoot: string,
  ancestorRef: string,
  headRef = "HEAD",
): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestorRef, headRef], {
      cwd: repoRoot,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}
