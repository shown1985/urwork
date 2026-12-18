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

## Stage 1 — Discovery: Prototype (Step 4) & SMART Backlog (Step 3)

Determine whether the request introduces or alters **UI / interactive user flows**:

### Path A — UI / Interactive Change (Step 4 → Step 3)
1. Stay on `main` and collaborate directly with the user using the configured `design.mcp` (default `opendesign`) to align the interactive prototype, viewport states, and interaction flows.
2. Wait for explicit human sign-off on the prototype before creating branches or slicing engineering tasks.
3. Proceed to branch creation and PO dispatch below, passing the approved prototype link/summary so PO records `.urwork-lite/<slug>/design.md`.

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
2. Write a PO spec file instructing the PO (`roles.po`) working in the `feature/<slug>` worktree to inspect the codebase (and approved prototype if Path A) and commit **only** the minimal baseline artifacts under `.urwork-lite/<slug>/`:
   - `.urwork-lite/<slug>/design.md` (mandatory for UI changes; omit for pure backend/CLI)
   - `.urwork-lite/<slug>/backlog.json` + `.urwork-lite/<slug>/backlog.md` (SMART tasks with disjoint `files` per parallel wave—directory scopes MUST end with `/` or `/**`, e.g., `src/api/` or `src/api/**`, not bare `src/api`—verifiable `acceptance`, exact `verifyCmd`, `dependsOn`, and explicit `nonGoals`)
   - `.urwork-lite/<slug>/contracts.md` (optional: freeze only shared interfaces/types/schemas needed across concurrent tasks)
3. Start PO worker targeting the feature worktree and **end your turn** to wait for `worker_done`.
4. Once PO finishes, run the 0-token DAG and file-overlap gate against the feature worktree's backlog:
   ```sh
   urwork_lite plan-check "<feature-worktree>/.urwork-lite/<slug>/backlog.json" --repo .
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

## Stage 4 — Integration, Browser Acceptance & Single Clean PR

Once all waves are approved, choose the integration path based on backlog task count:

### Single-Task Fast Path (`tasks.length === 1`)

Skip dispatching an Integrator (there are no multiple task branches to merge):

1. Confirm the approved single task passes all `verifyCommands` (from `.urwork-lite.json`) and, if `.urwork-lite/<slug>/design.md` exists, run UI acceptance verification via Orca's embedded browser (`"$ORCA_BIN" tab create --url "http://localhost:3000" --worktree "branch:<branch>" --json` and `"$ORCA_BIN" snapshot --worktree "branch:<branch>"`).
2. Release finished workers (`"$ORCA_BIN" orchestration worker-release --dispatch "<dispatchId>"`) and ensure `git diff --stat main...HEAD` is clean with no stray temporary files.
3. Open **ONE clean Pull Request** directly into `main` using `"$URWORK_LITE_TEMPLATES/pr-body.md"` (wait for explicit user confirmation before pushing or opening an external PR if the repo policy requires human approval).

### Multi-Task Path (`tasks.length >= 2`)

1. Dispatch the Integrator in the `feature/<slug>` worktree—using `roles.integrator` if configured, or falling back to `roles.reviewer` when `roles.integrator` is omitted—to:
   - Merge approved child task branches (using the exact branch names reported by each child worker) into `feature/<slug>` in DAG wave order (no unreviewed changes).
   - Run every command in `verifyCommands` (from `.urwork-lite.json`) and confirm exit code `0`.
   - If `.urwork-lite/<slug>/design.md` exists, start the local app and run UI acceptance verification using Orca's embedded browser (`"$ORCA_BIN" tab create --url "http://localhost:3000" --worktree "branch:feature/<slug>" --json` and `"$ORCA_BIN" snapshot --worktree "branch:feature/<slug>"`) against the documented viewports and interactive flows.
   - Verify `git diff --stat main...feature/<slug>` is clean and contains no stray temporary files.
2. Release finished child workers and remove merged child worktrees (`--worktree "path:<child-worktree-path>"` is also accepted):
   ```sh
   "$ORCA_BIN" orchestration worker-release --dispatch "<dispatchId>"
   "$ORCA_BIN" worktree rm --worktree "name:<child-worktree-name>" --delete-branch --json
   ```
3. Open **ONE clean Pull Request** from `feature/<slug>` into `main` using `"$URWORK_LITE_TEMPLATES/pr-body.md"` (wait for explicit user confirmation before pushing or opening an external PR if the repo policy requires human approval).
