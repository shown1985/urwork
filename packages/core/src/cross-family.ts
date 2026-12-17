export interface CrossFamilyCheckResult {
  readonly passed: boolean;
  readonly authorFamily: string;
  readonly reviewerFamily: string;
  readonly reason: string;
}

/**
 * Normalizes model identifiers or explicit family names to canonical model families
 * so execution author (Builder) and blind reviewer cannot belong to the same family.
 */
export function normalizeModelFamily(modelOrFamily: string): string {
  const lower = modelOrFamily.trim().toLowerCase();
  if (!lower) return "unknown";

  if (
    lower.includes("anthropic") ||
    lower.includes("claude") ||
    lower.includes("opus") ||
    lower.includes("sonnet") ||
    lower.includes("haiku") ||
    lower.includes("fable")
  ) {
    return "anthropic";
  }

  if (
    lower.includes("openai") ||
    lower.includes("gpt") ||
    lower.includes("codex") ||
    lower.includes("astra") ||
    lower.includes("luna") ||
    /\bo[134](?:-|$)/.test(lower) ||
    /(?:^|-)sol(?:-|$)/.test(lower)
  ) {
    return "openai";
  }

  if (
    lower.includes("google") ||
    lower.includes("gemini") ||
    lower.includes("carbon") ||
    lower.includes("neon") ||
    lower.includes("hydrogen") ||
    lower.includes("argon")
  ) {
    return "google";
  }

  if (lower.includes("deepseek")) return "deepseek";
  if (lower.includes("qwen")) return "qwen";
  if (lower.includes("glm") || lower.includes("zhipu")) return "zhipu";

  return lower.split(/[:/]/)[0] ?? lower;
}

export function checkCrossFamily(opts: {
  readonly authorRole: string;
  readonly authorModel: string;
  readonly reviewerRole: string;
  readonly reviewerModel: string;
}): CrossFamilyCheckResult {
  const authorFamily = normalizeModelFamily(opts.authorModel);
  const reviewerFamily = normalizeModelFamily(opts.reviewerModel);

  if (authorFamily === "unknown" || reviewerFamily === "unknown") {
    return {
      passed: false,
      authorFamily,
      reviewerFamily,
      reason: `Cannot verify cross-family separation: author(${opts.authorRole}=${authorFamily}), reviewer(${opts.reviewerRole}=${reviewerFamily})`,
    };
  }

  if (authorFamily === reviewerFamily) {
    return {
      passed: false,
      authorFamily,
      reviewerFamily,
      reason: `Cross-family violation: ${opts.authorRole} and ${opts.reviewerRole} share model family '${authorFamily}'`,
    };
  }

  return {
    passed: true,
    authorFamily,
    reviewerFamily,
    reason: `Cross-family check passed (${opts.authorRole}:${authorFamily} != ${opts.reviewerRole}:${reviewerFamily})`,
  };
}
