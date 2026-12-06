import type { WorkerKind } from '@agentmesh/shared';
import {
  BaseCliWorkerAdapter,
  type CliEventEmitter,
  type CliTurnContext,
  type CliTurnInvocation,
  type CliTurnState,
} from './base-cli-adapter.js';
import type {
  ClaudeCodePermissionMode,
  ClaudeCodeWorkerAdapterOptions,
  CliModelCatalogEntry,
} from './types.js';

export const DEFAULT_CLAUDE_CODE_MODELS: readonly CliModelCatalogEntry[] = [
  {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-6',
    displayName: 'Claude Sonnet 4.6',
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
      'vision',
    ],
    pricing: {
      inputPerMillion: 3,
      outputPerMillion: 15,
      cacheReadPerMillion: 0.3,
      cacheWritePerMillion: 3.75,
    },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-opus-4-6',
    displayName: 'Claude Opus 4.6',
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
      inputPerMillion: 15,
      outputPerMillion: 75,
      cacheReadPerMillion: 1.5,
      cacheWritePerMillion: 18.75,
    },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-haiku-4-5',
    displayName: 'Claude Haiku 4.5',
    costTier: 'low',
    qualityTier: 3,
    tags: ['coding', 'refactor', 'test', 'docs', 'fast', 'lint'],
    pricing: {
      inputPerMillion: 0.8,
      outputPerMillion: 4,
      cacheReadPerMillion: 0.08,
      cacheWritePerMillion: 1,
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

/**
 * `WorkerAdapter` for Claude Code CLI (`claude -p --output-format stream-json --verbose`).
 * Supports model selection, permission mode & tool boundaries, max-turns/USD budget caps,
 * streaming trace normalization, token/USD cost extraction, and same-session `--resume`.
 */
export class ClaudeCodeWorkerAdapter extends BaseCliWorkerAdapter {
  readonly kind: WorkerKind = 'claude-code';

  private readonly permissionMode: ClaudeCodePermissionMode;
  private readonly allowedTools?: readonly string[];
  private readonly disallowedTools?: readonly string[];
  private readonly appendSystemPrompt?: string;
  private readonly maxTurns?: number;

  constructor(options: ClaudeCodeWorkerAdapterOptions) {
    super(options, {
      command: 'claude',
      defaultProviderId: 'anthropic',
      defaultModels: DEFAULT_CLAUDE_CODE_MODELS,
      versionArgs: ['--version'],
    });
    this.permissionMode = options.permissionMode ?? 'acceptEdits';
    this.allowedTools = options.allowedTools;
    this.disallowedTools = options.disallowedTools;
    this.appendSystemPrompt = options.appendSystemPrompt;
    this.maxTurns = options.maxTurns;
  }

  protected getSessionPrefix(): string {
    return 'claude';
  }

  protected buildTurnInvocation(ctx: CliTurnContext): CliTurnInvocation {
    const args: string[] = ['-p', '--output-format', 'stream-json', '--verbose'];

    if (ctx.isResume && ctx.nativeSessionId) {
      args.push('--resume', ctx.nativeSessionId);
    }

    const cliModel = this.resolveCliModelArg(ctx.providerId, ctx.modelId);
    if (cliModel) {
      args.push('--model', cliModel);
    }

    args.push('--permission-mode', this.permissionMode);

    if (this.allowedTools && this.allowedTools.length > 0) {
      args.push('--allowedTools', this.allowedTools.join(','));
    }

    if (this.disallowedTools && this.disallowedTools.length > 0) {
      args.push('--disallowedTools', this.disallowedTools.join(','));
    }

    const effectiveMaxTurns = ctx.maxTurns ?? this.maxTurns;
    if (effectiveMaxTurns !== undefined) {
      args.push('--max-turns', String(effectiveMaxTurns));
    }

    if (
      ctx.maxCost !== undefined &&
      (ctx.maxCostCurrency ?? this.currency) === 'USD'
    ) {
      args.push('--max-budget-usd', String(ctx.maxCost));
    }

    if (this.appendSystemPrompt && this.appendSystemPrompt.trim().length > 0) {
      args.push('--append-system-prompt', this.appendSystemPrompt);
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
      asNonEmptyString(event.session_id) ?? asNonEmptyString(event.sessionId);
    if (sessionId) {
      emitter.setNativeSessionId(sessionId);
    }

    const type = asNonEmptyString(event.type);
    if (!type) return;

    if (type === 'system') {
      const subtype = asNonEmptyString(event.subtype) ?? 'event';
      const model = asNonEmptyString(event.model);
      emitter.emit(
        'system',
        `claude ${subtype}${model ? ` (${model})` : ''}${sessionId ? ` [${sessionId}]` : ''}`,
      );
      return;
    }

    if (type === 'assistant') {
      state.turns += 1;
      const msg = asRecord(event.message);
      const usage = asRecord(msg?.usage);
      if (usage) {
        state.inputTokens += asFiniteNumber(usage.input_tokens) ?? 0;
        state.outputTokens += asFiniteNumber(usage.output_tokens) ?? 0;
        state.cacheReadTokens +=
          asFiniteNumber(usage.cache_read_input_tokens) ?? 0;
        state.cacheWriteTokens +=
          asFiniteNumber(usage.cache_creation_input_tokens) ?? 0;
      }

      const content = Array.isArray(msg?.content) ? msg.content : [];
      for (const rawBlock of content) {
        const block = asRecord(rawBlock);
        if (!block) continue;
        const blockType = asNonEmptyString(block.type);
        if (blockType === 'thinking') {
          const thinking = asNonEmptyString(block.thinking);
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
        } else if (blockType === 'tool_use') {
          const toolName = asNonEmptyString(block.name) ?? 'tool';
          emitter.emit('tool_call', `Tool call: ${toolName}`, {
            toolName,
            detail:
              block.input !== undefined
                ? stringifyCompact(block.input)
                : undefined,
          });
        }
      }
      return;
    }

    if (type === 'user') {
      const msg = asRecord(event.message);
      const content = Array.isArray(msg?.content) ? msg.content : [];
      for (const rawBlock of content) {
        const block = asRecord(rawBlock);
        if (!block) continue;
        if (asNonEmptyString(block.type) === 'tool_result') {
          const isError = block.is_error === true;
          const detail =
            block.content !== undefined
              ? stringifyCompact(block.content)
              : undefined;
          emitter.emit(
            'tool_result',
            isError ? 'Tool returned error' : 'Tool completed',
            {
              ...(detail ? { detail } : {}),
              isError,
            },
          );
        }
      }
      return;
    }

    if (type === 'stream_event') {
      const inner = asRecord(event.event);
      const delta = asRecord(inner?.delta);
      const deltaType = asNonEmptyString(delta?.type);
      if (deltaType === 'text_delta') {
        const text = asNonEmptyString(delta?.text);
        if (text) {
          state.textChunks.push(text);
        }
      }
      return;
    }

    if (type === 'result') {
      const subtype = asNonEmptyString(event.subtype) ?? 'success';
      const isError =
        event.is_error === true ||
        (subtype !== 'success' && subtype !== 'completed');

      const resultText = asNonEmptyString(event.result);
      if (resultText) {
        state.summary = resultText;
      }

      const numTurns = asFiniteNumber(event.num_turns);
      if (numTurns !== undefined && numTurns > 0) {
        state.turns = Math.round(numTurns);
      }

      const durationMs = asFiniteNumber(event.duration_ms);
      if (durationMs !== undefined) {
        state.durationMs = durationMs;
      }

      const costUsd =
        asFiniteNumber(event.total_cost_usd) ?? asFiniteNumber(event.cost_usd);
      if (costUsd !== undefined) {
        state.reportedCost = Number(costUsd.toFixed(6));
        state.costUnit = 'USD';
      }

      const usage = asRecord(event.usage);
      if (usage) {
        const inTok = asFiniteNumber(usage.input_tokens);
        const outTok = asFiniteNumber(usage.output_tokens);
        const cacheRead = asFiniteNumber(usage.cache_read_input_tokens);
        const cacheWrite = asFiniteNumber(usage.cache_creation_input_tokens);
        if (inTok !== undefined) state.inputTokens = inTok;
        if (outTok !== undefined) state.outputTokens = outTok;
        if (cacheRead !== undefined) state.cacheReadTokens = cacheRead;
        if (cacheWrite !== undefined) state.cacheWriteTokens = cacheWrite;
      }

      if (isError) {
        state.failed = true;
        const errorsArr = Array.isArray(event.errors)
          ? event.errors.filter((e): e is string => typeof e === 'string')
          : [];
        state.errorMessage =
          errorsArr.join('; ') ||
          resultText ||
          `Claude Code exited with subtype "${subtype}"`;
        emitter.emit('error', state.errorMessage, { isError: true });
      } else {
        emitter.emit(
          'system',
          `claude result: ${subtype}${costUsd !== undefined ? ` ($${costUsd.toFixed(4)})` : ''}`,
        );
      }
      return;
    }

    if (type === 'error') {
      const errObj = asRecord(event.error);
      const message =
        asNonEmptyString(errObj?.message) ??
        asNonEmptyString(event.message) ??
        'Claude Code CLI error';
      state.failed = true;
      state.errorMessage = message;
      emitter.emit('error', message, { isError: true });
    }
  }
}
