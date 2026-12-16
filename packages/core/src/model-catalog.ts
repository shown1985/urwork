import { normalizeModelFamily } from "./cross-family.ts";

export interface ModelEffortOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export interface ModelCatalogEntry {
  readonly id: string;
  readonly label: string;
  readonly family: string;
  readonly description?: string;
  readonly isDefault?: boolean;
  readonly efforts?: readonly ModelEffortOption[];
  readonly defaultEffort?: string;
  readonly source: "orca-live" | "orca-probe" | "preset" | "custom";
  readonly agent?: string;
}

export const DEFAULT_EFFORT_OPTIONS: readonly ModelEffortOption[] = [
  { value: "low", label: "Low", description: "快速响应 / 轻度推理" },
  { value: "medium", label: "Medium", description: "均衡速度与推理深度" },
  { value: "high", label: "High", description: "高深度推理（复杂设计/盲审推荐）" },
  { value: "xhigh", label: "Extra High", description: "超高推理深度" },
  { value: "max", label: "Max", description: "极限推理预算" },
];

const STANDARD_THREE_EFFORTS: readonly ModelEffortOption[] =
  DEFAULT_EFFORT_OPTIONS.slice(0, 3);

function preset(
  id: string,
  label: string,
  description: string,
  efforts: readonly ModelEffortOption[] = STANDARD_THREE_EFFORTS,
  defaultEffort = "high",
): ModelCatalogEntry {
  return {
    id,
    label,
    family: normalizeModelFamily(id),
    description,
    efforts,
    defaultEffort,
    source: "preset",
  };
}

export const DEFAULT_MODEL_PRESETS: readonly ModelCatalogEntry[] = [
  preset("claude-opus-5-5", "Claude Opus 5.5", "Anthropic 旗舰高推理模型", DEFAULT_EFFORT_OPTIONS, "high"),
  preset("claude-sonnet-5-5", "Claude Sonnet 5.5", "Anthropic 高性价比主力编码模型", DEFAULT_EFFORT_OPTIONS, "medium"),
  preset("claude-fable-5-1", "Claude Fable 5.1", "Anthropic 超长程高难度任务模型", DEFAULT_EFFORT_OPTIONS, "high"),
  preset("claude-haiku-5-5", "Claude Haiku 5.5", "Anthropic 极速轻量模型", DEFAULT_EFFORT_OPTIONS, "low"),
  preset("gemini-4-neon", "Gemini 4 Neon", "Google 高速高推理均衡模型", DEFAULT_EFFORT_OPTIONS.slice(0, 4), "high"),
  preset("gemini-4-carbon", "Gemini 4 Carbon", "Google 深度架构与跨家族盲审模型", STANDARD_THREE_EFFORTS, "high"),
  preset("gemini-4-hydrogen", "Gemini 4 Hydrogen", "Google 极速扩展推理模型", DEFAULT_EFFORT_OPTIONS.slice(0, 4), "high"),
  preset("gpt-6-astra", "GPT-6-Astra", "OpenAI 旗舰编码与代理推理模型", DEFAULT_EFFORT_OPTIONS, "medium"),
  preset("gpt-6-sol", "GPT-6-Sol", "OpenAI 常规均衡编码模型", DEFAULT_EFFORT_OPTIONS, "medium"),
  preset("gpt-6-luna", "GPT-6-Luna", "OpenAI 快速轻量模型", DEFAULT_EFFORT_OPTIONS, "low"),
  preset("deepseek-r1", "DeepSeek R1", "DeepSeek 开源推理模型", STANDARD_THREE_EFFORTS, "high"),
  preset("qwen3-coder", "Qwen3 Coder", "Qwen 开源代码专精模型", STANDARD_THREE_EFFORTS, "medium"),
];

/**
 * Merges discovered host models with curated cross-family presets and ensures
 * any saved custom model remains selectable without duplicates.
 */
export function mergeModelCatalog(opts: {
  readonly liveModels?: readonly ModelCatalogEntry[];
  readonly fallbackModels?: readonly ModelCatalogEntry[];
  readonly currentModel?: string;
  readonly includeFallbacks?: boolean;
}): readonly ModelCatalogEntry[] {
  const liveModels = opts.liveModels ?? [];
  const fallbackModels = opts.fallbackModels ?? DEFAULT_MODEL_PRESETS;
  const shouldIncludeFallbacks =
    liveModels.length === 0 || opts.includeFallbacks === true;

  const merged: ModelCatalogEntry[] = [];
  const seen = new Set<string>();

  const pushUnique = (entry: ModelCatalogEntry) => {
    const id = entry.id.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    merged.push({
      ...entry,
      id,
      family: entry.family || normalizeModelFamily(id),
    });
  };

  for (const entry of liveModels) {
    pushUnique(entry);
  }

  if (shouldIncludeFallbacks) {
    for (const entry of fallbackModels) {
      pushUnique(entry);
    }
  }

  const savedId = opts.currentModel?.trim();
  if (savedId && !seen.has(savedId)) {
    pushUnique({
      id: savedId,
      label: savedId,
      family: normalizeModelFamily(savedId),
      description: "当前已保存自定义模型",
      source: "custom",
    });
  }

  return merged;
}

/**
 * Resolves available reasoning efforts for a model while preserving custom saved efforts.
 */
export function resolveModelEfforts(
  model: ModelCatalogEntry | undefined,
  currentEffort?: string,
): readonly ModelEffortOption[] {
  const base =
    model?.efforts && model.efforts.length > 0
      ? [...model.efforts]
      : [...STANDARD_THREE_EFFORTS];
  const saved = currentEffort?.trim();
  if (saved && !base.some((e) => e.value === saved)) {
    base.push({ value: saved, label: saved });
  }
  return base;
}
