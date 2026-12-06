import type { WorkerKind } from '@agentmesh/shared';
import {
  BaseCliWorkerAdapter,
  type CliEventEmitter,
  type CliTurnContext,
  type CliTurnInvocation,
  type CliTurnState,
} from './base-cli-adapter.js';
import type {
  CliModelCatalogEntry,
  CodexSandboxMode,
  CodexWorkerAdapterOptions,
} from './types.js';

export const DEFAULT_CODEX_MODELS: readonly CliModelCatalogEntry[] = [
  {
    providerId: 'openai',
    modelId: 'gpt-5-codex',
    displayName: 'GPT-5 Codex',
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
      inputPerMillion: 1.25,
      outputPerMillion: 10,
      cacheReadPerMillion: 0.125,
    },
  },
  {
    providerId: 'openai',
    modelId: 'gpt-5.3-codex',
    displayName: 'GPT-5.3 Codex',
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
    ],
    pricing: {
      inputPerMillion: 2.5,
      outputPerMillion: 15,
      cacheReadPerMillion: 0.25,
    },
  },
  {
    providerId: 'openai',
    modelId: 'gpt-5-mini',
    displayName: 'GPT-5 Mini',
    costTier: 'low',
    qualityTier: 3,
    tags: ['coding', 'refactor', 'test', 'docs', 'fast', 'lint'],
    pricing: {
      inputPerMillion: 0.25,
      outputPerMillion: 2,
      cacheReadPerMillion: 0.025,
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

/**
 * `WorkerAdapter` for OpenAI Codex CLI (`codex exec --json` / `codex exec resume --json`).
 * Verified against Codex CLI v0.172+ flags: passes prompts over stdin (`-`) for safe
 * Windows execution, supports sandbox isolation (`read-only` / `workspace-write` /
 * `danger-full-access`), thread resumption, JSONL trace normalization, and token/cost tracking.
 */
export class CodexWorkerAdapter extends BaseCliWorkerAdapter {
  readonly kind: WorkerKind = 'codex';

  private readonly sandboxMode: CodexSandboxMode;
  private readonly skipGitRepoCheck: boolean;
  private readonly ephemeral: boolean;
  private readonly profile?: string;
  private readonly configOverrides: readonly string[];
  private readonly dangerouslyBypassApprovalsAndSandbox: boolean;

  constructor(options: CodexWorkerAdapterOptions) {
    super(options, {
      command: 'codex',
      defaultProviderId: 'openai',
      defaultModels: DEFAULT_CODEX_MODELS,
      versionArgs: ['--version'],
    });
    this.sandboxMode = options.sandboxMode ?? 'workspace-write';
    this.skipGitRepoCheck = options.skipGitRepoCheck ?? true;
    this.ephemeral = options.ephemeral ?? false;
    this.profile = options.profile;
    this.configOverrides = options.configOverrides ?? [];
    this.dangerouslyBypassApprovalsAndSandbox =
      options.dangerouslyBypassApprovalsAndSandbox ?? false;
  }

  protected getSessionPrefix(): string {
    return 'codex';
  }

  protected buildTurnInvocation(ctx: CliTurnContext): CliTurnInvocation {
    const cliModel = this.resolveCliModelArg(ctx.providerId, ctx.modelId);

    if (ctx.isResume && ctx.nativeSessionId) {
      const args: string[] = ['exec', 'resume', '--json'];
      if (cliModel) {
        args.push('-m', cliModel);
      }
      if (this.skipGitRepoCheck) {
        args.push('--skip-git-repo-check');
      }
      if (this.ephemeral) {
        args.push('--ephemeral');
      }
      for (const override of this.configOverrides) {
        args.push('-c', override);
      }
      if (this.dangerouslyBypassApprovalsAndSandbox) {
        args.push('--dangerously-bypass-approvals-and-sandbox');
      }
      args.push(ctx.nativeSessionId, '-');
      return {
        args,
        stdinText: ctx.promptText,
      };
    }

    const args: string[] = [
      'exec',
      '--json',
      '--color',
      'never',
      '-C',
      ctx.workspacePath,
    ];
    if (this.dangerouslyBypassApprovalsAndSandbox) {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else {
      args.push('-s', this.sandboxMode);
    }
    if (cliModel) {
      args.push('-m', cliModel);
    }
    if (this.skipGitRepoCheck) {
      args.push('--skip-git-repo-check');
    }
    if (this.ephemeral) {
      args.push('--ephemeral');
    }
    if (this.profile) {
      args.push('-p', this.profile);
    }
    for (const override of this.configOverrides) {
      args.push('-c', override);
    }
    args.push('-');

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
    const type = asNonEmptyString(event.type);
    if (!type) return;

    if (type === 'thread.started') {
      const threadId =
        asNonEmptyString(event.thread_id) ?? asNonEmptyString(event.threadId);
      if (threadId) {
        emitter.setNativeSessionId(threadId);
      }
      emitter.emit(
        'system',
        `codex thread started${threadId ? ` [${threadId}]` : ''}`,
      );
      return;
    }

    if (type === 'turn.started') {
      state.turns += 1;
      emitter.emit('system', `codex turn ${String(state.turns)} started`);
      return;
    }

    if (
      type === 'item.started' ||
      type === 'item.updated' ||
      type === 'item.completed'
    ) {
      const item = asRecord(event.item);
      if (!item) return;
      const itemType = asNonEmptyString(item.type);
      if (!itemType) return;

      if (itemType === 'reasoning' && type === 'item.completed') {
        const text = asNonEmptyString(item.text);
        if (text) {
          emitter.emit('thought', text.slice(0, 300), { detail: text });
        }
        return;
      }

      if (itemType === 'agent_message' && type === 'item.completed') {
        const text = asNonEmptyString(item.text);
        if (text) {
          state.textChunks.push(text);
          state.summary = text;
          emitter.emit('message', text.slice(0, 300), { detail: text });
        }
        return;
      }

      if (itemType === 'command_execution') {
        const command = asNonEmptyString(item.command) ?? 'shell command';
        if (type === 'item.started') {
          emitter.emit('tool_call', `Command: ${command}`, {
            toolName: 'shell',
            detail: command,
          });
        } else if (type === 'item.completed') {
          const exitCode =
            typeof item.exit_code === 'number' ? item.exit_code : undefined;
          const isError =
            (exitCode !== undefined && exitCode !== 0) ||
            item.status === 'failed';
          const output =
            asNonEmptyString(item.aggregated_output) ??
            asNonEmptyString(item.output);
          emitter.emit(
            'tool_result',
            `Command exited${exitCode !== undefined ? ` (${String(exitCode)})` : ''}: ${command}`,
            {
              toolName: 'shell',
              ...(output ? { detail: output.slice(0, 2000) } : {}),
              isError,
            },
          );
        }
        return;
      }

      if (itemType === 'file_change' && type === 'item.completed') {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const paths = changes
          .map((c) => asRecord(c))
          .map((c) =>
            c
              ? `${asNonEmptyString(c.kind) ?? 'update'}:${asNonEmptyString(c.path) ?? ''}`
              : '',
          )
          .filter((s) => s.length > 0);
        const isError = item.status === 'failed';
        emitter.emit(
          'tool_result',
          paths.length > 0
            ? `File changes: ${paths.join(', ')}`
            : 'File change applied',
          {
            toolName: 'file_change',
            isError,
          },
        );
        return;
      }

      if (itemType === 'mcp_tool_call') {
        const toolName =
          asNonEmptyString(item.tool) ??
          asNonEmptyString(item.server) ??
          'mcp_tool';
        if (type === 'item.started') {
          emitter.emit('tool_call', `MCP tool: ${toolName}`, { toolName });
        } else if (type === 'item.completed') {
          const isError = item.status === 'failed' || item.error !== undefined;
          emitter.emit(
            'tool_result',
            `MCP tool ${isError ? 'failed' : 'completed'}: ${toolName}`,
            { toolName, isError },
          );
        }
        return;
      }

      if (itemType === 'web_search' && type === 'item.completed') {
        const query = asNonEmptyString(item.query) ?? 'web search';
        emitter.emit('tool_call', `Web search: ${query}`, {
          toolName: 'web_search',
        });
        return;
      }

      if (itemType === 'error') {
        const msg = asNonEmptyString(item.message) ?? 'Codex item error';
        emitter.emit('error', msg, { isError: true });
      }
      return;
    }

    if (type === 'turn.completed') {
      const usage = asRecord(event.usage);
      if (usage) {
        state.inputTokens += asFiniteNumber(usage.input_tokens) ?? 0;
        state.cacheReadTokens +=
          asFiniteNumber(usage.cached_input_tokens) ?? 0;
        state.outputTokens += asFiniteNumber(usage.output_tokens) ?? 0;
      }
      const costUsd =
        asFiniteNumber(event.cost_usd) ?? asFiniteNumber(event.total_cost_usd);
      if (costUsd !== undefined) {
        state.reportedCost = Number(
          ((state.reportedCost ?? 0) + costUsd).toFixed(6),
        );
        state.costUnit = 'USD';
      }
      emitter.emit(
        'system',
        `codex turn completed (in=${String(state.inputTokens)}, out=${String(state.outputTokens)})`,
      );
      return;
    }

    if (type === 'turn.failed' || type === 'error') {
      const errObj = asRecord(event.error);
      const message =
        asNonEmptyString(errObj?.message) ??
        asNonEmptyString(event.message) ??
        'Codex CLI turn failed';
      state.failed = true;
      state.errorMessage = message;
      emitter.emit('error', message, { isError: true });
    }
  }
}
