import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { TaskUsage, TraceEvent } from '@agentmesh/shared';
import type { DshSpawnSpec } from './dsh-cli.js';

export interface HeadlessRunOptions {
  readonly spawnSpec: DshSpawnSpec;
  readonly cwd: string;
  readonly prompt: string;
  readonly sessionId?: string;
  readonly permissionMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  readonly patchFiles?: readonly string[];
  readonly timeoutSeconds?: number;
  readonly onEvent?: (event: TraceEvent) => void;
}

export interface HeadlessRunOutcome {
  readonly sessionId: string;
  readonly ok: boolean;
  readonly cancelled: boolean;
  readonly summary: string;
  readonly error?: string;
  readonly usage: TaskUsage;
  readonly trace: TraceEvent[];
}

export interface HeadlessRunningProcess {
  readonly promise: Promise<HeadlessRunOutcome>;
  cancel(): void;
}

/**
 * Second-tier one-shot fallback executor using `dsh --profile headless --json`.
 * Parses the official NDJSON event stream (`dsh-headless/src/json-stream.ts`).
 */
export function runDshHeadlessJson(
  options: HeadlessRunOptions,
): HeadlessRunningProcess {
  const args = [
    ...options.spawnSpec.baseArgs,
    '--profile',
    'headless',
    ...(options.patchFiles ?? []).flatMap((p) => ['--patch', p]),
    '--json',
    '--permission-mode',
    options.permissionMode ?? 'workspace-write',
    '--approval-policy',
    'never',
    ...(options.sessionId ? ['--session-id', options.sessionId] : []),
    options.prompt,
  ];

  const startedAt = Date.now();
  let cancelled = false;
  let timedOut = false;

  const child = spawn(options.spawnSpec.command, args, {
    cwd: options.cwd,
    env: options.spawnSpec.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const trace: TraceEvent[] = [];
  let nextSeq = 0;
  let observedSessionId = options.sessionId ?? '';
  let finalText = '';
  let lastText = '';
  let errorMessage: string | undefined;
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let finalReasonKind: string | undefined;
  const stderrLines: string[] = [];

  const pushTrace = (event: Omit<TraceEvent, 'seq'>): void => {
    const full: TraceEvent = { ...event, seq: nextSeq++ };
    trace.push(full);
    options.onEvent?.(full);
  };

  const stdoutRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  stdoutRl.on('line', (rawLine) => {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const now = new Date().toISOString();
    const type = typeof obj.type === 'string' ? obj.type : '';

    switch (type) {
      case 'session': {
        if (typeof obj.sessionId === 'string' && obj.sessionId) {
          observedSessionId = obj.sessionId;
        }
        pushTrace({
          timestamp: now,
          kind: 'system',
          summary: `Headless session started (${observedSessionId})`,
        });
        return;
      }
      case 'status': {
        const phase = typeof obj.phase === 'string' ? obj.phase : '';
        if (phase === 'step_end' && obj.usage && typeof obj.usage === 'object') {
          const u = obj.usage as Record<string, unknown>;
          if (typeof u.inputTokens === 'number') inputTokens += u.inputTokens;
          if (typeof u.outputTokens === 'number') outputTokens += u.outputTokens;
          if (typeof u.cacheReadTokens === 'number') {
            cacheReadTokens = (cacheReadTokens ?? 0) + u.cacheReadTokens;
          }
          if (typeof u.cacheWriteTokens === 'number') {
            cacheWriteTokens = (cacheWriteTokens ?? 0) + u.cacheWriteTokens;
          }
        }
        if (phase === 'turn_end') {
          turns += 1;
        }
        return;
      }
      case 'thinking': {
        const text = typeof obj.text === 'string' ? obj.text : '';
        if (text) {
          pushTrace({
            timestamp: now,
            kind: 'thought',
            summary: text.slice(0, 180),
            detail: text.slice(0, 4_000),
          });
        }
        return;
      }
      case 'text': {
        const text = typeof obj.text === 'string' ? obj.text : '';
        if (text) {
          lastText = text;
          pushTrace({
            timestamp: now,
            kind: 'message',
            summary: text.slice(0, 240),
            detail: text.slice(0, 4_000),
          });
        }
        return;
      }
      case 'tool_call': {
        const tool = typeof obj.tool === 'string' ? obj.tool : 'tool';
        const input = obj.input !== undefined ? JSON.stringify(obj.input) : undefined;
        pushTrace({
          timestamp: now,
          kind: 'tool_call',
          toolName: tool,
          summary: `Tool call: ${tool}`,
          ...(input ? { detail: input.slice(0, 4_000) } : {}),
        });
        return;
      }
      case 'tool_result': {
        const isError = obj.status === 'error';
        const result = typeof obj.result === 'string' ? obj.result : '';
        pushTrace({
          timestamp: now,
          kind: 'tool_result',
          summary: isError
            ? `Tool error: ${result.slice(0, 160)}`
            : `Tool result: ${result.slice(0, 160)}`,
          ...(result ? { detail: result.slice(0, 4_000) } : {}),
          isError,
        });
        return;
      }
      case 'final': {
        if (typeof obj.sessionId === 'string' && obj.sessionId) {
          observedSessionId = obj.sessionId;
        }
        if (typeof obj.text === 'string') {
          finalText = obj.text;
        }
        const reason = obj.reason as { kind?: unknown; error?: { message?: unknown } } | null | undefined;
        if (reason && typeof reason.kind === 'string') {
          finalReasonKind = reason.kind;
          if (reason.kind === 'error' && typeof reason.error?.message === 'string') {
            errorMessage = reason.error.message;
          }
        }
        return;
      }
      case 'error': {
        const msg = typeof obj.message === 'string' ? obj.message : 'Headless error';
        errorMessage = msg;
        pushTrace({
          timestamp: now,
          kind: 'error',
          summary: msg.slice(0, 240),
          detail: msg,
          isError: true,
        });
        return;
      }
      default:
        return;
    }
  });

  const stderrRl = createInterface({ input: child.stderr, crlfDelay: Infinity });
  stderrRl.on('line', (line) => {
    const t = line.trim();
    if (t) {
      stderrLines.push(t);
      if (stderrLines.length > 30) stderrLines.shift();
    }
  });

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  if (options.timeoutSeconds && options.timeoutSeconds > 0) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // Ignore kill error.
      }
    }, options.timeoutSeconds * 1_000);
  }

  const promise = new Promise<HeadlessRunOutcome>((resolve) => {
    const finish = (exitCode: number | null, spawnErr?: Error): void => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      const durationMs = Math.max(0, Date.now() - startedAt);
      const summary = (finalText || lastText).trim();
      const ok =
        !cancelled &&
        !timedOut &&
        !spawnErr &&
        exitCode === 0 &&
        (finalReasonKind === undefined || finalReasonKind === 'completed') &&
        !errorMessage;

      const resolvedError = spawnErr
        ? spawnErr.message
        : timedOut
          ? `Headless task timed out after ${String(options.timeoutSeconds)}s`
          : cancelled
            ? 'Headless task cancelled'
            : errorMessage ??
              (!ok
                ? stderrLines.slice(-4).join(' | ') ||
                  `DSH headless exited with code ${String(exitCode)}`
                : undefined);

      resolve({
        sessionId: observedSessionId || `headless-${String(startedAt)}`,
        ok,
        cancelled,
        summary,
        ...(resolvedError ? { error: resolvedError } : {}),
        usage: {
          inputTokens,
          outputTokens,
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
          ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
          turns: Math.max(turns, ok ? 1 : 0),
          durationMs,
        },
        trace,
      });
    };

    child.once('error', (err) => finish(null, err));
    child.once('exit', (code) => finish(code));
  });

  return {
    promise,
    cancel(): void {
      cancelled = true;
      try {
        child.kill();
      } catch {
        // Ignore kill error.
      }
    },
  };
}
