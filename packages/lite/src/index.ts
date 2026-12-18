export { checkCrossFamily, normalizeModelFamily } from "./cross-family.ts";
export type { CrossFamilyCheckResult } from "./cross-family.ts";

export {
  createDefaultLiteConfig,
  DEFAULT_GITEA_TOKEN_ENV_VAR,
  DEFAULT_LITE_ARTIFACT_DIR,
  DEFAULT_LITE_CONFIG_FILENAME,
  DEFAULT_MAX_PARALLEL_WORKERS,
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_PR_BASE_BRANCH,
  DEFAULT_PR_MERGE_STRATEGY,
  isValidGitBranchRef,
  isValidRepoSlug,
  parseGitRemoteUrl,
  resolveEffectiveRoles,
  resolveIntegratorRole,
  validateLiteConfig,
} from "./config.ts";
export type {
  EffectiveLiteRoles,
  LiteConcurrencyConfig,
  LiteConfigValidationResult,
  LiteDesignConfig,
  LiteForgeConfig,
  LiteForgeProvider,
  LiteMergeStrategy,
  LitePrConfig,
  LiteRoleConfig,
  ParsedRemoteRepo,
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
  createIssue,
  defaultCommandRunner,
  getPullRequestStatus,
  inspectPathNoSymlink,
  listIssues,
  loadOptionalLiteConfig,
  mergePullRequest,
  openPullRequest,
  readJsonFileStrict,
  readTextFileStrict,
  redactSecrets,
  resolveForgeContext,
  viewIssue,
} from "./forge.ts";
export type {
  LiteCommandResult,
  LiteCommandRunner,
  LiteFetchFn,
  LiteForgeFailure,
  LiteIssueState,
  LiteIssueSummary,
  LiteIssueType,
  LiteOperationResult,
  LitePrChecksSummary,
  LitePrMergeGates,
  LitePrPreflightSummary,
  LitePrReviewsSummary,
  LitePrStatusResult,
  PathInspection,
  ResolvedForgeContext,
} from "./forge.ts";

export { cleanupWorktree } from "./cleanup.ts";
export type {
  LiteCleanupGates,
  LiteCleanupOptions,
  LiteCleanupStage,
  LiteCleanupSuccess,
} from "./cleanup.ts";

export {
  DEFAULT_LITE_SKILL_REL_PATH,
  quotePosixSingle,
  renderInstalledSkill,
  runLiteCli,
} from "./cli.ts";
export type { LiteCliIo } from "./cli.ts";
