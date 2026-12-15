#!/usr/bin/env node
import { resolve } from "node:path";
import { loadRoleHubManifest, triageTask } from "../../core/src/index.ts";
import { URWORK_MCP_TOOLS } from "./server.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const roleHubDir = resolve(repoRoot, "role-hub");

function parseNumberFlag(args: readonly string[], flag: string): number | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  const n = Number(args[idx + 1]);
  return Number.isFinite(n) ? n : undefined;
}

function main(argv: readonly string[]): void {
  const cmd = argv[0] ?? "status";

  if (cmd === "status") {
    const manifest = loadRoleHubManifest(roleHubDir);
    console.log("urwork v0.1.0 — PMO-as-Code (ADE-agnostic microkernel)");
    console.log(`Repo Root  : ${repoRoot}`);
    console.log(`Role Hub   : v${manifest.hubVersion} (${manifest.domains.map((d) => d.id).join(", ")})`);
    console.log(`MCP Tools  : ${URWORK_MCP_TOOLS.map((t) => t.name).join(", ")}`);
    console.log("Drivers    : git-worktree (ready), direct-cli (skeleton), orca (skeleton)");
    return;
  }

  if (cmd === "roles") {
    const manifest = loadRoleHubManifest(roleHubDir);
    for (const domain of manifest.domains) {
      console.log(`\n[${domain.id}] ${domain.name} (${domain.groupFile})`);
      for (const skill of domain.skills) {
        console.log(`  - ${skill.id} (${skill.tier}): ${skill.summary}`);
      }
    }
    return;
  }

  if (cmd === "triage") {
    const rest = argv.slice(1);
    const decision = triageTask({
      estimatedFiles: parseNumberFlag(rest, "--files") ?? 1,
      recordCount: parseNumberFlag(rest, "--records") ?? 0,
      repeatedItems: parseNumberFlag(rest, "--repeated") ?? 0,
      hasContractChange: rest.includes("--contract"),
      crossModule: rest.includes("--cross-module"),
      crossDomain: rest.includes("--cross-domain"),
      majorArchitectureChange: rest.includes("--major-arch"),
      isBugfix: rest.includes("--bugfix"),
    });
    console.log(JSON.stringify(decision, null, 2));
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  console.error("Usage: urwork <status|roles|triage> [options]");
  process.exitCode = 1;
}

main(process.argv.slice(2));
