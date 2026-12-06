import type {
  ApprovalMode,
  AuthorizedRoot,
  AvailabilityStatus,
  CostTier,
  EnsureWorkspaceInput,
  FilteredModelDecision,
  ListWorkersAndQuotasOutput,
  MergeWorktreeMode,
  MergeWorktreeResult,
  ModelCapabilities,
  ModelCapabilityProfile,
  ModelQuotaSnapshot,
  PlanNodeInput,
  PlanNodeSummary,
  PlanStatus,
  PlanStatusResponse,
  QualityTier,
  QuotaUnit,
  RoutingRule,
  RuleViolation,
  SubmitExecutionPlanInput,
  TaskBudgetCap,
  TaskResultPacket,
  TaskStatus,
  TaskType,
  TaskUsage,
  TraceEvent,
  TracePage,
  WorkerHealth,
  Workspace,
} from '@agentmesh/shared';

export type {
  ApprovalMode,
  AuthorizedRoot,
  AvailabilityStatus,
  CostTier,
  EnsureWorkspaceInput,
  FilteredModelDecision,
  ListWorkersAndQuotasOutput,
  MergeWorktreeMode,
  MergeWorktreeResult,
  ModelCapabilities,
  ModelCapabilityProfile,
  ModelQuotaSnapshot,
  PlanNodeInput,
  PlanNodeSummary,
  PlanStatus,
  PlanStatusResponse,
  QualityTier,
  QuotaUnit,
  RoutingRule,
  RuleViolation,
  SubmitExecutionPlanInput,
  TaskBudgetCap,
  TaskResultPacket,
  TaskStatus,
  TaskType,
  TaskUsage,
  TraceEvent,
  TracePage,
  WorkerHealth,
  Workspace,
};

export const UI_TASK_TYPES: readonly TaskType[] = [
  'coding',
  'refactor',
  'bugfix',
  'unit-test',
  'docs',
  'lint',
  'review',
  'research',
  'custom',
] as const;

export const UI_CAPABILITY_TAGS: readonly string[] = [
  'coding',
  'refactor',
  'test',
  'docs',
  'fast',
  'reasoning',
  'vision',
  'long-context',
  'agentic',
] as const;

export const UI_COST_TIERS: readonly CostTier[] = [
  'free',
  'low',
  'medium',
  'high',
] as const;

export const UI_QUOTA_UNITS: readonly QuotaUnit[] = [
  'CNY',
  'USD',
  'credits',
  'tokens',
  'requests',
] as const;

export type BudgetScopeType = 'global' | 'worker' | 'provider' | 'model';

export interface BudgetPolicyRecord {
  readonly id: string;
  readonly scopeType: BudgetScopeType;
  readonly scopeKey: string;
  readonly dailyLimitCost?: number;
  readonly monthlyLimitCost?: number;
  readonly currency: 'CNY' | 'USD';
  readonly enabled: boolean;
  readonly updatedAt: string;
}

export interface BudgetPolicyInput {
  readonly scopeType: BudgetScopeType;
  readonly scopeKey: string;
  readonly dailyLimitCost?: number;
  readonly monthlyLimitCost?: number;
  readonly currency: 'CNY' | 'USD';
  readonly enabled: boolean;
}

export interface DaemonHealth {
  readonly ok: boolean;
  readonly version: string;
  readonly pid: number;
  readonly uptimeMs: number;
  readonly approvalMode: ApprovalMode;
  readonly workerCount: number;
  readonly wsClientCount: number;
  readonly checkedAt: string;
}

export interface UsageSummaryResult {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly estimatedCost: number;
  readonly turns: number;
  readonly durationMs: number;
  readonly entryCount: number;
}

export interface UsageDailyBreakdown {
  readonly day: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly estimatedCost: number;
  readonly turns: number;
  readonly durationMs: number;
  readonly entryCount: number;
}

export interface UsageModelBreakdown {
  readonly workerId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly costUnit: 'CNY' | 'USD' | 'credits';
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly estimatedCost: number;
  readonly turns: number;
  readonly durationMs: number;
  readonly entryCount: number;
}

export interface UsageLedgerEntry {
  readonly id: number;
  readonly planId?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly workerId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly estimatedCost: number;
  readonly costUnit: 'CNY' | 'USD' | 'credits';
  readonly turns: number;
  readonly durationMs: number;
  readonly recordedDay: string;
  readonly recordedMonth: string;
  readonly recordedAt: string;
}

export interface UsageReportResult {
  readonly todayDay: string;
  readonly currentMonth: string;
  readonly today: UsageSummaryResult;
  readonly thisMonth: UsageSummaryResult;
  readonly allTime: UsageSummaryResult;
  readonly byDay: readonly UsageDailyBreakdown[];
  readonly byModel: readonly UsageModelBreakdown[];
  readonly recentEntries: readonly UsageLedgerEntry[];
}

export interface TaskRecord {
  readonly id: string;
  readonly planId: string;
  readonly nodeId: string;
  readonly title?: string;
  readonly dependsOn: readonly string[];
  readonly workspaceId: string;
  readonly workerId: string;
  readonly providerId?: string;
  readonly modelId: string;
  readonly taskType: TaskType;
  readonly goal: string;
  readonly constraints: readonly string[];
  readonly verifyCommands: readonly string[];
  readonly budgetCap?: TaskBudgetCap;
  readonly routingReason?: string;
  readonly status: TaskStatus;
  readonly sessionId?: string;
  readonly worktreeBranch?: string;
  readonly worktreePath?: string;
  readonly baseBranch?: string;
  readonly usage?: TaskUsage;
  readonly resultPacket?: TaskResultPacket;
  readonly error?: string;
  readonly retryCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PlanDetailResponse {
  readonly plan: PlanStatusResponse;
  readonly description?: string;
  readonly tasks: readonly TaskRecord[];
}

export interface WorktreeInfo {
  readonly taskId: string;
  readonly planId: string;
  readonly planTitle: string;
  readonly nodeId: string;
  readonly nodeTitle?: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly workspacePath?: string;
  readonly branch?: string;
  readonly worktreePath?: string;
  readonly baseBranch?: string;
  readonly status: TaskStatus;
  readonly active: boolean;
  readonly workerId: string;
  readonly modelId: string;
  readonly updatedAt: string;
}

export interface ApprovePlanNodeOverride {
  readonly workspaceId?: string;
  readonly workerId?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly budgetCap?: TaskBudgetCap;
}

export interface NodeViolationSummary {
  readonly nodeId: string;
  readonly workerId: string;
  readonly modelId: string;
  readonly violations: readonly RuleViolation[];
}

export interface DaemonWsEvent {
  readonly seq: number;
  readonly type: string;
  readonly timestamp: string;
  readonly payload: Record<string, unknown>;
}

export type NavTab = 'quotas' | 'rules' | 'workspaces' | 'tasks';
