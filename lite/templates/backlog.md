# SMART Product Backlog — `<feature-slug>`

- **Baseline Branch**: `feature/<feature-slug>`
- **Machine-Checked Plan**: `.urwork-lite/<feature-slug>/backlog.json`
- **Design Doc**: `.urwork-lite/<feature-slug>/design.md` *(omit if pure backend/CLI)*
- **Contracts Doc**: `.urwork-lite/<feature-slug>/contracts.md` *(optional — include only when concurrent tasks share interfaces)*

## Goal

State the single user-visible outcome this feature delivers in 2–3 concrete sentences.

## Non-Goals (Explicitly Out of Scope)

- Out-of-scope item 1 (deferred to a future iteration)
- Out-of-scope item 2

## Wave & DAG Summary

> Verified with `node packages/lite/src/cli.ts plan-check .urwork-lite/<feature-slug>/backlog.json`.
> Tasks in the same wave MUST own disjoint file patterns. Directory scopes MUST end with `/` or `/**` (e.g., `src/api/` or `src/api/**`, not bare `src/api`).

| Wave | Task ID | Depends On | Owned Files / Globs | Verify Command |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `<task-1>` | — | `src/module-a/**`, `test/module-a.test.ts` | `node --test test/module-a.test.ts` |
| 1 | `<task-2>` | — | `src/module-b/**`, `test/module-b.test.ts` | `node --test test/module-b.test.ts` |
| 2 | `<task-3>` | `<task-1>`, `<task-2>` | `src/index.ts`, `test/integration.test.ts` | `node --test test/integration.test.ts` |

## Task Details

### `<task-1>` — Short Imperative Title
- **Owned Files**: `src/module-a/**`, `test/module-a.test.ts`
- **Depends On**: none
- **Acceptance Criteria**:
  - [ ] Observable behavior 1
  - [ ] Observable behavior 2
  - [ ] Edge case / failure handling covered by unit test
- **Verify Command**: `node --test test/module-a.test.ts`

### `<task-2>` — Short Imperative Title
- **Owned Files**: `src/module-b/**`, `test/module-b.test.ts`
- **Depends On**: none
- **Acceptance Criteria**:
  - [ ] Observable behavior 1
  - [ ] Edge case / failure handling covered by unit test
- **Verify Command**: `node --test test/module-b.test.ts`

### `<task-3>` — Integration & Wiring Title
- **Owned Files**: `src/index.ts`, `test/integration.test.ts`
- **Depends On**: `<task-1>`, `<task-2>`
- **Acceptance Criteria**:
  - [ ] Connects `<task-1>` and `<task-2>` according to `contracts.md`
  - [ ] End-to-end verification passes cleanly
- **Verify Command**: `node --test test/integration.test.ts`
