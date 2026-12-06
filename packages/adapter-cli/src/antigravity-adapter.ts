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
  AntigravityEffort,
  AntigravityMode,
  AntigravityTransportMode,
  AntigravityWorkerAdapterOptions,
  CliModelCatalogEntry,
  DisposableWorkerAdapter,
  OpenCodePromptMode,
} from './types.js';

export const DEFAULT_ANTIGRAVITY_MODELS: readonly CliModelCatalogEntry[] = [
  {
    providerId: 'google-antigravity',
    modelId: 'gemini-3-pro',
    displayName: 'Antigravity Pro',
    costTier: 'high',
    qualityTier: 5,
    tags: [
      'coding',
      'refactor',
      'test',
      'docs',
      'reasoning',
      'architecture',
      'review',
      'vision',
    ],
    pricing: {
      inputPerMillion: 2.5,
      outputPerMillion: 12,
      cacheReadPerMillion: 0.25,
    },
  },
  {
    providerId: 'google-antigravity',
    modelId: 'gemini-3-flash',
    displayName: 'Antigravity Flash',
    costTier: 'medium',
    qualityTier: 4,
    tags: ['coding', 'refactor', 'test', 'docs', 'fast', 'vision'],
    pricing: {
      inputPerMillion: 0.5,
      outputPerMillion: 3,
      cacheReadPerMillion: 0.05,
    },
  },
  {
    providerId: 'google-antigravity',
    modelId: 'gemini-3-flash-lite',
    displayName: 'Antigravity Flash Lite',
    costTier: 'low',
    qualityTier: 3,
    tags: ['coding', 'refactor', 'test', 'docs', 'fast', 'lint'],
    pricing: {
      inputPerMillion: 0.15,
      outputPerMillion: 0.6,
      cacheReadPerMillion: 0.02,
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

class AntigravityCliAdapter extends BaseCliWorkerAdapter {
  readonly kind: WorkerKind = 'antigravity';

  private readonly promptMode: OpenCodePromptMode;
  private readonly mode: AntigravityMode;
  private readonly effort?: AntigravityEffort;

  constructor(options: AntigravityWorkerAdapterOptions) {
    super(options, {
      command: 'agy',
      defaultProviderId: 'google-antigravity',
      defaultModels: DEFAULT_ANTIGRAVITY_MODELS,
      versionArgs: ['--version'],
    });
    this.promptMode = options.promptMode ?? 'stdin';
    this.mode = options.mode ?? 'accept-edits';
    this.effort = options.effort;
  }

  protected getSessionPrefix(): string {
    return 'agy';
  }

  protected buildTurnInvocation(ctx: CliTurnContext): CliTurnInvocation {
    const args: string[] = ['-p', '--output-format', 'stream-json'];

    if (ctx.isResume && ctx.nativeSessionId) {
      args.push('--conversation', ctx.nativeSessionId);
    }

    const cliModel = this.resolveCliModelArg(ctx.providerId, ctx.modelId);
    if (cliModel) {
      args.push('--model', cliModel);
    }

    if (this.mode !== 'default') {
      args.push('--mode', this.mode);
    }

    if (this.effort) {
      args.push('--effort', this.effort);
    }

    if (ctx.timeoutSeconds !== undefined && ctx.timeoutSeconds > 0) {
      args.push('--print-timeout', `${String(ctx.timeoutSeconds)}s`);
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
    const convId =
      asNonEmptyString(event.conversation_id) ??
      asNonEmptyString(event.conversationId) ??
      asNonEmptyString(event.session_id) ??
      asNonEmptyString(event.sessionId);
    if (convId) {
      emitter.setNativeSessionId(convId);
    }

    const type = asNonEmptyString(event.type);
    if (!type) {
      // Handle single-shot `--output-format json` style response object
      const text =
        asNonEmptyString(event.response) ??
        asNonEmptyString(event.result) ??
        asNonEmptyString(event.text);
      if (text) {
        state.textChunks.push(text);
        state.summary = text;
        emitter.emit('message', text.slice(0, 300), { detail: text });
      }
      this.applyUsage(asRecord(event.usage), state);
      return;
    }

    if (type === 'init' || type === 'system') {
      const model = asNonEmptyString(event.model);
      emitter.emit(
        'system',
        `antigravity ${type}${model ? ` (${model})` : ''}${convId ? ` [${convId}]` : ''}`,
      );
      return;
    }

    if (type === 'thought' || type === 'thinking') {
      const text =
        asNonEmptyString(event.text) ??
        asNonEmptyString(event.thinking) ??
        asNonEmptyString(event.content);
      if (text) {
        emitter.emit('thought', text.slice(0, 300), { detail: text });
      }
      return;
    }

    if (type === 'tool_call' || type === 'tool_use') {
      const toolName =
        asNonEmptyString(event.tool_name) ??
        asNonEmptyString(event.toolName) ??
        asNonEmptyString(event.name) ??
        'tool';
      const rawInput = event.args ?? event.input ?? event.arguments;
      emitter.emit('tool_call', `Tool call: ${toolName}`, {
        toolName,
        ...(rawInput !== undefined
          ? { detail: stringifyCompact(rawInput) }
          : {}),
      });
      return;
    }

    if (type === 'tool_result') {
      const toolName =
        asNonEmptyString(event.tool_name) ??
        asNonEmptyString(event.toolName) ??
        asNonEmptyString(event.name);
      const isError = event.is_error === true || event.isError === true;
      const rawOutput = event.output ?? event.result ?? event.content;
      emitter.emit(
        'tool_result',
        isError
          ? `Tool failed${toolName ? `: ${toolName}` : ''}`
          : `Tool completed${toolName ? `: ${toolName}` : ''}`,
        {
          ...(toolName ? { toolName } : {}),
          ...(rawOutput !== undefined
            ? { detail: stringifyCompact(rawOutput) }
            : {}),
          isError,
        },
      );
      return;
    }

    if (type === 'assistant' || type === 'message' || type === 'text') {
      state.turns += 1;
      const msg = asRecord(event.message);
      const directText =
        asNonEmptyString(event.text) ??
        asNonEmptyString(event.content) ??
        asNonEmptyString(msg?.text);
      if (directText) {
        state.textChunks.push(directText);
        state.summary = directText;
        emitter.emit('message', directText.slice(0, 300), {
          detail: directText,
        });
      }

      const content = Array.isArray(msg?.content)
        ? msg.content
        : Array.isArray(event.content)
          ? event.content
          : [];
      for (const rawBlock of content) {
        const block = asRecord(rawBlock);
        if (!block) continue;
        const blockType = asNonEmptyString(block.type);
        if (blockType === 'thinking' || blockType === 'thought') {
          const thinking =
            asNonEmptyString(block.thinking) ?? asNonEmptyString(block.text);
          if (thinking) {
            emitter.emit('thought', thinking.slice(0, 300), {
              detail: thinking,
            });
          }
        } else if (blockType === 'text') {
          const text = asNonEmptyString(block.text);
          if (text) {
            state.textChunks.push(text);
            state.summary = text;
            emitter.emit('message', text.slice(0, 300), { detail: text });
          }
        } else if (blockType === 'tool_use' || blockType === 'tool_call') {
          const toolName = asNonEmptyString(block.name) ?? 'tool';
          emitter.emit('tool_call', `Tool call: ${toolName}`, {
            toolName,
            ...(block.input !== undefined
              ? { detail: stringifyCompact(block.input) }
              : {}),
          });
        }
      }

      this.applyUsage(asRecord(msg?.usage) ?? asRecord(event.usage), state);
      return;
    }

    if (type === 'result' || type === 'done' || type === 'turn_complete') {
      const resultText =
        asNonEmptyString(event.result) ??
        asNonEmptyString(event.response) ??
        asNonEmptyString(event.text);
      if (resultText) {
        state.summary = resultText;
      }

      const numTurns =
        asFiniteNumber(event.num_turns) ?? asFiniteNumber(event.turns);
      if (numTurns !== undefined && numTurns > 0) {
        state.turns = Math.round(numTurns);
      }

      const durationMs =
        asFiniteNumber(event.duration_ms) ?? asFiniteNumber(event.durationMs);
      if (durationMs !== undefined) {
        state.durationMs = durationMs;
      }

      const costUsd =
        asFiniteNumber(event.total_cost_usd) ?? asFiniteNumber(event.cost_usd);
      if (costUsd !== undefined) {
        state.reportedCost = Number(costUsd.toFixed(6));
        state.costUnit = 'USD';
      }

      this.applyUsage(asRecord(event.usage), state, true);

      const subtype = asNonEmptyString(event.subtype) ?? 'success';
      const isError =
        event.is_error === true ||
        event.isError === true ||
        (subtype !== 'success' && subtype !== 'completed' && subtype !== 'ok');

      if (isError) {
        state.failed = true;
        const errObj = asRecord(event.error);
        state.errorMessage =
          asNonEmptyString(errObj?.message) ??
          asNonEmptyString(event.error) ??
          resultText ??
          `Antigravity CLI exited with status "${subtype}"`;
        emitter.emit('error', state.errorMessage, { isError: true });
      } else {
        emitter.emit(
          'system',
          `antigravity result: ${subtype}${costUsd !== undefined ? ` ($${costUsd.toFixed(4)})` : ''}`,
        );
      }
      return;
    }

    if (type === 'error') {
      const errObj = asRecord(event.error);
      const message =
        asNonEmptyString(errObj?.message) ??
        asNonEmptyString(event.message) ??
        asNonEmptyString(event.error) ??
        'Antigravity CLI error';
      state.failed = true;
      state.errorMessage = message;
      emitter.emit('error', message, { isError: true });
    }
  }

  private applyUsage(
    usage: Record<string, unknown> | undefined,
    state: CliTurnState,
    overwrite = false,
  ): void {
    if (!usage) return;
    const inTok =
      asFiniteNumber(usage.input_tokens) ??
      asFiniteNumber(usage.inputTokens) ??
      asFiniteNumber(usage.prompt_tokens);
    const outTok =
      asFiniteNumber(usage.output_tokens) ??
      asFiniteNumber(usage.outputTokens) ??
      asFiniteNumber(usage.completion_tokens);
    const cacheRead =
      asFiniteNumber(usage.cache_read_input_tokens) ??
      asFiniteNumber(usage.cached_tokens) ??
      asFiniteNumber(usage.cacheReadTokens);
    const cacheWrite =
      asFiniteNumber(usage.cache_creation_input_tokens) ??
      asFiniteNumber(usage.cacheWriteTokens);

    if (overwrite) {
      if (inTok !== undefined) state.inputTokens = inTok;
      if (outTok !== undefined) state.outputTokens = outTok;
      if (cacheRead !== undefined) state.cacheReadTokens = cacheRead;
      if (cacheWrite !== undefined) state.cacheWriteTokens = cacheWrite;
    } else {
      state.inputTokens += inTok ?? 0;
      state.outputTokens += outTok ?? 0;
      state.cacheReadTokens += cacheRead ?? 0;
      state.cacheWriteTokens += cacheWrite ?? 0;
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
 * `WorkerAdapter` enabling Antigravity to act as a **sub-agent (worker)** when another
 * MCP-capable agent (DSH, Claude Code, Codex CLI, OpenCode, Cursor, etc.) serves as the
 * Master Agent connected to AgentMesh MCP Server.
 *
 * Supports dual transports:
 * - `transport: 'cli'` (default): invokes `agy -p --output-format stream-json [--conversation <id>]`
 * - `transport: 'acp'`: delegates to `@agentmesh/adapter-acp` for custom Antigravity ACP/SDK bridges
 */
export class AntigravityWorkerAdapter implements DisposableWorkerAdapter {
  readonly workerId: string;
  readonly kind: WorkerKind = 'antigravity';
  readonly transport: AntigravityTransportMode;

  private readonly delegate: AntigravityCliAdapter | AcpWorkerAdapter;

  constructor(options: AntigravityWorkerAdapterOptions) {
    this.workerId = options.workerId;
    this.transport = options.transport ?? 'cli';

    if (this.transport === 'acp') {
      const acpArgs = [
        ...(options.baseArgs ?? []),
        ...(options.acpSubcommand ?? []),
        ...(options.extraArgs ?? []),
      ];
      this.delegate = new AcpWorkerAdapter({
        workerId: options.workerId,
        kind: 'antigravity',
        spawn: {
          command: options.command ?? 'agy',
          args: acpArgs,
          ...(options.env ? { env: options.env } : {}),
          ...(options.shell !== undefined ? { shell: options.shell } : {}),
        },
        defaultProviderId: options.defaultProviderId ?? 'google-antigravity',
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
      this.delegate = new AntigravityCliAdapter(options);
    }
  }

  getNativeSessionId(sessionId: string): string | undefined {
    return this.delegate instanceof AntigravityCliAdapter
      ? this.delegate.getNativeSessionId(sessionId)
      : sessionId;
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
