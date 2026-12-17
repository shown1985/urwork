export interface CrossFamilyCheckResult {
  readonly passed: boolean;
  readonly authorFamily: string;
  readonly reviewerFamily: string;
  readonly reason: string;
}

const GATEWAY_PREFIXES = new Set([
  "opencode",
  "opencode2",
  "opencode-go",
  "magpie",
  "remote-magpie",
  "asm-litellm",
  "litellm",
  "openrouter",
  "zcode",
]);

/**
 * Normalizes model identifiers (including multi-hop gateway paths such as
 * `opencode-go/kimi-k3.1-pro` or `magpie/asm-litellm/gpt-6-astra@openai`)
 * to canonical vendor families so Builder and Adversarial Reviewer stay cross-family.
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
  if (lower.includes("grok") || lower.includes("xai")) return "xai";
  if (lower.includes("kimi") || lower.includes("moonshot")) return "moonshot";
  if (lower.includes("minimax")) return "minimax";
  if (lower.includes("mimo")) return "xiaomi";
  if (lower.includes("stepfun") || /(?:^|[/:_-])step-\d/.test(lower)) {
    return "stepfun";
  }
  if (lower.includes("hunyuan") || /(?:^|[/:_-])hy\d/.test(lower)) {
    return "tencent";
  }
  if (lower.includes("nemotron") || lower.includes("nvidia")) return "nvidia";
  if (lower.includes("longcat")) return "meituan";
  if (
    lower.includes("mistral") ||
    lower.includes("codestral") ||
    lower.includes("devstral")
  ) {
    return "mistral";
  }
  if (lower.includes("llama")) return "meta";

  const segments = lower
    .split(/[/:]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const firstSeg = segments[0] ?? lower;
  if (segments.length > 1 && GATEWAY_PREFIXES.has(firstSeg)) {
    const rawLeaf = segments[segments.length - 1] ?? lower;
    const cleanLeaf = (rawLeaf.split("@")[0] ?? rawLeaf).split("#")[0] ?? rawLeaf;
    const stem = cleanLeaf.split("-")[0]?.trim();
    return stem || cleanLeaf;
  }

  return (firstSeg.split("@")[0] ?? firstSeg) || lower;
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
