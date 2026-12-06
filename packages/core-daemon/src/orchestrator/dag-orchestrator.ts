import { randomUUID } from 'node:crypto';
import {
  ApprovalModeSchema,
  CancelTaskOrPlanInputSchema,
  ContinueTaskSessionInputSchema,
  GetTaskTraceInputSchema,
  ListWorkersAndQuotasInputSchema,
  ListWorkersAndQuotasOutputSchema,
  MergeTaskWorktreeInputSchema,
  MergeWorktreeResultSchema,
  PlanNodeSummarySchema,
  PlanStatusResponseSchema,
  SubmitExecutionPlanInputSchema,
  TaskBudgetCapSchema,
  TaskResultPacketSchema,
  TaskUsageSchema,
  TraceEventSchema,
  TracePageSchema,
  type ApprovalMode,
  type CancelTaskOrPlanInput,
  type ContinueTaskSessionInput,
  type GetTaskTraceInput,
  type ListWorkersAndQuotasInput,
  type ListWorkersAndQuotasOutput,
  type MergeTaskWorktreeInput,
  type MergeWorktreeResult,
  type PlanNodeSummary,
  type PlanStatus,
  type PlanStatusResponse,
  type SubmitExecutionPlanInput,
  type TaskBudgetCap,
  type TaskResultPacket,
  type TaskRunHandle,
  type TaskStatus,
  type TaskUsage,
  type TaskVerifyResult,
  type TraceEvent,
  type TracePage,
  type WorkerAdapter,
} from '@agentmesh/shared';
import {
  buildTaskModelTriedKey,
  RoutingRuleEngine,
  RuleViolationError,
  type NodeViolationSummary,
} from '../routing/rule-engine.js';
import type {
  PlanRecord,
  SqliteStateStore,
  TaskRecord,
} from '../storage/sqlite-store.js';
import type { WorkspaceManager } from '../workspace/workspace-manager.js';
import type {
  ExecutionContext,
  GitWorktreeManager,
} from '../workspace/worktree-manager.js';
import { DaemonEventBus } from './events.js';
import type { WorkerRegistry } from './worker-registry.js';

export class OrchestratorError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'OrchestratorError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class OrchestratorNotFoundError extends OrchestratorError {
  constructor(message: string) {
    super('NOT_FOUND', message, 404);
    this.name = 'OrchestratorNotFoundError';
  }
}

export class OrchestratorConflictError extends OrchestratorError {
  constructor(message: string) {
    super('CONFLICT', message, 409);
    this.name = 'OrchestratorConflictError';
  }
}

export class OrchestratorValidationError extends OrchestratorError {
  constructor(message: string) {
    super('VALIDATION_ERROR', message, 400);
    this.name = 'OrchestratorValidationError';
  }
}

export interface ApprovePlanNodeOverride {
  readonly workspaceId?: string;
  readonly workerId?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly budgetCap?: TaskBudgetCap;
}

export interface ApprovePlanOptions {
  /** Keyed by either DAG `nodeId` or persisted `taskId`. */
  readonly nodeOverrides?: Readonly<Record<string, ApprovePlanNodeOverride>>;
}

export interface DagOrchestratorOptions {
  /** Max tasks executing concurrently across plans (default 4). */
  readonly maxConcurrentTasks?: number;
  /** Max automatic fallback retries per task upon non-budget worker failure (default 2). */
  readonly maxRetries?: number;
  /**
   * When true, even tasks whose `verifyCommands` all pass pause in `needs_review`
   * until explicitly completed. Default false: verify pass -> `completed` so
   * downstream DAG nodes auto-trigger.
   */
  readonly requireManualReviewBeforeComplete?: boolean;
  readonly eventBus?: DaemonEventBus;
  readonly now?: () => number;
}

interface ActiveTaskRun {
  readonly taskId: string;
  readonly planId: string;
  readonly adapter: WorkerAdapter;
  readonly donePromise: Promise<void>;
  readonly resolveDone: () => void;
  sessionId?: string;
  handle?: TaskRunHandle;
  cancelled: boolean;
  keepBranch: boolean;
  cancelReason?: string;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  timedOut: boolean;
}

const TERMINAL_PLAN_STATUSES = new Set<PlanStatus>([
  'completed',
  'failed',
  'cancelled',
]);

const TERMINAL_TASK_STATUSES = new Set<TaskStatus>([
  'completed',
  'failed',
  'cancelled',
]);

function roundCost(n: number): number {
  return Number(n.toFixed(6));
}

function addTaskUsage(
  base: TaskUsage | undefined,
  delta: TaskUsage | undefined,
): TaskUsage {
  const a = base ?? TaskUsageSchema.parse({});
  const b = delta ?? TaskUsageSchema.parse({});
  const cacheRead = (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0);
  const cacheWrite = (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0);
  const hasCost = a.estimatedCost !== undefined || b.estimatedCost !== undefined;
  const estimatedCost = hasCost
    ? roundCost((a.estimatedCost ?? 0) + (b.estimatedCost ?? 0))
    : undefined;
  const costUnit = b.costUnit ?? a.costUnit;

  return TaskUsageSchema.parse({
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(estimatedCost !== undefined ? { estimatedCost } : {}),
    ...(costUnit ? { costUnit } : {}),
    turns: a.turns + b.turns,
    durationMs: a.durationMs + b.durationMs,
  });
}

function toNodeSummary(task: TaskRecord): PlanNodeSummary {
  return PlanNodeSummarySchema.parse({
    taskId: task.id,
    nodeId: task.nodeId,
    ...(task.title ? { title: task.title } : {}),
    dependsOn: [...task.dependsOn],
    workspaceId: task.workspaceId,
    workerId: task.workerId,
    modelId: task.modelId,
    taskType: task.taskType,
    status: task.status,
    ...(task.sessionId ? { sessionId: task.sessionId } : {}),
    ...(task.worktreeBranch ? { worktreeBranch: task.worktreeBranch } : {}),
    ...(task.usage ? { usage: task.usage } : {}),
    ...(task.error ? { error: task.error } : {}),
  });
}

function checkBudgetExceeded(
  budgetCap: TaskBudgetCap | undefined,
  usage: TaskUsage,
): string | undefined {
  if (!budgetCap) return undefined;
  if (
    budgetCap.maxCost !== undefined &&
    usage.estimatedCost !== undefined &&
    (!usage.costUnit || usage.costUnit === budgetCap.currency) &&
    usage.estimatedCost > budgetCap.maxCost
  ) {
    return `Task cost (${String(usage.estimatedCost)} ${budgetCap.currency}) exceeded budget cap (${String(budgetCap.maxCost)} ${budgetCap.currency})`;
  }
  if (budgetCap.maxTurns !== undefined && usage.turns > budgetCap.maxTurns) {
    return `Task turns (${String(usage.turns)}) exceeded maxTurns cap (${String(budgetCap.maxTurns)})`;
  }
  return undefined;
}

/**
 * Core DAG orchestration engine uniting:
 * - capability-profile & hard-rule validation (`RoutingRuleEngine`),
 * - manual/auto approval gate,
 * - topological dependency scheduling & parallel execution,
 * - Git Worktree isolation / serial-lock fallback & verification commands,
 * - automatic fallback retries, same-session continuation, and real-time events.
 */
export class DagOrchestrator {
  readonly eventBus: DaemonEventBus;
  private readonly maxConcurrentTasks: number;
  private readonly maxRetries: number;
  private readonly requireManualReviewBeforeComplete: boolean;
  private readonly now: () => number;

  private readonly activePlanIds = new Set<string>();
  private readonly runningTaskIds = new Set<string>();
  private readonly activeRuns = new Map<string, ActiveTaskRun>();
  private readonly taskBaseRefs = new Map<string, string>();
  private readonly taskTriedModels = new Map<string, Set<string>>();
  private readonly extraTracesBySession = new Map<string, TraceEvent[]>();
  private readonly planWaiters = new Map<
    string,
    Array<(plan: PlanStatusResponse) => void>
  >();

  private pumping = false;
  private pumpQueued = false;

  constructor(
    private readonly store: SqliteStateStore,
    private readonly workspaceManager: WorkspaceManager,
    private readonly worktreeManager: GitWorktreeManager,
    private readonly workerRegistry: WorkerRegistry,
    private readonly ruleEngine: RoutingRuleEngine,
    options: DagOrchestratorOptions = {},
  ) {
    this.eventBus = options.eventBus ?? new DaemonEventBus({ now: options.now });
    this.maxConcurrentTasks = Math.max(1, options.maxConcurrentTasks ?? 4);
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.requireManualReviewBeforeComplete =
      options.requireManualReviewBeforeComplete ?? false;
    this.now = options.now ?? Date.now;
  }

  // --------------------------------------------------------------------------
  // Approval Mode & Workers/Quotas Query (MCP #1)
  // --------------------------------------------------------------------------

  getApprovalMode(): ApprovalMode {
    return this.store.getApprovalMode();
  }

  setApprovalMode(mode: ApprovalMode): ApprovalMode {
    const valid = ApprovalModeSchema.parse(mode);
    this.store.setApprovalMode(valid);
    this.eventBus.emit('approval_mode.changed', { mode: valid });
    return valid;
  }

  async listWorkersAndQuotas(
    rawInput: Partial<ListWorkersAndQuotasInput> = {},
  ): Promise<ListWorkersAndQuotasOutput> {
    const input = ListWorkersAndQuotasInputSchema.parse(rawInput);
    const collected = await this.workerRegistry.collectWorkersAndQuotas({
      ...(input.workerId ? { workerId: input.workerId } : {}),
      refresh: input.refresh,
    });
    const activeRules = this.ruleEngine.getActiveRules();
    const decisions = this.ruleEngine.evaluateModels(collected.snapshots, {
      ...(input.workerId ? { workerId: input.workerId } : {}),
      ...(input.taskType ? { taskType: input.taskType } : {}),
      rules: activeRules,
    });

    this.eventBus.emit('quotas.updated', {
      refreshedAt: collected.refreshedAt,
      workerCount: collected.workers.length,
      modelCount: decisions.length,
    });

    return ListWorkersAndQuotasOutputSchema.parse({
      workers: collected.workers,
      models: decisions,
      activeRules,
      refreshedAt: collected.refreshedAt,
    });
  }

  // --------------------------------------------------------------------------
  // Plan Submission & Approval Gate (MCP #4, #5)
  // --------------------------------------------------------------------------

  async submitPlan(
    rawInput: SubmitExecutionPlanInput,
  ): Promise<PlanStatusResponse> {
    const parsed = SubmitExecutionPlanInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new OrchestratorValidationError(
        `Invalid execution plan: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      );
    }
    const input = parsed.data;

    // Collect latest worker snapshots (cached unless stale) for authoritative rule validation
    const collected = await this.workerRegistry.collectWorkersAndQuotas();
    const activeRules = this.ruleEngine.getActiveRules();
    const activeProfiles = this.ruleEngine.getModelProfiles();

    const ruleViolations: NodeViolationSummary[] = [];
    const preparedNodes: Array<
      SubmitExecutionPlanInput['nodes'][number] & { readonly taskId: string }
    > = [];

    for (const node of input.nodes) {
      // 1. Workspace existence + security boundary check
      const workspace = this.workspaceManager.getWorkspace(node.workspaceId);
      if (!workspace) {
        throw new OrchestratorNotFoundError(
          `Node "${node.id}" references unknown workspace "${node.workspaceId}"`,
        );
      }
      await this.workspaceManager.assertPathAuthorized(workspace.path);

      // 2. Worker existence check
      if (!this.workerRegistry.get(node.workerId)) {
        throw new OrchestratorNotFoundError(
          `Node "${node.id}" references unknown worker "${node.workerId}"`,
        );
      }

      // 3. Hard-rule gate (cannot be bypassed by master agent)
      const check = this.ruleEngine.validateNodeAssignment(
        {
          nodeId: node.id,
          workerId: node.workerId,
          ...(node.providerId ? { providerId: node.providerId } : {}),
          modelId: node.modelId,
          taskType: node.taskType,
          ...(node.budgetCap ? { budgetCap: node.budgetCap } : {}),
        },
        collected.snapshots,
        { rules: activeRules, profiles: activeProfiles },
      );

      if (!check.allowed) {
        ruleViolations.push({
          nodeId: node.id,
          workerId: node.workerId,
          modelId: node.modelId,
          violations: check.violations,
        });
        continue;
      }

      const resolvedProviderId =
        node.providerId ?? check.matchedSnapshot?.providerId;
      const resolvedModelId = check.matchedSnapshot?.modelId ?? node.modelId;

      preparedNodes.push({
        ...node,
        ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
        modelId: resolvedModelId,
        ...(check.effectiveBudgetCap
          ? { budgetCap: check.effectiveBudgetCap }
          : {}),
        taskId: `task-${randomUUID().slice(0, 12)}`,
      });
    }

    if (ruleViolations.length > 0) {
      const summary = ruleViolations
        .map(
          (nv) =>
            `node "${nv.nodeId}" (${nv.workerId}/${nv.modelId}): ${nv.violations.map((v) => v.reason).join('; ')}`,
        )
        .join(' | ');
      throw new RuleViolationError(
        `Execution plan blocked by routing hard rules: ${summary}`,
        ruleViolations,
      );
    }

    const planId = `plan-${randomUUID().slice(0, 12)}`;
    const approvalMode = this.store.getApprovalMode();
    const initialStatus: PlanStatus =
      approvalMode === 'manual' ? 'pending_approval' : 'queued';
    const initialTaskStatus: TaskStatus =
      approvalMode === 'manual' ? 'pending_approval' : 'queued';

    this.store.createPlanWithTasks({
      planId,
      title: input.title,
      ...(input.description ? { description: input.description } : {}),
      approvalMode,
      initialStatus,
      initialTaskStatus,
      nodes: preparedNodes,
    });

    const createdResponse = this.getPlanStatus(planId);
    this.eventBus.emit('plan.created', { plan: createdResponse });

    if (approvalMode === 'auto') {
      this.activePlanIds.add(planId);
      this.promoteReadyTasks(planId);
      this.pumpScheduler();
      return this.getPlanStatus(planId);
    }

    return createdResponse;
  }

  async approvePlan(
    planId: string,
    options: ApprovePlanOptions = {},
  ): Promise<PlanStatusResponse> {
    const plan = this.store.getPlan(planId);
    if (!plan) {
      throw new OrchestratorNotFoundError(`Plan "${planId}" not found`);
    }
    if (plan.status !== 'pending_approval') {
      throw new OrchestratorConflictError(
        `Plan "${planId}" is "${plan.status}" and cannot be approved`,
      );
    }

    const tasks = this.store.listTasksByPlan(planId);
    const overrides = options.nodeOverrides ?? {};
    const collected = await this.workerRegistry.collectWorkersAndQuotas({
      refresh: true,
    });
    const activeRules = this.ruleEngine.getActiveRules();
    const activeProfiles = this.ruleEngine.getModelProfiles();

    const ruleViolations: NodeViolationSummary[] = [];
    const modifiedNodeIds: string[] = [];
    const validatedUpdates: Array<{
      readonly taskId: string;
      readonly workspaceId: string;
      readonly workerId: string;
      readonly providerId?: string;
      readonly modelId: string;
      readonly budgetCap?: TaskBudgetCap;
    }> = [];

    for (const task of tasks) {
      const override = overrides[task.nodeId] ?? overrides[task.id];
      const workspaceId = override?.workspaceId ?? task.workspaceId;
      const workerId = override?.workerId ?? task.workerId;
      const modelId = override?.modelId ?? task.modelId;
      const providerId =
        override?.providerId !== undefined
          ? override.providerId
          : override?.modelId || override?.workerId
            ? undefined
            : task.providerId;
      const requestedBudgetCap = override?.budgetCap
        ? TaskBudgetCapSchema.parse(override.budgetCap)
        : task.budgetCap;

      const workspace = this.workspaceManager.getWorkspace(workspaceId);
      if (!workspace) {
        throw new OrchestratorNotFoundError(
          `Node "${task.nodeId}" references unknown workspace "${workspaceId}"`,
        );
      }
      await this.workspaceManager.assertPathAuthorized(workspace.path);

      if (!this.workerRegistry.get(workerId)) {
        throw new OrchestratorNotFoundError(
          `Node "${task.nodeId}" references unknown worker "${workerId}"`,
        );
      }

      const check = this.ruleEngine.validateNodeAssignment(
        {
          nodeId: task.nodeId,
          workerId,
          ...(providerId ? { providerId } : {}),
          modelId,
          taskType: task.taskType,
          ...(requestedBudgetCap ? { budgetCap: requestedBudgetCap } : {}),
        },
        collected.snapshots,
        { rules: activeRules, profiles: activeProfiles },
      );

      if (!check.allowed) {
        ruleViolations.push({
          nodeId: task.nodeId,
          workerId,
          modelId,
          violations: check.violations,
        });
        continue;
      }

      if (override) {
        modifiedNodeIds.push(task.nodeId);
      }

      const finalProviderId = providerId ?? check.matchedSnapshot?.providerId;
      const finalModelId = check.matchedSnapshot?.modelId ?? modelId;

      validatedUpdates.push({
        taskId: task.id,
        workspaceId,
        workerId,
        ...(finalProviderId ? { providerId: finalProviderId } : {}),
        modelId: finalModelId,
        ...(check.effectiveBudgetCap
          ? { budgetCap: check.effectiveBudgetCap }
          : {}),
      });
    }

    if (ruleViolations.length > 0) {
      const summary = ruleViolations
        .map(
          (nv) =>
            `node "${nv.nodeId}" (${nv.workerId}/${nv.modelId}): ${nv.violations.map((v) => v.reason).join('; ')}`,
        )
        .join(' | ');
      throw new RuleViolationError(
        `Plan approval blocked by routing hard rules: ${summary}`,
        ruleViolations,
      );
    }

    for (const upd of validatedUpdates) {
      const prev = this.store.getTask(upd.taskId)!;
      const updated = this.store.updateTask(upd.taskId, {
        status: 'queued',
        workspaceId: upd.workspaceId,
        workerId: upd.workerId,
        providerId: upd.providerId ?? null,
        modelId: upd.modelId,
        budgetCap: upd.budgetCap ?? null,
      })!;
      this.emitTaskStatus(updated, prev.status);
    }

    this.store.updatePlan(planId, { status: 'queued' });
    this.eventBus.emit('plan.approved', { planId, modifiedNodeIds });

    this.activePlanIds.add(planId);
    this.promoteReadyTasks(planId);
    this.reconcilePlanStatus(planId);
    this.pumpScheduler();

    return this.getPlanStatus(planId);
  }

  rejectPlan(planId: string, reason?: string): PlanStatusResponse {
    const plan = this.store.getPlan(planId);
    if (!plan) {
      throw new OrchestratorNotFoundError(`Plan "${planId}" not found`);
    }
    if (plan.status !== 'pending_approval') {
      throw new OrchestratorConflictError(
        `Plan "${planId}" is "${plan.status}" and cannot be rejected`,
      );
    }

    const rejectReason = reason?.trim() || 'Rejected by user during approval';
    for (const task of this.store.listTasksByPlan(planId)) {
      const updated = this.store.updateTask(task.id, {
        status: 'cancelled',
        error: rejectReason,
      })!;
      this.emitTaskStatus(updated, task.status);
    }

    this.store.updatePlan(planId, { status: 'cancelled' });
    this.eventBus.emit('plan.rejected', { planId, reason: rejectReason });
    this.eventBus.emit('plan.cancelled', { planId, reason: rejectReason });
    const response = this.getPlanStatus(planId);
    this.eventBus.emit('plan.updated', { plan: response });
    this.notifyPlanWaiters(planId, response);
    return response;
  }

  listPlans(status?: PlanStatus): PlanStatusResponse[] {
    return this.store
      .listPlans(status)
      .map((plan) => this.buildPlanResponse(plan));
  }

  getPlanStatus(planId: string): PlanStatusResponse {
    const plan = this.store.getPlan(planId);
    if (!plan) {
      throw new OrchestratorNotFoundError(`Plan "${planId}" not found`);
    }
    return this.buildPlanResponse(plan);
  }

  /**
   * Resolves once a plan reaches a terminal state (`completed`, `failed`, or
   * `cancelled`), or rejects on timeout. Useful for tests and synchronous CLI flows.
   */
  async waitForPlan(
    planId: string,
    timeoutMs = 30_000,
  ): Promise<PlanStatusResponse> {
    const current = this.getPlanStatus(planId);
    if (TERMINAL_PLAN_STATUSES.has(current.status)) {
      return current;
    }

    return await new Promise<PlanStatusResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = this.planWaiters.get(planId);
        if (list) {
          const idx = list.indexOf(onTerminal);
          if (idx >= 0) list.splice(idx, 1);
        }
        reject(
          new Error(
            `Timed out waiting for plan "${planId}" after ${String(timeoutMs)}ms (current status: ${this.store.getPlan(planId)?.status ?? 'unknown'})`,
          ),
        );
      }, timeoutMs);

      const onTerminal = (finalPlan: PlanStatusResponse) => {
        clearTimeout(timer);
        resolve(finalPlan);
      };

      let list = this.planWaiters.get(planId);
      if (!list) {
        list = [];
        this.planWaiters.set(planId, list);
      }
      list.push(onTerminal);
    });
  }

  // --------------------------------------------------------------------------
  // Task Results, Same-Session Continuation, Trace, Merge & Cancel (MCP #6-#10)
  // --------------------------------------------------------------------------

  async getTaskResult(
    taskId: string,
    maxDiffLines = 120,
  ): Promise<TaskResultPacket> {
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new OrchestratorNotFoundError(`Task "${taskId}" not found`);
    }

    const basePacket = task.resultPacket;
    if (task.worktreePath) {
      const baseRef = this.resolveBaseRef(task);
      try {
        const diff = await this.worktreeManager.inspectChanges(
          task.worktreePath,
          baseRef,
          { maxDiffLines },
        );
        if (basePacket) {
          return TaskResultPacketSchema.parse({
            ...basePacket,
            status: task.status,
            changedFiles: diff.changedFiles,
            diffStat: diff.diffStat,
            diffPreview: diff.diffPreview,
            usage: task.usage ?? basePacket.usage,
            ...(task.worktreeBranch
              ? { worktreeBranch: task.worktreeBranch }
              : {}),
            ...(task.worktreePath ? { worktreePath: task.worktreePath } : {}),
            ...(task.error ? { error: task.error } : {}),
          });
        }
      } catch {
        // Fall back to persisted packet if worktree is unavailable
      }
    }

    if (basePacket) {
      return TaskResultPacketSchema.parse({
        ...basePacket,
        status: task.status,
        usage: task.usage ?? basePacket.usage,
        ...(task.error ? { error: task.error } : {}),
      });
    }

    return TaskResultPacketSchema.parse({
      taskId: task.id,
      planId: task.planId,
      nodeId: task.nodeId,
      sessionId: task.sessionId ?? `pending-${task.id}`,
      status: task.status,
      summary:
        task.error ??
        `Task "${task.nodeId}" is currently in status "${task.status}"`,
      changedFiles: [],
      diffStat: '',
      diffPreview: '',
      verifyResults: [],
      usage: task.usage ?? TaskUsageSchema.parse({}),
      ...(task.worktreeBranch ? { worktreeBranch: task.worktreeBranch } : {}),
      ...(task.worktreePath ? { worktreePath: task.worktreePath } : {}),
      ...(task.error ? { error: task.error } : {}),
    });
  }

  /**
   * Manually approves a `needs_review` task as `completed` and wakes any
   * blocked downstream DAG nodes.
   */
  completeTaskReview(taskId: string): TaskRecord {
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new OrchestratorNotFoundError(`Task "${taskId}" not found`);
    }
    if (task.status !== 'needs_review') {
      throw new OrchestratorConflictError(
        `Task "${taskId}" is "${task.status}", expected "needs_review"`,
      );
    }

    const updatedPacket = task.resultPacket
      ? TaskResultPacketSchema.parse({
          ...task.resultPacket,
          status: 'completed',
          completedAt: new Date(this.now()).toISOString(),
        })
      : undefined;

    const updated = this.store.updateTask(task.id, {
      status: 'completed',
      ...(updatedPacket ? { resultPacket: updatedPacket } : {}),
      error: null,
    })!;
    this.emitTaskStatus(updated, task.status);
    if (updatedPacket) {
      this.eventBus.emit('task.completed', {
        planId: updated.planId,
        taskId: updated.id,
        nodeId: updated.nodeId,
        result: updatedPacket,
      });
    }

    this.activePlanIds.add(updated.planId);
    this.promoteReadyTasks(updated.planId);
    this.reconcilePlanStatus(updated.planId);
    this.pumpScheduler();
    return updated;
  }

  async continueTaskSession(
    rawInput: ContinueTaskSessionInput,
    options: { readonly wait?: boolean } = {},
  ): Promise<TaskResultPacket> {
    const input = ContinueTaskSessionInputSchema.parse(rawInput);
    const wait = options.wait ?? true;

    const task = this.store.getTaskBySessionId(input.sessionId);
    if (!task) {
      throw new OrchestratorNotFoundError(
        `No task found for sessionId "${input.sessionId}"`,
      );
    }
    if (this.runningTaskIds.has(task.id) || task.status === 'running') {
      throw new OrchestratorConflictError(
        `Task "${task.id}" (session "${input.sessionId}") is already running`,
      );
    }
    if (task.status === 'cancelled') {
      throw new OrchestratorConflictError(
        `Cannot continue cancelled task "${task.id}"`,
      );
    }

    const workspace = this.workspaceManager.getWorkspace(task.workspaceId);
    if (!workspace) {
      throw new OrchestratorNotFoundError(
        `Workspace "${task.workspaceId}" no longer exists`,
      );
    }
    await this.workspaceManager.assertPathAuthorized(workspace.path);

    if (workspace.concurrencyMode === 'git-worktree' && workspace.isGitRepo && !task.worktreePath) {
      throw new OrchestratorConflictError(
        `Task "${task.id}" worktree has already been merged or cleaned up; cannot continue session`,
      );
    }

    const adapter = this.workerRegistry.get(task.workerId);
    if (!adapter) {
      throw new OrchestratorNotFoundError(
        `Worker "${task.workerId}" is no longer registered`,
      );
    }

    // Re-validate hard rules if model or budgetCap changed (or enforce current caps)
    let nextModelId = task.modelId;
    let nextProviderId = task.providerId;
    let nextBudgetCap = task.budgetCap;

    if (input.modelId || input.budgetCap) {
      const collected = await this.workerRegistry.collectWorkersAndQuotas();
      const targetModel = input.modelId ?? task.modelId;
      const targetProvider = input.modelId ? undefined : task.providerId;
      const targetBudget = input.budgetCap ?? task.budgetCap;
      const check = this.ruleEngine.validateNodeAssignment(
        {
          nodeId: task.nodeId,
          workerId: task.workerId,
          ...(targetProvider ? { providerId: targetProvider } : {}),
          modelId: targetModel,
          taskType: task.taskType,
          ...(targetBudget ? { budgetCap: targetBudget } : {}),
        },
        collected.snapshots,
      );
      if (!check.allowed) {
        throw new RuleViolationError(
          `Continue-session blocked by routing hard rules: ${check.violations.map((v) => v.reason).join('; ')}`,
          [
            {
              nodeId: task.nodeId,
              workerId: task.workerId,
              modelId: targetModel,
              violations: check.violations,
            },
          ],
        );
      }
      nextModelId = check.matchedSnapshot?.modelId ?? targetModel;
      nextProviderId = check.matchedSnapshot?.providerId ?? targetProvider;
      nextBudgetCap = check.effectiveBudgetCap ?? targetBudget;
    }

    const verifyCommands = input.verifyCommands ?? task.verifyCommands;
    const prevStatus = task.status;

    const updatedTask = this.store.updateTask(task.id, {
      status: 'running',
      modelId: nextModelId,
      providerId: nextProviderId ?? null,
      verifyCommands,
      budgetCap: nextBudgetCap ?? null,
      error: null,
    })!;

    this.runningTaskIds.add(task.id);
    this.activePlanIds.add(task.planId);
    this.store.updatePlan(task.planId, { status: 'running' });
    this.emitTaskStatus(updatedTask, prevStatus);
    this.reconcilePlanStatus(task.planId);

    const runPromise = this.runContinuationTurn(
      updatedTask,
      workspace,
      adapter,
      input,
    );

    if (!wait) {
      void runPromise.catch(() => {
        // Handled inside runContinuationTurn
      });
      return await this.getTaskResult(task.id);
    }

    return await runPromise;
  }

  async getTaskTrace(rawInput: GetTaskTraceInput): Promise<TracePage> {
    const input = GetTaskTraceInputSchema.parse(rawInput);
    const task = this.store.getTaskBySessionId(input.sessionId);
    if (!task) {
      throw new OrchestratorNotFoundError(
        `No task found for sessionId "${input.sessionId}"`,
      );
    }
    const adapter = this.workerRegistry.get(task.workerId);
    const extraEvents = this.extraTracesBySession.get(input.sessionId) ?? [];

    if (!adapter) {
      return this.paginateEvents(input.sessionId, extraEvents, input);
    }

    try {
      const adapterPage = await adapter.getTrace(input.sessionId, {
        cursor: 0,
        limit: 200,
        onlyErrors: false,
        includeToolCalls: true,
      });
      const combined = this.mergeTraceEvents(adapterPage.events, extraEvents);
      return this.paginateEvents(input.sessionId, combined, input);
    } catch {
      if (extraEvents.length > 0) {
        return this.paginateEvents(input.sessionId, extraEvents, input);
      }
      throw new OrchestratorError(
        'TRACE_UNAVAILABLE',
        `Unable to fetch trace for session "${input.sessionId}"`,
        502,
      );
    }
  }

  async mergeTaskWorktree(
    rawInput: MergeTaskWorktreeInput,
  ): Promise<MergeWorktreeResult> {
    const input = MergeTaskWorktreeInputSchema.parse(rawInput);
    const task = this.store.getTask(input.taskId);
    if (!task) {
      throw new OrchestratorNotFoundError(`Task "${input.taskId}" not found`);
    }
    if (this.runningTaskIds.has(task.id) || task.status === 'running') {
      throw new OrchestratorConflictError(
        `Cannot merge task "${task.id}" while it is still running`,
      );
    }
    const workspace = this.workspaceManager.getWorkspace(task.workspaceId);
    if (!workspace) {
      throw new OrchestratorNotFoundError(
        `Workspace "${task.workspaceId}" not found`,
      );
    }
    if (!task.worktreePath || !task.worktreeBranch) {
      throw new OrchestratorConflictError(
        `Task "${task.id}" does not have an active Git worktree to merge`,
      );
    }

    const result = MergeWorktreeResultSchema.parse(
      await this.worktreeManager.mergeWorktree({
        repoPath: workspace.path,
        worktreePath: task.worktreePath,
        branch: task.worktreeBranch,
        ...(task.baseBranch ? { targetBranch: task.baseBranch } : {}),
        mode: input.mode,
        ...(input.commitMessage ? { commitMessage: input.commitMessage } : {}),
        deleteBranchAfterMerge: input.deleteBranchAfterMerge,
      }),
    );

    if (result.merged) {
      const prevStatus = task.status;
      const nextStatus: TaskStatus =
        task.status === 'needs_review' ? 'completed' : task.status;
      const updated = this.store.updateTask(task.id, {
        status: nextStatus,
        worktreePath: null,
        worktreeBranch: input.deleteBranchAfterMerge ? null : task.worktreeBranch,
        ...(task.resultPacket
          ? {
              resultPacket: TaskResultPacketSchema.parse({
                ...task.resultPacket,
                status: nextStatus,
                worktreePath: undefined,
                worktreeBranch: input.deleteBranchAfterMerge
                  ? undefined
                  : task.worktreeBranch,
              }),
            }
          : {}),
      })!;
      this.taskBaseRefs.delete(task.id);
      if (nextStatus !== prevStatus) {
        this.emitTaskStatus(updated, prevStatus);
      }
      this.eventBus.emit('task.merged', {
        planId: task.planId,
        taskId: task.id,
        nodeId: task.nodeId,
        merge: result,
      });
      this.promoteReadyTasks(task.planId);
      this.reconcilePlanStatus(task.planId);
      this.pumpScheduler();
    }

    return result;
  }

  async cancelTaskOrPlan(
    rawInput: CancelTaskOrPlanInput,
  ): Promise<{
    readonly cancelledPlanIds: string[];
    readonly cancelledTaskIds: string[];
  }> {
    const input = CancelTaskOrPlanInputSchema.parse(rawInput);
    const reason = input.reason?.trim() || 'Cancelled by request';
    const cancelledPlanIds: string[] = [];
    const cancelledTaskIds: string[] = [];

    if (input.taskId) {
      const task = this.store.getTask(input.taskId);
      if (!task) {
        throw new OrchestratorNotFoundError(`Task "${input.taskId}" not found`);
      }
      await this.cancelSingleTask(task, input.keepBranch, reason);
      cancelledTaskIds.push(task.id);

      // Cascade cancel unreachable downstream tasks
      const cascaded = this.promoteReadyTasks(task.planId);
      cancelledTaskIds.push(...cascaded);
      this.reconcilePlanStatus(task.planId);
      this.pumpScheduler();
      return { cancelledPlanIds, cancelledTaskIds };
    }

    if (input.planId) {
      const plan = this.store.getPlan(input.planId);
      if (!plan) {
        throw new OrchestratorNotFoundError(`Plan "${input.planId}" not found`);
      }
      const tasks = this.store.listTasksByPlan(plan.id);
      for (const task of tasks) {
        if (!TERMINAL_TASK_STATUSES.has(task.status)) {
          await this.cancelSingleTask(task, input.keepBranch, reason);
          cancelledTaskIds.push(task.id);
        }
      }
      this.activePlanIds.delete(plan.id);
      this.store.updatePlan(plan.id, { status: 'cancelled' });
      cancelledPlanIds.push(plan.id);

      this.eventBus.emit('plan.cancelled', { planId: plan.id, reason });
      const finalPlan = this.getPlanStatus(plan.id);
      this.eventBus.emit('plan.updated', { plan: finalPlan });
      this.notifyPlanWaiters(plan.id, finalPlan);
    }

    return { cancelledPlanIds, cancelledTaskIds };
  }

  /**
   * Gracefully cancels active runs and clears timers during daemon shutdown.
   */
  async shutdown(): Promise<void> {
    const active = [...this.activeRuns.values()];
    await Promise.all(
      active.map(async (run) => {
        run.cancelled = true;
        run.cancelReason = 'Daemon shutting down';
        if (run.timeoutTimer) {
          clearTimeout(run.timeoutTimer);
        }
        if (run.sessionId) {
          try {
            await run.adapter.cancel(run.sessionId);
          } catch {
            // Ignore shutdown cancel errors
          }
        }
        await Promise.race([
          run.donePromise,
          new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
        ]);
      }),
    );
    this.activePlanIds.clear();
  }

  // --------------------------------------------------------------------------
  // Internal DAG Topological Scheduler
  // --------------------------------------------------------------------------

  /**
   * Inspects all `queued` and `waiting_deps` nodes in a plan:
   * - promotes nodes whose `dependsOn` are all `completed` to `ready`,
   * - cascades `cancelled` to nodes with any `failed`/`cancelled` upstream,
   * - transitions remaining nodes to `waiting_deps`.
   * Returns IDs of any tasks newly cascade-cancelled.
   */
  private promoteReadyTasks(planId: string): string[] {
    const tasks = this.store.listTasksByPlan(planId);
    const byNodeId = new Map<string, TaskRecord>();
    for (const t of tasks) {
      byNodeId.set(t.nodeId, t);
    }

    const cascadeCancelled: string[] = [];
    let changed = true;

    while (changed) {
      changed = false;
      for (const [nodeId, task] of byNodeId.entries()) {
        if (task.status !== 'queued' && task.status !== 'waiting_deps') {
          continue;
        }

        const depTasks = task.dependsOn
          .map((depId) => byNodeId.get(depId))
          .filter((d): d is TaskRecord => d !== undefined);

        const brokenDep = depTasks.find(
          (d) => d.status === 'failed' || d.status === 'cancelled',
        );
        if (brokenDep) {
          const updated = this.store.updateTask(task.id, {
            status: 'cancelled',
            error: `Skipped because upstream node "${brokenDep.nodeId}" ended in "${brokenDep.status}"`,
          })!;
          byNodeId.set(nodeId, updated);
          this.emitTaskStatus(updated, task.status);
          cascadeCancelled.push(updated.id);
          changed = true;
          continue;
        }

        const allCompleted = depTasks.every((d) => d.status === 'completed');
        if (allCompleted) {
          const updated = this.store.updateTask(task.id, { status: 'ready' })!;
          byNodeId.set(nodeId, updated);
          this.emitTaskStatus(updated, task.status);
          changed = true;
        } else if (task.status === 'queued') {
          const updated = this.store.updateTask(task.id, {
            status: 'waiting_deps',
          })!;
          byNodeId.set(nodeId, updated);
          this.emitTaskStatus(updated, task.status);
          changed = true;
        }
      }
    }

    return cascadeCancelled;
  }

  private pumpScheduler(): void {
    if (this.pumping) {
      this.pumpQueued = true;
      return;
    }

    this.pumping = true;
    try {
      do {
        this.pumpQueued = false;

        for (const planId of [...this.activePlanIds]) {
          this.promoteReadyTasks(planId);

          if (this.runningTaskIds.size >= this.maxConcurrentTasks) {
            break;
          }

          const tasks = this.store.listTasksByPlan(planId);
          for (const task of tasks) {
            if (this.runningTaskIds.size >= this.maxConcurrentTasks) {
              break;
            }
            if (task.status !== 'ready') continue;
            if (this.runningTaskIds.has(task.id)) continue;

            // Synchronously claim the task & slot before launching async execution
            this.runningTaskIds.add(task.id);
            const claimed = this.store.updateTask(task.id, {
              status: 'running',
              error: null,
            })!;
            this.emitTaskStatus(claimed, task.status);
            this.reconcilePlanStatus(planId);

            void this.executeTask(claimed).finally(() => {
              this.runningTaskIds.delete(claimed.id);
              this.pumpScheduler();
            });
          }

          this.reconcilePlanStatus(planId);
        }
      } while (this.pumpQueued);
    } finally {
      this.pumping = false;
    }
  }

  private async executeTask(task: TaskRecord): Promise<void> {
    const adapter = this.workerRegistry.get(task.workerId);
    const workspace = this.workspaceManager.getWorkspace(task.workspaceId);

    if (!adapter || !workspace) {
      await this.handleTaskFailure(
        task,
        !adapter
          ? `Worker "${task.workerId}" is not registered`
          : `Workspace "${task.workspaceId}" not found`,
        false,
      );
      return;
    }

    // Track tried model for fallback deduplication
    let tried = this.taskTriedModels.get(task.id);
    if (!tried) {
      tried = new Set<string>();
      this.taskTriedModels.set(task.id, tried);
    }
    tried.add(
      buildTaskModelTriedKey(task.workerId, task.providerId, task.modelId),
    );
    tried.add(task.modelId);

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const activeRun: ActiveTaskRun = {
      taskId: task.id,
      planId: task.planId,
      adapter,
      donePromise,
      resolveDone,
      cancelled: false,
      keepBranch: false,
      timedOut: false,
    };
    this.activeRuns.set(task.id, activeRun);

    let context: ExecutionContext | undefined;
    let releaseSerialLock: (() => void) | undefined;

    try {
      await this.workspaceManager.assertPathAuthorized(workspace.path);

      // Reuse existing worktree on retry, or acquire fresh isolated worktree / serial lock
      let executionPath: string;
      let isGitWorktree: boolean;

      if (task.worktreePath && workspace.isGitRepo) {
        executionPath = task.worktreePath;
        isGitWorktree = true;
      } else {
        context = await this.worktreeManager.acquireExecutionContext(workspace, {
          planId: task.planId,
          nodeId: task.nodeId,
          taskId: task.id,
          ...(task.baseBranch ? { baseBranch: task.baseBranch } : {}),
        });
        if (context.mode === 'serial-lock') {
          releaseSerialLock = context.release;
        }
        executionPath = context.executionPath;
        isGitWorktree = context.mode === 'git-worktree';

        if (isGitWorktree) {
          const baseRef =
            context.baseCommitSha ??
            context.baseBranch ??
            workspace.defaultBranch ??
            'HEAD';
          this.taskBaseRefs.set(task.id, baseRef);
          task = this.store.updateTask(task.id, {
            worktreeBranch: context.branch ?? null,
            worktreePath: context.executionPath,
            baseBranch: context.baseBranch ?? workspace.defaultBranch ?? null,
          })!;
        }
      }

      // Guard against cancel racing with context acquisition
      if (activeRun.cancelled) {
        await this.finalizeCancelledRun(task, workspace.path, activeRun);
        return;
      }

      const handle = await adapter.startTask({
        taskId: task.id,
        planId: task.planId,
        nodeId: task.nodeId,
        workspacePath: executionPath,
        modelId: task.modelId,
        ...(task.providerId ? { providerId: task.providerId } : {}),
        goal: task.goal,
        constraints: [...task.constraints],
        verifyCommands: [...task.verifyCommands],
        ...(task.budgetCap ? { budgetCap: task.budgetCap } : {}),
      });

      activeRun.handle = handle;
      activeRun.sessionId = handle.sessionId;
      task = this.store.updateTask(task.id, { sessionId: handle.sessionId })!;
      this.emitTaskStatus(task, 'running');

      const unsubscribeTrace = handle.onEvent?.((event) => {
        const parsed = TraceEventSchema.safeParse(event);
        if (!parsed.success) return;
        this.eventBus.emit('task.trace', {
          planId: task.planId,
          taskId: task.id,
          nodeId: task.nodeId,
          sessionId: handle.sessionId,
          event: parsed.data,
        });
      });

      if (task.budgetCap?.timeoutSeconds) {
        const timeoutMs = task.budgetCap.timeoutSeconds * 1000;
        activeRun.timeoutTimer = setTimeout(() => {
          activeRun.timedOut = true;
          void adapter.cancel(handle.sessionId).catch(() => {});
        }, timeoutMs);
      }

      let rawResult: TaskResultPacket;
      try {
        rawResult = await handle.waitForCompletion();
      } finally {
        if (activeRun.timeoutTimer) {
          clearTimeout(activeRun.timeoutTimer);
          activeRun.timeoutTimer = undefined;
        }
        unsubscribeTrace?.();
      }

      if (activeRun.cancelled) {
        await this.finalizeCancelledRun(task, workspace.path, activeRun);
        return;
      }

      await this.processWorkerTurnResult(
        task,
        workspace.path,
        executionPath,
        isGitWorktree,
        handle.sessionId,
        rawResult,
        activeRun.timedOut,
        true,
      );
    } catch (err) {
      if (activeRun.cancelled) {
        await this.finalizeCancelledRun(task, workspace.path, activeRun);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      await this.handleTaskFailure(task, message, true);
    } finally {
      if (activeRun.timeoutTimer) {
        clearTimeout(activeRun.timeoutTimer);
      }
      this.activeRuns.delete(task.id);
      releaseSerialLock?.();
      activeRun.resolveDone();
    }
  }

  private async runContinuationTurn(
    task: TaskRecord,
    workspace: ReturnType<WorkspaceManager['getWorkspace']> & object,
    adapter: WorkerAdapter,
    input: ContinueTaskSessionInput,
  ): Promise<TaskResultPacket> {
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const activeRun: ActiveTaskRun = {
      taskId: task.id,
      planId: task.planId,
      adapter,
      donePromise,
      resolveDone,
      sessionId: input.sessionId,
      cancelled: false,
      keepBranch: false,
      timedOut: false,
    };
    this.activeRuns.set(task.id, activeRun);

    let releaseSerialLock: (() => void) | undefined;

    try {
      let executionPath: string;
      let isGitWorktree: boolean;

      if (task.worktreePath && workspace.isGitRepo) {
        executionPath = task.worktreePath;
        isGitWorktree = true;
      } else {
        const ctx = await this.worktreeManager.acquireExecutionContext(
          workspace,
          {
            planId: task.planId,
            nodeId: task.nodeId,
            taskId: task.id,
          },
        );
        if (ctx.mode === 'serial-lock') {
          releaseSerialLock = ctx.release;
        }
        executionPath = ctx.executionPath;
        isGitWorktree = ctx.mode === 'git-worktree';
      }

      const handle = await adapter.continueSession({
        sessionId: input.sessionId,
        taskId: task.id,
        workspacePath: executionPath,
        feedback: input.feedback,
        ...(task.modelId ? { modelId: task.modelId } : {}),
        ...(task.providerId ? { providerId: task.providerId } : {}),
        verifyCommands: [...task.verifyCommands],
        ...(task.budgetCap ? { budgetCap: task.budgetCap } : {}),
      });

      activeRun.handle = handle;
      activeRun.sessionId = handle.sessionId;
      if (handle.sessionId !== task.sessionId) {
        task = this.store.updateTask(task.id, { sessionId: handle.sessionId })!;
      }

      const unsubscribeTrace = handle.onEvent?.((event) => {
        const parsed = TraceEventSchema.safeParse(event);
        if (!parsed.success) return;
        this.eventBus.emit('task.trace', {
          planId: task.planId,
          taskId: task.id,
          nodeId: task.nodeId,
          sessionId: handle.sessionId,
          event: parsed.data,
        });
      });

      if (task.budgetCap?.timeoutSeconds) {
        const timeoutMs = task.budgetCap.timeoutSeconds * 1000;
        activeRun.timeoutTimer = setTimeout(() => {
          activeRun.timedOut = true;
          void adapter.cancel(handle.sessionId).catch(() => {});
        }, timeoutMs);
      }

      let rawResult: TaskResultPacket;
      try {
        rawResult = await handle.waitForCompletion();
      } finally {
        if (activeRun.timeoutTimer) {
          clearTimeout(activeRun.timeoutTimer);
          activeRun.timeoutTimer = undefined;
        }
        unsubscribeTrace?.();
      }

      if (activeRun.cancelled) {
        await this.finalizeCancelledRun(task, workspace.path, activeRun);
        return await this.getTaskResult(task.id);
      }

      return await this.processWorkerTurnResult(
        task,
        workspace.path,
        executionPath,
        isGitWorktree,
        handle.sessionId,
        rawResult,
        activeRun.timedOut,
        false,
      );
    } catch (err) {
      if (activeRun.cancelled) {
        await this.finalizeCancelledRun(task, workspace.path, activeRun);
        return await this.getTaskResult(task.id);
      }
      const message = err instanceof Error ? err.message : String(err);
      await this.handleTaskFailure(task, message, false);
      return await this.getTaskResult(task.id);
    } finally {
      if (activeRun.timeoutTimer) {
        clearTimeout(activeRun.timeoutTimer);
      }
      this.activeRuns.delete(task.id);
      this.runningTaskIds.delete(task.id);
      releaseSerialLock?.();
      activeRun.resolveDone();
      this.pumpScheduler();
    }
  }

  private async processWorkerTurnResult(
    task: TaskRecord,
    workspaceRootPath: string,
    executionPath: string,
    isGitWorktree: boolean,
    sessionId: string,
    rawResult: TaskResultPacket,
    timedOut: boolean,
    allowFallbackRetry: boolean,
  ): Promise<TaskResultPacket> {
    const turnUsage = TaskUsageSchema.parse(rawResult.usage ?? {});
    const cumulativeUsage = addTaskUsage(task.usage, turnUsage);

    // Record per-turn spend in usage_ledger immediately for real-time budget enforcement
    if (
      turnUsage.inputTokens > 0 ||
      turnUsage.outputTokens > 0 ||
      (turnUsage.estimatedCost ?? 0) > 0 ||
      turnUsage.turns > 0
    ) {
      this.store.recordUsage({
        planId: task.planId,
        taskId: task.id,
        sessionId,
        workerId: task.workerId,
        providerId: task.providerId ?? 'unknown',
        modelId: task.modelId,
        inputTokens: turnUsage.inputTokens,
        outputTokens: turnUsage.outputTokens,
        ...(turnUsage.cacheReadTokens !== undefined
          ? { cacheReadTokens: turnUsage.cacheReadTokens }
          : {}),
        ...(turnUsage.cacheWriteTokens !== undefined
          ? { cacheWriteTokens: turnUsage.cacheWriteTokens }
          : {}),
        ...(turnUsage.estimatedCost !== undefined
          ? { estimatedCost: turnUsage.estimatedCost }
          : {}),
        ...(turnUsage.costUnit ? { costUnit: turnUsage.costUnit } : {}),
        turns: turnUsage.turns,
        durationMs: turnUsage.durationMs,
      });
    }

    // 1. Timeout or budget circuit-breaker check
    if (timedOut) {
      task = this.store.updateTask(task.id, { usage: cumulativeUsage })!;
      this.recomputePlanUsage(task.planId);
      const errMsg = `Task timed out after ${String(task.budgetCap?.timeoutSeconds ?? 0)}s`;
      await this.handleTaskFailure(task, errMsg, allowFallbackRetry);
      return await this.getTaskResult(task.id);
    }

    const budgetErr = checkBudgetExceeded(task.budgetCap, cumulativeUsage);
    if (budgetErr) {
      task = this.store.updateTask(task.id, { usage: cumulativeUsage })!;
      this.recomputePlanUsage(task.planId);
      // Do not auto-retry budget breaches to prevent runaway spend
      await this.handleTaskFailure(task, budgetErr, false);
      return await this.getTaskResult(task.id);
    }

    // 2. Worker-reported failure or cancellation
    if (rawResult.status === 'cancelled') {
      task = this.store.updateTask(task.id, {
        status: 'cancelled',
        usage: cumulativeUsage,
        error: rawResult.error ?? 'Worker reported task cancelled',
      })!;
      this.recomputePlanUsage(task.planId);
      this.emitTaskStatus(task, 'running');
      this.promoteReadyTasks(task.planId);
      this.reconcilePlanStatus(task.planId);
      return await this.getTaskResult(task.id);
    }

    if (rawResult.status === 'failed') {
      task = this.store.updateTask(task.id, { usage: cumulativeUsage })!;
      this.recomputePlanUsage(task.planId);
      await this.handleTaskFailure(
        task,
        rawResult.error ?? rawResult.summary ?? 'Worker task failed',
        allowFallbackRetry,
      );
      return await this.getTaskResult(task.id);
    }

    // 3. Authoritative verification commands execution inside isolated executionPath
    let verifyResults: TaskVerifyResult[] = [];
    if (task.verifyCommands.length > 0) {
      verifyResults = await this.worktreeManager.runVerifyCommands(
        executionPath,
        task.verifyCommands,
      );
      for (const vr of verifyResults) {
        this.recordExtraTrace(task, sessionId, {
          kind: 'verify',
          summary: `${vr.passed ? 'PASS' : 'FAIL'}: ${vr.command} (exit ${String(vr.exitCode)}, ${String(vr.durationMs)}ms)`,
          detail: [vr.stdout, vr.stderr].filter(Boolean).join('\n').trim() || undefined,
          isError: !vr.passed,
        });
      }
    } else if (rawResult.verifyResults.length > 0) {
      verifyResults = [...rawResult.verifyResults];
    }

    // 4. Authoritative diff inspection for Git worktrees
    let changedFiles = [...rawResult.changedFiles];
    let diffStat = rawResult.diffStat;
    let diffPreview = rawResult.diffPreview;

    if (isGitWorktree && task.worktreePath) {
      const baseRef = this.resolveBaseRef(task);
      const diff = await this.worktreeManager.inspectChanges(
        task.worktreePath,
        baseRef,
        { maxDiffLines: 120 },
      );
      changedFiles = diff.changedFiles;
      diffStat = diff.diffStat;
      diffPreview = diff.diffPreview;
    }

    const allVerifyPassed = verifyResults.every((r) => r.passed);
    const nextStatus: TaskStatus =
      allVerifyPassed && !this.requireManualReviewBeforeComplete
        ? 'completed'
        : 'needs_review';

    const completedAt = new Date(this.now()).toISOString();
    const packet = TaskResultPacketSchema.parse({
      taskId: task.id,
      planId: task.planId,
      nodeId: task.nodeId,
      sessionId,
      status: nextStatus,
      summary: rawResult.summary,
      changedFiles,
      diffStat,
      diffPreview,
      verifyResults,
      usage: cumulativeUsage,
      ...(task.worktreeBranch ? { worktreeBranch: task.worktreeBranch } : {}),
      ...(task.worktreePath ? { worktreePath: task.worktreePath } : {}),
      ...(!allVerifyPassed
        ? {
            error: `Verification failed: ${verifyResults
              .filter((r) => !r.passed)
              .map((r) => r.command)
              .join(', ')}`,
          }
        : {}),
      completedAt,
    });

    const updated = this.store.updateTask(task.id, {
      status: nextStatus,
      usage: cumulativeUsage,
      resultPacket: packet,
      error: packet.error ?? null,
    })!;

    // Keep workspaceRootPath referenced only for consistency with cleanup helpers
    void workspaceRootPath;

    this.recomputePlanUsage(task.planId);
    this.emitTaskStatus(updated, 'running');
    this.eventBus.emit('task.completed', {
      planId: updated.planId,
      taskId: updated.id,
      nodeId: updated.nodeId,
      result: packet,
    });

    this.promoteReadyTasks(task.planId);
    this.reconcilePlanStatus(task.planId);
    return packet;
  }

  private async handleTaskFailure(
    task: TaskRecord,
    errorMessage: string,
    allowFallbackRetry: boolean,
  ): Promise<void> {
    const failedTask = this.store.updateTask(task.id, {
      status: 'failed',
      error: errorMessage,
      resultPacket: TaskResultPacketSchema.parse({
        taskId: task.id,
        planId: task.planId,
        nodeId: task.nodeId,
        sessionId: task.sessionId ?? `failed-${task.id}`,
        status: 'failed',
        summary: `Task failed: ${errorMessage}`,
        changedFiles: [],
        diffStat: '',
        diffPreview: '',
        verifyResults: [],
        usage: task.usage ?? TaskUsageSchema.parse({}),
        ...(task.worktreeBranch ? { worktreeBranch: task.worktreeBranch } : {}),
        ...(task.worktreePath ? { worktreePath: task.worktreePath } : {}),
        error: errorMessage,
        completedAt: new Date(this.now()).toISOString(),
      }),
    })!;

    this.emitTaskStatus(failedTask, 'running');

    // Attempt automatic fallback model retry according to fallback_chain / quota_floor
    if (allowFallbackRetry && failedTask.retryCount < this.maxRetries) {
      const collected = await this.workerRegistry.collectWorkersAndQuotas({
        refresh: true,
      });
      const tried = this.taskTriedModels.get(failedTask.id) ?? new Set<string>();
      const fallbacks = this.ruleEngine.resolveFallbackCandidates(
        {
          nodeId: failedTask.nodeId,
          workerId: failedTask.workerId,
          ...(failedTask.providerId ? { providerId: failedTask.providerId } : {}),
          modelId: failedTask.modelId,
          taskType: failedTask.taskType,
          ...(failedTask.budgetCap ? { budgetCap: failedTask.budgetCap } : {}),
        },
        collected.snapshots,
        tried,
      );

      const nextModel = fallbacks.find((candidate) =>
        Boolean(this.workerRegistry.get(candidate.workerId)),
      );

      if (nextModel) {
        const retried = this.store.updateTask(failedTask.id, {
          status: 'ready',
          workerId: nextModel.workerId,
          providerId: nextModel.providerId,
          modelId: nextModel.modelId,
          retryCount: failedTask.retryCount + 1,
          error: null,
          routingReason: `Auto-fallback #${String(failedTask.retryCount + 1)} from ${failedTask.modelId} (${errorMessage}) to ${nextModel.modelId}`,
        })!;
        this.emitTaskStatus(retried, 'failed');
        this.activePlanIds.add(failedTask.planId);
        return;
      }
    }

    // No retry available: cascade cancel unreachable downstream nodes & update plan
    this.promoteReadyTasks(failedTask.planId);
    this.reconcilePlanStatus(failedTask.planId);
  }

  private async cancelSingleTask(
    task: TaskRecord,
    keepBranch: boolean,
    reason: string,
  ): Promise<void> {
    const activeRun = this.activeRuns.get(task.id);
    if (activeRun) {
      activeRun.cancelled = true;
      activeRun.keepBranch = keepBranch;
      activeRun.cancelReason = reason;
      if (activeRun.timeoutTimer) {
        clearTimeout(activeRun.timeoutTimer);
        activeRun.timeoutTimer = undefined;
      }
      if (activeRun.sessionId) {
        try {
          await activeRun.adapter.cancel(activeRun.sessionId);
        } catch {
          // Best-effort worker cancellation
        }
      }
      // Wait for active run to finish cancelling and cleaning up its worktree/locks
      await Promise.race([
        activeRun.donePromise,
        new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
      ]);
    }

    const prevStatus = task.status;
    const workspace = this.workspaceManager.getWorkspace(task.workspaceId);
    if (!activeRun && workspace && (task.worktreePath || task.worktreeBranch)) {
      try {
        await this.worktreeManager.cleanupWorktree({
          repoPath: workspace.path,
          ...(task.worktreePath ? { worktreePath: task.worktreePath } : {}),
          ...(task.worktreeBranch ? { branch: task.worktreeBranch } : {}),
          keepBranch,
        });
      } catch {
        // Best-effort cleanup
      }
    }

    const updated = this.store.updateTask(task.id, {
      status: 'cancelled',
      error: reason,
      ...(!activeRun
        ? {
            worktreePath: null,
            worktreeBranch: keepBranch ? task.worktreeBranch ?? null : null,
          }
        : {}),
    })!;
    this.taskBaseRefs.delete(task.id);
    if (prevStatus !== 'cancelled') {
      this.emitTaskStatus(updated, prevStatus);
    }
  }

  private async finalizeCancelledRun(
    task: TaskRecord,
    workspaceRootPath: string,
    activeRun: ActiveTaskRun,
  ): Promise<void> {
    const latest = this.store.getTask(task.id) ?? task;
    if (latest.worktreePath || latest.worktreeBranch) {
      try {
        await this.worktreeManager.cleanupWorktree({
          repoPath: workspaceRootPath,
          ...(latest.worktreePath ? { worktreePath: latest.worktreePath } : {}),
          ...(latest.worktreeBranch ? { branch: latest.worktreeBranch } : {}),
          keepBranch: activeRun.keepBranch,
        });
      } catch {
        // Ignore cleanup errors during cancellation
      }
    }
    const updated = this.store.updateTask(task.id, {
      status: 'cancelled',
      error: activeRun.cancelReason ?? 'Cancelled',
      worktreePath: null,
      worktreeBranch: activeRun.keepBranch ? latest.worktreeBranch ?? null : null,
    })!;
    this.taskBaseRefs.delete(task.id);
    if (latest.status !== 'cancelled') {
      this.emitTaskStatus(updated, latest.status);
    }
    this.promoteReadyTasks(task.planId);
    this.reconcilePlanStatus(task.planId);
  }

  private recomputePlanUsage(planId: string): TaskUsage {
    const tasks = this.store.listTasksByPlan(planId);
    let total = TaskUsageSchema.parse({});
    for (const task of tasks) {
      if (task.usage) {
        total = addTaskUsage(total, task.usage);
      }
    }
    this.store.updatePlan(planId, { totalUsage: total });
    return total;
  }

  private reconcilePlanStatus(planId: string): PlanStatusResponse | undefined {
    const plan = this.store.getPlan(planId);
    if (!plan) return undefined;

    const tasks = this.store.listTasksByPlan(planId);
    const totalUsage = tasks.reduce(
      (acc, t) => (t.usage ? addTaskUsage(acc, t.usage) : acc),
      TaskUsageSchema.parse({}),
    );

    let nextStatus: PlanStatus = plan.status;

    if (tasks.every((t) => t.status === 'pending_approval')) {
      nextStatus = 'pending_approval';
    } else if (tasks.every((t) => TERMINAL_TASK_STATUSES.has(t.status))) {
      if (tasks.every((t) => t.status === 'completed')) {
        nextStatus = 'completed';
      } else if (tasks.some((t) => t.status === 'failed')) {
        nextStatus = 'failed';
      } else {
        nextStatus = 'cancelled';
      }
    } else if (
      tasks.some(
        (t) =>
          t.status === 'running' ||
          t.status === 'needs_review' ||
          t.status === 'completed' ||
          t.status === 'failed',
      )
    ) {
      nextStatus = 'running';
    } else {
      nextStatus = 'queued';
    }

    const updatedPlan = this.store.updatePlan(planId, {
      status: nextStatus,
      totalUsage,
    })!;
    const response = this.buildPlanResponse(updatedPlan, tasks);

    if (nextStatus !== plan.status) {
      this.eventBus.emit('plan.updated', { plan: response });
    }

    if (TERMINAL_PLAN_STATUSES.has(nextStatus)) {
      this.activePlanIds.delete(planId);
      this.notifyPlanWaiters(planId, response);
    }

    return response;
  }

  private notifyPlanWaiters(
    planId: string,
    response: PlanStatusResponse,
  ): void {
    const waiters = this.planWaiters.get(planId);
    if (!waiters || waiters.length === 0) return;
    this.planWaiters.delete(planId);
    for (const resolve of waiters) {
      resolve(response);
    }
  }

  private buildPlanResponse(
    plan: PlanRecord,
    preloadedTasks?: readonly TaskRecord[],
  ): PlanStatusResponse {
    const tasks = preloadedTasks ?? this.store.listTasksByPlan(plan.id);
    return PlanStatusResponseSchema.parse({
      planId: plan.id,
      title: plan.title,
      approvalMode: plan.approvalMode,
      status: plan.status,
      nodes: tasks.map(toNodeSummary),
      totalUsage: plan.totalUsage,
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
    });
  }

  private emitTaskStatus(
    task: TaskRecord,
    previousStatus?: TaskStatus,
  ): void {
    this.eventBus.emit('task.status', {
      planId: task.planId,
      taskId: task.id,
      nodeId: task.nodeId,
      status: task.status,
      ...(previousStatus ? { previousStatus } : {}),
      workerId: task.workerId,
      ...(task.providerId ? { providerId: task.providerId } : {}),
      modelId: task.modelId,
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      ...(task.worktreeBranch ? { worktreeBranch: task.worktreeBranch } : {}),
      retryCount: task.retryCount,
      ...(task.error ? { error: task.error } : {}),
    });
  }

  private resolveBaseRef(task: TaskRecord): string {
    const cached = this.taskBaseRefs.get(task.id);
    if (cached) return cached;
    if (task.baseBranch) return task.baseBranch;
    const ws = this.workspaceManager.getWorkspace(task.workspaceId);
    return ws?.defaultBranch ?? 'HEAD';
  }

  private recordExtraTrace(
    task: TaskRecord,
    sessionId: string,
    partial: Omit<TraceEvent, 'seq' | 'timestamp'>,
  ): void {
    let list = this.extraTracesBySession.get(sessionId);
    if (!list) {
      list = [];
      this.extraTracesBySession.set(sessionId, list);
    }
    const event = TraceEventSchema.parse({
      seq: 100_000 + list.length,
      timestamp: new Date(this.now()).toISOString(),
      ...partial,
    });
    list.push(event);
    this.eventBus.emit('task.trace', {
      planId: task.planId,
      taskId: task.id,
      nodeId: task.nodeId,
      sessionId,
      event,
    });
  }

  private mergeTraceEvents(
    adapterEvents: readonly TraceEvent[],
    extraEvents: readonly TraceEvent[],
  ): TraceEvent[] {
    if (extraEvents.length === 0) return [...adapterEvents];
    const maxAdapterSeq = adapterEvents.reduce(
      (max, e) => Math.max(max, e.seq),
      -1,
    );
    const renumberedExtra = extraEvents.map((e, idx) => ({
      ...e,
      seq: maxAdapterSeq + 1 + idx,
    }));
    return [...adapterEvents, ...renumberedExtra];
  }

  private paginateEvents(
    sessionId: string,
    events: readonly TraceEvent[],
    filter: GetTaskTraceInput,
  ): TracePage {
    let filtered = [...events];
    if (filter.onlyErrors) {
      filtered = filtered.filter((e) => e.isError === true || e.kind === 'error');
    }
    if (!filter.includeToolCalls) {
      filtered = filtered.filter(
        (e) => e.kind !== 'tool_call' && e.kind !== 'tool_result',
      );
    }

    const totalCount = filtered.length;
    const start = filter.cursor ?? 0;
    const page = filtered.slice(start, start + filter.limit);
    const hasMore = start + page.length < totalCount;

    return TracePageSchema.parse({
      sessionId,
      events: page,
      ...(hasMore ? { nextCursor: start + page.length } : {}),
      totalCount,
      hasMore,
    });
  }
}
