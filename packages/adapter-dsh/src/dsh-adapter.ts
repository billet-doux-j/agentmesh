import { randomUUID } from 'node:crypto';
import {
  checkPathSafety,
  TaskResultPacketSchema,
  type ContinueSessionInput,
  type ModelQuotaSnapshot,
  type StartTaskInput,
  type TaskResultPacket,
  type TaskRunHandle,
  type TraceEvent,
  type TraceFilter,
  type TracePage,
  type WorkerAdapter,
  type WorkerHealth,
  type WorkerTransport,
} from '@agentmesh/shared';
import {
  DshAcpClient,
  flattenModelChoices,
  resolveAcpModelOptionValue,
  type AcpConfigOption,
} from './acp-client.js';
import {
  BridgeUnavailableError,
  DshBridgeClient,
  type DshBridgeClientOptions,
} from './bridge-client.js';
import {
  resolveDshCliSpawn,
  type DshSpawnSpec,
  type ResolveDshCliOptions,
} from './dsh-cli.js';
import {
  runDshHeadlessJson,
  type HeadlessRunningProcess,
} from './headless-runner.js';
import {
  DshQuotaAggregator,
  inferCapabilityTags,
  inferCostTier,
  inferQualityTier,
  type AggregatedQuotaReport,
  type DshQuotaAggregatorOptions,
} from './quota-aggregator.js';

export type DshTransportMode =
  | 'auto'
  | 'bridge-only'
  | 'acp-only'
  | 'headless-only';

export interface DshWorkerAdapterOptions {
  readonly workerId?: string;
  readonly mode?: DshTransportMode;
  readonly bridge?: DshBridgeClientOptions;
  readonly cli?: ResolveDshCliOptions;
  readonly quotas?: DshQuotaAggregatorOptions;
  readonly acpProfile?: string;
  readonly acpPermissionDecision?: 'reject-once' | 'allow-once';
  readonly pollIntervalMs?: number;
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
 * DSH WorkerAdapter with automatic transport selection & degradation:
 * 1. Primary: in-process Cordis Bridge (`@agentmesh/dsh-bridge-plugin`)
 * 2. Fallback 1: official `dsh --profile acp` JSON-RPC 2.0 stdio transport
 * 3. Fallback 2: official `dsh --profile headless --json` one-shot runner
 */
export class DshWorkerAdapter implements WorkerAdapter {
  readonly workerId: string;
  readonly kind = 'dsh' as const;

  private readonly mode: DshTransportMode;
  private readonly bridge: DshBridgeClient;
  private readonly spawnSpec: DshSpawnSpec | undefined;
  private readonly quotaAggregator: DshQuotaAggregator;
  private readonly acpProfile: string;
  private readonly acpPermissionDecision: 'reject-once' | 'allow-once';
  private readonly pollIntervalMs: number;

  private acpClient: DshAcpClient | undefined;
  private readonly sessionTransport = new Map<string, WorkerTransport>();
  private readonly sessionMeta = new Map<
    string,
    { planId: string; nodeId: string; configOptions?: readonly AcpConfigOption[] }
  >();
  private readonly headlessTraces = new Map<string, TraceEvent[]>();
  private readonly headlessActive = new Map<string, HeadlessRunningProcess>();

  constructor(options: DshWorkerAdapterOptions = {}) {
    this.workerId = options.workerId ?? 'dsh-desktop';
    this.mode = options.mode ?? 'auto';
    this.bridge = new DshBridgeClient(options.bridge);
    this.spawnSpec = resolveDshCliSpawn(options.cli);
    this.quotaAggregator = new DshQuotaAggregator({
      ...options.quotas,
      workerId: options.quotas?.workerId ?? this.workerId,
    });
    this.acpProfile = options.acpProfile ?? 'acp';
    this.acpPermissionDecision = options.acpPermissionDecision ?? 'reject-once';
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
  }

  private getOrCreateAcpClient(): DshAcpClient {
    if (!this.spawnSpec) {
      throw new Error(
        'DSH CLI executable not found; cannot initialize ACP fallback transport',
      );
    }
    if (!this.acpClient) {
      this.acpClient = new DshAcpClient({
        spawnSpec: this.spawnSpec,
        profile: this.acpProfile,
        permissionDecision: this.acpPermissionDecision,
      });
    }
    return this.acpClient;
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

    if (this.mode === 'auto' || this.mode === 'bridge-only') {
      try {
        const health = await this.bridge.health();
        return {
          workerId: this.workerId,
          kind: this.kind,
          status: health.ok ? 'online' : 'degraded',
          transport: 'bridge',
          ...(health.dshVersion ? { version: health.dshVersion } : {}),
          latencyMs: Math.max(0, Date.now() - startedAt),
          message: `DSH Bridge online (${String(health.services.length)} services)`,
          checkedAt: new Date().toISOString(),
        };
      } catch (error) {
        if (this.mode === 'bridge-only') {
          return {
            workerId: this.workerId,
            kind: this.kind,
            status: 'offline',
            transport: 'bridge',
            latencyMs: Math.max(0, Date.now() - startedAt),
            message: error instanceof Error ? error.message : String(error),
            checkedAt: new Date().toISOString(),
          };
        }
      }
    }

    if (this.spawnSpec) {
      if (this.mode === 'headless-only') {
        return {
          workerId: this.workerId,
          kind: this.kind,
          status: 'degraded',
          transport: 'headless',
          latencyMs: Math.max(0, Date.now() - startedAt),
          message: 'Using DSH headless --json fallback transport',
          checkedAt: new Date().toISOString(),
        };
      }
      try {
        const acp = this.getOrCreateAcpClient();
        await acp.ensureConnected();
        const info = acp.getAgentInfo();
        return {
          workerId: this.workerId,
          kind: this.kind,
          status: 'degraded',
          transport: 'acp',
          ...(info.version ? { version: info.version } : {}),
          latencyMs: Math.max(0, Date.now() - startedAt),
          message:
            this.mode === 'acp-only'
              ? 'DSH ACP transport connected'
              : 'DSH Bridge unreachable; degraded to DSH ACP fallback',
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

    return {
      workerId: this.workerId,
      kind: this.kind,
      status: 'offline',
      latencyMs: Math.max(0, Date.now() - startedAt),
      message: 'Neither DSH Bridge nor local DSH CLI was found',
      checkedAt: new Date().toISOString(),
    };
  }

  clearQuotaCache(): void {
    this.quotaAggregator.clearCache();
  }

  recordLocalUsage(
    providerId: string,
    modelId: string,
    cost: number,
    currency: 'CNY' | 'USD' = 'CNY',
  ): void {
    this.quotaAggregator.recordLocalUsage(providerId, modelId, cost, currency);
  }

  async getQuotaReport(
    options: { readonly forceRefresh?: boolean } = {},
  ): Promise<AggregatedQuotaReport> {
    const forceRefresh = options.forceRefresh === true;

    if (this.mode === 'auto' || this.mode === 'bridge-only') {
      try {
        const resp = await this.bridge.listQuotas();
        return await this.quotaAggregator.collectDetailed({
          discoverySource: 'bridge',
          discoveredSnapshots: resp.snapshots,
          forceRefresh,
        });
      } catch (error) {
        if (this.mode === 'bridge-only') throw error;
      }
    }

    // Fallback catalog discovery via ACP session/new configOptions enriched by 4-source aggregator
    if (this.mode !== 'headless-only' && this.spawnSpec) {
      try {
        const acp = this.getOrCreateAcpClient();
        const probe = await acp.newSession(process.cwd());
        try {
          const choices = flattenModelChoices(probe.configOptions);
          const now = new Date().toISOString();
          const discovered: ModelQuotaSnapshot[] = choices
            .filter((c) => c.providerId && c.modelId)
            .map((c) => {
              const providerId = c.providerId!;
              const modelId = c.modelId!;
              const costTier = inferCostTier(providerId, modelId);
              return {
                workerId: this.workerId,
                providerId,
                modelId,
                displayName: c.name || modelId,
                availability: 'ok' as const,
                quota: {
                  source: 'local_budget' as const,
                  unit: 'requests' as const,
                  note: 'discovered via DSH ACP fallback',
                  refreshedAt: now,
                },
                localBudget: {
                  dailyUsedCost: 0,
                  monthlyUsedCost: 0,
                  currency: 'CNY' as const,
                },
                capabilities: {
                  tags: inferCapabilityTags(modelId, false, false),
                  costTier,
                  qualityTier: inferQualityTier(modelId, costTier),
                  supportsTools: true,
                },
              };
            });
          return await this.quotaAggregator.collectDetailed({
            discoverySource: 'acp',
            discoveredSnapshots: discovered,
            forceRefresh,
          });
        } finally {
          await acp.closeSession(probe.sessionId);
        }
      } catch (error) {
        if (this.mode === 'acp-only') throw error;
      }
    }

    // Offline 4-source fallback when neither Bridge nor ACP is reachable (or in headless-only mode)
    return await this.quotaAggregator.collectDetailed({
      discoverySource: 'offline_catalog',
      forceRefresh,
    });
  }

  async listModelsAndQuotas(
    options: { readonly forceRefresh?: boolean } = {},
  ): Promise<ModelQuotaSnapshot[]> {
    const report = await this.getQuotaReport(options);
    return report.snapshots;
  }

  async startTask(input: StartTaskInput): Promise<TaskRunHandle> {
    this.assertSafeWorkspace(input.workspacePath);

    if (this.mode === 'auto' || this.mode === 'bridge-only') {
      try {
        return await this.startViaBridge(input);
      } catch (error) {
        if (
          this.mode === 'bridge-only' ||
          !(error instanceof BridgeUnavailableError)
        ) {
          throw error;
        }
      }
    }

    if (this.mode === 'headless-only') {
      return this.startViaHeadless(input);
    }

    return await this.startViaAcp(input);
  }

  async continueSession(input: ContinueSessionInput): Promise<TaskRunHandle> {
    this.assertSafeWorkspace(input.workspacePath);

    const knownTransport = this.sessionTransport.get(input.sessionId);
    if (
      knownTransport === 'bridge' ||
      (!knownTransport && (this.mode === 'auto' || this.mode === 'bridge-only'))
    ) {
      try {
        return await this.continueViaBridge(input);
      } catch (error) {
        if (
          knownTransport === 'bridge' ||
          this.mode === 'bridge-only' ||
          !(error instanceof BridgeUnavailableError)
        ) {
          throw error;
        }
      }
    }

    if (knownTransport === 'headless' || this.mode === 'headless-only') {
      return this.continueViaHeadless(input);
    }

    return await this.continueViaAcp(input);
  }

  async getTrace(
    sessionId: string,
    filter: Partial<TraceFilter> = {},
  ): Promise<TracePage> {
    const transport = this.sessionTransport.get(sessionId);
    if (transport === 'bridge') {
      return await this.bridge.getTrace(sessionId, filter);
    }
    if (transport === 'acp' && this.acpClient) {
      return paginateTrace(
        sessionId,
        this.acpClient.getTraceEvents(sessionId),
        filter,
      );
    }
    if (transport === 'headless') {
      return paginateTrace(
        sessionId,
        this.headlessTraces.get(sessionId) ?? [],
        filter,
      );
    }

    // Unknown transport: try bridge first, then empty page
    if (this.mode === 'auto' || this.mode === 'bridge-only') {
      try {
        return await this.bridge.getTrace(sessionId, filter);
      } catch {
        // Fall through
      }
    }
    return paginateTrace(sessionId, [], filter);
  }

  async cancel(sessionId: string): Promise<void> {
    const transport = this.sessionTransport.get(sessionId);
    if (transport === 'bridge') {
      await this.bridge.cancelTask(sessionId);
      return;
    }
    if (transport === 'acp') {
      this.acpClient?.cancel(sessionId);
      return;
    }
    if (transport === 'headless') {
      this.headlessActive.get(sessionId)?.cancel();
    }
  }

  async dispose(): Promise<void> {
    for (const active of this.headlessActive.values()) {
      active.cancel();
    }
    this.headlessActive.clear();
    if (this.acpClient) {
      await this.acpClient.dispose();
      this.acpClient = undefined;
    }
  }

  private async startViaBridge(input: StartTaskInput): Promise<TaskRunHandle> {
    const startedAt = new Date().toISOString();
    const initial = await this.bridge.startTask(input, false);
    this.sessionTransport.set(initial.sessionId, 'bridge');
    this.sessionMeta.set(initial.sessionId, {
      planId: input.planId,
      nodeId: input.nodeId,
    });
    return this.createBridgeHandle(
      initial.sessionId,
      input.taskId,
      input.planId,
      input.nodeId,
      startedAt,
    );
  }

  private async continueViaBridge(
    input: ContinueSessionInput,
  ): Promise<TaskRunHandle> {
    const startedAt = new Date().toISOString();
    const initial = await this.bridge.continueTask(input, false);
    this.sessionTransport.set(initial.sessionId, 'bridge');
    const meta = this.sessionMeta.get(initial.sessionId) ?? {
      planId: 'unknown-plan',
      nodeId: 'unknown-node',
    };
    return this.createBridgeHandle(
      initial.sessionId,
      input.taskId,
      meta.planId,
      meta.nodeId,
      startedAt,
    );
  }

  private createBridgeHandle(
    sessionId: string,
    taskId: string,
    planId: string,
    nodeId: string,
    startedAt: string,
  ): TaskRunHandle {
    const listeners = new Set<(event: TraceEvent) => void>();
    let traceCursor = 0;

    const handle: TaskRunHandle = {
      sessionId,
      taskId,
      workerId: this.workerId,
      transport: 'bridge',
      status: 'running',
      startedAt,
      onEvent(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      waitForCompletion: async (): Promise<TaskResultPacket> => {
        while (true) {
          if (listeners.size > 0) {
            try {
              const page = await this.bridge.getTrace(sessionId, {
                cursor: traceCursor,
                limit: 100,
              });
              for (const ev of page.events) {
                traceCursor = Math.max(traceCursor, ev.seq + 1);
                for (const fn of listeners) fn(ev);
              }
            } catch {
              // Non-fatal trace polling error
            }
          }

          const st = await this.bridge.getTaskStatus(sessionId);
          if (st.status !== 'running') {
            handle.status = st.status;
            const packet = TaskResultPacketSchema.parse({
              taskId,
              planId,
              nodeId,
              sessionId,
              status:
                st.status === 'completed'
                  ? 'needs_review'
                  : st.status === 'cancelled'
                    ? 'cancelled'
                    : 'failed',
              summary: st.summary ?? '',
              changedFiles: [],
              diffStat: '',
              diffPreview: '',
              verifyResults: [],
              usage: st.usage ?? {
                inputTokens: 0,
                outputTokens: 0,
                turns: 1,
                durationMs: 0,
              },
              ...(st.error ? { error: st.error } : {}),
              completedAt: st.updatedAt,
            });
            handle.result = packet;
            return packet;
          }
          await new Promise((r) => setTimeout(r, this.pollIntervalMs));
        }
      },
    };
    return handle;
  }

  private async startViaAcp(input: StartTaskInput): Promise<TaskRunHandle> {
    const startedAt = new Date().toISOString();
    const acp = this.getOrCreateAcpClient();
    const created = await acp.newSession(input.workspacePath);
    this.sessionTransport.set(created.sessionId, 'acp');

    let configOptions = created.configOptions;
    const targetOption = resolveAcpModelOptionValue(
      configOptions,
      input.providerId,
      input.modelId,
    );
    if (targetOption) {
      const modelOpt = configOptions.find(
        (o) => o.id === 'model' || o.category === 'model',
      );
      if (modelOpt?.currentValue !== targetOption) {
        configOptions = await acp.setConfigOption(
          created.sessionId,
          'model',
          targetOption,
        );
      }
    }

    this.sessionMeta.set(created.sessionId, {
      planId: input.planId,
      nodeId: input.nodeId,
      configOptions,
    });

    const promptText = buildPromptText(
      input.goal,
      input.constraints,
      input.verifyCommands,
    );

    return this.runAcpTurn(
      acp,
      created.sessionId,
      input.taskId,
      input.planId,
      input.nodeId,
      promptText,
      startedAt,
      input.budgetCap?.timeoutSeconds,
    );
  }

  private async continueViaAcp(
    input: ContinueSessionInput,
  ): Promise<TaskRunHandle> {
    const startedAt = new Date().toISOString();
    const acp = this.getOrCreateAcpClient();
    const resumed = await acp.resumeSession(
      input.sessionId,
      input.workspacePath,
    );
    this.sessionTransport.set(input.sessionId, 'acp');

    const prevMeta = this.sessionMeta.get(input.sessionId);
    let configOptions =
      resumed.configOptions.length > 0
        ? resumed.configOptions
        : prevMeta?.configOptions ?? [];

    if (input.modelId) {
      const targetOption = resolveAcpModelOptionValue(
        configOptions,
        input.providerId,
        input.modelId,
      );
      if (targetOption) {
        configOptions = await acp.setConfigOption(
          input.sessionId,
          'model',
          targetOption,
        );
      }
    }

    const planId = prevMeta?.planId ?? 'unknown-plan';
    const nodeId = prevMeta?.nodeId ?? 'unknown-node';
    this.sessionMeta.set(input.sessionId, { planId, nodeId, configOptions });

    const promptText = buildPromptText(
      input.feedback,
      undefined,
      input.verifyCommands,
    );

    return this.runAcpTurn(
      acp,
      input.sessionId,
      input.taskId,
      planId,
      nodeId,
      promptText,
      startedAt,
      input.budgetCap?.timeoutSeconds,
    );
  }

  private runAcpTurn(
    acp: DshAcpClient,
    sessionId: string,
    taskId: string,
    planId: string,
    nodeId: string,
    promptText: string,
    startedAt: string,
    timeoutSeconds?: number,
  ): TaskRunHandle {
    const turnPromise = acp.prompt(sessionId, promptText, timeoutSeconds);

    const handle: TaskRunHandle = {
      sessionId,
      taskId,
      workerId: this.workerId,
      transport: 'acp',
      status: 'running',
      startedAt,
      onEvent(listener) {
        return acp.onSessionEvent(sessionId, listener);
      },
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
              ? { error: `ACP task timed out after ${String(timeoutSeconds)}s` }
              : isCancelled
                ? { error: 'ACP task cancelled' }
                : isFailed
                  ? { error: `ACP turn ended with stopReason="${res.stopReason}"` }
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

  private startViaHeadless(input: StartTaskInput): TaskRunHandle {
    if (!this.spawnSpec) {
      throw new Error('DSH CLI executable not found for headless fallback');
    }
    const startedAt = new Date().toISOString();
    const provisionalId = `headless-${randomUUID()}`;
    const permissionMode =
      input.metadata?.sandboxMode === 'read-only' ||
      input.metadata?.sandboxMode === 'workspace-write' ||
      input.metadata?.sandboxMode === 'danger-full-access'
        ? input.metadata.sandboxMode
        : 'workspace-write';

    return this.runHeadlessTurn({
      provisionalId,
      taskId: input.taskId,
      planId: input.planId,
      nodeId: input.nodeId,
      cwd: input.workspacePath,
      prompt: buildPromptText(input.goal, input.constraints, input.verifyCommands),
      permissionMode,
      startedAt,
      timeoutSeconds: input.budgetCap?.timeoutSeconds,
    });
  }

  private continueViaHeadless(input: ContinueSessionInput): TaskRunHandle {
    if (!this.spawnSpec) {
      throw new Error('DSH CLI executable not found for headless fallback');
    }
    const startedAt = new Date().toISOString();
    const meta = this.sessionMeta.get(input.sessionId) ?? {
      planId: 'unknown-plan',
      nodeId: 'unknown-node',
    };
    return this.runHeadlessTurn({
      provisionalId: input.sessionId,
      existingSessionId: input.sessionId,
      taskId: input.taskId,
      planId: meta.planId,
      nodeId: meta.nodeId,
      cwd: input.workspacePath,
      prompt: buildPromptText(input.feedback, undefined, input.verifyCommands),
      permissionMode: 'workspace-write',
      startedAt,
      timeoutSeconds: input.budgetCap?.timeoutSeconds,
    });
  }

  private runHeadlessTurn(params: {
    readonly provisionalId: string;
    readonly existingSessionId?: string;
    readonly taskId: string;
    readonly planId: string;
    readonly nodeId: string;
    readonly cwd: string;
    readonly prompt: string;
    readonly permissionMode: 'read-only' | 'workspace-write' | 'danger-full-access';
    readonly startedAt: string;
    readonly timeoutSeconds?: number;
  }): TaskRunHandle {
    const listeners = new Set<(event: TraceEvent) => void>();
    const proc = runDshHeadlessJson({
      spawnSpec: this.spawnSpec!,
      cwd: params.cwd,
      prompt: params.prompt,
      ...(params.existingSessionId ? { sessionId: params.existingSessionId } : {}),
      permissionMode: params.permissionMode,
      ...(params.timeoutSeconds ? { timeoutSeconds: params.timeoutSeconds } : {}),
      onEvent: (ev) => {
        for (const fn of listeners) fn(ev);
      },
    });

    this.sessionTransport.set(params.provisionalId, 'headless');
    this.sessionMeta.set(params.provisionalId, {
      planId: params.planId,
      nodeId: params.nodeId,
    });
    this.headlessActive.set(params.provisionalId, proc);

    const handle: TaskRunHandle = {
      sessionId: params.provisionalId,
      taskId: params.taskId,
      workerId: this.workerId,
      transport: 'headless',
      status: 'running',
      startedAt: params.startedAt,
      onEvent(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      waitForCompletion: async (): Promise<TaskResultPacket> => {
        const outcome = await proc.promise;
        this.headlessActive.delete(params.provisionalId);

        const realSessionId = outcome.sessionId || params.provisionalId;
        handle.sessionId = realSessionId;
        this.sessionTransport.set(realSessionId, 'headless');
        this.sessionMeta.set(realSessionId, {
          planId: params.planId,
          nodeId: params.nodeId,
        });
        const existingTrace = this.headlessTraces.get(realSessionId) ?? [];
        this.headlessTraces.set(realSessionId, [
          ...existingTrace,
          ...outcome.trace,
        ]);

        handle.status = outcome.cancelled
          ? 'cancelled'
          : outcome.ok
            ? 'completed'
            : 'failed';

        const packet = TaskResultPacketSchema.parse({
          taskId: params.taskId,
          planId: params.planId,
          nodeId: params.nodeId,
          sessionId: realSessionId,
          status: outcome.cancelled
            ? 'cancelled'
            : outcome.ok
              ? 'needs_review'
              : 'failed',
          summary: outcome.summary,
          changedFiles: [],
          diffStat: '',
          diffPreview: '',
          verifyResults: [],
          usage: outcome.usage,
          ...(outcome.error ? { error: outcome.error } : {}),
          completedAt: new Date().toISOString(),
        });
        handle.result = packet;
        return packet;
      },
    };
    return handle;
  }
}
