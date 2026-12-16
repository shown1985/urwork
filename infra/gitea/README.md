# Built-in Companion Gitea Forge (Phase 1 System of Record)

`urwork` ships with a built-in, zero-manual-token rootless **Gitea** (`~150MB` RAM, 3–5s startup) bound to **`http://localhost:13000`**.

## Default Built-in Startup (Recommended)

Running `npm run tui` (selecting `local-docker` built-in mode) or `node packages/cli/src/cli.ts forge up` automatically:

1. Starts local Docker / OrbStack (if stopped) and brings up `infra/gitea/docker-compose.yml` at **`http://localhost:13000`**.
2. Provisions the human administrator account:
   - **Web URL**: `http://localhost:13000`
   - **Username**: `urwork` (default)
   - **Initial Password**: `urwork` (default)
3. Automatically creates and mints API keys (`scopes: ["all"]`) for all 5 system role Principals (`urwork-advisor`, `urwork-lead`, `urwork-builder`, `urwork-reviewer`, `urwork-pmo`), storing them with `0600` permissions in `~/.urwork/secrets.env` and granting repository collaborator permissions (`advisor=read`, `lead/builder/reviewer/pmo=write`).

## External Gitea Mode

If you already operate an external Gitea instance, choose `remote` in `npm run tui` and provide your external `Gitea URL`, `Owner`, and API Token.
