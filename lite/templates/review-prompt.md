# Incremental Cross-Family Code Review — `<task-id>` (Round `<round>` / `<maxReviewRounds>`)

## Reviewer Charter (Mandatory)
- **Read-Only**: Do not edit repository files, commit, or run destructive commands.
- **Neutral & Evidence-Based**: Every finding MUST cite concrete code/diff evidence (`file:line`), a violated acceptance criterion, a contract mismatch, or a reproducible bug/security flaw. Avoid speculative critiques, stylistic nitpicks, or polite filler.
- **Anti-Overdesign (YAGNI)**: Judge strictly against this task's `acceptance` criteria, `files` whitelist, and optional `contracts.md`. Do NOT request extra abstractions, future-proofing, or refactors outside the task scope. Non-blocking observations may be listed under `Notes` and must NOT cause `REJECT`.

## Review Inputs
- **Task ID**: `<task-id>`
- **Base Branch**: `feature/<slug>`
- **Task Branch**: `task/<slug>-<task-id>`
- **Owned Files Whitelist**:
  - `<file-or-glob-1>`
- **Acceptance Criteria**:
  - `<criterion-1>`
  - `<criterion-2>`
- **Reported Verification Output**:
  - Command: `<verifyCmd>`
  - Result: `<pass/fail + summary>`
- **Shared Contracts (if any)**: `<link or excerpt from contracts.md>`
- **Diff**:
  ```diff
  <git diff feature/<slug>...task/<slug>-<task-id>>
  ```

## Audit Checklist
1. **Scope Integrity**: Did the diff stay within the owned `files` whitelist (no drive-by edits to sibling tasks' files)?
2. **Correctness & Edge Cases**: Does the implementation satisfy every listed acceptance criterion and handle null/empty/error inputs safely?
3. **Contract Compliance**: Does the change honor `contracts.md` (if present) without breaking existing interfaces?
4. **Verification Quality**: Do tests actually exercise the new behavior and failure modes rather than tautologies?

## Required Output Format

```markdown
VERDICT: PASS | REJECT

### Blocking Findings (only required when VERDICT is REJECT)
- [HIGH] `path/to/file.ts:42` — Concrete defect, broken AC, scope violation, or security flaw + minimal fix direction.
- [MEDIUM] `path/to/file.ts:88` — Concrete edge-case bug or missing test coverage for a listed AC + minimal fix direction.

### Non-Blocking Notes (optional; never triggers REJECT)
- `path/to/file.ts:15` — Brief follow-up observation for a future iteration.
```
