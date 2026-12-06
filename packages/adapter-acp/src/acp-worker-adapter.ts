import {
  checkPathSafety,
  ModelQuotaSnapshotSchema,
  TaskResultPacketSchema,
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
  type TraceEvent,
  type TraceFilter,
  type TracePage,
  type WorkerAdapter,
  type WorkerHealth,
  type WorkerKind,
} from '@agentmesh/shared';
import {
  AcpClient,
  AcpRpcError,
  extractAcpModelChoices,
  matchAcpModelChoice,
} from './acp-client.js';
import type {
  AcpConfigOption,
  AcpDiscoveredModelChoice,
  AcpModelCatalogEntry,
  AcpSessionModelsState,
  AcpWorkerAdapterOptions,
  AcpWorkerConfig,
} from './types.js';

interface SessionMeta {
  readonly planId: string;
  readonly nodeId: string;
  configOptions: readonly AcpConfigOption[];
  models?: AcpSessionModelsState;
}

export function inferAcpCostTier(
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
    lower.includes('gpt-5') ||
    lower.includes('pro') ||
    lower.includes('max')
  ) {
    return 'high';
  }
  return 'medium';
}

export function inferAcpQualityTier(
  modelId: string,
  costTier: CostTier,
): QualityTier {
  const lower = modelId.toLowerCase();
  if (
    lower.includes('opus') ||
    lower.includes('sonnet') ||
    lower.includes('reasoner') ||
    lower.includes('r1') ||
    lower.includes('o3') ||
    lower.includes('gpt-5') ||
    lower.includes('pro') ||
    lower.includes('codex')
  ) {
    return 5;
  }
  if (costTier === 'high') return 5;
  if (costTier === 'medium') return 4;
  if (costTier === 'low') return 3;
  return 2;
}

export function inferAcpCapabilityTags(modelId: string): CapabilityTag[] {
  const lower = modelId.toLowerCase();
  const tags = new Set<CapabilityTag>(['coding', 'refactor', 'test', 'docs']);
  if (
    lower.includes('reasoner') ||
    lower.includes('r1') ||
    lower.includes('thinking') ||
    lower.includes('o1') ||
    lower.includes('o3') ||
    lower.includes('opus') ||
    lower.includes('sonnet')
  ) {
    tags.add('reasoning');
    tags.add('architecture');
    tags.add('review');
  }
  if (
    lower.includes('mini') ||
    lower.includes('flash') ||
    lower.includes('haiku') ||
    lower.includes('fast') ||
    lower.includes('lite')
  ) {
    tags.add('fast');
    tags.add('lint');
  }
  if (lower.includes('vision') || lower.includes('vl')) {
    tags.add('vision');
  }
  return [...tags];
}

function buildPromptText(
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

function paginateTrace(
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
 * Generic `WorkerAdapter` speaking the standard Agent Client Protocol (ACP)
 * over stdio JSON-RPC 2.0. Supports dynamic model discovery, dual model selection
 * (`session/set_config_option` & `session/set_model`), same-session rework
 * (`session/resume` / `session/load`), streaming traces, permission policies,
 * and local SQLite budget integration.
 */
export class AcpWorkerAdapter implements WorkerAdapter {
  readonly workerId: string;
  readonly kind: WorkerKind;

  private readonly defaultProviderId: string;
  private readonly discoverModelsViaProbe: boolean;
  private readonly probeCwd: string;
  private readonly staticModels: readonly AcpModelCatalogEntry[];
  private readonly currency: 'CNY' | 'USD';
  private readonly dailyLimitCost?: number;
  private readonly monthlyLimitCost?: number;
  private readonly localBudgetProvider?: AcpWorkerAdapterOptions['localBudgetProvider'];
  private readonly capabilitiesOverride: Readonly<Record<string, ModelCapabilities>>;

  private readonly client: AcpClient;
  private readonly sessionMeta = new Map<string, SessionMeta>();

  constructor(options: AcpWorkerAdapterOptions) {
    this.workerId = options.workerId;
    this.kind = options.kind ?? 'acp';
    this.defaultProviderId = options.defaultProviderId ?? options.workerId;
    this.discoverModelsViaProbe = options.discoverModelsViaProbe ?? true;
    this.probeCwd = options.probeCwd ?? options.spawn.cwd ?? process.cwd();
    this.staticModels = options.models ?? [];
    this.currency = options.currency ?? 'USD';
    this.dailyLimitCost = options.dailyLimitCost;
    this.monthlyLimitCost = options.monthlyLimitCost;
    this.localBudgetProvider = options.localBudgetProvider;
    this.capabilitiesOverride = options.capabilitiesOverride ?? {};

    this.client = new AcpClient({
      spawn: options.spawn,
      ...(options.clientInfo ? { clientInfo: options.clientInfo } : {}),
      ...(options.clientCapabilities
        ? { clientCapabilities: options.clientCapabilities }
        : {}),
      ...(options.permissionPolicy
        ? { permissionPolicy: options.permissionPolicy }
        : {}),
      ...(options.onPermissionRequest
        ? { onPermissionRequest: options.onPermissionRequest }
        : {}),
      ...(options.requestTimeoutMs
        ? { requestTimeoutMs: options.requestTimeoutMs }
        : {}),
      ...(options.defaultTurnTimeoutSeconds
        ? { defaultTurnTimeoutSeconds: options.defaultTurnTimeoutSeconds }
        : {}),
    });
  }

  getAcpClient(): AcpClient {
    return this.client;
  }

  private assertSafeWorkspace(workspacePath: string): void {
    const check = checkPathSafety(workspacePath);
    if (!check.safe) {
      throw new Error(
        `Blocked unsafe workspace path "${workspacePath}": ${check.reason ?? 'sensitive path'}`,
      );
    }
  }

  async healthCheck(): Promise<WorkerHealth> {
    const startedAt = Date.now();
    try {
      await this.client.ensureConnected();
      const info = this.client.getAgentInfo();
      const nameLabel = info.title ?? info.name ?? this.workerId;
      return {
        workerId: this.workerId,
        kind: this.kind,
        status: 'online',
        transport: 'acp',
        ...(info.version ? { version: info.version } : {}),
        latencyMs: Math.max(0, Date.now() - startedAt),
        message: `ACP worker online (${nameLabel})`,
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      return {
        workerId: this.workerId,
        kind: this.kind,
        status: 'offline',
        transport: 'acp',
        latencyMs: Math.max(0, Date.now() - startedAt),
        message: error instanceof Error ? error.message : String(error),
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async listModelsAndQuotas(): Promise<ModelQuotaSnapshot[]> {
    const now = new Date().toISOString();
    let discovered: AcpDiscoveredModelChoice[] = [];
    let probeSucceeded = false;
    let probeErrorMsg: string | undefined;

    if (this.discoverModelsViaProbe) {
      try {
        await this.client.ensureConnected();
        const probe = await this.client.newSession(this.probeCwd);
        try {
          discovered = extractAcpModelChoices({
            configOptions: probe.configOptions,
            ...(probe.models ? { models: probe.models } : {}),
          });
          probeSucceeded = true;
        } finally {
          await this.client.closeSession(probe.sessionId);
        }
      } catch (error) {
        probeErrorMsg = error instanceof Error ? error.message : String(error);
      }
    } else {
      try {
        await this.client.ensureConnected();
        probeSucceeded = true;
      } catch (error) {
        probeErrorMsg = error instanceof Error ? error.message : String(error);
      }
    }

    // Merge discovered ACP models with any statically configured catalog entries
    interface MergedModelCandidate {
      readonly providerId: string;
      readonly modelId: string;
      readonly displayName: string;
      readonly catalogEntry?: AcpModelCatalogEntry;
      readonly description?: string;
      readonly discovered: boolean;
    }

    const merged = new Map<string, MergedModelCandidate>();

    const findCatalogMatch = (
      providerId: string | undefined,
      modelId: string,
    ): AcpModelCatalogEntry | undefined =>
      this.staticModels.find(
        (m) =>
          (m.providerId ?? this.defaultProviderId) ===
            (providerId ?? this.defaultProviderId) && m.modelId === modelId,
      ) ?? this.staticModels.find((m) => m.modelId === modelId);

    for (const choice of discovered) {
      const providerId = choice.providerId ?? this.defaultProviderId;
      const key = `${providerId}::${choice.modelId}`;
      const catalogEntry = findCatalogMatch(choice.providerId, choice.modelId);
      merged.set(key, {
        providerId,
        modelId: choice.modelId,
        displayName: catalogEntry?.displayName ?? choice.name ?? choice.modelId,
        ...(catalogEntry ? { catalogEntry } : {}),
        ...(choice.description ? { description: choice.description } : {}),
        discovered: true,
      });
    }

    for (const entry of this.staticModels) {
      const providerId = entry.providerId ?? this.defaultProviderId;
      const key = `${providerId}::${entry.modelId}`;
      if (!merged.has(key)) {
        merged.set(key, {
          providerId,
          modelId: entry.modelId,
          displayName: entry.displayName ?? entry.modelId,
          catalogEntry: entry,
          discovered: false,
        });
      }
    }

    // If ACP server connected cleanly without advertising any models or static catalog,
    // expose a single `default` model slot so routers & users can still dispatch tasks to it.
    if (merged.size === 0 && probeSucceeded) {
      const info = this.client.getAgentInfo();
      merged.set(`${this.defaultProviderId}::default`, {
        providerId: this.defaultProviderId,
        modelId: 'default',
        displayName: info.title ?? info.name ?? `${this.workerId} (default)`,
        discovered: true,
      });
    }

    const snapshots: ModelQuotaSnapshot[] = [];
    for (const item of merged.values()) {
      const localBudget = await this.resolveLocalBudget(
        item.providerId,
        item.modelId,
      );
      const capabilities = this.resolveCapabilities(item.providerId, item.modelId, item.catalogEntry);

      const budgetExhausted =
        (localBudget.dailyLimitCost !== undefined &&
          localBudget.dailyUsedCost >= localBudget.dailyLimitCost) ||
        (localBudget.monthlyLimitCost !== undefined &&
          localBudget.monthlyUsedCost >= localBudget.monthlyLimitCost);

      const availability: ModelQuotaSnapshot['availability'] = !probeSucceeded
        ? 'offline'
        : budgetExhausted
          ? 'exhausted'
          : 'ok';

      const noteParts: string[] = [];
      if (item.discovered) {
        noteParts.push('ACP discovered model');
      } else {
        noteParts.push('ACP static catalog model');
      }
      if (item.description) {
        noteParts.push(item.description);
      }
      if (!probeSucceeded && probeErrorMsg) {
        noteParts.push(`offline: ${probeErrorMsg}`);
      } else if (budgetExhausted) {
        noteParts.push('local budget limit reached');
      }

      snapshots.push(
        ModelQuotaSnapshotSchema.parse({
          workerId: this.workerId,
          providerId: item.providerId,
          modelId: item.modelId,
          displayName: item.displayName,
          availability,
          quota: {
            source: 'local_budget',
            unit: 'requests',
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

    const created = await this.client.newSession(input.workspacePath);
    let configOptions = created.configOptions;
    let modelsState = created.models;

    const selected = await this.applyModelSelection(
      created.sessionId,
      input.providerId,
      input.modelId,
      configOptions,
      modelsState,
    );
    configOptions = selected.configOptions;
    modelsState = selected.models;

    this.sessionMeta.set(created.sessionId, {
      planId: input.planId,
      nodeId: input.nodeId,
      configOptions,
      ...(modelsState ? { models: modelsState } : {}),
    });

    const promptText = buildPromptText(
      input.goal,
      input.constraints,
      input.verifyCommands,
    );

    return this.runTurn(
      created.sessionId,
      input.taskId,
      input.planId,
      input.nodeId,
      promptText,
      startedAt,
      input.budgetCap?.timeoutSeconds,
    );
  }

  async continueSession(input: ContinueSessionInput): Promise<TaskRunHandle> {
    this.assertSafeWorkspace(input.workspacePath);
    const startedAt = new Date().toISOString();

    const resumed = await this.client.resumeSession(
      input.sessionId,
      input.workspacePath,
    );
    const prevMeta = this.sessionMeta.get(input.sessionId);

    let configOptions =
      resumed.configOptions.length > 0
        ? resumed.configOptions
        : prevMeta?.configOptions ?? [];
    let modelsState = resumed.models ?? prevMeta?.models;

    if (input.modelId) {
      const selected = await this.applyModelSelection(
        input.sessionId,
        input.providerId,
        input.modelId,
        configOptions,
        modelsState,
      );
      configOptions = selected.configOptions;
      modelsState = selected.models;
    }

    const planId = prevMeta?.planId ?? 'unknown-plan';
    const nodeId = prevMeta?.nodeId ?? 'unknown-node';
    this.sessionMeta.set(input.sessionId, {
      planId,
      nodeId,
      configOptions,
      ...(modelsState ? { models: modelsState } : {}),
    });

    const promptText = buildPromptText(
      input.feedback,
      undefined,
      input.verifyCommands,
    );

    return this.runTurn(
      input.sessionId,
      input.taskId,
      planId,
      nodeId,
      promptText,
      startedAt,
      input.budgetCap?.timeoutSeconds,
    );
  }

  async getTrace(
    sessionId: string,
    filter: Partial<TraceFilter> = {},
  ): Promise<TracePage> {
    return paginateTrace(
      sessionId,
      this.client.getTraceEvents(sessionId),
      filter,
    );
  }

  async cancel(sessionId: string): Promise<void> {
    this.client.cancel(sessionId);
  }

  async dispose(): Promise<void> {
    await this.client.dispose();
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
    catalogEntry?: AcpModelCatalogEntry,
  ): ModelCapabilities {
    const override =
      this.capabilitiesOverride[`${providerId}/${modelId}`] ??
      this.capabilitiesOverride[modelId];
    if (override) return override;
    if (catalogEntry?.capabilities) return catalogEntry.capabilities;

    const costTier =
      catalogEntry?.costTier ?? inferAcpCostTier(providerId, modelId);
    const qualityTier =
      catalogEntry?.qualityTier ?? inferAcpQualityTier(modelId, costTier);
    const tags = catalogEntry?.tags ?? inferAcpCapabilityTags(modelId);
    return {
      tags,
      costTier,
      qualityTier,
      supportsTools: true,
    };
  }

  private async applyModelSelection(
    sessionId: string,
    providerId: string | undefined,
    modelId: string | undefined,
    configOptions: readonly AcpConfigOption[],
    modelsState: AcpSessionModelsState | undefined,
  ): Promise<{
    readonly configOptions: readonly AcpConfigOption[];
    readonly models?: AcpSessionModelsState;
  }> {
    if (!modelId || modelId === 'default') {
      return { configOptions, ...(modelsState ? { models: modelsState } : {}) };
    }

    // Check explicit static `acpValue` mapping first
    const staticEntry = this.staticModels.find(
      (m) =>
        m.modelId === modelId &&
        (!providerId || !m.providerId || m.providerId === providerId),
    );
    const choices = extractAcpModelChoices({
      configOptions,
      ...(modelsState ? { models: modelsState } : {}),
    });
    const matched =
      (staticEntry?.acpValue
        ? choices.find((c) => c.value === staticEntry.acpValue)
        : undefined) ?? matchAcpModelChoice(choices, providerId, modelId);

    if (!matched) {
      return { configOptions, ...(modelsState ? { models: modelsState } : {}) };
    }

    if (matched.source === 'config_option') {
      const configId = matched.configId ?? 'model';
      const opt = configOptions.find((o) => o.id === configId);
      if (opt?.currentValue !== matched.value) {
        try {
          const updated = await this.client.setConfigOption(
            sessionId,
            configId,
            matched.value,
          );
          return {
            configOptions: updated.length > 0 ? updated : configOptions,
            ...(modelsState ? { models: modelsState } : {}),
          };
        } catch (error) {
          // If server does not support set_config_option, fall back to session/set_model when available
          if (
            error instanceof AcpRpcError &&
            error.code === -32601 &&
            modelsState
          ) {
            await this.client.setModel(sessionId, matched.modelId);
            return {
              configOptions,
              models: { ...modelsState, currentModelId: matched.modelId },
            };
          }
          throw error;
        }
      }
      return { configOptions, ...(modelsState ? { models: modelsState } : {}) };
    }

    // `session_models` source -> `session/set_model`
    if (modelsState?.currentModelId !== matched.value) {
      await this.client.setModel(sessionId, matched.value);
      return {
        configOptions,
        ...(modelsState
          ? { models: { ...modelsState, currentModelId: matched.value } }
          : {}),
      };
    }

    return { configOptions, ...(modelsState ? { models: modelsState } : {}) };
  }

  private runTurn(
    sessionId: string,
    taskId: string,
    planId: string,
    nodeId: string,
    promptText: string,
    startedAt: string,
    timeoutSeconds?: number,
  ): TaskRunHandle {
    const turnPromise = this.client.prompt(
      sessionId,
      promptText,
      timeoutSeconds,
    );

    const handle: TaskRunHandle = {
      sessionId,
      taskId,
      workerId: this.workerId,
      transport: 'acp',
      status: 'running',
      startedAt,
      onEvent: (listener) => this.client.onSessionEvent(sessionId, listener),
      waitForCompletion: async (): Promise<TaskResultPacket> => {
        try {
          const res = await turnPromise;
          const isCancelled = res.stopReason === 'cancelled';
          const isTimeout = res.stopReason === 'timeout';
          const isFailed =
            isTimeout ||
            (res.stopReason !== 'end_turn' &&
              res.stopReason !== 'max_tokens' &&
              !isCancelled);

          handle.status = isCancelled
            ? 'cancelled'
            : isFailed
              ? 'failed'
              : 'completed';

          const packet = TaskResultPacketSchema.parse({
            taskId,
            planId,
            nodeId,
            sessionId,
            status: isCancelled
              ? 'cancelled'
              : isFailed
                ? 'failed'
                : 'needs_review',
            summary: res.summary,
            changedFiles: [],
            diffStat: '',
            diffPreview: '',
            verifyResults: [],
            usage: res.usage,
            ...(isTimeout
              ? {
                  error: `ACP task timed out after ${String(timeoutSeconds ?? 'default')}s`,
                }
              : isCancelled
                ? { error: 'ACP task cancelled' }
                : isFailed
                  ? {
                      error: `ACP turn ended with stopReason="${res.stopReason}"`,
                    }
                  : {}),
            completedAt: new Date().toISOString(),
          });
          handle.result = packet;
          return packet;
        } catch (error) {
          handle.status = 'failed';
          const msg = error instanceof Error ? error.message : String(error);
          const packet = TaskResultPacketSchema.parse({
            taskId,
            planId,
            nodeId,
            sessionId,
            status: 'failed',
            summary: '',
            changedFiles: [],
            diffStat: '',
            diffPreview: '',
            verifyResults: [],
            usage: { inputTokens: 0, outputTokens: 0, turns: 0, durationMs: 0 },
            error: msg,
            completedAt: new Date().toISOString(),
          });
          handle.result = packet;
          return packet;
        }
      },
    };
    return handle;
  }
}

/**
 * Instantiates an `AcpWorkerAdapter` from a validated declarative `AcpWorkerConfig`.
 */
export function createAcpWorkerFromConfig(
  config: AcpWorkerConfig,
  overrides: {
    readonly localBudgetProvider?: AcpWorkerAdapterOptions['localBudgetProvider'];
    readonly onPermissionRequest?: AcpWorkerAdapterOptions['onPermissionRequest'];
  } = {},
): AcpWorkerAdapter {
  return new AcpWorkerAdapter({
    workerId: config.workerId,
    kind: config.kind,
    spawn: {
      command: config.command,
      args: config.args,
      ...(config.env ? { env: config.env } : {}),
      ...(config.cwd ? { cwd: config.cwd } : {}),
      ...(config.shell !== undefined ? { shell: config.shell } : {}),
    },
    ...(config.defaultProviderId
      ? { defaultProviderId: config.defaultProviderId }
      : {}),
    permissionPolicy: config.permissionPolicy,
    discoverModelsViaProbe: config.discoverModelsViaProbe,
    ...(config.probeCwd ? { probeCwd: config.probeCwd } : {}),
    models: config.models,
    requestTimeoutMs: config.requestTimeoutMs,
    defaultTurnTimeoutSeconds: config.defaultTurnTimeoutSeconds,
    currency: config.currency,
    ...(config.dailyLimitCost !== undefined
      ? { dailyLimitCost: config.dailyLimitCost }
      : {}),
    ...(config.monthlyLimitCost !== undefined
      ? { monthlyLimitCost: config.monthlyLimitCost }
      : {}),
    ...(config.capabilitiesOverride
      ? { capabilitiesOverride: config.capabilitiesOverride }
      : {}),
    ...(overrides.localBudgetProvider
      ? { localBudgetProvider: overrides.localBudgetProvider }
      : {}),
    ...(overrides.onPermissionRequest
      ? { onPermissionRequest: overrides.onPermissionRequest }
      : {}),
  });
}
