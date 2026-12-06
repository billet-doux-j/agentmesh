import {
  AcpWorkerAdapter,
  type AcpModelCatalogEntry,
} from '@agentmesh/adapter-acp';
import type {
  ContinueSessionInput,
  ModelQuotaSnapshot,
  StartTaskInput,
  TaskRunHandle,
  TraceFilter,
  TracePage,
  WorkerHealth,
  WorkerKind,
} from '@agentmesh/shared';
import {
  BaseCliWorkerAdapter,
  type CliEventEmitter,
  type CliTurnContext,
  type CliTurnInvocation,
  type CliTurnState,
} from './base-cli-adapter.js';
import type {
  CliModelCatalogEntry,
  DisposableWorkerAdapter,
  OpenCodePromptMode,
  OpenCodeTransportMode,
  OpenCodeWorkerAdapterOptions,
} from './types.js';

export const DEFAULT_OPENCODE_MODELS: readonly CliModelCatalogEntry[] = [
  {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-6',
    displayName: 'OpenCode · Claude Sonnet 4.6',
    costTier: 'medium',
    qualityTier: 5,
    tags: [
      'coding',
      'refactor',
      'test',
      'docs',
      'reasoning',
      'architecture',
      'review',
    ],
    pricing: {
      inputPerMillion: 3,
      outputPerMillion: 15,
      cacheReadPerMillion: 0.3,
      cacheWritePerMillion: 3.75,
    },
  },
  {
    providerId: 'openai',
    modelId: 'gpt-5-codex',
    displayName: 'OpenCode · GPT-5 Codex',
    costTier: 'medium',
    qualityTier: 5,
    tags: ['coding', 'refactor', 'test', 'docs', 'reasoning', 'review'],
    pricing: {
      inputPerMillion: 1.25,
      outputPerMillion: 10,
      cacheReadPerMillion: 0.125,
    },
  },
  {
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
    displayName: 'OpenCode · DeepSeek Chat',
    costTier: 'low',
    qualityTier: 3,
    tags: ['coding', 'refactor', 'test', 'docs', 'fast', 'lint'],
    pricing: {
      inputPerMillion: 0.27,
      outputPerMillion: 1.1,
      cacheReadPerMillion: 0.07,
    },
  },
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function stringifyCompact(value: unknown, maxLen = 2000): string {
  if (typeof value === 'string') {
    return value.length > maxLen ? `${value.slice(0, maxLen - 3)}...` : value;
  }
  try {
    const raw = JSON.stringify(value);
    return raw.length > maxLen ? `${raw.slice(0, maxLen - 3)}...` : raw;
  } catch {
    return String(value);
  }
}

class OpenCodeCliAdapter extends BaseCliWorkerAdapter {
  readonly kind: WorkerKind = 'opencode';

  private readonly promptMode: OpenCodePromptMode;
  private readonly agent?: string;

  constructor(options: OpenCodeWorkerAdapterOptions) {
    super(options, {
      command: 'opencode',
      defaultProviderId: 'opencode',
      defaultModels: DEFAULT_OPENCODE_MODELS,
      versionArgs: ['--version'],
    });
    this.promptMode = options.promptMode ?? 'stdin';
    this.agent = options.agent;
  }

  protected getSessionPrefix(): string {
    return 'opencode';
  }

  protected buildTurnInvocation(ctx: CliTurnContext): CliTurnInvocation {
    const args: string[] = ['run', '--format', 'json'];

    if (ctx.isResume && ctx.nativeSessionId) {
      args.push('--session', ctx.nativeSessionId);
    }

    const cliModel = this.resolveCliModelArg(ctx.providerId, ctx.modelId);
    if (cliModel) {
      const entry = this.resolveCatalogEntry(ctx.providerId, ctx.modelId);
      const effectiveProvider = ctx.providerId ?? entry?.providerId;
      const formatted =
        !cliModel.includes('/') &&
        effectiveProvider &&
        effectiveProvider !== 'opencode'
          ? `${effectiveProvider}/${cliModel}`
          : cliModel;
      args.push('--model', formatted);
    }

    if (this.agent) {
      args.push('--agent', this.agent);
    }

    if (this.promptMode === 'arg') {
      args.push(ctx.promptText);
      return { args };
    }

    return {
      args,
      stdinText: ctx.promptText,
    };
  }

  protected handleJsonEvent(
    event: Record<string, unknown>,
    state: CliTurnState,
    emitter: CliEventEmitter,
  ): void {
    const sessionId =
      asNonEmptyString(event.sessionID) ??
      asNonEmptyString(event.session_id) ??
      asNonEmptyString(event.sessionId);
    if (sessionId) {
      emitter.setNativeSessionId(sessionId);
    }

    const type = asNonEmptyString(event.type);
    if (!type) return;

    const part = asRecord(event.part);

    if (type === 'step_start') {
      state.turns += 1;
      emitter.emit(
        'system',
        `opencode step ${String(state.turns)} started${sessionId ? ` [${sessionId}]` : ''}`,
      );
      return;
    }

    if (type === 'reasoning') {
      const text =
        asNonEmptyString(part?.text) ?? asNonEmptyString(event.text);
      if (text) {
        emitter.emit('thought', text.slice(0, 300), { detail: text });
      }
      return;
    }

    if (type === 'text') {
      const text =
        asNonEmptyString(part?.text) ?? asNonEmptyString(event.text);
      if (text) {
        state.textChunks.push(text);
        state.summary = text;
        emitter.emit('message', text.slice(0, 300), { detail: text });
      }
      return;
    }

    if (type === 'tool_use') {
      const toolName =
        asNonEmptyString(part?.tool) ??
        asNonEmptyString(event.tool) ??
        'tool';
      const toolState = asRecord(part?.state);
      const status = asNonEmptyString(toolState?.status);
      const title = asNonEmptyString(toolState?.title);
      const inputDetail =
        toolState?.input !== undefined
          ? stringifyCompact(toolState.input)
          : undefined;

      if (!status || status === 'pending' || status === 'running') {
        emitter.emit('tool_call', title ?? `Tool call: ${toolName}`, {
          toolName,
          ...(inputDetail ? { detail: inputDetail } : {}),
        });
      } else {
        const isError = status === 'error' || toolState?.error !== undefined;
        const outputDetail =
          toolState?.error !== undefined
            ? stringifyCompact(toolState.error)
            : toolState?.output !== undefined
              ? stringifyCompact(toolState.output)
              : undefined;
        emitter.emit(
          'tool_result',
          title ?? `Tool ${isError ? 'failed' : 'completed'}: ${toolName}`,
          {
            toolName,
            ...(outputDetail ? { detail: outputDetail } : {}),
            isError,
          },
        );
      }
      return;
    }

    if (type === 'step_finish') {
      const tokens = asRecord(part?.tokens);
      if (tokens) {
        state.inputTokens += asFiniteNumber(tokens.input) ?? 0;
        state.outputTokens +=
          (asFiniteNumber(tokens.output) ?? 0) +
          (asFiniteNumber(tokens.reasoning) ?? 0);
        const cache = asRecord(tokens.cache);
        if (cache) {
          state.cacheReadTokens += asFiniteNumber(cache.read) ?? 0;
          state.cacheWriteTokens += asFiniteNumber(cache.write) ?? 0;
        }
      }
      const cost =
        asFiniteNumber(part?.cost) ?? asFiniteNumber(event.cost);
      if (cost !== undefined) {
        state.reportedCost = Number(
          ((state.reportedCost ?? 0) + cost).toFixed(6),
        );
        state.costUnit = 'USD';
      }
      const reason = asNonEmptyString(part?.reason) ?? 'stop';
      emitter.emit(
        'system',
        `opencode step finished (${reason}${cost !== undefined ? `, $${cost.toFixed(4)}` : ''})`,
      );
      return;
    }

    if (type === 'error') {
      const errObj = asRecord(event.error);
      const errData = asRecord(errObj?.data);
      const message =
        asNonEmptyString(errData?.message) ??
        asNonEmptyString(errObj?.message) ??
        asNonEmptyString(event.message) ??
        asNonEmptyString(event.error) ??
        'OpenCode CLI error';
      state.failed = true;
      state.errorMessage = message;
      emitter.emit('error', message, { isError: true });
    }
  }
}

function toAcpCatalogEntries(
  entries: readonly CliModelCatalogEntry[] | undefined,
): AcpModelCatalogEntry[] {
  if (!entries) return [];
  return entries.map((entry) => ({
    ...(entry.providerId ? { providerId: entry.providerId } : {}),
    modelId: entry.modelId,
    ...(entry.displayName ? { displayName: entry.displayName } : {}),
    ...(entry.cliModelArg ? { acpValue: entry.cliModelArg } : {}),
    ...(entry.capabilities ? { capabilities: entry.capabilities } : {}),
    ...(entry.costTier ? { costTier: entry.costTier } : {}),
    ...(entry.qualityTier ? { qualityTier: entry.qualityTier } : {}),
    ...(entry.tags ? { tags: [...entry.tags] } : {}),
  }));
}

/**
 * Dual-mode `WorkerAdapter` for OpenCode:
 * - `transport: 'cli'` (default): executes `opencode run --format json [--session <id>]`
 * - `transport: 'acp'`: reuses `@agentmesh/adapter-acp` over `opencode acp` stdio JSON-RPC 2.0
 */
export class OpenCodeWorkerAdapter implements DisposableWorkerAdapter {
  readonly workerId: string;
  readonly kind: WorkerKind = 'opencode';
  readonly transport: OpenCodeTransportMode;

  private readonly delegate: OpenCodeCliAdapter | AcpWorkerAdapter;

  constructor(options: OpenCodeWorkerAdapterOptions) {
    this.workerId = options.workerId;
    this.transport = options.transport ?? 'cli';

    if (this.transport === 'acp') {
      const acpArgs = [
        ...(options.baseArgs ?? []),
        'acp',
        ...(options.extraArgs ?? []),
      ];
      this.delegate = new AcpWorkerAdapter({
        workerId: options.workerId,
        kind: 'opencode',
        spawn: {
          command: options.command ?? 'opencode',
          args: acpArgs,
          ...(options.env ? { env: options.env } : {}),
          ...(options.shell !== undefined ? { shell: options.shell } : {}),
        },
        defaultProviderId: options.defaultProviderId ?? 'opencode',
        permissionPolicy: options.permissionPolicy ?? 'reject-once',
        ...(options.onPermissionRequest
          ? { onPermissionRequest: options.onPermissionRequest }
          : {}),
        discoverModelsViaProbe: options.discoverModelsViaProbe ?? true,
        ...(options.probeCwd ? { probeCwd: options.probeCwd } : {}),
        models: toAcpCatalogEntries(options.models),
        ...(options.requestTimeoutMs
          ? { requestTimeoutMs: options.requestTimeoutMs }
          : {}),
        ...(options.defaultTurnTimeoutSeconds
          ? { defaultTurnTimeoutSeconds: options.defaultTurnTimeoutSeconds }
          : {}),
        ...(options.currency ? { currency: options.currency } : {}),
        ...(options.dailyLimitCost !== undefined
          ? { dailyLimitCost: options.dailyLimitCost }
          : {}),
        ...(options.monthlyLimitCost !== undefined
          ? { monthlyLimitCost: options.monthlyLimitCost }
          : {}),
        ...(options.localBudgetProvider
          ? { localBudgetProvider: options.localBudgetProvider }
          : {}),
        ...(options.capabilitiesOverride
          ? { capabilitiesOverride: options.capabilitiesOverride }
          : {}),
      });
    } else {
      this.delegate = new OpenCodeCliAdapter(options);
    }
  }

  healthCheck(): Promise<WorkerHealth> {
    return this.delegate.healthCheck();
  }

  listModelsAndQuotas(): Promise<ModelQuotaSnapshot[]> {
    return this.delegate.listModelsAndQuotas();
  }

  startTask(input: StartTaskInput): Promise<TaskRunHandle> {
    return this.delegate.startTask(input);
  }

  continueSession(input: ContinueSessionInput): Promise<TaskRunHandle> {
    return this.delegate.continueSession(input);
  }

  getTrace(
    sessionId: string,
    filter?: Partial<TraceFilter>,
  ): Promise<TracePage> {
    return this.delegate.getTrace(sessionId, filter);
  }

  cancel(sessionId: string): Promise<void> {
    return this.delegate.cancel(sessionId);
  }

  dispose(): Promise<void> {
    return this.delegate.dispose();
  }
}
