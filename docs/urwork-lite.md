# `urwork-lite` — Orca-Only Lightweight Multi-Agent Delivery Architecture

`urwork-lite` is a zero-dependency, Orca-native lightweight edition of `urwork` designed for teams and individual engineers who already run **Orca 1.4+** as their primary Agent Development Environment and want strict engineering governance without deploying Docker Gitea, permanent global bots, or an MCP control plane.

It lives as a 100% standalone package (`packages/lite/`, `lite/skills/`, `lite/templates/`) so `node <path-to-urwork>/packages/lite/src/cli.ts ...` runs directly in any external repository or fresh Git worktree on Node.js `>=22.18`—even without `npm install`. Running `init` bootstraps both `.urwork-lite.json` and a project-level `.agents/skills/urwork-lite/SKILL.md` with resolved absolute CLI and template paths, without touching `AGENTS.md` or `CLAUDE.md`.

---

## 1. Full `urwork` vs `urwork-lite` (Orca-Only)

Full `urwork` solves cross-IDE, cross-domain, multi-project PMO governance. When you only need disciplined software delivery inside Orca, most of that control-plane machinery is unnecessary overhead. `urwork-lite` strips the infrastructure down to **one policy file (`.urwork-lite.json`)**, **one 0-token CLI (`packages/lite/src/cli.ts`)**, and **one coordinator skill (`lite/skills/urwork-lite/SKILL.md`)**, while keeping every high-leverage engineering guardrail.

| Dimension | Full `urwork` | `urwork-lite` (Orca-Only) |
| :--- | :--- | :--- |
| **Target Runtime** | ADE-agnostic (`DirectCliDriver`, `OrcaDriver`, future IDE adapters) | **Orca 1.4+ native only** (`orca worktree`, `orca orchestration`, Orca embedded browser (`orca tab create` / `orca snapshot`)) |
| **Issue / Forge Backend** | Built-in Docker Gitea + 7 Principal Bot API accounts + 17 Scrum labels | **Lightweight Host Forge** — Host Gitea REST (`GITEA_TOKEN`) or GitHub (`gh`) Issues (`type:epic`, `type:story`, `type:bug`, optional `type:hotfix`) + ephemeral `backlog.json` DAG gate + unified `feature/<slug>` → `main` PR |
| **Global Bot Topology** | 3 global resident bots (`CEO` Advisor, `COO` Coordinator, `PMO`) + `SOUL.md` / `MEMORY` projection | **Dropped** — existing repo `main` Orca session acts as read-only coordinator |
| **Tooling Surface** | 20-tool stdio MCP server with role-based profiles (`advisor` / `coordinator` / `pmo` / `lead`) | **Lightweight 6-command CLI** (`init`, `validate`, `plan-check`, `issue`, `pr`, `cleanup`) + native `orca` CLI |
| **Domain Scope** | Multi-domain `role-hub/` (`governance/`, `software/`, `medical/`, `office/`) | **Dropped** — single focused software delivery skill + 4 minimal templates under `lite/` |
| **Main Branch Protection** | Kept (`main` read-only Lead, isolated worktrees) | **Kept** — `main` coordinator stays strictly read-only; all edits happen in child worktrees |
| **Task Slicing & Concurrency Guard** | Kept (Worktree isolation + file whitelist) | **Kept** — SMART `backlog.json` + 0-token DAG topological waves & exact glob file-overlap blocking |
| **Cross-Family Review & Fuse** | Kept (cross-family blind review + dual fuse) | **Kept** — deterministic `developer != reviewer` vendor-family check + 2-round review fuse (`maxReviewRounds: 2`) |
| **Delivery Hygiene** | Kept (clean branch/PR discipline) | **Kept** — sequential wave integration, `verifyCommands`, optional Orca embedded browser (`orca tab create` / `orca snapshot`) check, **one clean PR** to `main` |

---

## 2. Step 3 vs Step 4 Deep Comparison & Deterministic Fusion

A frequent failure mode in naive multi-agent SDLC flows is treating **Step 3 (PO writes SMART Product Backlog in a feature/product branch)** and **Step 4 (Human + `main` coordinator align interactive UI prototype via OpenDesign MCP)** as disconnected or inverted phases:

| Failure Pattern | What Goes Wrong |
| :--- | :--- |
| **Running Step 3 before Step 4 on UI work** | PO invents component hierarchy, routes, and state transitions before the human has seen the layout. When the human adjusts the prototype in Step 4, the already-sliced backlog, file ownership boundaries, and acceptance criteria become stale and must be rewritten. |
| **Running Step 4 blindly on backend/CLI work** | Forcing a UI prototype phase on pure backend, library, or CLI refactors wastes tokens and human time without clarifying any interface. |
| **Keeping prototype decisions only in chat** | Child developer workers and reviewers start with clean context; if approved UI flows never land in a committed file on `feature/<slug>`, workers drift from what the user actually signed off on. |

### Unified Issue-Backed Product Backlog & Zero Pollution on `main`

`urwork-lite` separates **long-lived Product Backlog state** from **ephemeral parallel execution plans**:

1. **Host Forge Issues are the canonical Product Backlog**:
   - **Initiatives / Epics**: `type:epic` Issues (`urwork_lite issue create --type epic ...`).
   - **User Stories**: `type:story` Issues linked via `--epic <number>` (`Refs #<epic>`).
   - **Defects / Hotfixes**: `type:bug` Issues (plus optional `type:hotfix` label when urgent).
   - **OpenDesign Prototype Links**: stored directly inside the Epic / Story Issue descriptions once the human signs off in Step 4, keeping product decisions durable and visible without bloating Git history.
2. **Ephemeral Parallel Execution Plans (Zero Pollution on `main`)**:
   - Ephemeral plans (`/tmp/urwork-lite-<slug>/backlog.json` or a gitignored `.urwork-lite/<slug>/` working directory) exist solely to drive the 0-token `urwork_lite plan-check` DAG & file-overlap gate and optional task contracts (`contracts.md` / `design.md`).
   - By default (`pr.includeArtifacts: false`), `urwork_lite pr open` **blocks** any PR whose diff touches `design.artifactDir` (default `.urwork-lite/`), guaranteeing zero planning-artifact pollution on `main`. Set `pr.includeArtifacts: true` only when a repository explicitly chooses to commit `.urwork-lite/` artifacts.

### Deterministic Routing Rule

`urwork-lite` fuses Discovery into a single branching gate executed by the `main` coordinator before any engineering fan-out:

1. **UI / Interactive Changes (`Step 4 → Step 3`)**:
   - Stay on `main` and align the interactive prototype directly with the user through `design.mcp` (default: OpenDesign MCP) or an existing approved design spec.
   - Obtain **explicit human sign-off** on layout, viewport states, and interactive transitions, and record the approved OpenDesign prototype link in the host forge Epic / Story Issue.
   - Create baseline branch `feature/<slug>` from `main`.
   - Dispatch `po (roles.po.agent + roles.po.model)` in the `feature/<slug>` worktree to read both the approved prototype/Issue and the actual repository codebase, then write the ephemeral SMART execution plan (`/tmp/urwork-lite-<slug>/backlog.json` or gitignored `.urwork-lite/<slug>/`) with optional `design.md` / `contracts.md`.
2. **Pure Backend / CLI / Refactor (`Step 3` directly, skip Step 4)**:
   - Skip prototype alignment completely.
   - Create baseline branch `feature/<slug>` from `main`.
   - Dispatch `po (roles.po.agent + roles.po.model)` directly in the `feature/<slug>` worktree to inspect the Issue and codebase and produce the ephemeral SMART `backlog.json` (plus optional `contracts.md`).

---

## 3. End-to-End 6-Step Workflow & Branch Topology

### Workflow Flowchart

```mermaid
flowchart TD
  S0["Step 1: Preflight on main (Read-Only) and Validate .urwork-lite.json"]
  D0{"Step 2: UI or Interactive Change?"}
  S4["Step 4: Align Interactive Prototype via OpenDesign MCP (on main) + Human Sign-Off"]
  BR["Create Feature Worktree and Baseline Branch feature/slug"]
  S3["Step 3: PO Slices SMART Backlog (backlog.json, backlog.md, optional contracts.md)"]
  G0["0-Token Gate: urwork-lite plan-check (DAG Waves + File Overlap Guard)"]
  W1["Step 5a: Parallel Dev Wave Fan-Out (up to maxParallelWorkers Child Worktrees)"]
  R1["Step 5b: Incremental Cross-Family Code Review (Read-Only Reviewer)"]
  FUSE{"Review Verdict and Round <= maxReviewRounds?"}
  FIX["Route Findings to Same Dev Worker (Rework in Existing Child Worktree)"]
  ESC["2-Round Fuse Triggered: Pause and Escalate to Human"]
  INT["Step 6: Single-Task Fast Path or Multi-Task Integrator (roles.integrator or fallback roles.reviewer), Verify + Browser Check, Open 1 Clean PR"]

  S0 --> D0
  D0 -- "Yes (UI / Interactive)" --> S4
  S4 --> BR
  D0 -- "No (Backend / CLI / Refactor)" --> BR
  BR --> S3
  S3 --> G0
  G0 -- "Overlap or Cycle" --> S3
  G0 -- "Valid Waves" --> W1
  W1 --> R1
  R1 --> FUSE
  FUSE -- "REJECT and round < maxReviewRounds" --> FIX
  FIX --> R1
  FUSE -- "REJECT and round >= maxReviewRounds" --> ESC
  FUSE -- "PASS (all waves complete)" --> INT
```

### Branch & Worktree Topology

```text
main                                    # Coordinator only (strictly read-only; never edited directly)
 └── feature/<slug>                     # Baseline worktree: .urwork-lite/<slug>/* + sequential wave merges
      ├── task/<slug>-<task-1>          # Wave 1 isolated child worktree (disjoint files)
      ├── task/<slug>-<task-2>          # Wave 1 isolated child worktree (disjoint files)
      └── task/<slug>-<task-3>          # Wave 2 child worktree (branched after Wave 1 merges into feature/<slug>)
```

- **Main remains pristine**: Zero draft commits or abandoned experiments land on `main`.
- **Wave dependencies are physical**: Wave `N+1` branches from `feature/<slug>` *after* approved Wave `N` tasks merge into `feature/<slug>`, guaranteeing downstream workers compile and test against real reviewed code.
- **Single Clean PR**: Only `feature/<slug>` opens a PR against `main`, keeping GitHub/GitLab/Gitea review focused on one cohesive deliverable.

---

## 4. Mapping onto Orca 1.4 Native Orchestration Primitives

`urwork-lite` delegates lifecycle, worktree isolation, and message delivery directly to Orca 1.4's built-in CLI rather than re-implementing a daemon or scheduler.

### 4.1 Create Feature Baseline Worktree

```sh
orca worktree create \
  --environment local \
  --name "<slug>" \
  --base-branch main \
  --branch "feature/<slug>" \
  --json
```

### 4.2 Single-Shell Parallel Wave Fan-Out (`<= maxParallelWorkers`, Default `4`)

Read `executionBatches` from `node packages/lite/src/cli.ts plan-check <backlog.json>` and launch each batch in a single POSIX shell invocation with per-worker stdout/stderr receipt files:

```sh
mkdir -p "/tmp/urwork-lite-<slug>/receipts"
PIDS=""

for TASK_ID in export-serializer export-button-ui; do
  SPEC_FILE="/tmp/urwork-lite-<slug>/task-${TASK_ID}.md"
  OUT_FILE="/tmp/urwork-lite-<slug>/receipts/${TASK_ID}.out.json"
  ERR_FILE="/tmp/urwork-lite-<slug>/receipts/${TASK_ID}.err"

  orca orchestration worker-start \
    --environment local \
    --worktree new-child \
    --base-branch "feature/<slug>" \
    --name "task-${TASK_ID}" \
    --agent codex \
    --model gpt-5.4 \
    --effort medium \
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

### 4.3 Iterative Rework, Inspection, and Worker Lifecycle

- **Send review findings back to the same developer worker** (preserving context & child worktree):
  ```sh
  orca orchestration send \
    --to "dispatch:<dispatch_id>" \
    --subject "Review Round 1 Findings" \
    --body-file "/tmp/urwork-lite-<slug>/fix-task-1.md"
  ```
- **Answer a worker's question** when it calls `orca orchestration ask`:
  ```sh
  orca orchestration reply --id "<message_id>" --body "<concise answer>"
  ```
- **Inspect settled worker output when needed**:
  ```sh
  orca orchestration worker-read --dispatch "<dispatch_id>"
  ```
- **Release finished workers and clean child worktrees** (`--worktree "path:<child-worktree-path>"` is also accepted):
  ```sh
  orca orchestration worker-release --dispatch "<dispatch_id>"
  orca worktree rm --worktree "name:<child-worktree-name>" --delete-branch --json
  ```

### 4.4 UI Acceptance Verification — Orca embedded browser (`orca tab create` / `orca snapshot`)

When UI changes exist (an approved OpenDesign prototype link on the Story/Epic Issue or an ephemeral `design.md` spec), run the local dev server in the `feature/<slug>` worktree and verify desktop/mobile viewports, interactive flows, and console cleanliness via Orca's embedded browser—performed by the **developer or coordinator on `feature/<slug>`** on the Single-Task Fast Path, or by the **`integrator` on `feature/<slug>`** on the Multi-Task Path:

```sh
orca tab create --url "http://localhost:3000" --worktree "branch:feature/<slug>" --json
orca snapshot --worktree "branch:feature/<slug>"
```

### 4.5 Unified `feature/<slug>` Integration, PR Lifecycle & Two-Stage Safe Cleanup

Both delivery paths converge onto **`feature/<slug>` as the sole PR source branch into `main`**:

- **Single-Task Fast Path (`tasks.length === 1`)**: Skip dispatching an Integrator (there are no multiple task branches to reconcile). Once the single task passes Review, fast-forward or cherry-pick the approved task commit onto `feature/<slug>`, confirm `verifyCommands` (and optional Orca embedded browser verification on `feature/<slug>`), run Stage 1 cleanup (`urwork_lite cleanup --stage task --worktree <task-wt> --into feature/<slug>`), and open **ONE clean PR** from `feature/<slug>` into `main` using `urwork_lite pr open` and `$URWORK_LITE_TEMPLATES/pr-body.md`.
- **Multi-Task Path (`tasks.length >= 2`)**: Dispatch the Integrator in `feature/<slug>` using `roles.integrator` if configured, or falling back to `roles.reviewer` when `roles.integrator` is omitted. The Integrator merges approved task branches in DAG wave order into `feature/<slug>`, runs `verifyCommands`, runs Orca embedded browser checks when UI changes exist, runs Stage 1 task worktree cleanup (`urwork_lite cleanup --stage task`), and opens **ONE clean PR** from `feature/<slug>` into `main` using `urwork_lite pr open` and `$URWORK_LITE_TEMPLATES/pr-body.md`.

### 4.6 Host Forge Issue & PR Lifecycle Gates (`issue` / `pr` / `cleanup`)

- **Host Forge Issues (`issue list|view|create`)**: Auto-detects Gitea (`GITEA_TOKEN` or `forge.tokenEnvVar`) or GitHub (`gh` CLI) from `forge.*` or `git remote get-url origin`. Automatically attaches/creates `type:epic`, `type:story`, or `type:bug` labels, filters out PRs on Gitea, and appends `Refs #<epic>` when `--epic` is provided.
- **PR Open (`pr open`) — 4 Mandatory Preflight Gates & Idempotent Updates**:
  1. Source branch is not detached `HEAD` and not `baseBranch` (`main`).
  2. Target working tree is completely clean (`git status --porcelain` empty).
  3. Zero committed artifacts under `design.artifactDir` (default `.urwork-lite/`) when `pr.includeArtifacts` is `false`.
  4. Compare base (`origin/<baseBranch>` or `<baseBranch>`) resolves, source branch is `0` commits behind base, and `>= 1` commits ahead of base.
  If an open PR already exists for `(head, base)`, `pr open` updates its title/body idempotently instead of creating a duplicate PR.
- **PR Status (`pr status <number|branch>`)**: Read-only live inspection of PR state (`open | merged | closed`), `mergeable`, combined CI check rollup, and latest-per-reviewer decisive review state (`REQUEST_CHANGES` vs `APPROVED` / `DISMISSED`).
- **PR Merge (`pr merge <number> --confirm-human-approval --verified-sha <40-hex-sha>`) — 4 Hard Gates**:
  Requires explicit `--confirm-human-approval` and a full 40-hex `--verified-sha`, then enforces all 4 live gates (in both normal and `--dry-run` modes):
  1. `openAndMergeable`: PR is `open` and `mergeable === true`.
  2. `checksPassed`: no pending/failed CI checks.
  3. `reviewsClear`: zero unresolved `CHANGES_REQUESTED` reviews.
  4. `headShaMatched`: live PR `headSha` matches `--verified-sha` (prevents TOCTOU race).
- **Two-Stage Safe Worktree Cleanup (`cleanup --stage task|feature`)**:
  Always refuses symlinks, non-worktrees, and the primary/main worktree:
  - **Stage `task`** (`--into <feature-branch>`): requires clean worktree AND `git merge-base --is-ancestor <taskHead> <into>`.
  - **Stage `feature`** (`[--pr <number>] [--abandoned] [--sync-main]`): requires clean worktree AND live PR state `merged` (unless `--abandoned` is explicitly set). Emits `mainSyncHint` and optionally fast-forward pulls `main` with `--sync-main`.

---

## 5. Concurrency & Circuit-Breaker Anti-Pitfall Checklist

| Pitfall | Deterministic Mitigation in `urwork-lite` |
| :--- | :--- |
| **Parallel Merge Conflict Explosion** | `urwork-lite plan-check` builds topological waves and runs exact segment-level glob intersection (`*`, `?`, `**`, trailing `/` directories, conservative `[...]`/`{...}`). Overlapping patterns within the *same* wave hard-fail upfront (`exit 1`); overlapping files across *different* waves are allowed via `dependsOn`. |
| **Same-Model Blind Spot (Self-Review)** | `urwork-lite validate` normalizes `roles.developer.model` and `roles.reviewer.model` across 16 canonical vendor families and multi-hop gateways (`opencode-go/`, `litellm/`, `openrouter/`, `magpie/`, etc.) and fails closed when they share a family unless `enforceCrossFamilyReview: false` is explicitly set. |
| **Infinite Review / Rework Token Burn** | Hard 2-round Code Review fuse (`concurrency.maxReviewRounds`, default `2`, range `1..5`). If Round 2 still returns `REJECT`, the coordinator stops automatic rework and escalates concise evidence to the human. |
| **Agent CLI Flag Caveats** | Orca `worker-start` does **not** accept `--model` for `opencode2` or `zcode` (and `--effort` requires `--model`, so omit both), and does **not** accept `--effort` for `opencode`. `urwork-lite validate` emits non-blocking warnings whenever `.urwork-lite.json` configures those combinations so the coordinator omits unsupported flags. |
| **Polling / Sleep Loop Waste** | **Reactive wakeup only**: after fanning out workers or sending rework instructions, the coordinator MUST end its turn immediately. Never run `sleep` or `worker-read` polling loops; Orca automatically wakes the coordinator on `worker_done`, questions, or escalations. |
| **Linux `/usr/bin/orca` Collision** | On Debian/Ubuntu, `/usr/bin/orca` is the GNOME screen reader rather than Orca IDE. Always resolve `ORCA_CLI_COMMAND` first, then fall back to `orca-ide` on Linux and `orca` on macOS. |

---

## 6. Configuration Schema & Project-Level Skill Installation

### 6.1 Default `.urwork-lite.json` (3-Role Default + Optional `integrator`)

`urwork-lite init` generates a clean **3-role** configuration (`po`, `developer`, `reviewer`). `roles.integrator` is **optional**: when omitted, multi-task Stage 4 automatically falls back to `roles.reviewer` (`integratorFallbackUsed: true` in `validate` output), and single-task backlogs (`tasks.length === 1`) skip Integrator entirely. You may still configure an explicit `roles.integrator` object when you want a dedicated integration agent/model.

```json
{
  "schemaVersion": "0.1",
  "roles": {
    "po": {
      "agent": "claude",
      "model": "claude-sonnet-4-6"
    },
    "developer": {
      "agent": "codex",
      "model": "gpt-5.4",
      "effort": "medium"
    },
    "reviewer": {
      "agent": "claude",
      "model": "claude-sonnet-4-6"
    }
  },
  "design": {
    "mcp": "opendesign",
    "artifactDir": ".urwork-lite"
  },
  "concurrency": {
    "maxParallelWorkers": 4,
    "maxReviewRounds": 2,
    "enforceCrossFamilyReview": true
  },
  "forge": {
    "provider": "auto",
    "tokenEnvVar": "GITEA_TOKEN"
  },
  "pr": {
    "baseBranch": "main",
    "mergeStrategy": "squash",
    "draft": false,
    "includeArtifacts": false
  },
  "verifyCommands": [
    "npm test"
  ]
}
```

### 6.2 Project-Level Skill Install & Cross-Repo Absolute Paths

Running `init --repo <target-repo>` from any checkout of `urwork` performs a strict fail-closed preflight and then atomically writes:

1. `<target-repo>/.urwork-lite.json`
2. `<target-repo>/.agents/skills/urwork-lite/SKILL.md` (opt out with `--no-skill`)

Key guarantees:
- **Zero intrusion on existing instruction files**: `init` **never** creates, modifies, or overwrites `<target-repo>/AGENTS.md` or `<target-repo>/CLAUDE.md`.
- **Cross-repo absolute paths**: `init` resolves the real absolute `cliPath` (`.../packages/lite/src/cli.ts`) and `templatesDir` (`.../lite/templates`) from `import.meta.url` and safely single-quote-renders `URWORK_LITE_CLI` and `URWORK_LITE_TEMPLATES` inside the installed `.agents/skills/urwork-lite/SKILL.md`, while keeping `lite/skills/urwork-lite/SKILL.md` in the `urwork` repository free of machine-local paths.
- **Fail-closed atomic preflight**: All symlink checks (across `.urwork-lite.json`, `.agents/`, `.agents/skills/`, `.agents/skills/urwork-lite/`, and `SKILL.md`) and overwrite guards run **before** any disk write, ensuring zero partial writes on failure.

### 6.3 Quick Command Reference

```sh
# 1. Initialize .urwork-lite.json + .agents/skills/urwork-lite/SKILL.md in a target repository
node /abs/path/to/urwork/packages/lite/src/cli.ts init --repo /path/to/target-repo

#    Optional flags: --force (overwrite existing files), --dry-run (no disk writes),
#                    --no-skill (skip .agents/skills/urwork-lite/SKILL.md), --design-mcp <name>
node /abs/path/to/urwork/packages/lite/src/cli.ts init --repo . --no-skill

# 2. Validate policy config, cross-family developer/reviewer separation, and integrator fallback status
node /abs/path/to/urwork/packages/lite/src/cli.ts validate --repo .

# 3. Validate SMART backlog DAG, block cycles/overlaps, and compute executionBatches
node /abs/path/to/urwork/packages/lite/src/cli.ts plan-check lite/templates/backlog.json

# 4. Manage host forge Product Backlog Issues (Gitea REST / GitHub gh)
node /abs/path/to/urwork/packages/lite/src/cli.ts issue list --type story --state open --repo .
node /abs/path/to/urwork/packages/lite/src/cli.ts issue view 12 --repo .
node /abs/path/to/urwork/packages/lite/src/cli.ts issue create --type story --epic 5 --title "Add CSV export" --body-file /tmp/story.md --repo .

# 5. Open (4 preflight gates, idempotent), inspect, and hard-gated merge PR from feature/<slug> -> main
node /abs/path/to/urwork/packages/lite/src/cli.ts pr open --repo . --branch feature/<slug> --body-file /tmp/pr-body.md
node /abs/path/to/urwork/packages/lite/src/cli.ts pr status feature/<slug> --repo .
node /abs/path/to/urwork/packages/lite/src/cli.ts pr merge 42 --confirm-human-approval --verified-sha <40-hex-sha> --repo .

# 6. Two-stage safe worktree cleanup (task -> feature, then feature after PR merge)
node /abs/path/to/urwork/packages/lite/src/cli.ts cleanup --stage task --worktree /path/to/task-wt --into feature/<slug>
node /abs/path/to/urwork/packages/lite/src/cli.ts cleanup --stage feature --worktree /path/to/feature-wt --pr 42 --sync-main
```
