import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { WorkspaceHandle } from "../../core/src/types.ts";

/**
 * Pure native git worktree manager (zero Orca dependency).
 * Supports two-level buffering (epic/<id> -> task/<id>-<n>) and zero-copy
 * readonly symlink mounting for large unversioned datasets (e.g. data/raw/).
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
