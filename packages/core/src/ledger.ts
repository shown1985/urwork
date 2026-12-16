import type { EvolutionLedgerEntry } from "./types.ts";

export function validateEvolutionEntry(
  raw: unknown,
):
  | { readonly valid: true; readonly entry: EvolutionLedgerEntry }
  | { readonly valid: false; readonly errors: readonly string[] } {
  if (!raw || typeof raw !== "object") {
    return { valid: false, errors: ["Entry must be a non-null object"] };
  }

  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  if (obj.schemaVersion !== "0.1") {
    errors.push('schemaVersion must equal "0.1"');
  }
  for (const key of [
    "timestamp",
    "projectId",
    "issueId",
    "eventType",
    "domain",
    "summary",
  ] as const) {
    if (typeof obj[key] !== "string" || obj[key].trim().length === 0) {
      errors.push(`${key} must be a non-empty string`);
    }
  }
  if (
    obj.proposedTrack !== "project_agents" &&
    obj.proposedTrack !== "global_role_hub"
  ) {
    errors.push(
      'proposedTrack must be either "project_agents" or "global_role_hub"',
    );
  }
  if (obj.skillId !== undefined && typeof obj.skillId !== "string") {
    errors.push("skillId must be a string when present");
  }
  if (obj.rootCause !== undefined && typeof obj.rootCause !== "string") {
    errors.push("rootCause must be a string when present");
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    entry: obj as unknown as EvolutionLedgerEntry,
  };
}

export function formatEvolutionJsonlLine(entry: EvolutionLedgerEntry): string {
  const check = validateEvolutionEntry(entry);
  if (!check.valid) {
    throw new Error(`Invalid evolution ledger entry: ${check.errors.join("; ")}`);
  }
  return JSON.stringify(check.entry);
}
