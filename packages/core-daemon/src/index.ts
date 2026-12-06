export {
  SqliteStateStore,
  defaultDaemonDbPath,
  type BudgetPolicyRecord,
  type BudgetScopeType,
  type PlanRecord,
  type SqliteStateStoreOptions,
  type TaskRecord,
  type UsageDailyBreakdown,
  type UsageLedgerEntry,
  type UsageLedgerInput,
  type UsageModelBreakdown,
  type UsageReportResult,
  type UsageSummaryFilter,
  type UsageSummaryResult,
} from './storage/sqlite-store.js';

export {
  probeGitRepo,
  resolveGitCommitIdentityArgs,
  runGit,
  type GitExecOptions,
  type GitExecResult,
  type GitRepoProbe,
} from './workspace/git-exec.js';

export {
  WorkspaceManager,
  WorkspaceNotFoundError,
  WorkspaceSecurityError,
  WorkspaceValidationError,
  type RegisterAuthorizedRootInput,
  type RegisterWorkspaceInput,
  type WorkspaceManagerOptions,
} from './workspace/workspace-manager.js';

export {
  GitWorktreeManager,
  type AcquireExecutionContextInput,
  type CleanupWorktreeOptions,
  type DiffInspectionResult,
  type ExecutionContext,
  type GitWorktreeManagerOptions,
  type MergeWorktreeOptions,
  type VerifyCommandsOptions,
} from './workspace/worktree-manager.js';

export {
  RoutingRuleEngine,
  RuleViolationError,
  buildTaskModelTriedKey,
  type EvaluateModelsOptions,
  type NodeAssignmentInput,
  type NodeRuleValidationResult,
  type NodeViolationSummary,
} from './routing/rule-engine.js';

export {
  DaemonEventBus,
  type DaemonEvent,
  type DaemonEventBusOptions,
  type DaemonEventListener,
  type DaemonEventPayloads,
  type DaemonEventType,
  type SpecificDaemonEvent,
} from './orchestrator/events.js';

export {
  WorkerRegistry,
  type CollectedWorkersAndQuotas,
  type WorkerQuotaCacheEntry,
  type WorkerRegistryOptions,
} from './orchestrator/worker-registry.js';

export {
  DagOrchestrator,
  OrchestratorConflictError,
  OrchestratorError,
  OrchestratorNotFoundError,
  OrchestratorValidationError,
  type ApprovePlanNodeOverride,
  type ApprovePlanOptions,
  type DagOrchestratorOptions,
} from './orchestrator/dag-orchestrator.js';

export {
  DAEMON_VERSION,
  defaultDaemonRuntimeFilePath,
  generateDaemonToken,
  isAllowedOriginHeader,
  isLoopbackHostHeader,
  removeDaemonRuntimeFileIfOwned,
  verifyBearerToken,
  verifyRawToken,
  writeDaemonRuntimeFile,
  type DaemonRuntimeInfo,
} from './server/security.js';

export {
  createDaemonCore,
  startDaemonServer,
  type CreateDaemonCoreOptions,
  type DaemonCore,
  type DaemonServerHandle,
  type DaemonServerOptions,
} from './server/daemon-server.js';

export {
  startDefaultDaemon,
  type DefaultDaemonHandle,
  type StartDefaultDaemonOptions,
} from './bootstrap.js';
