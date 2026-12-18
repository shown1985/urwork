## Summary

- **Feature**: `<feature-slug>` (`feature/<feature-slug>` → `main`)
- **Product Backlog Links**:
  - Closes `#<story-issue-number>`
  - Refs `#<epic-issue-number>` *(omit if standalone bug/story)*
- **OpenDesign Prototype** *(if UI)*: `<https://opendesign-prototype-url-from-issue>`
- **Outcome**: 1–3 concise bullet points describing what changed and why.

## 4-Gate Preflight & Merge Readiness Checklist

| Gate | Requirement | Status |
| :--- | :--- | :--- |
| **1. Branch & Diff Purity** | Source is `feature/<slug>` (not `main`), working tree clean, zero `.urwork-lite/` artifacts (`pr.includeArtifacts: false`) | PASS |
| **2. Base Freshness** | `0` commits behind `origin/main` and `>= 1` commit ahead | PASS |
| **3. CI & Verification** | All `verifyCommands` and host forge CI checks green (`checks.passed: true`) | PASS |
| **4. Reviews & SHA Lock** | Zero unresolved `CHANGES_REQUESTED`, cross-family review passed, `--verified-sha` matches live `headSha` | PASS |

## SMART Backlog Delivery Matrix

| Wave | Task ID | Branch | Developer (`agent/model`) | Reviewer (`agent/model`) | Review Rounds | Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `<task-1>` | `task/<slug>-<task-1>` | `<dev-agent>/<dev-model>` | `<rev-agent>/<rev-model>` | `1` | `PASS` |
| 1 | `<task-2>` | `task/<slug>-<task-2>` | `<dev-agent>/<dev-model>` | `<rev-agent>/<rev-model>` | `1` | `PASS` |
| 2 | `<task-3>` | `task/<slug>-<task-3>` | `<dev-agent>/<dev-model>` | `<rev-agent>/<rev-model>` | `2` | `PASS` |

## Verification Commands

| Command | Scope | Result |
| :--- | :--- | :--- |
| `urwork_lite validate --repo .` | Policy & cross-family check | PASS |
| `urwork_lite plan-check /tmp/urwork-lite-<slug>/backlog.json --repo .` | DAG & file-overlap gate | PASS |
| `<verifyCommand-1>` | Full test / build suite | PASS |

## Cross-Family Code Review Summary

- **Author Family vs Reviewer Family**: `<authorFamily>` vs `<reviewerFamily>` (`enforceCrossFamilyReview: true`)
- **Circuit Breaker**: No task exceeded `maxReviewRounds` (or document any human-resolved escalation).
- **Key Fixes Applied During Review**: Summarize any `[HIGH]`/`[MEDIUM]` items caught and resolved.

## UI Browser Acceptance *(include when UI changes exist; remove for pure backend/CLI)*

- **Tool**: Orca embedded browser (`orca tab create` / `orca snapshot`) on `feature/<slug>`
- **Viewports Checked**: `<e.g., 1440x900 desktop, 390x844 mobile>`
- **Flows Verified**:
  - [ ] Primary happy path matches approved OpenDesign prototype
  - [ ] Empty / error / loading states render cleanly without console errors
