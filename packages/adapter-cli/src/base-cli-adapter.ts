import { randomUUID } from 'node:crypto';
import {
  checkPathSafety,
  ModelQuotaSnapshotSchema,
  TaskResultPacketSchema,
  TraceEventSchema,
  type CapabilityTag,
  type ContinueSessionInput,
  type CostTier,
  type LocalBudget,
  type ModelCapabilities,
  type ModelQuotaSnapshot,
  type QualityTier,
  type StartTaskInput,
  type TaskResultPacket,
  type TaskRunHandle,
  type TaskUsage,
  type TraceEvent,
  type TraceEventKind,
  type TraceFilter,
  type TracePage,
  type WorkerHealth,
  type WorkerKind,
} from '@agentmesh/shared';
import {
  probeCliVersion,
  startJsonlProcess,
  type JsonlProcessHandle,
  type JsonlProcessRunResult,
} from './process-utils.js';
import type {
  BaseCliWorkerAdapterOptions,
  CliLocalBudgetProvider,
  CliModelCatalogEntry,
  CliModelPricing,
  DisposableWorkerAdapter,
} from './types.js';

export interface CliSessionMeta {
  readonly planId: string;
  readonly nodeId: string;
  readonly workspacePath: string;
  modelId: string;
  providerId?: string;
  nativeSessionId?: string;
}

export interface CliTurnInvocation {
  readonly args: readonly string[];
  readonly stdinText?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface CliTurnContext {
  readonly sessionId: string;
  readonly nativeSessionId?: string;
  readonly taskId: string;
  readonly planId: string;
  readonly nodeId: string;
  readonly workspacePath: string;
  readonly modelId: string;
  readonly providerId?: string;
  readonly promptText: string;
  readonly isResume: boolean;
  readonly maxTurns?: number;
  readonly maxCost?: number;
  readonly maxCostCurrency?: 'CNY' | 'USD';
  readonly timeoutSeconds?: number;
}

export interface CliTurnState {
  nativeSessionId?: string;
  summary: string;
  textChunks: string[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reportedCost?: number;
  costUnit?: 'CNY' | 'USD' | 'credits';
  turns: number;
  durationMs?: number;
  failed: boolean;
  errorMessage?: string;
}

export interface CliEventEmitter {
  emit(
    kind: TraceEventKind,
    summary: string,
    extra?: {
      readonly detail?: string;
      readonly toolName?: string;
      readonly isError?: boolean;
    },
  ): void;
  setNativeSessionId(nativeSessionId: string): void;
}

export function inferCliCostTier(
  providerId: string,
  modelId: string,
): CostTier {
  const lower = `${providerId}/${modelId}`.toLowerCase();
  if (lower.includes('free')) return 'free';
  if (
    lower.includes('mini') ||
    lower.includes('flash') ||
    lower.includes('haiku') ||
    lower.includes('lite') ||
    lower.includes('nano') ||
    lower.includes('deepseek-chat')
  ) {
    return 'low';
  }
  if (
    lower.includes('opus') ||
    lower.includes('o1') ||
    lower.includes('o3') ||
    lower.includes('pro') ||
    lower.includes('max') ||
    lower.includes('5.3')
  ) {
    return 'high';
  }
  return 'medium';
}

export function inferCliQualityTier(
  modelId: string,
  costTier: CostTier,
): QualityTier {
  const lower = modelId.toLowerCase();
  if (
    lower.includes('opus') ||
    lower.includes('sonnet') ||
    lower.includes('codex') ||
    lower.includes('o3') ||
    lower.includes('gpt-5') ||
    lower.includes('reasoner') ||
    lower.includes('pro')
  ) {
    return 5;
  }
  if (costTier === 'high') return 5;
  if (costTier === 'medium') return 4;
  if (costTier === 'low') return 3;
  return 2;
}

export function inferCliCapabilityTags(modelId: string): CapabilityTag[] {
  const lower = modelId.toLowerCase();
  const tags = new Set<CapabilityTag>(['coding', 'refactor', 'test', 'docs']);
  if (
    lower.includes('opus') ||
    lower.includes('sonnet') ||
    lower.includes('codex') ||
    lower.includes('o1') ||
    lower.includes('o3') ||
    lower.includes('reasoner')
  ) {
    tags.add('reasoning');
    tags.add('architecture');
    tags.add('review');
  }
  if (
    lower.includes('mini') ||
    lower.includes('haiku') ||
    lower.includes('flash') ||
    lower.includes('fast') ||
    lower.includes('lite')
  ) {
    tags.add('fast');
    tags.add('lint');
  }
  if (
    lower.includes('claude') ||
    lower.includes('gpt-5') ||
    lower.includes('vision') ||
    lower.includes('vl')
  ) {
    tags.add('vision');
  }
  return [...tags];
}

export function buildCliPromptText(
  goalOrFeedback: string,
  constraints?: readonly string[],
  verifyCommands?: readonly string[],
): string {
  const parts: string[] = [goalOrFeedback.trim()];
  if (constraints && constraints.length > 0) {
    parts.push(`Constraints:\n${constraints.map((c) => `- ${c}`).join('\n')}`);
  }
  if (verifyCommands && verifyCommands.length > 0) {
    parts.push(
      `Verification commands:\n${verifyCommands.map((c) => `- ${c}`).join('\n')}`,
    );
  }
  return parts.join('\n\n');
}

export function estimateCostFromPricing(
  pricing: CliModelPricing | undefined,
  usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
  },
): number | undefined {
  if (!pricing) return undefined;
  const uncachedInput = Math.max(0, usage.inputTokens - usage.cacheReadTokens);
  const inputCost = (uncachedInput / 1_000_000) * pricing.inputPerMillion;
  const outputCost = (usage.outputTokens / 1_000_000) * pricing.outputPerMillion;
  const cacheReadRate = pricing.cacheReadPerMillion ?? pricing.inputPerMillion * 0.1;
  const cacheReadCost = (usage.cacheReadTokens / 1_000_000) * cacheReadRate;
  const cacheWriteRate =
    pricing.cacheWritePerMillion ?? pricing.inputPerMillion * 1.25;
  const cacheWriteCost = (usage.cacheWriteTokens / 1_000_000) * cacheWriteRate;
  const total = inputCost + outputCost + cacheReadCost + cacheWriteCost;
  if (total <= 0) return undefined;
  return Number(total.toFixed(6));
}

export function paginateTraceEvents(
  sessionId: string,
  events: readonly TraceEvent[],
  filter: Partial<TraceFilter> = {},
): TracePage {
  const cursor = filter.cursor ?? 0;
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const onlyErrors = filter.onlyErrors ?? false;
  const includeToolCalls = filter.includeToolCalls ?? true;

  const filtered = events.filter((ev) => {
    if (onlyErrors && ev.kind !== 'error' && ev.isError !== true) return false;
    if (
      !includeToolCalls &&
      (ev.kind === 'tool_call' || ev.kind === 'tool_result')
    ) {
      return false;
    }
    return true;
  });

  const afterCursor = filtered.filter((ev) => ev.seq >= cursor);
  const page = afterCursor.slice(0, limit);
  const hasMore = afterCursor.length > limit;
  const last = page[page.length - 1];

  return {
    sessionId,
    events: page,
    ...(hasMore && last !== undefined ? { nextCursor: last.seq + 1 } : {}),
    totalCount: filtered.length,
    hasMore,
  };
}

/**
 * Shared base class for subprocess-based coding CLI WorkerAdapters
 * (`ClaudeCodeWorkerAdapter`, `CodexWorkerAdapter`, `OpenCodeWorkerAdapter` in CLI mode).
 */
export abstract class BaseCliWorkerAdapter implements DisposableWorkerAdapter {
  readonly workerId: string;
  abstract readonly kind: WorkerKind;

  protected readonly command: string;
  protected readonly baseArgs: readonly string[];
  protected readonly extraArgs: readonly string[];
  protected readonly versionArgs: readonly string[];
  protected readonly env?: Readonly<Record<string, string | undefined>>;
  protected readonly shell?: boolean;
  protected readonly defaultProviderId: string;
  protected readonly catalog: readonly CliModelCatalogEntry[];
  protected readonly probeTimeoutMs: number;
  protected readonly defaultTurnTimeoutSeconds: number;
  protected readonly currency: 'CNY' | 'USD';
  protected readonly dailyLimitCost?: number;
  protected readonly monthlyLimitCost?: number;
  protected readonly localBudgetProvider?: CliLocalBudgetProvider;
  protected readonly capabilitiesOverride: Readonly<
    Record<string, ModelCapabilities>
  >;

  private readonly sessionMeta = new Map<string, CliSessionMeta>();
  private readonly traces = new Map<string, TraceEvent[]>();
  private readonly listeners = new Map<string, Set<(ev: TraceEvent) => void>>();
  private readonly activeProcesses = new Map<string, JsonlProcessHandle>();

  constructor(
    options: BaseCliWorkerAdapterOptions,
    defaults: {
      readonly command: string;
      readonly defaultProviderId: string;
      readonly defaultModels: readonly CliModelCatalogEntry[];
      readonly versionArgs?: readonly string[];
    },
  ) {
    this.workerId = options.workerId;
    this.command = options.command ?? defaults.command;
    this.baseArgs = options.baseArgs ?? [];
    this.extraArgs = options.extraArgs ?? [];
    this.versionArgs = options.versionArgs ?? defaults.versionArgs ?? ['--version'];
    this.env = options.env;
    this.shell = options.shell;
    this.defaultProviderId =
      options.defaultProviderId ?? defaults.defaultProviderId;
    this.catalog =
      options.models && options.models.length > 0
        ? options.models
        : defaults.defaultModels;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 10_000;
    this.defaultTurnTimeoutSeconds = options.defaultTurnTimeoutSeconds ?? 300;
    this.currency = options.currency ?? 'USD';
    this.dailyLimitCost = options.dailyLimitCost;
    this.monthlyLimitCost = options.monthlyLimitCost;
    this.localBudgetProvider = options.localBudgetProvider;
    this.capabilitiesOverride = options.capabilitiesOverride ?? {};
  }

  protected abstract getSessionPrefix(): string;

  protected abstract buildTurnInvocation(
    ctx: CliTurnContext,
  ): CliTurnInvocation;

  protected abstract handleJsonEvent(
    event: Record<string, unknown>,
    state: CliTurnState,
    emitter: CliEventEmitter,
  ): void;

  protected handleNonJsonOutput(
    line: string,
    state: CliTurnState,
    emitter: CliEventEmitter,
  ): void {
    state.textChunks.push(line);
    emitter.emit('system', line.slice(0, 300));
  }

  protected resolveCatalogEntry(
    providerId: string | undefined,
    modelId: string,
  ): CliModelCatalogEntry | undefined {
    return (
      this.catalog.find(
        (m) =>
          m.modelId === modelId &&
          (!providerId ||
            (m.providerId ?? this.defaultProviderId) === providerId),
      ) ?? this.catalog.find((m) => m.modelId === modelId)
    );
  }

  protected resolveCliModelArg(
    providerId: string | undefined,
    modelId: string,
  ): string | undefined {
    if (!modelId || modelId === 'default') return undefined;
    const entry = this.resolveCatalogEntry(providerId, modelId);
    return entry?.cliModelArg ?? modelId;
  }

  protected assertSafeWorkspace(workspacePath: string): void {
    const check = checkPathSafety(workspacePath);
    if (!check.safe) {
      throw new Error(
        `Blocked unsafe workspace path "${workspacePath}": ${check.reason ?? 'sensitive path'}`,
      );
    }
  }

  async healthCheck(): Promise<WorkerHealth> {
    const probe = await probeCliVersion(
      this.command,
      [...this.baseArgs, ...this.versionArgs],
      {
        ...(this.env ? { env: this.env } : {}),
        ...(this.shell !== undefined ? { shell: this.shell } : {}),
        timeoutMs: this.probeTimeoutMs,
      },
    );

    if (probe.available) {
      return {
        workerId: this.workerId,
        kind: this.kind,
        status: 'online',
        transport: 'cli',
        ...(probe.version ? { version: probe.version } : {}),
        latencyMs: probe.latencyMs,
        message: `${this.kind} CLI online${probe.version ? ` (${probe.version})` : ''}`,
        checkedAt: new Date().toISOString(),
      };
    }

    return {
      workerId: this.workerId,
      kind: this.kind,
      status: 'offline',
      transport: 'cli',
      latencyMs: probe.latencyMs,
      message: probe.error ?? `${this.kind} CLI unavailable`,
      checkedAt: new Date().toISOString(),
    };
  }

  async listModelsAndQuotas(): Promise<ModelQuotaSnapshot[]> {
    const now = new Date().toISOString();
    const probe = await probeCliVersion(
      this.command,
      [...this.baseArgs, ...this.versionArgs],
      {
        ...(this.env ? { env: this.env } : {}),
        ...(this.shell !== undefined ? { shell: this.shell } : {}),
        timeoutMs: this.probeTimeoutMs,
      },
    );

    const snapshots: ModelQuotaSnapshot[] = [];

    for (const entry of this.catalog) {
      const providerId = entry.providerId ?? this.defaultProviderId;
      const localBudget = await this.resolveLocalBudget(
        providerId,
        entry.modelId,
      );
      const capabilities = this.resolveCapabilities(
        providerId,
        entry.modelId,
        entry,
      );

      const budgetExhausted =
        (localBudget.dailyLimitCost !== undefined &&
          localBudget.dailyUsedCost >= localBudget.dailyLimitCost) ||
        (localBudget.monthlyLimitCost !== undefined &&
          localBudget.monthlyUsedCost >= localBudget.monthlyLimitCost);

      const availability: ModelQuotaSnapshot['availability'] = !probe.available
        ? 'offline'
        : budgetExhausted
          ? 'exhausted'
          : 'ok';

      let remainingAmount: number | undefined;
      let unit: ModelQuotaSnapshot['quota']['unit'] = 'requests';
      let resetWindow: string | undefined;

      if (localBudget.dailyLimitCost !== undefined) {
        remainingAmount = Math.max(
          0,
          Number(
            (localBudget.dailyLimitCost - localBudget.dailyUsedCost).toFixed(6),
          ),
        );
        unit = localBudget.currency;
        resetWindow = 'daily';
      } else if (localBudget.monthlyLimitCost !== undefined) {
        remainingAmount = Math.max(
          0,
          Number(
            (
              localBudget.monthlyLimitCost - localBudget.monthlyUsedCost
            ).toFixed(6),
          ),
        );
        unit = localBudget.currency;
        resetWindow = 'monthly';
      }

      const noteParts: string[] = [
        `${this.kind} CLI${probe.version ? ` ${probe.version}` : ''}`,
      ];
      if (!probe.available && probe.error) {
        noteParts.push(`offline: ${probe.error}`);
      } else if (budgetExhausted) {
        noteParts.push('local budget limit reached');
      }

      snapshots.push(
        ModelQuotaSnapshotSchema.parse({
          workerId: this.workerId,
          providerId,
          modelId: entry.modelId,
          displayName: entry.displayName ?? entry.modelId,
          availability,
          quota: {
            source: 'local_budget',
            ...(remainingAmount !== undefined ? { remainingAmount } : {}),
            unit,
            ...(resetWindow ? { resetWindow } : {}),
            note: noteParts.join(' · '),
            refreshedAt: now,
          },
          localBudget,
          capabilities,
        }),
      );
    }

    return snapshots;
  }

  async startTask(input: StartTaskInput): Promise<TaskRunHandle> {
    this.assertSafeWorkspace(input.workspacePath);
    const startedAt = new Date().toISOString();
    const sessionId = `${this.getSessionPrefix()}-${randomUUID()}`;

    const meta: CliSessionMeta = {
      planId: input.planId,
      nodeId: input.nodeId,
      workspacePath: input.workspacePath,
      modelId: input.modelId,
      ...(input.providerId ? { providerId: input.providerId } : {}),
    };
    this.sessionMeta.set(sessionId, meta);

    const promptText = buildCliPromptText(
      input.goal,
      input.constraints,
      input.verifyCommands,
    );

    return this.executeTurn({
      sessionId,
      taskId: input.taskId,
      planId: input.planId,
      nodeId: input.nodeId,
      workspacePath: input.workspacePath,
      modelId: input.modelId,
      ...(input.providerId ? { providerId: input.providerId } : {}),
      promptText,
      isResume: false,
      ...(input.budgetCap?.maxTurns !== undefined
        ? { maxTurns: input.budgetCap.maxTurns }
        : {}),
      ...(input.budgetCap?.maxCost !== undefined
        ? {
            maxCost: input.budgetCap.maxCost,
            maxCostCurrency: input.budgetCap.currency,
          }
        : {}),
      ...(input.budgetCap?.timeoutSeconds !== undefined
        ? { timeoutSeconds: input.budgetCap.timeoutSeconds }
        : {}),
    }, startedAt);
  }

  async continueSession(input: ContinueSessionInput): Promise<TaskRunHandle> {
    this.assertSafeWorkspace(input.workspacePath);
    const startedAt = new Date().toISOString();

    const prevMeta = this.sessionMeta.get(input.sessionId);
    const modelId = input.modelId ?? prevMeta?.modelId ?? 'default';
    const providerId = input.providerId ?? prevMeta?.providerId;
    const planId = prevMeta?.planId ?? 'unknown-plan';
    const nodeId = prevMeta?.nodeId ?? 'unknown-node';
    const nativeSessionId = prevMeta?.nativeSessionId ?? input.sessionId;

    this.sessionMeta.set(input.sessionId, {
      planId,
      nodeId,
      workspacePath: input.workspacePath,
      modelId,
      ...(providerId ? { providerId } : {}),
      nativeSessionId,
    });

    const promptText = buildCliPromptText(
      input.feedback,
      undefined,
      input.verifyCommands,
    );

    return this.executeTurn({
      sessionId: input.sessionId,
      nativeSessionId,
      taskId: input.taskId,
      planId,
      nodeId,
      workspacePath: input.workspacePath,
      modelId,
      ...(providerId ? { providerId } : {}),
      promptText,
      isResume: true,
      ...(input.budgetCap?.maxTurns !== undefined
        ? { maxTurns: input.budgetCap.maxTurns }
        : {}),
      ...(input.budgetCap?.maxCost !== undefined
        ? {
            maxCost: input.budgetCap.maxCost,
            maxCostCurrency: input.budgetCap.currency,
          }
        : {}),
      ...(input.budgetCap?.timeoutSeconds !== undefined
        ? { timeoutSeconds: input.budgetCap.timeoutSeconds }
        : {}),
    }, startedAt);
  }

  async getTrace(
    sessionId: string,
    filter: Partial<TraceFilter> = {},
  ): Promise<TracePage> {
    const events = this.traces.get(sessionId) ?? [];
    return paginateTraceEvents(sessionId, events, filter);
  }

  async cancel(sessionId: string): Promise<void> {
    const active = this.activeProcesses.get(sessionId);
    if (active) {
      active.cancel();
    }
  }

  async dispose(): Promise<void> {
    for (const active of this.activeProcesses.values()) {
      active.cancel();
    }
    this.activeProcesses.clear();
  }

  /**
   * Returns the underlying CLI native session/thread ID captured for an AgentMesh session, if any.
   */
  getNativeSessionId(sessionId: string): string | undefined {
    return this.sessionMeta.get(sessionId)?.nativeSessionId;
  }

  private emitTrace(
    sessionId: string,
    kind: TraceEventKind,
    summary: string,
    extra?: {
      readonly detail?: string;
      readonly toolName?: string;
      readonly isError?: boolean;
    },
  ): void {
    let list = this.traces.get(sessionId);
    if (!list) {
      list = [];
      this.traces.set(sessionId, list);
    }

    const event = TraceEventSchema.parse({
      seq: list.length,
      timestamp: new Date().toISOString(),
      kind,
      summary: summary.length > 500 ? `${summary.slice(0, 497)}...` : summary,
      ...(extra?.detail !== undefined ? { detail: extra.detail } : {}),
      ...(extra?.toolName ? { toolName: extra.toolName } : {}),
      ...(extra?.isError !== undefined ? { isError: extra.isError } : {}),
    });
    list.push(event);

    const subs = this.listeners.get(sessionId);
    if (subs) {
      for (const listener of subs) {
        try {
          listener(event);
        } catch {
          // Ignore listener failure
        }
      }
    }
  }

  private onSessionEvent(
    sessionId: string,
    listener: (event: TraceEvent) => void,
  ): () => void {
    let subs = this.listeners.get(sessionId);
    if (!subs) {
      subs = new Set();
      this.listeners.set(sessionId, subs);
    }
    subs.add(listener);
    return () => {
      subs?.delete(listener);
      if (subs && subs.size === 0) {
        this.listeners.delete(sessionId);
      }
    };
  }

  private executeTurn(
    ctx: CliTurnContext,
    startedAt: string,
  ): TaskRunHandle {
    const invocation = this.buildTurnInvocation(ctx);
    const fullArgs = [...this.baseArgs, ...invocation.args, ...this.extraArgs];
    const timeoutMs =
      (ctx.timeoutSeconds ?? this.defaultTurnTimeoutSeconds) * 1000;

    const state: CliTurnState = {
      ...(ctx.nativeSessionId ? { nativeSessionId: ctx.nativeSessionId } : {}),
      summary: '',
      textChunks: [],
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      turns: 0,
      failed: false,
    };

    const emitter: CliEventEmitter = {
      emit: (kind, summary, extra) => {
        this.emitTrace(ctx.sessionId, kind, summary, extra);
      },
      setNativeSessionId: (nativeId) => {
        const trimmed = nativeId.trim();
        if (!trimmed) return;
        state.nativeSessionId = trimmed;
        const meta = this.sessionMeta.get(ctx.sessionId);
        if (meta) {
          meta.nativeSessionId = trimmed;
        }
      },
    };

    const proc = startJsonlProcess({
      command: this.command,
      args: fullArgs,
      cwd: ctx.workspacePath,
      env: {
        ...this.env,
        ...invocation.env,
      },
      ...(this.shell !== undefined ? { shell: this.shell } : {}),
      ...(invocation.stdinText !== undefined
        ? { stdinText: invocation.stdinText }
        : {}),
      timeoutMs,
      onJsonLine: (obj) => {
        this.handleJsonEvent(obj, state, emitter);
      },
      onNonJsonLine: (line) => {
        this.handleNonJsonOutput(line, state, emitter);
      },
      onStderrLine: (line) => {
        this.emitTrace(ctx.sessionId, 'system', `[stderr] ${line}`);
      },
    });

    this.activeProcesses.set(ctx.sessionId, proc);

    const handle: TaskRunHandle = {
      sessionId: ctx.sessionId,
      taskId: ctx.taskId,
      workerId: this.workerId,
      transport: 'cli',
      status: 'running',
      startedAt,
      onEvent: (listener) => this.onSessionEvent(ctx.sessionId, listener),
      waitForCompletion: async (): Promise<TaskResultPacket> => {
        let runResult: JsonlProcessRunResult;
        try {
          runResult = await proc.promise;
        } finally {
          if (this.activeProcesses.get(ctx.sessionId) === proc) {
            this.activeProcesses.delete(ctx.sessionId);
          }
        }

        const isCancelled = runResult.cancelled;
        const isTimeout = runResult.timedOut;
        const nonZeroExit =
          runResult.spawnError !== undefined ||
          (runResult.exitCode !== null && runResult.exitCode !== 0);
        const isFailed = !isCancelled && (isTimeout || state.failed || nonZeroExit);

        const catalogEntry = this.resolveCatalogEntry(
          ctx.providerId,
          ctx.modelId,
        );
        const estimatedCost =
          state.reportedCost ??
          estimateCostFromPricing(catalogEntry?.pricing, {
            inputTokens: state.inputTokens,
            outputTokens: state.outputTokens,
            cacheReadTokens: state.cacheReadTokens,
            cacheWriteTokens: state.cacheWriteTokens,
          });
        const costUnit =
          state.costUnit ??
          (estimatedCost !== undefined ? this.currency : undefined);

        const usage: TaskUsage = {
          inputTokens: Math.max(0, Math.round(state.inputTokens)),
          outputTokens: Math.max(0, Math.round(state.outputTokens)),
          ...(state.cacheReadTokens > 0
            ? { cacheReadTokens: Math.round(state.cacheReadTokens) }
            : {}),
          ...(state.cacheWriteTokens > 0
            ? { cacheWriteTokens: Math.round(state.cacheWriteTokens) }
            : {}),
          ...(estimatedCost !== undefined ? { estimatedCost } : {}),
          ...(costUnit ? { costUnit } : {}),
          turns: Math.max(state.turns, isCancelled ? 0 : 1),
          durationMs: state.durationMs ?? runResult.durationMs,
        };

        const summary = (
          state.summary.trim() || state.textChunks.join('\n').trim()
        ).slice(0, 8000);

        let errorText: string | undefined;
        if (isCancelled) {
          errorText = `${this.kind} CLI task cancelled`;
        } else if (isTimeout) {
          errorText = `${this.kind} CLI task timed out after ${String(ctx.timeoutSeconds ?? this.defaultTurnTimeoutSeconds)}s`;
        } else if (runResult.spawnError) {
          errorText = runResult.spawnError;
        } else if (state.errorMessage) {
          errorText = state.errorMessage;
        } else if (nonZeroExit) {
          errorText = runResult.stderr
            ? `${this.kind} CLI exited with code ${String(runResult.exitCode)}: ${runResult.stderr.slice(0, 600)}`
            : `${this.kind} CLI exited with code ${String(runResult.exitCode)}`;
        }

        if (isFailed && errorText) {
          this.emitTrace(ctx.sessionId, 'error', errorText, { isError: true });
        }

        handle.status = isCancelled
          ? 'cancelled'
          : isFailed
            ? 'failed'
            : 'completed';

        const packet = TaskResultPacketSchema.parse({
          taskId: ctx.taskId,
          planId: ctx.planId,
          nodeId: ctx.nodeId,
          sessionId: ctx.sessionId,
          status: isCancelled
            ? 'cancelled'
            : isFailed
              ? 'failed'
              : 'needs_review',
          summary,
          changedFiles: [],
          diffStat: '',
          diffPreview: '',
          verifyResults: [],
          usage,
          ...(errorText ? { error: errorText } : {}),
          completedAt: new Date().toISOString(),
        });
        handle.result = packet;
        return packet;
      },
    };

    return handle;
  }

  private async resolveLocalBudget(
    providerId: string,
    modelId: string,
  ): Promise<LocalBudget> {
    if (this.localBudgetProvider) {
      try {
        const provided = await Promise.resolve(
          this.localBudgetProvider({
            workerId: this.workerId,
            providerId,
            modelId,
          }),
        );
        if (provided) {
          const hasExplicitPolicyLimits =
            provided.dailyLimitCost !== undefined ||
            provided.monthlyLimitCost !== undefined;
          return {
            dailyUsedCost: Math.max(0, provided.dailyUsedCost),
            ...(provided.dailyLimitCost !== undefined
              ? { dailyLimitCost: Math.max(0, provided.dailyLimitCost) }
              : this.dailyLimitCost !== undefined
                ? { dailyLimitCost: this.dailyLimitCost }
                : {}),
            monthlyUsedCost: Math.max(0, provided.monthlyUsedCost),
            ...(provided.monthlyLimitCost !== undefined
              ? { monthlyLimitCost: Math.max(0, provided.monthlyLimitCost) }
              : this.monthlyLimitCost !== undefined
                ? { monthlyLimitCost: this.monthlyLimitCost }
                : {}),
            currency: hasExplicitPolicyLimits
              ? (provided.currency ?? this.currency)
              : this.currency,
          };
        }
      } catch {
        // Degrade safely if external budget store fails
      }
    }

    return {
      dailyUsedCost: 0,
      ...(this.dailyLimitCost !== undefined
        ? { dailyLimitCost: this.dailyLimitCost }
        : {}),
      monthlyUsedCost: 0,
      ...(this.monthlyLimitCost !== undefined
        ? { monthlyLimitCost: this.monthlyLimitCost }
        : {}),
      currency: this.currency,
    };
  }

  private resolveCapabilities(
    providerId: string,
    modelId: string,
    catalogEntry?: CliModelCatalogEntry,
  ): ModelCapabilities {
    const override =
      this.capabilitiesOverride[`${providerId}/${modelId}`] ??
      this.capabilitiesOverride[modelId];
    if (override) return override;
    if (catalogEntry?.capabilities) return catalogEntry.capabilities;

    const costTier =
      catalogEntry?.costTier ?? inferCliCostTier(providerId, modelId);
    const qualityTier =
      catalogEntry?.qualityTier ?? inferCliQualityTier(modelId, costTier);
    const tags = catalogEntry?.tags ?? inferCliCapabilityTags(modelId);
    return {
      tags,
      costTier,
      qualityTier,
      supportsTools: true,
    };
  }
}
