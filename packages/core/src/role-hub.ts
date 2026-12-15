import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface RoleHubSkillEntry {
  readonly id: string;
  readonly summary: string;
  readonly file: string;
  readonly tier: string;
}

export interface RoleHubDomainEntry {
  readonly id: string;
  readonly name: string;
  readonly groupFile: string;
  readonly soulFile: string;
  readonly skills: readonly RoleHubSkillEntry[];
}

export interface RoleHubManifest {
  readonly schemaVersion: string;
  readonly hubVersion: string;
  readonly description: string;
  readonly domains: readonly RoleHubDomainEntry[];
}

/**
 * Progressive Disclosure loader: reads only the lightweight role-hub manifest
 * (~50-200 tokens) instead of loading full SOUL/SKILL documents upfront.
 */
export function loadRoleHubManifest(roleHubDir: string): RoleHubManifest {
  const manifestPath = resolve(roleHubDir, "manifest.json");
  const raw = readFileSync(manifestPath, "utf8");
  const parsed = JSON.parse(raw) as RoleHubManifest;
  if (!parsed || !Array.isArray(parsed.domains)) {
    throw new Error(`Invalid role-hub manifest at ${manifestPath}`);
  }
  return parsed;
}
