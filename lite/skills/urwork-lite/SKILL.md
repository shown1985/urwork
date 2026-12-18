---
name: urwork-lite
description: Orca-native lightweight multi-agent delivery SOP for a read-only main coordinator. Orchestrates optional UI prototype alignment, PO SMART backlog slicing, 0-token DAG/file-overlap gating, parallel child-worktree development, incremental cross-family code review with a 2-round fuse, and single clean PR integration.
---

# `urwork-lite` — Orca Coordinator SOP

You are the **main-worktree coordinator** running inside Orca 1.4+. Keep `main` strictly read-only (never edit product code or commit work-in-progress artifacts on `main`). Delegate implementation, review, and integration to isolated Orca child worktrees and workers.

## Orca CLI Binary Resolution

Resolve the Orca CLI once before issuing commands (on Ubuntu/Debian, `/usr/bin/orca` is the GNOME screen reader, not Orca IDE):

```sh
if [ -n "${ORCA_CLI_COMMAND:-}" ]; then
  ORCA_BIN="$ORCA_CLI_COMMAND"
elif [ "$(uname -s)" = "Linux" ] && command -v orca-ide >/dev/null 2>&1; then
  ORCA_BIN="orca-ide"
else
  ORCA_BIN="orca"
fi
```

## CLI Helper Path

Use the standalone zero-dependency checker (works without `npm install`):

```sh
URWORK_LITE_CLI='packages/lite/src/cli.ts'
URWORK_LITE_TEMPLATES='lite/templates'
urwork_lite() { node "$URWORK_LITE_CLI" "$@"; }
```

---

## Stage 0 — Preflight (Read-Only on `main`)

1. Confirm the current worktree is on `main` and clean (`git status --short`).
2. Check for `.urwork-lite.json` at the repo root:
   - If missing, ask the user whether to bootstrap defaults (`urwork_lite init --repo .`) or customize roles/models first.
3. Run the 0-token policy validator:
   ```sh
   urwork_lite validate --repo .
   ```
   - Fail closed if `ok` is `false` (for example, same-family `developer` and `reviewer` while `enforceCrossFamilyReview` is `true`).
   - Note any warnings:
     - `opencode2` / `zcode`: omit both `--model` and `--effort` when calling `worker-start` (`--effort` requires `--model`).
     - `opencode`: omit `--effort` when calling `worker-start`.

---

## Stage 1 — Discovery: Issue Backlog, Prototype (Step 4) & SMART Plan (Step 3)

**Host Forge Issues are the canonical Product Backlog** (`type:epic`, `type:story`, `type:bug`, plus optional `type:hotfix`). Ephemeral parallel execution plans live in `/tmp/urwork-lite-<slug>/` (or gitignored `.urwork-lite/<slug>/`) and MUST NOT be committed into `main` when `pr.includeArtifacts` is `false` (default).

1. Inspect or create the host forge Issue(s) for the request:
   ```sh
   urwork_lite issue list --type story --state open --repo .
   urwork_lite issue view <number> --repo .
   urwork_lite issue create --type story --epic <epic-number> --title "<story-title>" --body-file "/tmp/urwork-lite-<slug>/story.md" --repo .
   ```
2. Determine whether the request introduces or alters **UI / interactive user flows**:

### Path A — UI / Interactive Change (Step 4 → Step 3)
1. Stay on `main` and collaborate directly with the user using the configured `design.mcp` (default `opendesign`) to align the interactive prototype, viewport states, and interaction flows.
2. Wait for explicit human sign-off on the prototype before creating branches or slicing engineering tasks.
3. Record the approved OpenDesign prototype link directly inside the Epic / Story Issue description, then proceed to branch creation and PO dispatch below.

### Path B — Pure Backend / CLI / Refactor (Step 3 Directly)
Skip prototype alignment and go directly to branch creation and PO dispatch.

### Create Feature Baseline Branch & Dispatch PO
1. Create the feature worktree branched from `main`:
   ```sh
   "$ORCA_BIN" worktree create \
     --environment local \
     --name "<slug>" \
     --base-branch main \
     --branch "feature/<slug>" \
     --json
   ```
2. Write a PO spec file instructing the PO (`roles.po`) working in the `feature/<slug>` worktree to inspect the Issue, codebase (and approved OpenDesign prototype if Path A), and write **only** the ephemeral SMART execution plan under `/tmp/urwork-lite-<slug>/` (or gitignored `.urwork-lite/<slug>/`—never committed when `pr.includeArtifacts: false`):
   - `backlog.json` + optional `backlog.md` (SMART tasks with disjoint `files` per parallel wave—directory scopes MUST end with `/` or `/**`, e.g., `src/api/` or `src/api/**`, not bare `src/api`—verifiable `acceptance`, exact `verifyCmd`, `dependsOn`, and explicit `nonGoals`)
   - `design.md` (optional ephemeral copy of OpenDesign viewport/flow acceptance notes for UI changes)
   - `contracts.md` (optional: freeze only shared interfaces/types/schemas needed across concurrent tasks)
3. Start PO worker targeting the feature worktree and **end your turn** to wait for `worker_done`.
4. Once PO finishes, run the 0-token DAG and file-overlap gate against the execution plan:
   ```sh
   urwork_lite plan-check "/tmp/urwork-lite-<slug>/backlog.json" --repo .
   ```
   - If `ok` is `false` (dependency cycle or intra-wave file overlap), reply to PO (`"$ORCA_BIN" orchestration send --to dispatch:<poDispatchId> ...`) to split ownership or add `dependsOn`, then re-run `plan-check` until `ok: true`.
   - Record the ordered `executionBatches` output from `plan-check` (each batch contains `<= concurrency.maxParallelWorkers`, default `4`).

---

## Stage 2 — Parallel Development Waves

Execute `executionBatches` strictly in wave order (`wave 1` completes review/approval before `wave 2` starts if wave 2 builds on wave 1 code; merge wave 1 into `feature/<slug>` or branch wave 2 from updated `feature/<slug>` so dependencies are physically present).

1. Prepare one spec file per task in the current batch (e.g. `/tmp/urwork-lite-<slug>/task-<id>.md`) containing:
   - Exact task entry from `backlog.json` (title, `files` whitelist, `acceptance`, `verifyCmd`)
   - Relevant excerpts from `design.md` / `contracts.md` (when present)
   - Instruction to edit only whitelisted files, run `verifyCmd`, commit on the branch Orca creates for the child worktree (or `git checkout -b task/<slug>-<id>` inside the child worktree), and report the exact branch name, changed files, and verification output in `worker_done` for the integrator.
2. Launch all tasks in the current batch in **one POSIX shell call** (parallel background launches with per-worker receipt files and `wait`):
   ```sh
   mkdir -p "/tmp/urwork-lite-<slug>/receipts"
   PIDS=""

   for TASK_ID in <task-id-1> <task-id-2>; do
     SPEC_FILE="/tmp/urwork-lite-<slug>/task-${TASK_ID}.md"
     OUT_FILE="/tmp/urwork-lite-<slug>/receipts/${TASK_ID}.out.json"
     ERR_FILE="/tmp/urwork-lite-<slug>/receipts/${TASK_ID}.err"

     # Omit --model and --effort for opencode2/zcode; omit --effort for opencode or when unset.
     "$ORCA_BIN" orchestration worker-start \
       --environment local \
       --worktree new-child \
       --base-branch "feature/<slug>" \
       --name "task-${TASK_ID}" \
       --agent "<roles.developer.agent>" \
       --model "<roles.developer.model>" \
       --effort "<roles.developer.effort>" \
       --spec-file "$SPEC_FILE" \
       --json >"$OUT_FILE" 2>"$ERR_FILE" &
     PIDS="$PIDS $!"
   done

   FAILED=0
   for PID in $PIDS; do
     wait "$PID" || FAILED=1
   done
   [ "$FAILED" -eq 0 ]
   ```
3. Inspect the JSON receipt files to record each task's `dispatchId` and child worktree path.
4. **End your turn immediately.** Do NOT poll, sleep, or loop on `worker-read`—Orca wakes you automatically when workers send questions, escalations, or `worker_done`.

---

## Stage 3 — Incremental Cross-Family Code Review (2-Round Fuse)

As each developer task settles with `worker_done` (and its `verifyCmd` passed):

1. Capture the diff against `feature/<slug>`:
   ```sh
   git -C "<task-worktree>" diff "feature/<slug>...HEAD"
   ```
2. Assemble a review prompt from `"$URWORK_LITE_TEMPLATES/review-prompt.md"` including the task's `acceptance`, `files` whitelist, optional `contracts.md`, and diff.
3. Launch a **read-only** `reviewer` worker using `roles.reviewer` (must be cross-family from `roles.developer`):
   ```sh
   "$ORCA_BIN" orchestration worker-start \
     --environment local \
     --worktree current \
     --task-title "Review <task-id> Round <round>" \
     --agent "<roles.reviewer.agent>" \
     --model "<roles.reviewer.model>" \
     --spec-file "/tmp/urwork-lite-<slug>/review-<task-id>-r<round>.md" \
     --json
   ```
   End your turn and wait for the reviewer's `worker_done`.
4. Handle the verdict:
   - **`PASS`**: Mark the task approved. Release the reviewer worker (`"$ORCA_BIN" orchestration worker-release --dispatch <reviewDispatchId>`).
   - **`REJECT`**:
     - Check `round` against `concurrency.maxReviewRounds` (default `2`).
     - If `round < maxReviewRounds`: write the exact `[HIGH]`/`[MEDIUM]` findings to `<fix.md>` and send them back to the **same** developer worker:
       ```sh
       "$ORCA_BIN" orchestration send \
         --to "dispatch:<devDispatchId>" \
         --subject "Review Round <round> Findings: <task-id>" \
         --body-file "/tmp/urwork-lite-<slug>/fix-<task-id>-r<round>.md"
       ```
       End your turn and wait for updated `worker_done`, then re-run review as `round + 1`.
     - If `round >= maxReviewRounds`: **trigger the 2-round review fuse**—stop automatic rework, summarize both sides' evidence concisely, and pause for human decision.

---

## Stage 4 — Unified `feature/<slug>` Integration, PR Lifecycle & Two-Stage Cleanup

Both Single-Task and Multi-Task flows converge onto **`feature/<slug>` as the sole PR source branch into `main`**:

### Single-Task Fast Path (`tasks.length === 1`)

Skip dispatching an Integrator (there are no multiple task branches to reconcile):

1. Fast-forward or cherry-pick the approved task commit onto `feature/<slug>`, confirm all `verifyCommands` (from `.urwork-lite.json`) pass, and if UI changes exist, run UI acceptance verification on `feature/<slug>` via Orca's embedded browser (`"$ORCA_BIN" tab create --url "http://localhost:3000" --worktree "branch:feature/<slug>" --json` and `"$ORCA_BIN" snapshot --worktree "branch:feature/<slug>"`).
2. Release finished workers (`"$ORCA_BIN" orchestration worker-release --dispatch "<dispatchId>"`) and run Stage 1 safe cleanup on the merged task worktree:
   ```sh
   urwork_lite cleanup --stage task --worktree "<task-worktree>" --into "feature/<slug>"
   ```
3. Push `feature/<slug>` (when authorized) and open **ONE clean Pull Request** from `feature/<slug>` into `main` using `urwork_lite pr open` and `"$URWORK_LITE_TEMPLATES/pr-body.md"`.

### Multi-Task Path (`tasks.length >= 2`)

1. Dispatch the Integrator in the `feature/<slug>` worktree—using `roles.integrator` if configured, or falling back to `roles.reviewer` when `roles.integrator` is omitted—to:
   - Merge approved child task branches (using the exact branch names reported by each child worker) into `feature/<slug>` in DAG wave order (no unreviewed changes).
   - Run every command in `verifyCommands` (from `.urwork-lite.json`) and confirm exit code `0`.
   - If UI changes exist, start the local app and run UI acceptance verification using Orca's embedded browser (`"$ORCA_BIN" tab create --url "http://localhost:3000" --worktree "branch:feature/<slug>" --json` and `"$ORCA_BIN" snapshot --worktree "branch:feature/<slug>"`) against the documented viewports and interactive flows.
   - Verify `git diff --stat main...feature/<slug>` is clean and contains no stray `.urwork-lite/` artifacts (unless `pr.includeArtifacts: true`).
2. Release finished child workers and run Stage 1 safe cleanup on each merged task worktree (verifies clean tree + ancestor of `feature/<slug>`):
   ```sh
   "$ORCA_BIN" orchestration worker-release --dispatch "<dispatchId>"
   urwork_lite cleanup --stage task --worktree "<task-worktree>" --into "feature/<slug>"
   ```
3. Push `feature/<slug>` (when authorized) and open **ONE clean Pull Request** from `feature/<slug>` into `main`:
   ```sh
   urwork_lite pr open \
     --repo "<feature-worktree>" \
     --branch "feature/<slug>" \
     --title "<pr-title>" \
     --body-file "/tmp/urwork-lite-<slug>/pr-body.md"
   ```
   - `pr open` enforces **4 mandatory preflight gates** (non-base branch, clean tree, zero `.urwork-lite/` artifacts when `pr.includeArtifacts: false`, 0 behind / >=1 ahead of base) and updates an existing open PR idempotently instead of creating duplicates.

### PR Inspection, Human-Approved Merge & Stage 2 Feature Cleanup

1. Inspect live PR checks and review status:
   ```sh
   urwork_lite pr status "<pr-number-or-branch>" --repo .
   ```
2. **Never auto-merge without explicit human approval.** Once the human approves the exact `headSha`, merge via the 4-gate hard check (`openAndMergeable`, `checksPassed`, `reviewsClear`, `headShaMatched`):
   ```sh
   urwork_lite pr merge "<pr-number>" \
     --confirm-human-approval \
     --verified-sha "<40-hex-head-sha>" \
     --repo .
   ```
3. After the PR is confirmed `merged` (or explicitly `--abandoned`), run Stage 2 safe feature worktree cleanup and optionally fast-forward sync `main`:
   ```sh
   urwork_lite cleanup --stage feature \
     --worktree "<feature-worktree>" \
     --pr "<pr-number>" \
     --sync-main
   ```
