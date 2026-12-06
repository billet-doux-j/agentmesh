import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { TaskUsage, TraceEvent } from '@agentmesh/shared';
import type { DshSpawnSpec } from './dsh-cli.js';

export interface AcpSelectOption {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpSelectOptionGroup {
  readonly group: string;
  readonly name: string;
  readonly options: readonly AcpSelectOption[];
}

export interface AcpConfigOption {
  readonly id: string;
  readonly name: string;
  readonly category?: string;
  readonly type: string;
  readonly currentValue?: string;
  readonly options?: readonly (AcpSelectOption | AcpSelectOptionGroup)[];
}

export interface AcpPromptResult {
  readonly sessionId: string;
  readonly stopReason: string;
  readonly summary: string;
  readonly usage: TaskUsage;
  readonly trace: TraceEvent[];
}

export interface DshAcpClientOptions {
  readonly spawnSpec: DshSpawnSpec;
  readonly profile?: string;
  readonly extraArgs?: readonly string[];
  /** Default unattended permission reply when the ACP server asks for tool approval. */
  readonly permissionDecision?: 'reject-once' | 'allow-once';
  readonly requestTimeoutMs?: number;
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface SessionCollector {
  readonly trace: TraceEvent[];
  nextSeq: number;
  lastMessageId?: string;
  latestMessageText: string;
  usageUsedTokens: number;
  listeners: Set<(event: TraceEvent) => void>;
}

function isOptionGroup(
  item: AcpSelectOption | AcpSelectOptionGroup,
): item is AcpSelectOptionGroup {
  return 'options' in item && Array.isArray(item.options);
}

export function flattenModelChoices(
  configOptions: readonly AcpConfigOption[] | undefined,
): Array<{
  readonly value: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly name: string;
  readonly description?: string;
}> {
  if (!configOptions) return [];
  const modelOpt = configOptions.find(
    (opt) => opt.id === 'model' || opt.category === 'model',
  );
  if (!modelOpt || !Array.isArray(modelOpt.options)) return [];

  const flat: Array<{
    readonly value: string;
    readonly providerId?: string;
    readonly modelId?: string;
    readonly name: string;
    readonly description?: string;
  }> = [];

  const pushEntry = (opt: AcpSelectOption, fallbackGroup?: string): void => {
    let providerId = fallbackGroup;
    let modelId: string | undefined;
    try {
      const parsed = JSON.parse(opt.value) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length >= 2 &&
        typeof parsed[0] === 'string' &&
        typeof parsed[1] === 'string'
      ) {
        providerId = parsed[0];
        modelId = parsed[1];
      }
    } catch {
      modelId = opt.value;
    }
    flat.push({
      value: opt.value,
      ...(providerId ? { providerId } : {}),
      ...(modelId ? { modelId } : {}),
      name: opt.name,
      ...(opt.description ? { description: opt.description } : {}),
    });
  };

  for (const item of modelOpt.options) {
    if (isOptionGroup(item)) {
      for (const child of item.options) {
        pushEntry(child, item.group);
      }
    } else {
      pushEntry(item);
    }
  }
  return flat;
}

export function resolveAcpModelOptionValue(
  configOptions: readonly AcpConfigOption[] | undefined,
  providerId: string | undefined,
  modelId: string | undefined,
): string | undefined {
  if (!modelId) return undefined;
  const choices = flattenModelChoices(configOptions);
  if (choices.length === 0) return undefined;

  if (providerId) {
    const exactJson = JSON.stringify([providerId, modelId]);
    const exact = choices.find(
      (c) =>
        c.value === exactJson ||
        (c.providerId === providerId && c.modelId === modelId),
    );
    if (exact) return exact.value;
  }

  const slashIdx = modelId.indexOf('/');
  if (slashIdx > 0) {
    const p = modelId.slice(0, slashIdx);
    const m = modelId.slice(slashIdx + 1);
    const match = choices.find((c) => c.providerId === p && c.modelId === m);
    if (match) return match.value;
  }

  const byModel = choices.find((c) => c.modelId === modelId || c.value === modelId);
  return byModel?.value;
}

/**
 * Standard ACP (JSON-RPC 2.0 over stdio NDJSON) client targeting `dsh --profile acp`.
 * Designed to stay protocol-clean so Phase 3 can reuse it for generic ACP agents.
 */
export class DshAcpClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextId = 1;
  private initialized = false;
  private initPromise: Promise<void> | undefined;
  private stderrLines: string[] = [];
  private readonly pending = new Map<number, PendingRpc>();
  private readonly collectors = new Map<string, SessionCollector>();
  private readonly activeSessions = new Set<string>();
  private readonly permissionDecision: 'reject-once' | 'allow-once';
  private readonly requestTimeoutMs: number;
  private agentInfo: { readonly name?: string; readonly version?: string } = {};

  constructor(private readonly options: DshAcpClientOptions) {
    this.permissionDecision = options.permissionDecision ?? 'reject-once';
    this.requestTimeoutMs = options.requestTimeoutMs ?? 45_000;
  }

  getAgentInfo(): { readonly name?: string; readonly version?: string } {
    return this.agentInfo;
  }

  isRunning(): boolean {
    return (
      this.child !== undefined &&
      this.child.exitCode === null &&
      !this.child.killed
    );
  }

  async ensureConnected(): Promise<void> {
    if (this.initialized && this.isRunning()) {
      return;
    }
    if (this.initPromise) {
      return await this.initPromise;
    }
    this.initPromise = this.connectAndInitialize().finally(() => {
      this.initPromise = undefined;
    });
    return await this.initPromise;
  }

  private async connectAndInitialize(): Promise<void> {
    const args = [
      ...this.options.spawnSpec.baseArgs,
      ...(this.options.profile !== undefined
        ? ['--profile', this.options.profile]
        : ['--profile', 'acp']),
      ...(this.options.extraArgs ?? []),
    ];

    this.stderrLines = [];
    const child = spawn(this.options.spawnSpec.command, args, {
      env: this.options.spawnSpec.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.initialized = false;

    const stdoutRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    stdoutRl.on('line', (line) => {
      this.handleStdoutLine(line);
    });

    const stderrRl = createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderrRl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.stderrLines.push(trimmed);
      if (this.stderrLines.length > 40) {
        this.stderrLines.shift();
      }
    });

    child.on('exit', (code, signal) => {
      this.initialized = false;
      this.child = undefined;
      this.activeSessions.clear();
      const tail =
        this.stderrLines.length > 0
          ? ` (stderr: ${this.stderrLines.slice(-4).join(' | ')})`
          : '';
      const err = new Error(
        `DSH ACP process exited (code=${String(code)}, signal=${String(signal)})${tail}`,
      );
      for (const [id, req] of this.pending.entries()) {
        clearTimeout(req.timer);
        req.reject(err);
        this.pending.delete(id);
      }
    });

    child.on('error', (error) => {
      this.initialized = false;
      for (const [id, req] of this.pending.entries()) {
        clearTimeout(req.timer);
        req.reject(error);
        this.pending.delete(id);
      }
    });

    const initResp = (await this.sendRequest(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'agentmesh-adapter-dsh', version: '0.1.0' },
        clientCapabilities: {},
      },
      this.requestTimeoutMs,
    )) as {
      agentInfo?: { name?: string; version?: string };
    };

    this.agentInfo = initResp?.agentInfo ?? {};
    this.initialized = true;
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) {
      throw new Error('DSH ACP stdin is not writable');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request "${method}" timed out after ${String(timeoutMs)}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.writeMessage({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private sendNotification(
    method: string,
    params: Record<string, unknown>,
  ): void {
    this.writeMessage({ jsonrpc: '2.0', method, params });
  }

  private handleStdoutLine(rawLine: string): void {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) {
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // 1. Response to an outgoing client request
    if (
      msg.id !== undefined &&
      msg.method === undefined &&
      typeof msg.id === 'number'
    ) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: unknown; message?: unknown };
        pending.reject(
          new Error(
            `ACP RPC error (${String(errObj.code ?? 'unknown')}): ${String(errObj.message ?? 'unknown error')}`,
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Incoming server-to-client request (e.g., session/request_permission)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'session/request_permission') {
        try {
          this.writeMessage({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              outcome: {
                outcome: 'selected',
                optionId: this.permissionDecision,
              },
            },
          });
        } catch {
          // Process may already be shutting down.
        }
        return;
      }
      try {
        this.writeMessage({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32601,
            message: `Unsupported client method: ${msg.method}`,
          },
        });
      } catch {
        // Ignore write error on closed pipe.
      }
      return;
    }

    // 3. Incoming notification (`session/update`)
    if (
      msg.method === 'session/update' &&
      msg.params &&
      typeof msg.params === 'object'
    ) {
      this.handleSessionUpdate(msg.params as Record<string, unknown>);
    }
  }

  private getOrCreateCollector(sessionId: string): SessionCollector {
    let collector = this.collectors.get(sessionId);
    if (!collector) {
      collector = {
        trace: [],
        nextSeq: 0,
        latestMessageText: '',
        usageUsedTokens: 0,
        listeners: new Set(),
      };
      this.collectors.set(sessionId, collector);
    }
    return collector;
  }

  private pushTrace(collector: SessionCollector, event: Omit<TraceEvent, 'seq'>): void {
    const full: TraceEvent = { ...event, seq: collector.nextSeq++ };
    collector.trace.push(full);
    if (collector.trace.length > 2_000) {
      collector.trace.shift();
    }
    for (const listener of collector.listeners) {
      try {
        listener(full);
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const update = params.update as Record<string, unknown> | undefined;
    if (!sessionId || !update || typeof update !== 'object') return;

    const collector = this.getOrCreateCollector(sessionId);
    const now = new Date().toISOString();
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';

    switch (kind) {
      case 'agent_thought_chunk': {
        const content = update.content as { type?: unknown; text?: unknown } | undefined;
        const text = typeof content?.text === 'string' ? content.text : '';
        if (text) {
          this.pushTrace(collector, {
            timestamp: now,
            kind: 'thought',
            summary: text.slice(0, 180),
            detail: text.slice(0, 4_000),
          });
        }
        return;
      }
      case 'agent_message_chunk': {
        const content = update.content as { type?: unknown; text?: unknown } | undefined;
        const text = typeof content?.text === 'string' ? content.text : '';
        const msgId = typeof update.messageId === 'string' ? update.messageId : undefined;
        if (text) {
          if (msgId && msgId === collector.lastMessageId) {
            collector.latestMessageText += text;
          } else {
            collector.lastMessageId = msgId;
            collector.latestMessageText = text;
          }
          this.pushTrace(collector, {
            timestamp: now,
            kind: 'message',
            summary: text.slice(0, 240),
            detail: text.slice(0, 4_000),
          });
        }
        return;
      }
      case 'tool_call': {
        const title = typeof update.title === 'string' ? update.title : 'tool';
        const rawInput =
          update.rawInput !== undefined ? JSON.stringify(update.rawInput) : undefined;
        this.pushTrace(collector, {
          timestamp: now,
          kind: 'tool_call',
          toolName: title,
          summary: `Tool call: ${title}`,
          ...(rawInput ? { detail: rawInput.slice(0, 4_000) } : {}),
        });
        return;
      }
      case 'tool_call_update': {
        const status = typeof update.status === 'string' ? update.status : 'completed';
        const isError = status === 'failed';
        let text = '';
        if (Array.isArray(update.content)) {
          const parts: string[] = [];
          for (const item of update.content) {
            const c = (item as { content?: { text?: unknown } })?.content;
            if (typeof c?.text === 'string') parts.push(c.text);
          }
          text = parts.join('\n');
        }
        this.pushTrace(collector, {
          timestamp: now,
          kind: 'tool_result',
          summary: isError
            ? `Tool failed: ${text.slice(0, 160) || 'error'}`
            : `Tool completed: ${text.slice(0, 160) || 'ok'}`,
          ...(text ? { detail: text.slice(0, 4_000) } : {}),
          isError,
        });
        return;
      }
      case 'usage_update': {
        const used = typeof update.used === 'number' ? update.used : undefined;
        if (used !== undefined && Number.isFinite(used) && used >= 0) {
          collector.usageUsedTokens = Math.round(used);
        }
        return;
      }
      default:
        return;
    }
  }

  async newSession(cwd: string): Promise<{
    readonly sessionId: string;
    readonly configOptions: readonly AcpConfigOption[];
  }> {
    await this.ensureConnected();
    const res = (await this.sendRequest('session/new', {
      cwd,
      mcpServers: [],
    })) as {
      sessionId: string;
      configOptions?: AcpConfigOption[];
    };
    this.activeSessions.add(res.sessionId);
    this.getOrCreateCollector(res.sessionId);
    return {
      sessionId: res.sessionId,
      configOptions: res.configOptions ?? [],
    };
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
  ): Promise<{ readonly configOptions: readonly AcpConfigOption[] }> {
    await this.ensureConnected();
    if (this.activeSessions.has(sessionId)) {
      return { configOptions: [] };
    }
    const res = (await this.sendRequest('session/resume', {
      sessionId,
      cwd,
      mcpServers: [],
    })) as { configOptions?: AcpConfigOption[] };
    this.activeSessions.add(sessionId);
    this.getOrCreateCollector(sessionId);
    return { configOptions: res.configOptions ?? [] };
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<readonly AcpConfigOption[]> {
    await this.ensureConnected();
    const res = (await this.sendRequest('session/set_config_option', {
      sessionId,
      configId,
      value,
    })) as { configOptions?: AcpConfigOption[] };
    return res.configOptions ?? [];
  }

  onSessionEvent(
    sessionId: string,
    listener: (event: TraceEvent) => void,
  ): () => void {
    const collector = this.getOrCreateCollector(sessionId);
    collector.listeners.add(listener);
    return () => {
      collector.listeners.delete(listener);
    };
  }

  getTraceEvents(sessionId: string): readonly TraceEvent[] {
    return this.collectors.get(sessionId)?.trace ?? [];
  }

  async prompt(
    sessionId: string,
    promptText: string,
    timeoutSeconds?: number,
  ): Promise<AcpPromptResult> {
    await this.ensureConnected();
    const collector = this.getOrCreateCollector(sessionId);
    collector.lastMessageId = undefined;
    collector.latestMessageText = '';
    const startedAt = Date.now();
    const timeoutMs =
      timeoutSeconds && timeoutSeconds > 0
        ? timeoutSeconds * 1_000
        : 180_000;

    let timedOut = false;
    const cancelTimer = setTimeout(() => {
      timedOut = true;
      try {
        this.cancel(sessionId);
      } catch {
        // Ignore cancel send error if already exited.
      }
    }, timeoutMs);

    try {
      const res = (await this.sendRequest(
        'session/prompt',
        {
          sessionId,
          prompt: [{ type: 'text', text: promptText }],
        },
        timeoutMs + 10_000,
      )) as { stopReason?: string };

      const durationMs = Math.max(0, Date.now() - startedAt);
      const stopReason = timedOut
        ? 'timeout'
        : typeof res?.stopReason === 'string'
          ? res.stopReason
          : 'end_turn';

      return {
        sessionId,
        stopReason,
        summary: collector.latestMessageText.trim(),
        usage: {
          inputTokens: collector.usageUsedTokens,
          outputTokens: 0,
          turns: 1,
          durationMs,
        },
        trace: [...collector.trace],
      };
    } finally {
      clearTimeout(cancelTimer);
    }
  }

  cancel(sessionId: string): void {
    if (!this.isRunning()) return;
    this.sendNotification('session/cancel', { sessionId });
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!this.isRunning() || !this.activeSessions.has(sessionId)) return;
    this.activeSessions.delete(sessionId);
    try {
      await this.sendRequest('session/close', { sessionId }, 5_000);
    } catch {
      // Ignore close failure during teardown.
    }
  }

  async dispose(): Promise<void> {
    const child = this.child;
    if (!child) return;

    for (const sid of [...this.activeSessions]) {
      await this.closeSession(sid);
    }

    try {
      child.stdin.end();
    } catch {
      // Ignore stdin close errors.
    }

    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Ignore kill errors.
        }
        resolve();
      }, 2_000);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
    });

    this.child = undefined;
    this.initialized = false;
  }
}
