# Local Gitea Forge Setup (Phase 1 System of Record)

Phase 1 uses lightweight rootless **Gitea** (`~150MB` RAM, 3–5s startup) so multi-principal Bot accounts (`urwork-advisor`, `urwork-lead`, `urwork-builder`, `urwork-reviewer`, `urwork-pmo`) can perform authentic cross-family PR reviews (`APPROVED` / `REQUEST_CHANGES`) without bloating host memory reserved for worktrees.

## Quickstart (OrbStack / Docker)

1. Start OrbStack (if not already running) and launch Gitea:

```bash
orb start   # or open OrbStack
docker compose -f infra/gitea/docker-compose.yml up -d
```

2. Bootstrap admin + 5 Bot Principal accounts & tokens (stored locally in `.urwork/runtime/gitea-bots.env`, chmod `600`, gitignored):

```bash
./infra/gitea/bootstrap-gitea.sh
```

3. Initialize urwork labels (`quadrant:Q1..Q4`, `track:0..2`, `scale:batch`, `rework`, `unblock`) and milestones (`Unscheduled (Product Backlog)`, `Future`, `Release v0.1 (Active)`) on a target Gitea repository:

```bash
source .urwork/runtime/gitea-bots.env
node packages/cli/src/cli.ts forge init \
  --url "$URWORK_GITEA_URL" \
  --owner <owner> \
  --repo <repo> \
  --release "Release v0.1 (Active)"
```
