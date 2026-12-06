import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { TaskUsage, TraceEvent } from '@agentmesh/shared';
import type {
  AcpAgentCapabilities,
  AcpAgentInfo,
  AcpClientOptions,
  AcpConfigOption,
  AcpDiscoveredModelChoice,
  AcpModelInfo,
  AcpPermissionDecision,
  AcpPermissionHandler,
  AcpPermissionOption,
  AcpPermissionPolicy,
  AcpPermissionRequest,
  AcpPromptResult,
  AcpSelectOption,
  AcpSelectOptionGroup,
  AcpSessionModelsState,
} from './types.js';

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
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCost?: number;
  costUnit?: 'CNY' | 'USD' | 'credits';
  listeners: Set<(event: TraceEvent) => void>;
}

export class AcpRpcError extends Error {
  constructor(
    readonly code: number | string,
    message: string,
    readonly data?: unknown,
  ) {
    super(`ACP RPC error (${String(code)}): ${message}`);
    this.name = 'AcpRpcError';
  }
}

function isOptionGroup(
  item: AcpSelectOption | AcpSelectOptionGroup,
): item is AcpSelectOptionGroup {
  return 'options' in item && Array.isArray(item.options);
}

function normalizePermissionToken(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase().replace(/-/g, '_');
}

/**
 * Matches an unattended policy (`allow-once`, `reject-once`, etc.) against the
 * server-advertised permission options list, supporting both hyphenated (DSH)
 * and snake_case (ACP specification `kind`) conventions.
 */
export function selectPermissionOutcome(
  policy: AcpPermissionPolicy,
  options: readonly AcpPermissionOption[],
): AcpPermissionDecision {
  if (policy === 'cancel') {
    return { outcome: 'cancelled' };
  }

  if (options.length === 0) {
    return { outcome: 'selected', optionId: policy };
  }

  const targetNorm = normalizePermissionToken(policy);
  const fallbackOrder: string[] = [targetNorm];
  if (targetNorm === 'allow_always') fallbackOrder.push('allow_once');
  if (targetNorm === 'allow_once') fallbackOrder.push('allow_always');
  if (targetNorm === 'reject_always') fallbackOrder.push('reject_once');
  if (targetNorm === 'reject_once') fallbackOrder.push('reject_always');

  // 1. Exact optionId match
  const exactId = options.find((opt) => opt.optionId === policy);
  if (exactId) {
    return { outcome: 'selected', optionId: exactId.optionId };
  }

  // 2. Normalized kind or optionId match in preference order
  for (const desired of fallbackOrder) {
    const byKind = options.find(
      (opt) => normalizePermissionToken(opt.kind) === desired,
    );
    if (byKind) {
      return { outcome: 'selected', optionId: byKind.optionId };
    }
    const byId = options.find(
      (opt) => normalizePermissionToken(opt.optionId) === desired,
    );
    if (byId) {
      return { outcome: 'selected', optionId: byId.optionId };
    }
  }

  // 3. Prefix fallback (`allow*` / `reject*`)
  const prefix = targetNorm.startsWith('allow') ? 'allow' : 'reject';
  const byPrefix = options.find(
    (opt) =>
      normalizePermissionToken(opt.kind).startsWith(prefix) ||
      normalizePermissionToken(opt.optionId).startsWith(prefix),
  );
  if (byPrefix) {
    return { outcome: 'selected', optionId: byPrefix.optionId };
  }

  return { outcome: 'cancelled' };
}

/**
 * Extracts normalized model choices from both ACP `configOptions` (`id/category === 'model'`)
 * and ACP `models.availableModels` state.
 */
export function extractAcpModelChoices(input: {
  readonly configOptions?: readonly AcpConfigOption[];
  readonly models?: AcpSessionModelsState;
}): AcpDiscoveredModelChoice[] {
  const out: AcpDiscoveredModelChoice[] = [];
  const seenKeys = new Set<string>();

  const pushChoice = (choice: AcpDiscoveredModelChoice): void => {
    const key = `${choice.providerId ?? ''}::${choice.modelId}::${choice.value}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    out.push(choice);
  };

  // 1. `configOptions` model selector (used by DSH ACP & config-option based ACP agents)
  if (input.configOptions) {
    const modelOpt = input.configOptions.find(
      (opt) => opt.id === 'model' || opt.category === 'model',
    );
    if (modelOpt && Array.isArray(modelOpt.options)) {
      const parseOption = (
        opt: AcpSelectOption,
        fallbackGroup?: string,
      ): void => {
        let providerId = fallbackGroup;
        let modelId = opt.value;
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
          const slashIdx = opt.value.indexOf('/');
          if (!providerId && slashIdx > 0 && slashIdx < opt.value.length - 1) {
            providerId = opt.value.slice(0, slashIdx);
            modelId = opt.value.slice(slashIdx + 1);
          }
        }

        if (!modelId) return;
        pushChoice({
          value: opt.value,
          ...(providerId ? { providerId } : {}),
          modelId,
          name: opt.name || modelId,
          ...(opt.description ? { description: opt.description } : {}),
          source: 'config_option',
          configId: modelOpt.id,
        });
      };

      for (const item of modelOpt.options) {
        if (isOptionGroup(item)) {
          for (const child of item.options) {
            parseOption(child, item.group);
          }
        } else {
          parseOption(item);
        }
      }
    }
  }

  // 2. `models.availableModels` (standard ACP session models list)
  if (input.models && Array.isArray(input.models.availableModels)) {
    for (const item of input.models.availableModels) {
      if (!item.modelId) continue;
      let providerId: string | undefined;
      let modelId = item.modelId;
      const slashIdx = item.modelId.indexOf('/');
      if (slashIdx > 0 && slashIdx < item.modelId.length - 1) {
        providerId = item.modelId.slice(0, slashIdx);
        modelId = item.modelId.slice(slashIdx + 1);
      }
      pushChoice({
        value: item.modelId,
        ...(providerId ? { providerId } : {}),
        modelId,
        name: item.name || item.modelId,
        ...(item.description ? { description: item.description } : {}),
        source: 'session_models',
      });
    }
  }

  return out;
}

export function matchAcpModelChoice(
  choices: readonly AcpDiscoveredModelChoice[],
  providerId: string | undefined,
  modelId: string | undefined,
): AcpDiscoveredModelChoice | undefined {
  if (!modelId || choices.length === 0) return undefined;

  if (providerId) {
    const tupleVal = JSON.stringify([providerId, modelId]);
    const slashVal = `${providerId}/${modelId}`;
    const exact = choices.find(
      (c) =>
        c.value === tupleVal ||
        c.value === slashVal ||
        (c.providerId === providerId && c.modelId === modelId),
    );
    if (exact) return exact;
  }

  const slashIdx = modelId.indexOf('/');
  if (slashIdx > 0 && slashIdx < modelId.length - 1) {
    const p = modelId.slice(0, slashIdx);
    const m = modelId.slice(slashIdx + 1);
    const bySlash = choices.find(
      (c) => (c.providerId === p && c.modelId === m) || c.value === modelId,
    );
    if (bySlash) return bySlash;
  }

  return choices.find((c) => c.modelId === modelId || c.value === modelId);
}

function parseSessionModelsState(raw: unknown): AcpSessionModelsState | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const availableRaw = obj.availableModels;
  if (!Array.isArray(availableRaw)) return undefined;

  const availableModels: AcpModelInfo[] = [];
  for (const item of availableRaw) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    const id =
      typeof m.modelId === 'string'
        ? m.modelId
        : typeof m.id === 'string'
          ? m.id
          : '';
    if (!id) continue;
    availableModels.push({
      modelId: id,
      ...(typeof m.name === 'string' ? { name: m.name } : {}),
      ...(typeof m.description === 'string'
        ? { description: m.description }
        : {}),
    });
  }

  return {
    ...(typeof obj.currentModelId === 'string'
      ? { currentModelId: obj.currentModelId }
      : {}),
    availableModels,
  };
}

function parseFiniteNonNeg(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return undefined;
}

/**
 * Generic Agent Client Protocol (ACP) JSON-RPC 2.0 over stdio NDJSON client.
 * Works with any ACP-compatible CLI agent (DSH ACP, OpenCode ACP, Zed/Goose ACP,
 * Claude/Codex ACP bridges, or custom user ACP servers).
 */
export class AcpClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextId = 1;
  private initialized = false;
  private initPromise: Promise<void> | undefined;
  private stderrLines: string[] = [];
  private readonly pending = new Map<number, PendingRpc>();
  private readonly collectors = new Map<string, SessionCollector>();
  private readonly activeSessions = new Set<string>();
  private readonly permissionPolicy: AcpPermissionPolicy;
  private readonly onPermissionRequest?: AcpPermissionHandler;
  private readonly requestTimeoutMs: number;
  private readonly defaultTurnTimeoutSeconds: number;
  private agentInfo: AcpAgentInfo = {};
  private agentCapabilities: AcpAgentCapabilities = {};

  constructor(private readonly options: AcpClientOptions) {
    this.permissionPolicy = options.permissionPolicy ?? 'reject-once';
    this.onPermissionRequest = options.onPermissionRequest;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 45_000;
    this.defaultTurnTimeoutSeconds = options.defaultTurnTimeoutSeconds ?? 300;
  }

  getAgentInfo(): AcpAgentInfo {
    return this.agentInfo;
  }

  getAgentCapabilities(): AcpAgentCapabilities {
    return this.agentCapabilities;
  }

  getRecentStderr(): readonly string[] {
    return [...this.stderrLines];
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
    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(this.options.spawn.env ?? {}),
    };

    this.stderrLines = [];
    const child = spawn(
      this.options.spawn.command,
      [...(this.options.spawn.args ?? [])],
      {
        env: mergedEnv,
        ...(this.options.spawn.cwd ? { cwd: this.options.spawn.cwd } : {}),
        ...(this.options.spawn.shell !== undefined
          ? { shell: this.options.spawn.shell }
          : {}),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    this.child = child;
    this.initialized = false;

    // Prevent uncaught EPIPE crashes when child exits abruptly on Windows
    child.stdin.on('error', () => {});

    const stdoutRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    stdoutRl.on('line', (line) => {
      this.handleStdoutLine(line);
    });

    const stderrRl = createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderrRl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.stderrLines.push(trimmed);
      if (this.stderrLines.length > 50) {
        this.stderrLines.shift();
      }
    });

    child.on('exit', (code, signal) => {
      this.initialized = false;
      if (this.child === child) {
        this.child = undefined;
      }
      this.activeSessions.clear();
      const tail =
        this.stderrLines.length > 0
          ? ` (stderr: ${this.stderrLines.slice(-4).join(' | ')})`
          : '';
      const err = new Error(
        `ACP process exited (code=${String(code)}, signal=${String(signal)})${tail}`,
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
        protocolVersion: this.options.protocolVersion ?? 1,
        clientInfo: this.options.clientInfo ?? {
          name: 'agentmesh-adapter-acp',
          version: '0.1.0',
        },
        clientCapabilities: this.options.clientCapabilities ?? {},
      },
      this.requestTimeoutMs,
    )) as {
      agentInfo?: AcpAgentInfo;
      agentCapabilities?: AcpAgentCapabilities;
    };

    this.agentInfo = initResp?.agentInfo ?? {};
    this.agentCapabilities = initResp?.agentCapabilities ?? {};
    this.initialized = true;
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (!this.child || this.child.stdin.destroyed || !this.child.stdin.writable) {
      throw new Error('ACP child stdin is not writable');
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
        reject(
          new Error(
            `ACP request "${method}" timed out after ${String(timeoutMs)}ms`,
          ),
        );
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
        const errObj = msg.error as {
          code?: unknown;
          message?: unknown;
          data?: unknown;
        };
        const code =
          typeof errObj.code === 'number' || typeof errObj.code === 'string'
            ? errObj.code
            : 'unknown';
        pending.reject(
          new AcpRpcError(
            code,
            String(errObj.message ?? 'unknown error'),
            errObj.data,
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Incoming server-to-client request (e.g., `session/request_permission`)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'session/request_permission') {
        void this.handlePermissionRequest(
          msg.id,
          (msg.params ?? {}) as Record<string, unknown>,
        );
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
        // Ignore closed pipe
      }
      return;
    }

    // 3. Incoming server notification (`session/update`)
    if (
      msg.method === 'session/update' &&
      msg.params &&
      typeof msg.params === 'object'
    ) {
      this.handleSessionUpdate(msg.params as Record<string, unknown>);
    }
  }

  private async handlePermissionRequest(
    rpcId: unknown,
    params: Record<string, unknown>,
  ): Promise<void> {
    const sessionId =
      typeof params.sessionId === 'string' ? params.sessionId : undefined;
    const rawTool =
      params.toolCall && typeof params.toolCall === 'object'
        ? (params.toolCall as Record<string, unknown>)
        : undefined;
    const rawOptions = Array.isArray(params.options) ? params.options : [];
    const options: AcpPermissionOption[] = [];
    for (const item of rawOptions) {
      if (!item || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      if (typeof o.optionId !== 'string' || !o.optionId) continue;
      options.push({
        optionId: o.optionId,
        ...(typeof o.name === 'string' ? { name: o.name } : {}),
        ...(typeof o.kind === 'string' ? { kind: o.kind } : {}),
      });
    }

    const request: AcpPermissionRequest = {
      ...(sessionId ? { sessionId } : {}),
      ...(rawTool
        ? {
            toolCall: {
              ...(typeof rawTool.toolCallId === 'string'
                ? { toolCallId: rawTool.toolCallId }
                : {}),
              ...(typeof rawTool.title === 'string'
                ? { title: rawTool.title }
                : {}),
              ...(typeof rawTool.kind === 'string' ? { kind: rawTool.kind } : {}),
              ...(rawTool.rawInput !== undefined
                ? { rawInput: rawTool.rawInput }
                : {}),
            },
          }
        : {}),
      options,
    };

    let decision: AcpPermissionDecision;
    try {
      decision = this.onPermissionRequest
        ? await Promise.resolve(this.onPermissionRequest(request))
        : selectPermissionOutcome(this.permissionPolicy, options);
    } catch {
      decision = { outcome: 'cancelled' };
    }

    if (sessionId) {
      const collector = this.getOrCreateCollector(sessionId);
      const toolLabel = request.toolCall?.title ?? request.toolCall?.kind ?? 'tool';
      const outcomeLabel =
        decision.outcome === 'selected'
          ? `selected(${decision.optionId})`
          : 'cancelled';
      this.pushTrace(collector, {
        timestamp: new Date().toISOString(),
        kind: 'system',
        summary: `Permission request for "${toolLabel}": ${outcomeLabel}`,
        ...(request.toolCall?.title ? { toolName: request.toolCall.title } : {}),
      });
    }

    try {
      this.writeMessage({
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          outcome: decision,
        },
      });
    } catch {
      // Process may already be shutting down
    }
  }

  private getOrCreateCollector(sessionId: string): SessionCollector {
    let collector = this.collectors.get(sessionId);
    if (!collector) {
      collector = {
        trace: [],
        nextSeq: 0,
        latestMessageText: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        listeners: new Set(),
      };
      this.collectors.set(sessionId, collector);
    }
    return collector;
  }

  private pushTrace(
    collector: SessionCollector,
    event: Omit<TraceEvent, 'seq'>,
  ): void {
    const full: TraceEvent = { ...event, seq: collector.nextSeq++ };
    collector.trace.push(full);
    if (collector.trace.length > 2_000) {
      collector.trace.shift();
    }
    for (const listener of collector.listeners) {
      try {
        listener(full);
      } catch {
        // Isolate subscriber exceptions
      }
    }
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const sessionId =
      typeof params.sessionId === 'string' ? params.sessionId : '';
    const update = params.update as Record<string, unknown> | undefined;
    if (!sessionId || !update || typeof update !== 'object') return;

    const collector = this.getOrCreateCollector(sessionId);
    const now = new Date().toISOString();
    const kind =
      typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';

    switch (kind) {
      case 'agent_thought_chunk': {
        const content = update.content as
          | { type?: unknown; text?: unknown }
          | undefined;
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
        const content = update.content as
          | { type?: unknown; text?: unknown }
          | undefined;
        const text = typeof content?.text === 'string' ? content.text : '';
        const msgId =
          typeof update.messageId === 'string' ? update.messageId : undefined;
        if (text) {
          if (msgId && collector.lastMessageId && msgId !== collector.lastMessageId) {
            collector.lastMessageId = msgId;
            collector.latestMessageText = text;
          } else {
            if (msgId) collector.lastMessageId = msgId;
            collector.latestMessageText += text;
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
        const title =
          typeof update.title === 'string'
            ? update.title
            : typeof update.kind === 'string'
              ? update.kind
              : 'tool';
        const rawInput =
          update.rawInput !== undefined
            ? JSON.stringify(update.rawInput)
            : undefined;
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
        const status =
          typeof update.status === 'string' ? update.status : 'completed';
        const isError = status === 'failed' || status === 'error';
        let text = '';
        if (Array.isArray(update.content)) {
          const parts: string[] = [];
          for (const item of update.content) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as {
              text?: unknown;
              content?: { text?: unknown };
            };
            if (typeof rec.content?.text === 'string') {
              parts.push(rec.content.text);
            } else if (typeof rec.text === 'string') {
              parts.push(rec.text);
            }
          }
          text = parts.join('\n');
        } else if (update.rawOutput !== undefined) {
          text =
            typeof update.rawOutput === 'string'
              ? update.rawOutput
              : JSON.stringify(update.rawOutput);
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
      case 'plan': {
        const entries = Array.isArray(update.entries) ? update.entries : [];
        if (entries.length > 0) {
          const lines = entries
            .slice(0, 10)
            .map((e) => {
              const obj = e as { content?: unknown; status?: unknown };
              return `[${String(obj.status ?? 'pending')}] ${String(obj.content ?? '')}`;
            })
            .join('; ');
          this.pushTrace(collector, {
            timestamp: now,
            kind: 'system',
            summary: `Agent plan updated (${String(entries.length)} steps)`,
            detail: lines.slice(0, 4_000),
          });
        }
        return;
      }
      case 'usage_update': {
        const inputTok = parseFiniteNonNeg(update.inputTokens);
        const outputTok = parseFiniteNonNeg(update.outputTokens);
        const usedTok = parseFiniteNonNeg(update.used);
        const cacheRead = parseFiniteNonNeg(update.cacheReadTokens);
        const cacheWrite = parseFiniteNonNeg(update.cacheWriteTokens);

        if (inputTok !== undefined) {
          collector.inputTokens = Math.round(inputTok);
        } else if (usedTok !== undefined) {
          collector.inputTokens = Math.round(usedTok);
        }
        if (outputTok !== undefined) {
          collector.outputTokens = Math.round(outputTok);
        }
        if (cacheRead !== undefined) {
          collector.cacheReadTokens = Math.round(cacheRead);
        }
        if (cacheWrite !== undefined) {
          collector.cacheWriteTokens = Math.round(cacheWrite);
        }
        if (update.cost && typeof update.cost === 'object') {
          const costObj = update.cost as { amount?: unknown; currency?: unknown };
          const amt = parseFiniteNonNeg(costObj.amount);
          if (amt !== undefined) {
            collector.estimatedCost = amt;
            if (
              costObj.currency === 'CNY' ||
              costObj.currency === 'USD' ||
              costObj.currency === 'credits'
            ) {
              collector.costUnit = costObj.currency;
            }
          }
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
    readonly models?: AcpSessionModelsState;
  }> {
    await this.ensureConnected();
    const res = (await this.sendRequest('session/new', {
      cwd,
      mcpServers: [],
    })) as {
      sessionId: string;
      configOptions?: AcpConfigOption[];
      models?: unknown;
    };
    this.activeSessions.add(res.sessionId);
    this.getOrCreateCollector(res.sessionId);
    const models = parseSessionModelsState(res.models);
    return {
      sessionId: res.sessionId,
      configOptions: res.configOptions ?? [],
      ...(models ? { models } : {}),
    };
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
  ): Promise<{
    readonly configOptions: readonly AcpConfigOption[];
    readonly models?: AcpSessionModelsState;
  }> {
    await this.ensureConnected();
    if (this.activeSessions.has(sessionId)) {
      return { configOptions: [] };
    }

    try {
      const res = (await this.sendRequest('session/resume', {
        sessionId,
        cwd,
        mcpServers: [],
      })) as { configOptions?: AcpConfigOption[]; models?: unknown };
      this.activeSessions.add(sessionId);
      this.getOrCreateCollector(sessionId);
      const models = parseSessionModelsState(res?.models);
      return {
        configOptions: res?.configOptions ?? [],
        ...(models ? { models } : {}),
      };
    } catch (error) {
      const isMethodNotFound =
        error instanceof AcpRpcError &&
        (error.code === -32601 ||
          error.message.toLowerCase().includes('not found'));
      if (!isMethodNotFound) {
        throw error;
      }
      // Fall back to standard ACP `session/load`
      const res = (await this.sendRequest('session/load', {
        sessionId,
        cwd,
        mcpServers: [],
      })) as { configOptions?: AcpConfigOption[]; models?: unknown };
      this.activeSessions.add(sessionId);
      this.getOrCreateCollector(sessionId);
      const models = parseSessionModelsState(res?.models);
      return {
        configOptions: res?.configOptions ?? [],
        ...(models ? { models } : {}),
      };
    }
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
    return res?.configOptions ?? [];
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    await this.ensureConnected();
    await this.sendRequest('session/set_model', {
      sessionId,
      modelId,
    });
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
    const effectiveTimeoutSec =
      timeoutSeconds && timeoutSeconds > 0
        ? timeoutSeconds
        : this.defaultTurnTimeoutSeconds;
    const timeoutMs = effectiveTimeoutSec * 1_000;

    let timedOut = false;
    const cancelTimer = setTimeout(() => {
      timedOut = true;
      try {
        this.cancel(sessionId);
      } catch {
        // Ignore cancel send errors on closed pipes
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
      )) as {
        stopReason?: string;
        usage?: {
          inputTokens?: number;
          outputTokens?: number;
          cacheReadTokens?: number;
          cacheWriteTokens?: number;
          estimatedCost?: number;
          costUnit?: 'CNY' | 'USD' | 'credits';
        };
      };

      const durationMs = Math.max(0, Date.now() - startedAt);
      const stopReason = timedOut
        ? 'timeout'
        : typeof res?.stopReason === 'string'
          ? res.stopReason
          : 'end_turn';

      const respUsage = res?.usage;
      const inputTokens =
        parseFiniteNonNeg(respUsage?.inputTokens) ?? collector.inputTokens;
      const outputTokens =
        parseFiniteNonNeg(respUsage?.outputTokens) ?? collector.outputTokens;
      const cacheReadTokens =
        parseFiniteNonNeg(respUsage?.cacheReadTokens) ??
        collector.cacheReadTokens;
      const cacheWriteTokens =
        parseFiniteNonNeg(respUsage?.cacheWriteTokens) ??
        collector.cacheWriteTokens;
      const estimatedCost =
        parseFiniteNonNeg(respUsage?.estimatedCost) ?? collector.estimatedCost;
      const costUnit = respUsage?.costUnit ?? collector.costUnit;

      return {
        sessionId,
        stopReason,
        summary: collector.latestMessageText.trim(),
        usage: {
          inputTokens: Math.round(inputTokens),
          outputTokens: Math.round(outputTokens),
          ...(cacheReadTokens > 0
            ? { cacheReadTokens: Math.round(cacheReadTokens) }
            : {}),
          ...(cacheWriteTokens > 0
            ? { cacheWriteTokens: Math.round(cacheWriteTokens) }
            : {}),
          ...(estimatedCost !== undefined ? { estimatedCost } : {}),
          ...(costUnit ? { costUnit } : {}),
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
    try {
      this.sendNotification('session/cancel', { sessionId });
    } catch {
      // Ignore closed pipe
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!this.isRunning() || !this.activeSessions.has(sessionId)) return;
    this.activeSessions.delete(sessionId);
    try {
      await this.sendRequest('session/close', { sessionId }, 5_000);
    } catch {
      // Optional in ACP spec — ignore unsupported/close errors during teardown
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
      // Ignore stdin close errors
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
          // Ignore kill errors
        }
        resolve();
      }, 2_000);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
    });

    if (this.child === child) {
      this.child = undefined;
    }
    this.initialized = false;
  }
}
