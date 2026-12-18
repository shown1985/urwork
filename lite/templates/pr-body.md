## Summary

- **Feature**: `<feature-slug>`
- **Baseline Artifacts**:
  - Backlog: `.urwork-lite/<feature-slug>/backlog.md` / `backlog.json`
  - Design Spec *(if UI)*: `.urwork-lite/<feature-slug>/design.md`
  - Contracts *(if shared interfaces)*: `.urwork-lite/<feature-slug>/contracts.md`
- **Outcome**: 1–3 concise bullet points describing what changed and why.

## SMART Backlog Delivery Matrix

| Wave | Task ID | Branch | Developer (`agent/model`) | Reviewer (`agent/model`) | Review Rounds | Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `<task-1>` | `task/<slug>-<task-1>` | `<dev-agent>/<dev-model>` | `<rev-agent>/<rev-model>` | `1` | `PASS` |
| 1 | `<task-2>` | `task/<slug>-<task-2>` | `<dev-agent>/<dev-model>` | `<rev-agent>/<rev-model>` | `1` | `PASS` |
| 2 | `<task-3>` | `task/<slug>-<task-3>` | `<dev-agent>/<dev-model>` | `<rev-agent>/<rev-model>` | `2` | `PASS` |

## Verification Commands

| Command | Scope | Result |
| :--- | :--- | :--- |
| `node packages/lite/src/cli.ts validate --repo .` | Policy & cross-family check | PASS |
| `node packages/lite/src/cli.ts plan-check .urwork-lite/<slug>/backlog.json --repo .` | DAG & file-overlap gate | PASS |
| `<verifyCommand-1>` | Full test / build suite | PASS |

## Cross-Family Code Review Summary

- **Author Family vs Reviewer Family**: `<authorFamily>` vs `<reviewerFamily>` (`enforceCrossFamilyReview: true`)
- **Circuit Breaker**: No task exceeded `maxReviewRounds` (or document any human-resolved escalation).
- **Key Fixes Applied During Review**: Summarize any `[HIGH]`/`[MEDIUM]` items caught and resolved.

## UI Browser Acceptance *(include when `design.md` exists; remove for pure backend/CLI)*

- **Tool**: Orca embedded browser (`orca tab create` / `orca snapshot`)
- **Viewports Checked**: `<e.g., 1440x900 desktop, 390x844 mobile>`
- **Flows Verified**:
  - [ ] Primary happy path matches approved prototype
  - [ ] Empty / error / loading states render cleanly without console errors
