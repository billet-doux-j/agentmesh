import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BridgeCancelResponseSchema,
  BridgeHealthResponseSchema,
  BridgeModelsResponseSchema,
  BridgeQuotasResponseSchema,
  BridgeTaskStatusResponseSchema,
  BridgeTraceResponseSchema,
} from '@agentmesh/shared';
import {
  apply,
  name as pluginName,
  startBridgeServer,
  validateWorkspacePath,
  verifyBearerToken,
  type BridgeServerHandle,
  type DshAgent,
  type DshAgentHandle,
  type DshAgentRegistry,
  type DshContext,
  type DshLlmService,
  type DshModelSelection,
  type DshSession,
  type DshSessionEvent,
  type DshSessionsService,
  type DshUserMessage,
} from '../src/index.js';

interface FakeHarness {
  ctx: DshContext;
  llm: DshLlmService;
  agents: DshAgentRegistry;
  sessions: DshSessionsService;
  services: Map<string, unknown>;
  createdSessions: Map<
    string,
    {
      session: DshSession;
      appended: Array<{ type: string; data: Record<string, unknown> }>;
      messages: DshUserMessage[];
      selectedModels: DshModelSelection[];
      cancelCauses: unknown[];
      flushed: number;
      presetMounted?: string;
    }
  >;
  emit: (event: string, ...args: unknown[]) => void;
  setNextTurnBehavior: (
    fn: (
      agent: DshAgent,
      msg: DshUserMessage,
      emit: (event: string, ...args: unknown[]) => void,
    ) => Promise<void>,
  ) => void;
}

function createFakeHarness(): FakeHarness {
  const listeners = new Map<string, Set<(...args: any[]) => any>>();
  const services = new Map<string, unknown>();
  const liveAgents = new Map<string, DshAgent>();
  const createdSessions = new Map<
    string,
    {
      session: DshSession;
      appended: Array<{ type: string; data: Record<string, unknown> }>;
      messages: DshUserMessage[];
      selectedModels: DshModelSelection[];
      cancelCauses: unknown[];
      flushed: number;
      presetMounted?: string;
    }
  >();

  let turnBehavior: (
    agent: DshAgent,
    msg: DshUserMessage,
    emit: (event: string, ...args: unknown[]) => void,
  ) => Promise<void> = async (agent, msg, emit) => {
    const promptText = msg.content[0]?.text ?? '';
    emit('session/event', agent.session, {
      type: 'turn/start',
      time: Date.now(),
      data: { turn: 1 },
    });
    emit('session/event', agent.session, {
      type: 'tool/call',
      time: Date.now(),
      data: { callId: 'c1', name: 'fs_list', arguments: '{"path":"."}' },
    });
    emit('session/event', agent.session, {
      type: 'tool/result',
      surfaceOp: 'append',
      time: Date.now(),
      data: {
        message: {
          toolCallId: 'c1',
          isError: false,
          content: [{ type: 'text', text: 'README.md' }],
        },
      },
    });
    // Compaction replay without surfaceOp: 'append' should be ignored
    emit('session/event', agent.session, {
      type: 'tool/result',
      surfaceOp: 'replace',
      time: Date.now(),
      data: {
        message: {
          toolCallId: 'c1',
          isError: false,
          content: [{ type: 'text', text: 'DUPLICATE_FROM_COMPACTION' }],
        },
      },
    });
    emit('session/event', agent.session, {
      type: 'assistant/message',
      time: Date.now(),
      data: {
        message: {
          content: [
            { type: 'reasoning', text: 'Inspecting workspace files.' },
            { type: 'text', text: `Echo(${agent.model.current()?.model}): ${promptText}` },
          ],
        },
        usage: {
          inputTokens: 120,
          outputTokens: 45,
          cacheReadTokens: 20,
        },
      },
    });
    emit('session/event', agent.session, {
      type: 'turn/end',
      time: Date.now(),
      data: { turn: 1, reason: { kind: 'completed' } },
    });
  };

  const emit = (event: string, ...args: unknown[]): void => {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      fn(...args);
    }
  };

  const ctx: DshContext = {
    get(serviceName: string): any {
      return services.get(serviceName);
    },
    inject(_deps, callback) {
      void callback(ctx);
    },
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
      };
    },
    effect(callback) {
      void callback();
      return () => {};
    },
  };

  const llm: DshLlmService = {
    listProviders() {
      return [
        { id: 'deepseek-account', name: 'DeepSeek Account' },
        { id: 'deepseek-official', name: 'DeepSeek Official API' },
        { id: 'workbuddy', name: 'WorkBuddy CN' },
        { id: 'broken-provider', name: 'Broken Provider' },
      ];
    },
    async listModels(provider: string) {
      if (provider === 'deepseek-account' || provider === 'deepseek-official') {
        return [
          {
            id: 'deepseek-chat',
            name: 'DeepSeek Chat',
            description: 'Fast coding model',
            inputModalities: ['text'],
          },
          {
            id: 'deepseek-reasoner',
            name: 'DeepSeek Reasoner',
            inputModalities: ['text'],
          },
        ];
      }
      if (provider === 'workbuddy') {
        return [
          {
            id: 'deepseek-v4.1-flash',
            name: 'DeepSeek-V4.1-Flash',
            inputModalities: ['text', 'image'],
          },
          {
            id: 'hy4flash-free',
            name: 'Hy4 flash',
            inputModalities: ['text', 'image'],
          },
        ];
      }
      throw new Error('simulated provider outage');
    },
    async resolveModelInfo(provider: string, model: string) {
      if (provider === 'workbuddy') {
        return {
          context: { contextWindow: 1_000_000 },
          defaultMaxTokens: 128_000,
          inputModalities: ['text', 'image'],
          reasoning: {
            efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
            defaultEffort: 'high',
          },
        };
      }
      return {
        context: { contextWindow: 128_000 },
        defaultMaxTokens: 8_192,
        inputModalities: ['text'],
        ...(model.includes('reasoner')
          ? { reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } }
          : {}),
      };
    },
  };

  const buildAgent = (
    sessionId: string,
    cwd: string | undefined,
    initialSelection: DshModelSelection,
    agentPreset?: string,
  ): DshAgentHandle => {
    const appended: Array<{ type: string; data: Record<string, unknown> }> = [];
    const messages: DshUserMessage[] = [];
    const selectedModels: DshModelSelection[] = [initialSelection];
    const cancelCauses: unknown[] = [];
    let currentSelection = initialSelection;
    let status: 'idle' | 'running' = 'idle';
    let idlePromise: Promise<void> = Promise.resolve();
    let seq = 0;

    const session: DshSession = {
      id: sessionId,
      get seq() {
        return seq;
      },
      header: {
        id: sessionId,
        ...(cwd ? { cwd } : {}),
        ...(agentPreset ? { agentPreset } : {}),
      },
      append(type, data) {
        seq += 1;
        appended.push({ type, data });
      },
      requestHeader() {
        return { config: currentSelection };
      },
    };

    const agent: DshAgent = {
      id: sessionId,
      get status() {
        return status;
      },
      session,
      model: {
        current: () => currentSelection,
        select(sel) {
          currentSelection = { ...sel };
          selectedModels.push({ ...sel });
        },
      },
      followup(msg) {
        messages.push(msg);
        status = 'running';
        idlePromise = (async () => {
          try {
            await turnBehavior(agent, msg, emit);
          } finally {
            status = 'idle';
          }
        })();
      },
      async whenIdle() {
        await idlePromise;
      },
      cancel(cause) {
        cancelCauses.push(cause);
      },
    };

    createdSessions.set(sessionId, {
      session,
      appended,
      messages,
      selectedModels,
      cancelCauses,
      flushed: 0,
    });
    liveAgents.set(sessionId, agent);

    return {
      agent,
      dispose() {
        liveAgents.delete(sessionId);
      },
    };
  };

  const agents: DshAgentRegistry = {
    async create(options) {
      const sel: DshModelSelection = {
        provider: options.agentOptions?.provider ?? 'deepseek-account',
        model: options.agentOptions?.model ?? 'deepseek-chat',
      };
      const handle = buildAgent(
        options.sessionId,
        options.meta?.cwd,
        sel,
        options.meta?.agentPreset,
      );
      if (options.setup) {
        await options.setup(ctx, handle.agent);
      }
      return handle;
    },
    async resume(options) {
      const sel: DshModelSelection = {
        provider: options.agentOptions?.provider ?? 'deepseek-account',
        model: options.agentOptions?.model ?? 'deepseek-chat',
      };
      const handle = buildAgent(options.resumeSessionId, undefined, sel);
      if (options.setup) {
        await options.setup(ctx, handle.agent);
      }
      return handle;
    },
    get(sessionId) {
      return liveAgents.get(sessionId);
    },
  };

  const sessions: DshSessionsService = {
    get(sessionId) {
      return createdSessions.get(sessionId)?.session;
    },
    async flush(session) {
      const entry = createdSessions.get(session.id);
      if (entry) entry.flushed += 1;
    },
  };

  services.set('llm', llm);
  services.set('agents', agents);
  services.set('sessions', sessions);
  services.set('agentPresets', {
    async resolve(id: string | undefined) {
      return { id: id ?? 'default-coding' };
    },
    async mount(_agentCtx: DshContext, presetId: string) {
      for (const entry of createdSessions.values()) {
        if (!entry.presetMounted) entry.presetMounted = presetId;
      }
    },
  });
  services.set('deepseekAccount', {
    async getState() {
      return { status: 'credential-stored' };
    },
    async getBalance() {
      return {
        status: 'ready',
        value: [{ currency: 'CNY', balance: '42.50' }],
        bonusWallets: [{ currency: 'CNY', balance: '5.00' }],
      };
    },
  });
  services.set('webServer', {
    getOrigin() {
      return 'http://127.0.0.1:19999';
    },
  });

  return {
    ctx,
    llm,
    agents,
    sessions,
    services,
    createdSessions,
    emit,
    setNextTurnBehavior(fn) {
      turnBehavior = fn;
    },
  };
}

describe('@agentmesh/dsh-bridge-plugin', () => {
  let tempRoot: string;
  let workspaceDir: string;
  let dshHomeDir: string;
  let runtimeFile: string;
  let serverHandle: BridgeServerHandle | undefined;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agentmesh-bridge-test-'));
    workspaceDir = path.join(tempRoot, 'demo-repo');
    dshHomeDir = path.join(tempRoot, 'fake-dsh-home');
    runtimeFile = path.join(tempRoot, 'runtime', 'dsh-bridge.runtime.json');
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(path.join(dshHomeDir, 'our-free-model'), { recursive: true });
  });

  afterEach(async () => {
    if (serverHandle) {
      await serverHandle.close();
      serverHandle = undefined;
    }
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('validates security primitives (bearer tokens and workspace path guard)', () => {
    expect(verifyBearerToken('Bearer secret123', 'secret123')).toBe(true);
    expect(verifyBearerToken('Bearer wrong', 'secret123')).toBe(false);
    expect(verifyBearerToken(undefined, 'secret123')).toBe(false);

    expect(validateWorkspacePath(workspaceDir).allowed).toBe(true);
    expect(validateWorkspacePath('relative/path').allowed).toBe(false);
    expect(validateWorkspacePath('C:\\Windows\\System32').allowed).toBe(false);
    expect(validateWorkspacePath('C:\\Users\\Alice\\.dsh').allowed).toBe(false);
    expect(validateWorkspacePath('C:\\Users\\Alice\\.ssh').allowed).toBe(false);
    expect(
      validateWorkspacePath('C:\\Users\\Alice\\workbuddy-vault\\x').allowed,
    ).toBe(false);
  });

  it('enforces auth, origin check, writes runtime file atomically, and serves /health, /models, /quotas', async () => {
    const harness = createFakeHarness();
    const fakeFetch = async (input: string | URL): Promise<Response> => {
      const url = String(input);
      if (url.includes('/plugins/dsh-connect-workbuddy/usage?region=cn')) {
        return new Response(
          JSON.stringify({
            status: 'signed-in',
            enabled: true,
            accountId: 'SECRET_ACCOUNT_ID_MUST_NOT_LEAK',
            accountName: 'SECRET_NAME',
            credits: {
              total: 880,
              expiringSoon: 100,
              packages: [{ remain: 880, size: 1000 }],
            },
            pool: {
              enabled: true,
              effectiveMemberAccountIds: ['acct-1', 'acct-2'],
            },
            busyLevels: {
              'deepseek-v4.1-flash': 'normal',
            },
            models: [
              {
                id: 'deepseek-v4.1-flash',
                name: 'DeepSeek-V4.1-Flash',
                creditMultiplier: 0.11,
                supportsImages: true,
                supportsToolCall: true,
              },
              {
                id: 'hy4flash-free',
                name: 'Hy4 flash',
                creditMultiplier: 0,
                supportsImages: true,
                supportsToolCall: true,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    serverHandle = await startBridgeServer(
      harness.ctx,
      { llm: harness.llm, agents: harness.agents, sessions: harness.sessions },
      {
        port: 0,
        dshHome: dshHomeDir,
        dshVersion: '0.2.2-rc.5',
        runtimeFilePath: runtimeFile,
        fetchFn: fakeFetch,
      },
    );

    // Runtime file exists with matching port & token
    const runtimeRaw = JSON.parse(await readFile(runtimeFile, 'utf8')) as {
      port: number;
      token: string;
      pid: number;
    };
    expect(runtimeRaw.port).toBe(serverHandle.port);
    expect(runtimeRaw.token).toBe(serverHandle.token);
    expect(runtimeRaw.pid).toBe(process.pid);

    // Unauthenticated request rejected
    const unauth = await fetch(`${serverHandle.baseUrl}/health`);
    expect(unauth.status).toBe(401);

    // Foreign Origin rejected
    const badOrigin = await fetch(`${serverHandle.baseUrl}/health`, {
      headers: {
        Authorization: `Bearer ${serverHandle.token}`,
        Origin: 'https://evil.example.com',
      },
    });
    expect(badOrigin.status).toBe(403);

    const authHeaders = { Authorization: `Bearer ${serverHandle.token}` };

    // GET /health
    const healthRes = await fetch(`${serverHandle.baseUrl}/health`, {
      headers: authHeaders,
    });
    expect(healthRes.status).toBe(200);
    const health = BridgeHealthResponseSchema.parse(await healthRes.json());
    expect(health.ok).toBe(true);
    expect(health.dshVersion).toBe('0.2.2-rc.5');
    expect(health.services).toContain('deepseekAccount');
    expect(health.services).toContain('webServer');

    // GET /models
    const modelsRes = await fetch(`${serverHandle.baseUrl}/models`, {
      headers: authHeaders,
    });
    expect(modelsRes.status).toBe(200);
    const models = BridgeModelsResponseSchema.parse(await modelsRes.json());
    expect(models.models.length).toBe(6);
    const wbFlash = models.models.find(
      (m) => m.providerId === 'workbuddy' && m.modelId === 'deepseek-v4.1-flash',
    );
    expect(wbFlash?.creditMultiplier).toBe(0.11);
    expect(wbFlash?.supportsVision).toBe(true);

    // GET /quotas
    const quotasRes = await fetch(`${serverHandle.baseUrl}/quotas`, {
      headers: authHeaders,
    });
    expect(quotasRes.status).toBe(200);
    const quotasText = await quotasRes.text();
    expect(quotasText).not.toContain('SECRET_ACCOUNT_ID_MUST_NOT_LEAK');
    expect(quotasText).not.toContain('SECRET_NAME');

    const quotas = BridgeQuotasResponseSchema.parse(JSON.parse(quotasText));
    const dsSnap = quotas.snapshots.find(
      (s) => s.providerId === 'deepseek-account' && s.modelId === 'deepseek-chat',
    );
    expect(dsSnap?.quota.remainingAmount).toBe(47.5);
    expect(dsSnap?.quota.unit).toBe('CNY');

    // deepseek-official MUST NOT falsely inherit deepseek-account balance
    const dsApiSnap = quotas.snapshots.find(
      (s) => s.providerId === 'deepseek-official' && s.modelId === 'deepseek-chat',
    );
    expect(dsApiSnap?.quota.remainingAmount).toBeUndefined();
    expect(dsApiSnap?.quota.source).toBe('local_budget');
    expect(dsApiSnap?.quota.note).toContain('deepseek-api');

    const wbFreeSnap = quotas.snapshots.find(
      (s) => s.providerId === 'workbuddy' && s.modelId === 'hy4flash-free',
    );
    expect(wbFreeSnap?.quota.remainingAmount).toBe(880);
    expect(wbFreeSnap?.quota.creditMultiplier).toBe(0);
    expect(wbFreeSnap?.capabilities.costTier).toBe('free');
    expect(wbFreeSnap?.quota.note).toContain('pool:2acct');

    // Closing removes runtime file
    await serverHandle.close();
    serverHandle = undefined;
    await expect(readFile(runtimeFile, 'utf8')).rejects.toThrow();
  });

  it('falls back to .dshw-usage.json when deepseekAccount service is unavailable', async () => {
    const harness = createFakeHarness();
    harness.services.delete('deepseekAccount');
    harness.services.delete('webServer');
    const now = new Date();
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const monthPrefix = todayKey.slice(0, 7);
    await writeFile(
      path.join(dshHomeDir, '.dshw-usage.json'),
      JSON.stringify({
        date: todayKey,
        lastBalance: 19.75,
        todayUsage: 1.25,
        accounting: {
          version: 1,
          active: 'opaque-book-CNY',
          books: {
            'opaque-book-CNY': {
              currency: 'CNY',
              days: {
                [`${monthPrefix}-01`]: 2.5,
                [todayKey]: 1.25,
              },
            },
          },
        },
      }),
      'utf8',
    );

    serverHandle = await startBridgeServer(
      harness.ctx,
      { llm: harness.llm, agents: harness.agents, sessions: harness.sessions },
      { port: 0, dshHome: dshHomeDir, runtimeFilePath: null },
    );

    const res = await fetch(`${serverHandle.baseUrl}/quotas`, {
      headers: { Authorization: `Bearer ${serverHandle.token}` },
    });
    expect(res.status).toBe(200);
    const quotas = BridgeQuotasResponseSchema.parse(await res.json());
    const dsSnap = quotas.snapshots.find(
      (s) => s.providerId === 'deepseek-account',
    );
    expect(dsSnap?.quota.remainingAmount).toBe(19.75);
    expect(dsSnap?.localBudget.dailyUsedCost).toBe(1.25);
    expect(dsSnap?.localBudget.monthlyUsedCost).toBeGreaterThanOrEqual(1.25);
  });

  it('executes /tasks/start, same-session /tasks/continue with model override, /trace pagination, and /cancel', async () => {
    const harness = createFakeHarness();
    serverHandle = await startBridgeServer(
      harness.ctx,
      { llm: harness.llm, agents: harness.agents, sessions: harness.sessions },
      { port: 0, dshHome: dshHomeDir, runtimeFilePath: null },
    );

    const headers = {
      Authorization: `Bearer ${serverHandle.token}`,
      'Content-Type': 'application/json',
    };

    // Blocked sensitive workspace path returns 403
    const blockedRes = await fetch(`${serverHandle.baseUrl}/tasks/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        taskId: 't-blocked',
        planId: 'p1',
        nodeId: 'n1',
        workspacePath: 'C:\\Users\\Alice\\.dsh',
        modelId: 'deepseek-chat',
        providerId: 'deepseek-account',
        goal: 'Should fail',
      }),
    });
    expect(blockedRes.status).toBe(403);

    // 1. Start task (wait=true)
    const startRes = await fetch(
      `${serverHandle.baseUrl}/tasks/start?wait=true`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          taskId: 'task-1',
          planId: 'plan-1',
          nodeId: 'node-a',
          workspacePath: workspaceDir,
          providerId: 'workbuddy',
          modelId: 'hy4flash-free',
          goal: 'Inspect files',
          constraints: ['Read only'],
          metadata: { sandboxMode: 'read-only' },
        }),
      },
    );
    expect(startRes.status).toBe(200);
    const started = BridgeTaskStatusResponseSchema.parse(await startRes.json());
    expect(started.status).toBe('completed');
    expect(started.summary).toContain('Echo(hy4flash-free): Inspect files');
    expect(started.usage?.inputTokens).toBe(120);
    expect(started.usage?.outputTokens).toBe(45);
    expect(started.usage?.turns).toBe(1);

    // Verify per-session policies & preset mounting
    const internalSession = harness.createdSessions.get(started.sessionId);
    expect(internalSession).toBeDefined();
    expect(internalSession?.appended).toContainEqual({
      type: 'sandbox/mode',
      data: { mode: 'read-only' },
    });
    expect(internalSession?.appended).toContainEqual({
      type: 'approval/policy',
      data: { policy: 'never' },
    });
    expect(internalSession?.presetMounted).toBe('default-coding');
    expect(internalSession?.flushed).toBe(1);

    // 2. Same-session follow-up with session-scoped model switch
    const contRes = await fetch(
      `${serverHandle.baseUrl}/tasks/continue?wait=true`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sessionId: started.sessionId,
          taskId: 'task-1',
          workspacePath: workspaceDir,
          feedback: 'Now summarize README',
          providerId: 'deepseek-account',
          modelId: 'deepseek-chat',
        }),
      },
    );
    expect(contRes.status).toBe(200);
    const continued = BridgeTaskStatusResponseSchema.parse(await contRes.json());
    expect(continued.sessionId).toBe(started.sessionId);
    expect(continued.status).toBe('completed');
    expect(continued.summary).toContain('Echo(deepseek-chat): Now summarize README');
    expect(continued.usage?.inputTokens).toBe(240);
    expect(continued.usage?.turns).toBe(2);
    expect(internalSession?.selectedModels).toHaveLength(2);
    expect(internalSession?.flushed).toBe(2);

    // 3. GET /tasks/:sessionId
    const statusRes = await fetch(
      `${serverHandle.baseUrl}/tasks/${encodeURIComponent(started.sessionId)}`,
      { headers },
    );
    expect(statusRes.status).toBe(200);
    const polled = BridgeTaskStatusResponseSchema.parse(await statusRes.json());
    expect(polled.sessionId).toBe(started.sessionId);

    // 4. GET /tasks/:sessionId/trace with pagination & filtering
    const traceRes1 = await fetch(
      `${serverHandle.baseUrl}/tasks/${encodeURIComponent(started.sessionId)}/trace?limit=3`,
      { headers },
    );
    expect(traceRes1.status).toBe(200);
    const page1 = BridgeTraceResponseSchema.parse(await traceRes1.json());
    expect(page1.events).toHaveLength(3);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();
    // Compaction duplicate was skipped
    const allTraceRes = await fetch(
      `${serverHandle.baseUrl}/tasks/${encodeURIComponent(started.sessionId)}/trace?limit=200`,
      { headers },
    );
    const allTrace = BridgeTraceResponseSchema.parse(await allTraceRes.json());
    expect(
      allTrace.events.some((e) => e.detail?.includes('DUPLICATE_FROM_COMPACTION')),
    ).toBe(false);

    // Filter out tool calls
    const noToolsRes = await fetch(
      `${serverHandle.baseUrl}/tasks/${encodeURIComponent(started.sessionId)}/trace?includeToolCalls=false`,
      { headers },
    );
    const noTools = BridgeTraceResponseSchema.parse(await noToolsRes.json());
    expect(
      noTools.events.every(
        (e) => e.kind !== 'tool_call' && e.kind !== 'tool_result',
      ),
    ).toBe(true);

    // 5. Cancel an async running task and verify { kind: 'user' } cause object
    let releaseTurn!: () => void;
    harness.setNextTurnBehavior(async (agent) => {
      await new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      harness.emit('session/event', agent.session, {
        type: 'turn/end',
        time: Date.now(),
        data: { turn: 1, reason: { kind: 'cancelled' } },
      });
    });

    const asyncStartRes = await fetch(`${serverHandle.baseUrl}/tasks/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        taskId: 'task-cancel',
        planId: 'plan-1',
        nodeId: 'node-c',
        workspacePath: workspaceDir,
        providerId: 'deepseek-account',
        modelId: 'deepseek-chat',
        goal: 'Long running task',
      }),
    });
    expect(asyncStartRes.status).toBe(202);
    const asyncStarted = BridgeTaskStatusResponseSchema.parse(
      await asyncStartRes.json(),
    );
    expect(asyncStarted.status).toBe('running');

    const cancelRes = await fetch(
      `${serverHandle.baseUrl}/tasks/${encodeURIComponent(asyncStarted.sessionId)}/cancel`,
      { method: 'POST', headers },
    );
    expect(cancelRes.status).toBe(200);
    const cancelled = BridgeCancelResponseSchema.parse(await cancelRes.json());
    expect(cancelled.cancelled).toBe(true);

    const cancelledSession = harness.createdSessions.get(asyncStarted.sessionId);
    expect(cancelledSession?.cancelCauses).toContainEqual({ kind: 'user' });
    releaseTurn();
  });

  it('supports Cordis plugin apply() and cold-session trace fallback via sessionQuery', async () => {
    const harness = createFakeHarness();
    const coldEvents: DshSessionEvent[] = [
      { type: 'turn/start', time: Date.now(), data: { turn: 1 } },
      {
        type: 'assistant/message',
        time: Date.now(),
        data: { message: { content: [{ type: 'text', text: 'Historical answer' }] } },
      },
      {
        type: 'turn/end',
        time: Date.now(),
        data: { turn: 1, reason: { kind: 'completed' } },
      },
    ];
    harness.services.set('sessionQuery', {
      async observeSession(sessionId: string) {
        return {
          header: { id: sessionId, cwd: workspaceDir },
          events: coldEvents,
          dispose() {},
        };
      },
    });

    const cleanups: Array<() => void | Promise<void>> = [];
    const cordisCtx: DshContext = {
      ...harness.ctx,
      effect(cb) {
        const res = cb();
        if (typeof res === 'function') cleanups.push(res);
        return () => {};
      },
    };

    expect(pluginName).toBe('agentmesh-dsh-bridge');
    apply(cordisCtx, { port: 0, runtimeFilePath: runtimeFile });

    // Wait briefly for async server boot to write runtimeFile
    let info: { baseUrl: string; token: string } | undefined;
    for (let i = 0; i < 30; i++) {
      try {
        info = JSON.parse(await readFile(runtimeFile, 'utf8')) as {
          baseUrl: string;
          token: string;
        };
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 30));
      }
    }
    expect(info).toBeDefined();

    const traceRes = await fetch(
      `${info!.baseUrl}/tasks/cold-session-123/trace`,
      { headers: { Authorization: `Bearer ${info!.token}` } },
    );
    expect(traceRes.status).toBe(200);
    const trace = BridgeTraceResponseSchema.parse(await traceRes.json());
    expect(trace.events.some((e) => e.detail === 'Historical answer')).toBe(true);

    for (const cleanup of cleanups) {
      await cleanup();
    }
  });
});
