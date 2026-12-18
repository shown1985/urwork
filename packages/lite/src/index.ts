export { checkCrossFamily, normalizeModelFamily } from "./cross-family.ts";
export type { CrossFamilyCheckResult } from "./cross-family.ts";

export {
  createDefaultLiteConfig,
  DEFAULT_LITE_ARTIFACT_DIR,
  DEFAULT_LITE_CONFIG_FILENAME,
  DEFAULT_MAX_PARALLEL_WORKERS,
  DEFAULT_MAX_REVIEW_ROUNDS,
  resolveEffectiveRoles,
  resolveIntegratorRole,
  validateLiteConfig,
} from "./config.ts";
export type {
  EffectiveLiteRoles,
  LiteConcurrencyConfig,
  LiteConfigValidationResult,
  LiteDesignConfig,
  LiteRoleConfig,
  UrworkLiteConfig,
} from "./config.ts";

export {
  normalizeRepoPattern,
  patternsCanOverlap,
  validateAndPlanBacklog,
} from "./backlog.ts";
export type {
  LiteBacklogPlan,
  LiteBacklogTask,
  LiteBacklogValidationResult,
  LiteExecutionBatch,
  LiteWave,
} from "./backlog.ts";

export {
  DEFAULT_LITE_SKILL_REL_PATH,
  renderInstalledSkill,
  runLiteCli,
} from "./cli.ts";
export type { LiteCliIo } from "./cli.ts";
