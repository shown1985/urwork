import type { GovernanceRoleId } from "./types.ts";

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

export interface RoleHubGovernanceRoleEntry {
  readonly id: GovernanceRoleId;
  readonly name: string;
  readonly soulFile: string;
  readonly modelFamilyHint?: string;
}

export interface RoleHubGovernanceEntry {
  readonly configFile: string;
  readonly roles: readonly RoleHubGovernanceRoleEntry[];
}

export interface RoleHubManifest {
  readonly schemaVersion: string;
  readonly hubVersion: string;
  readonly description: string;
  readonly governance?: RoleHubGovernanceEntry;
  readonly domains: readonly RoleHubDomainEntry[];
}

/**
 * Pure Progressive Disclosure manifest parser (zero filesystem I/O in @urwork/core).
 */
export function parseRoleHubManifest(rawJson: string): RoleHubManifest {
  const parsed = JSON.parse(rawJson) as RoleHubManifest;
  if (!parsed || typeof parsed.hubVersion !== "string" || !Array.isArray(parsed.domains)) {
    throw new Error("Invalid role-hub manifest: expected hubVersion and domains array");
  }
  return parsed;
}

export function findSkillEntry(
  manifest: RoleHubManifest,
  skillId: string,
): { readonly domain: RoleHubDomainEntry; readonly skill: RoleHubSkillEntry } | undefined {
  for (const domain of manifest.domains) {
    const skill = domain.skills.find((s) => s.id === skillId);
    if (skill) {
      return { domain, skill };
    }
  }
  return undefined;
}

export function listAllSkillIds(manifest: RoleHubManifest): readonly string[] {
  return manifest.domains.flatMap((d) => d.skills.map((s) => s.id));
}
