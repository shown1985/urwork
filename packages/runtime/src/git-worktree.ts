import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { WorkspaceHandle } from "@urwork/core";

/**
 * Pure native git worktree manager (zero Orca dependency).
 * Supports baseline isolation and zero-copy readonly symlink mounting for
 * large unversioned datasets (e.g. data/raw/).
 */
export function createGitWorktree(opts: {
  readonly repoRoot: string;
  readonly baseRef: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly readonlyLinks?: readonly string[];
}): WorkspaceHandle {
  mkdirSync(dirname(opts.worktreePath), { recursive: true });

  execFileSync(
    "git",
    ["worktree", "add", "-b", opts.branch, opts.worktreePath, opts.baseRef],
    { cwd: opts.repoRoot, stdio: "pipe" },
  );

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
    branch: opts.branch,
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
 * and untracked non-ignored files inside a worktree.
 */
export function getChangedFiles(
  worktreePath: string,
  baseRef?: string,
): readonly string[] {
  const files = new Set<string>();
  if (baseRef) {
    for (const f of runGitLines(worktreePath, [
      "diff",
      "--name-only",
      `${baseRef}...HEAD`,
    ])) {
      files.add(f);
    }
  }
  for (const f of runGitLines(worktreePath, ["diff", "--cached", "--name-only"])) {
    files.add(f);
  }
  for (const f of runGitLines(worktreePath, ["diff", "--name-only"])) {
    files.add(f);
  }
  for (const f of runGitLines(worktreePath, [
    "ls-files",
    "--others",
    "--exclude-standard",
  ])) {
    files.add(f);
  }
  return Array.from(files).sort();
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

export function getHeadSha(worktreePath: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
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
