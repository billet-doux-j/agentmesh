import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ContinueSessionInput,
  ModelQuotaSnapshot,
  StartTaskInput,
  TaskResultPacket,
  TaskRunHandle,
  TaskUsage,
  TraceEvent,
  TraceFilter,
  TracePage,
  WorkerAdapter,
  WorkerHealth,
} from '@agentmesh/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  createDaemonCore,
  RuleViolationError,
  runGit,
  startDaemonServer,
  type DaemonCore,
  type DaemonEvent,
  type DaemonServerHandle,
} from '../src/index.js';

const NOW_ISO = '2026-12-04T12:00:00.000Z';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createTempGitRepo(baseDir: string, name: string): Promise<string> {
  const repoDir = path.join(baseDir, name);
  await runGit(['init', '-b', 'main', repoDir], baseDir);
  await writeFile(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  await runGit(['add', '-A'], repoDir);
  await runGit(
    [
      '-c',
      'user.name=AgentMesh Test',
      '-c',
      'user.email=test@agentmesh.local',
      'commit',
      '-m',
      'initial commit',
    ],
    repoDir,
  );
  return repoDir;
}

interface MockBehaviorResult {
  readonly status?: 'completed' | 'failed' | 'cancelled';
  readonly summary?: string;
  readonly error?: string;
  readonly usage?: Partial<TaskUsage>;
  readonly traceEvents?: Array<Omit<TraceEvent, 'seq' | 'timestamp'>>;
  readonly writeFiles?: Record<string, string>;
  readonly delayMs?: number;
}

interface MockWorkerOptions {
  readonly workerId?: string;
  readonly models: ModelQuotaSnapshot[];
  readonly onStart?: (
    input: StartTaskInput,
    emit: (ev: Omit<TraceEvent, 'seq' | 'timestamp'>) => void,
    isCancelled: () => boolean,
  ) => Promise<MockBehaviorResult>;
  readonly onContinue?: (
    input: ContinueSessionInput,
    emit: (ev: Omit<TraceEvent, 'seq' | 'timestamp'>) => void,
    isCancelled: () => boolean,
  ) => Promise<MockBehaviorResult>;
}

class MockWorkerAdapter implements WorkerAdapter {
  readonly workerId: string;
  readonly kind = 'dsh' as const;
  readonly startCalls: StartTaskInput[] = [];
  readonly continueCalls: ContinueSessionInput[] = [];
  readonly cancelCalls: string[] = [];

  private sessionSeq = 0;
  private readonly traces = new Map<string, TraceEvent[]>();
  private readonly cancelledSessions = new Set<string>();
  private readonly models: ModelQuotaSnapshot[];
  private readonly onStartHandler?: MockWorkerOptions['onStart'];
  private readonly onContinueHandler?: MockWorkerOptions['onContinue'];

  constructor(options: MockWorkerOptions) {
    this.workerId = options.workerId ?? 'mock-dsh';
    this.models = options.models;
    this.onStartHandler = options.onStart;
    this.onContinueHandler = options.onContinue;
  }

  async healthCheck(): Promise<WorkerHealth> {
    return {
      workerId: this.workerId,
      kind: this.kind,
      status: 'online',
      transport: 'bridge',
      version: 'mock-1.0.0',
      latencyMs: 2,
      checkedAt: new Date().toISOString(),
    };
  }

  async listModelsAndQuotas(): Promise<ModelQuotaSnapshot[]> {
    return this.models;
  }

  async startTask(input: StartTaskInput): Promise<TaskRunHandle> {
    this.startCalls.push(input);
    this.sessionSeq += 1;
    const sessionId = `sess-${this.workerId}-${String(this.sessionSeq)}`;
    const listeners = new Set<(event: TraceEvent) => void>();
    const sessionTraces: TraceEvent[] = [];
    this.traces.set(sessionId, sessionTraces);

    const emit = (partial: Omit<TraceEvent, 'seq' | 'timestamp'>) => {
      const ev: TraceEvent = {
        seq: sessionTraces.length,
        timestamp: new Date().toISOString(),
        ...partial,
      };
      sessionTraces.push(ev);
      for (const listener of listeners) {
        listener(ev);
      }
    };

    const startedAt = new Date().toISOString();
    const completion = (async (): Promise<TaskResultPacket> => {
      emit({
        kind: 'system',
        summary: `Started ${input.nodeId} with ${input.modelId}`,
      });

      const outcome: MockBehaviorResult = this.onStartHandler
        ? await this.onStartHandler(
            input,
            emit,
            () => this.cancelledSessions.has(sessionId),
          )
        : {
            summary: `Completed ${input.nodeId}`,
            writeFiles: { [`${input.nodeId}.txt`]: `output from ${input.nodeId}\n` },
          };

      if (outcome.delayMs) {
        await delay(outcome.delayMs);
      }

      if (this.cancelledSessions.has(sessionId)) {
        return {
          taskId: input.taskId,
          planId: input.planId,
          nodeId: input.nodeId,
          sessionId,
          status: 'cancelled',
          summary: 'Cancelled in mock worker',
          changedFiles: [],
          diffStat: '',
          diffPreview: '',
          verifyResults: [],
          usage: { inputTokens: 10, outputTokens: 5, turns: 1, durationMs: 10 },
        };
      }

      if (outcome.writeFiles) {
        for (const [relPath, content] of Object.entries(outcome.writeFiles)) {
          await writeFile(path.join(input.workspacePath, relPath), content, 'utf8');
        }
      }
      for (const extra of outcome.traceEvents ?? []) {
        emit(extra);
      }
      emit({
        kind: 'message',
        summary: outcome.summary ?? `Finished ${input.nodeId}`,
      });

      return {
        taskId: input.taskId,
        planId: input.planId,
        nodeId: input.nodeId,
        sessionId,
        status: outcome.status ?? 'completed',
        summary: outcome.summary ?? `Finished ${input.nodeId}`,
        changedFiles: Object.keys(outcome.writeFiles ?? {}),
        diffStat: '',
        diffPreview: '',
        verifyResults: [],
        usage: {
          inputTokens: outcome.usage?.inputTokens ?? 100,
          outputTokens: outcome.usage?.outputTokens ?? 50,
          estimatedCost: outcome.usage?.estimatedCost ?? 0.25,
          costUnit: outcome.usage?.costUnit ?? 'CNY',
          turns: outcome.usage?.turns ?? 1,
          durationMs: outcome.usage?.durationMs ?? 25,
        },
        ...(outcome.error ? { error: outcome.error } : {}),
      };
    })();

    return {
      sessionId,
      taskId: input.taskId,
      workerId: this.workerId,
      transport: 'bridge',
      status: 'running',
      startedAt,
      waitForCompletion: () => completion,
      onEvent(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  }

  async continueSession(input: ContinueSessionInput): Promise<TaskRunHandle> {
    this.continueCalls.push(input);
    const sessionId = input.sessionId;
    const listeners = new Set<(event: TraceEvent) => void>();
    let sessionTraces = this.traces.get(sessionId);
    if (!sessionTraces) {
      sessionTraces = [];
      this.traces.set(sessionId, sessionTraces);
    }

    const emit = (partial: Omit<TraceEvent, 'seq' | 'timestamp'>) => {
      const ev: TraceEvent = {
        seq: sessionTraces.length,
        timestamp: new Date().toISOString(),
        ...partial,
      };
      sessionTraces.push(ev);
      for (const listener of listeners) {
        listener(ev);
      }
    };

    const startedAt = new Date().toISOString();
    const completion = (async (): Promise<TaskResultPacket> => {
      emit({
        kind: 'message',
        summary: `Rework feedback received: ${input.feedback}`,
      });

      const outcome: MockBehaviorResult = this.onContinueHandler
        ? await this.onContinueHandler(
            input,
            emit,
            () => this.cancelledSessions.has(sessionId),
          )
        : { summary: 'Rework completed' };

      if (outcome.delayMs) {
        await delay(outcome.delayMs);
      }
      if (outcome.writeFiles) {
        for (const [relPath, content] of Object.entries(outcome.writeFiles)) {
          await writeFile(path.join(input.workspacePath, relPath), content, 'utf8');
        }
      }

      return {
        taskId: input.taskId,
        planId: 'unknown',
        nodeId: 'unknown',
        sessionId,
        status: outcome.status ?? 'completed',
        summary: outcome.summary ?? 'Rework completed',
        changedFiles: Object.keys(outcome.writeFiles ?? {}),
        diffStat: '',
        diffPreview: '',
        verifyResults: [],
        usage: {
          inputTokens: outcome.usage?.inputTokens ?? 80,
          outputTokens: outcome.usage?.outputTokens ?? 40,
          estimatedCost: outcome.usage?.estimatedCost ?? 0.15,
          costUnit: outcome.usage?.costUnit ?? 'CNY',
          turns: outcome.usage?.turns ?? 1,
          durationMs: outcome.usage?.durationMs ?? 20,
        },
        ...(outcome.error ? { error: outcome.error } : {}),
      };
    })();

    return {
      sessionId,
      taskId: input.taskId,
      workerId: this.workerId,
      transport: 'bridge',
      status: 'running',
      startedAt,
      waitForCompletion: () => completion,
      onEvent(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  }

  async getTrace(
    sessionId: string,
    filter?: Partial<TraceFilter>,
  ): Promise<TracePage> {
    const all = this.traces.get(sessionId) ?? [];
    let filtered = [...all];
    if (filter?.onlyErrors) {
      filtered = filtered.filter((e) => e.isError === true || e.kind === 'error');
    }
    if (filter?.includeToolCalls === false) {
      filtered = filtered.filter(
        (e) => e.kind !== 'tool_call' && e.kind !== 'tool_result',
      );
    }
    const cursor = filter?.cursor ?? 0;
    const limit = filter?.limit ?? 50;
    const events = filtered.slice(cursor, cursor + limit);
    const hasMore = cursor + events.length < filtered.length;
    return {
      sessionId,
      events,
      ...(hasMore ? { nextCursor: cursor + events.length } : {}),
      totalCount: filtered.length,
      hasMore,
    };
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelledSessions.add(sessionId);
    this.cancelCalls.push(sessionId);
  }
}

function defaultMockModels(workerId = 'mock-dsh'): ModelQuotaSnapshot[] {
  return [
    {
      workerId,
      providerId: 'deepseek-account',
      modelId: 'deepseek-chat',
      displayName: 'DeepSeek Chat',
      availability: 'ok',
      quota: {
        source: 'agent_native',
        remainingAmount: 80,
        unit: 'CNY',
        refreshedAt: NOW_ISO,
      },
      localBudget: {
        dailyUsedCost: 0,
        dailyLimitCost: 50,
        monthlyUsedCost: 0,
        monthlyLimitCost: 500,
        currency: 'CNY',
      },
      capabilities: {
        tags: ['coding', 'test', 'fast'],
        costTier: 'low',
        qualityTier: 4,
      },
    },
    {
      workerId,
      providerId: 'deepseek-account',
      modelId: 'deepseek-reasoner',
      displayName: 'DeepSeek Reasoner',
      availability: 'ok',
      quota: {
        source: 'agent_native',
        remainingAmount: 80,
        unit: 'CNY',
        refreshedAt: NOW_ISO,
      },
      localBudget: {
        dailyUsedCost: 0,
        dailyLimitCost: 50,
        monthlyUsedCost: 0,
        monthlyLimitCost: 500,
        currency: 'CNY',
      },
      capabilities: {
        tags: ['coding', 'reasoning'],
        costTier: 'medium',
        qualityTier: 5,
      },
    },
    {
      workerId,
      providerId: 'workbuddy-cn',
      modelId: 'claude-opus-4',
      displayName: 'Claude Opus (WorkBuddy)',
      availability: 'ok',
      quota: {
        source: 'agent_native',
        remainingAmount: 500,
        unit: 'credits',
        creditMultiplier: 2,
        refreshedAt: NOW_ISO,
      },
      localBudget: {
        dailyUsedCost: 0,
        dailyLimitCost: 50,
        monthlyUsedCost: 0,
        monthlyLimitCost: 500,
        currency: 'CNY',
      },
      capabilities: {
        tags: ['coding', 'reasoning', 'refactor'],
        costTier: 'high',
        qualityTier: 5,
      },
    },
    {
      workerId,
      providerId: 'our-free-model',
      modelId: 'free-coder',
      displayName: 'Free Coder',
      availability: 'ok',
      quota: {
        source: 'local_budget',
        remainingAmount: 999,
        unit: 'requests',
        refreshedAt: NOW_ISO,
      },
      localBudget: {
        dailyUsedCost: 0,
        monthlyUsedCost: 0,
        currency: 'CNY',
      },
      capabilities: {
        tags: ['coding', 'docs', 'test', 'fast'],
        costTier: 'free',
        qualityTier: 3,
      },
    },
  ];
}

describe('DAG Orchestrator, Approval Gate, Rework, Fallback & HTTP/WS Daemon', () => {
  const tempDirs: string[] = [];
  const cores: DaemonCore[] = [];
  const servers: DaemonServerHandle[] = [];

  async function makeTmpDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'agentmesh-p13-'));
    tempDirs.push(dir);
    return dir;
  }

  function makeCore(worktreeBaseDir: string): DaemonCore {
    const core = createDaemonCore({
      storeOptions: { dbPath: ':memory:' },
      worktreeOptions: { worktreeBaseDir },
      orchestratorOptions: { maxConcurrentTasks: 4, maxRetries: 2 },
    });
    cores.push(core);
    return core;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.close();
    }
    while (cores.length > 0) {
      const c = cores.pop();
      if (c) {
        await c.orchestrator.shutdown();
        c.store.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    }
  });

  it(
    'executes a diamond DAG (A -> B/C parallel -> D) with isolated Git worktrees and merges cleanly',
    async () => {
    const tmp = await makeTmpDir();
    const repoPath = await createTempGitRepo(tmp, 'diamond-repo');
    const core = makeCore(path.join(tmp, 'worktrees'));
    const ws = await core.workspaceManager.registerWorkspace({
      id: 'ws-diamond',
      path: repoPath,
    });

    // Use a deterministic barrier to prove B and C truly execute concurrently
    // even when `git worktree add` serializes briefly on Windows.
    let bAndCActive = 0;
    let maxParallelBC = 0;
    let arrivedBC = 0;
    let releaseBarrier!: () => void;
    const bothArrived = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const timeline: Array<{ nodeId: string; phase: 'start' | 'end' }> = [];

    const mockWorker = new MockWorkerAdapter({
      models: defaultMockModels(),
      onStart: async (input, emit) => {
        timeline.push({ nodeId: input.nodeId, phase: 'start' });
        emit({
          kind: 'tool_call',
          toolName: 'write_file',
          summary: `Writing ${input.nodeId}.txt`,
        });

        if (input.nodeId === 'B' || input.nodeId === 'C') {
          bAndCActive += 1;
          maxParallelBC = Math.max(maxParallelBC, bAndCActive);
          arrivedBC += 1;
          if (arrivedBC === 2) {
            releaseBarrier();
          } else {
            await Promise.race([bothArrived, delay(5_000)]);
          }
          await delay(20);
          bAndCActive -= 1;
        } else {
          await delay(10);
        }

        timeline.push({ nodeId: input.nodeId, phase: 'end' });
        return {
          summary: `Node ${input.nodeId} produced artifact`,
          writeFiles: {
            [`${input.nodeId}.txt`]: `artifact-${input.nodeId}\n`,
          },
          usage: {
            inputTokens: 120,
            outputTokens: 60,
            estimatedCost: 0.25,
            costUnit: 'CNY',
            turns: 1,
            durationMs: 30,
          },
        };
      },
    });
    core.workerRegistry.register(mockWorker);
    core.orchestrator.setApprovalMode('auto');

    const submitted = await core.orchestrator.submitPlan({
      title: 'Diamond DAG Plan',
      nodes: [
        {
          id: 'A',
          dependsOn: [],
          workspaceId: ws.id,
          workerId: mockWorker.workerId,
          modelId: 'deepseek-chat',
          taskType: 'coding',
          goal: 'Create A artifact',
          constraints: [],
          verifyCommands: [
            `node -e "const fs=require('fs'); if(!fs.existsSync('A.txt')) process.exit(1)"`,
          ],
        },
        {
          id: 'B',
          dependsOn: ['A'],
          workspaceId: ws.id,
          workerId: mockWorker.workerId,
          modelId: 'deepseek-chat',
          taskType: 'coding',
          goal: 'Create B artifact in parallel with C',
          constraints: [],
          verifyCommands: [],
        },
        {
          id: 'C',
          dependsOn: ['A'],
          workspaceId: ws.id,
          workerId: mockWorker.workerId,
          modelId: 'free-coder',
          taskType: 'docs',
          goal: 'Create C artifact in parallel with B',
          constraints: [],
          verifyCommands: [],
        },
        {
          id: 'D',
          dependsOn: ['B', 'C'],
          workspaceId: ws.id,
          workerId: mockWorker.workerId,
          modelId: 'deepseek-reasoner',
          taskType: 'review',
          goal: 'Create final D artifact after B and C finish',
          constraints: [],
          verifyCommands: [],
        },
      ],
    });

    const finalPlan = await core.orchestrator.waitForPlan(submitted.planId, 15_000);
    expect(finalPlan.status).toBe('completed');
    expect(finalPlan.nodes.every((n) => n.status === 'completed')).toBe(true);

    // Verify topological order & real parallelism between B and C
    const idx = (nodeId: string, phase: 'start' | 'end') =>
      timeline.findIndex((t) => t.nodeId === nodeId && t.phase === phase);

    expect(idx('A', 'end')).toBeLessThan(idx('B', 'start'));
    expect(idx('A', 'end')).toBeLessThan(idx('C', 'start'));
    expect(idx('B', 'end')).toBeLessThan(idx('D', 'start'));
    expect(idx('C', 'end')).toBeLessThan(idx('D', 'start'));
    expect(maxParallelBC).toBe(2);

    // Verify aggregated plan usage & usage_ledger recording
    expect(finalPlan.totalUsage.inputTokens).toBe(480);
    expect(finalPlan.totalUsage.outputTokens).toBe(240);
    expect(finalPlan.totalUsage.estimatedCost).toBeCloseTo(1.0, 5);
    expect(
      core.store.queryUsageSummary({ planId: submitted.planId }).entryCount,
    ).toBe(4);

    // Inspect task A structured result & merge all 4 worktrees cleanly into main
    const nodeA = finalPlan.nodes.find((n) => n.nodeId === 'A')!;
    const resultA = await core.orchestrator.getTaskResult(nodeA.taskId);
    expect(resultA.changedFiles).toContain('A.txt');
    expect(resultA.verifyResults).toHaveLength(1);
    expect(resultA.verifyResults[0]?.passed).toBe(true);
    expect(resultA.diffPreview).toContain('artifact-A');

    for (const node of finalPlan.nodes) {
      const merged = await core.orchestrator.mergeTaskWorktree({
        taskId: node.taskId,
        mode: 'squash',
        deleteBranchAfterMerge: true,
      });
      expect(merged.merged).toBe(true);
    }

    for (const file of ['A.txt', 'B.txt', 'C.txt', 'D.txt']) {
      const content = await readFile(path.join(repoPath, file), 'utf8');
      expect(content.trim()).toBe(`artifact-${file.slice(0, 1)}`);
    }
  }, 30_000);

  it(
    'holds plans in manual approval mode, allows node model overrides on approve, and supports reject',
    async () => {
    const tmp = await makeTmpDir();
    const repoPath = await createTempGitRepo(tmp, 'approval-repo');
    const core = makeCore(path.join(tmp, 'worktrees'));
    const ws = await core.workspaceManager.registerWorkspace({
      id: 'ws-approve',
      path: repoPath,
    });

    const mockWorker = new MockWorkerAdapter({
      models: defaultMockModels(),
    });
    core.workerRegistry.register(mockWorker);

    // Add hard rule capping unit-test to low cost
    core.store.upsertRoutingRule({
      id: 'unit-test-low',
      name: 'Unit tests must be low cost',
      enabled: true,
      kind: 'task_type_cost_cap',
      taskTypes: ['unit-test'],
      maxCostTier: 'low',
    });

    // Default approval mode must be manual
    expect(core.orchestrator.getApprovalMode()).toBe('manual');

    const pending = await core.orchestrator.submitPlan({
      title: 'Manual Approval Plan',
      nodes: [
        {
          id: 'test-node',
          dependsOn: [],
          workspaceId: ws.id,
          workerId: mockWorker.workerId,
          modelId: 'deepseek-chat',
          taskType: 'unit-test',
          goal: 'Write unit tests',
          constraints: [],
          verifyCommands: [],
        },
      ],
    });

    expect(pending.status).toBe('pending_approval');
    expect(pending.nodes[0]?.status).toBe('pending_approval');
    expect(mockWorker.startCalls).toHaveLength(0);

    // Attempting to override to a rule-violating high-cost model during approval must fail
    await expect(
      core.orchestrator.approvePlan(pending.planId, {
        nodeOverrides: {
          'test-node': { modelId: 'claude-opus-4' },
        },
      }),
    ).rejects.toThrow(RuleViolationError);
    expect(core.orchestrator.getPlanStatus(pending.planId).status).toBe(
      'pending_approval',
    );
    expect(mockWorker.startCalls).toHaveLength(0);

    // Overriding to allowed free-coder succeeds and dispatches immediately
    await core.orchestrator.approvePlan(pending.planId, {
      nodeOverrides: {
        'test-node': { modelId: 'free-coder' },
      },
    });
    const done = await core.orchestrator.waitForPlan(pending.planId, 10_000);
    expect(done.status).toBe('completed');
    expect(done.nodes[0]?.modelId).toBe('free-coder');
    expect(mockWorker.startCalls).toHaveLength(1);
    expect(mockWorker.startCalls[0]?.modelId).toBe('free-coder');

    // Verify reject flow leaves worker untouched
    const pending2 = await core.orchestrator.submitPlan({
      title: 'Rejected Plan',
      nodes: [
        {
          id: 'n1',
          dependsOn: [],
          workspaceId: ws.id,
          workerId: mockWorker.workerId,
          modelId: 'deepseek-chat',
          taskType: 'coding',
          goal: 'Do something',
          constraints: [],
          verifyCommands: [],
        },
      ],
    });
    const rejected = core.orchestrator.rejectPlan(
      pending2.planId,
      'Wrong branch selected',
    );
    expect(rejected.status).toBe('cancelled');
    expect(rejected.nodes[0]?.status).toBe('cancelled');
    expect(rejected.nodes[0]?.error).toBe('Wrong branch selected');
    expect(mockWorker.startCalls).toHaveLength(1);
  }, 30_000);

  it(
    'pauses verify-failed node in needs_review, supports same-session rework, and auto-wakes downstream DAG',
    async () => {
    const tmp = await makeTmpDir();
    const repoPath = await createTempGitRepo(tmp, 'rework-repo');
    const core = makeCore(path.join(tmp, 'worktrees'));
    const ws = await core.workspaceManager.registerWorkspace({
      id: 'ws-rework',
      path: repoPath,
    });

    const mockWorker = new MockWorkerAdapter({
      models: defaultMockModels(),
      onStart: async (input): Promise<MockBehaviorResult> => {
        if (input.nodeId === 'impl') {
          // First attempt writes buggy file without marker -> verify command fails
          return {
            summary: 'Initial draft implementation',
            writeFiles: { 'app.txt': 'draft\n' },
          };
        }
        return {
          summary: 'Downstream verification passed',
          writeFiles: { 'downstream.txt': 'ok\n' },
        };
      },
      onContinue: async (input) => {
        // Rework in the same worktree fixes the check!
        return {
          summary: `Fixed per feedback: ${input.feedback}`,
          writeFiles: { 'fixed.marker': 'ready\n' },
        };
      },
    });
    core.workerRegistry.register(mockWorker);
    core.orchestrator.setApprovalMode('auto');

    const submitted = await core.orchestrator.submitPlan({
      title: 'Rework DAG Plan',
      nodes: [
        {
          id: 'impl',
          dependsOn: [],
          workspaceId: ws.id,
          workerId: mockWorker.workerId,
          modelId: 'deepseek-chat',
          taskType: 'coding',
          goal: 'Implement feature and create fixed.marker',
          constraints: [],
          verifyCommands: [
            `node -e "const fs=require('fs'); if(!fs.existsSync('fixed.marker')) { console.error('missing marker'); process.exit(1); }"`,
          ],
        },
        {
          id: 'downstream',
          dependsOn: ['impl'],
          workspaceId: ws.id,
          workerId: mockWorker.workerId,
          modelId: 'free-coder',
          taskType: 'docs',
          goal: 'Document feature after impl passes verify',
          constraints: [],
          verifyCommands: [],
        },
      ],
    });

    // Wait until `impl` reaches `needs_review`
    let implNode = core.orchestrator
      .getPlanStatus(submitted.planId)
      .nodes.find((n) => n.nodeId === 'impl')!;
    const deadline = Date.now() + 8_000;
    while (implNode.status !== 'needs_review' && Date.now() < deadline) {
      await delay(30);
      implNode = core.orchestrator
        .getPlanStatus(submitted.planId)
        .nodes.find((n) => n.nodeId === 'impl')!;
    }

    const midPlan = core.orchestrator.getPlanStatus(submitted.planId);
    expect(midPlan.status).toBe('running');
    expect(implNode.status).toBe('needs_review');
    expect(
      midPlan.nodes.find((n) => n.nodeId === 'downstream')?.status,
    ).toBe('waiting_deps');
    expect(mockWorker.startCalls).toHaveLength(1);

    const firstResult = await core.orchestrator.getTaskResult(implNode.taskId);
    expect(firstResult.verifyResults[0]?.passed).toBe(false);
    expect(firstResult.sessionId).toBeTruthy();

    // Same-session rework fixes the verify command -> impl becomes completed & wakes downstream!
    const reworked = await core.orchestrator.continueTaskSession({
      sessionId: firstResult.sessionId,
      feedback: 'Please add fixed.marker so verification succeeds',
    });

    expect(reworked.status).toBe('completed');
    expect(reworked.verifyResults[0]?.passed).toBe(true);
    expect(reworked.changedFiles).toEqual(['app.txt', 'fixed.marker']);
    // Usage accumulated across initial turn (100+50) and rework turn (80+40)
    expect(reworked.usage.inputTokens).toBe(180);
    expect(reworked.usage.outputTokens).toBe(90);
    expect(reworked.usage.turns).toBe(2);

    const finalPlan = await core.orchestrator.waitForPlan(submitted.planId, 10_000);
    expect(finalPlan.status).toBe('completed');
    expect(
      finalPlan.nodes.find((n) => n.nodeId === 'downstream')?.status,
    ).toBe('completed');

    // Trace includes both worker events and Daemon-emitted verify events
    const fullTrace = await core.orchestrator.getTaskTrace({
      sessionId: firstResult.sessionId,
      limit: 50,
      onlyErrors: false,
      includeToolCalls: true,
    });
    expect(fullTrace.events.some((e) => e.kind === 'verify' && e.isError)).toBe(
      true,
    );
    expect(
      fullTrace.events.some((e) => e.kind === 'verify' && e.isError === false),
    ).toBe(true);

    const errorsOnly = await core.orchestrator.getTaskTrace({
      sessionId: firstResult.sessionId,
      limit: 50,
      onlyErrors: true,
      includeToolCalls: true,
    });
    expect(errorsOnly.events.every((e) => e.isError === true)).toBe(true);
  }, 30_000);

  it(
    'auto-falls back via fallback_chain on worker failure and hard-blocks rule violations & cycles',
    async () => {
    const tmp = await makeTmpDir();
    const repoPath = await createTempGitRepo(tmp, 'fallback-repo');
    const core = makeCore(path.join(tmp, 'worktrees'));
    const ws = await core.workspaceManager.registerWorkspace({
      id: 'ws-fb',
      path: repoPath,
    });

    core.store.upsertRoutingRule({
      id: 'r-chain',
      name: 'Coding fallback',
      enabled: true,
      kind: 'fallback_chain',
      taskTypes: ['coding'],
      orderedModelIds: ['deepseek-chat', 'free-coder'],
    });
    core.store.upsertRoutingRule({
      id: 'r-no-opus-docs',
      name: 'Docs low cost only',
      enabled: true,
      kind: 'task_type_cost_cap',
      taskTypes: ['docs'],
      maxCostTier: 'low',
    });

    const mockWorker = new MockWorkerAdapter({
      models: defaultMockModels(),
      onStart: async (input): Promise<MockBehaviorResult> => {
        if (input.modelId === 'deepseek-reasoner') {
          return {
            status: 'failed',
            error: 'Upstream 503 overloaded',
            usage: { inputTokens: 20, outputTokens: 0, estimatedCost: 0.01, turns: 1, durationMs: 5 },
          };
        }
        return {
          status: 'completed',
          summary: `Succeeded on fallback model ${input.modelId}`,
          writeFiles: { 'fallback.txt': `${input.modelId}\n` },
        };
      },
    });
    core.workerRegistry.register(mockWorker);
    core.orchestrator.setApprovalMode('auto');

    // 1. Cycle in DAG rejected immediately
    await expect(
      core.orchestrator.submitPlan({
        title: 'Cyclic Plan',
        nodes: [
          {
            id: 'X',
            dependsOn: ['Y'],
            workspaceId: ws.id,
            workerId: mockWorker.workerId,
            modelId: 'deepseek-chat',
            taskType: 'coding',
            goal: 'X',
            constraints: [],
            verifyCommands: [],
          },
          {
            id: 'Y',
            dependsOn: ['X'],
            workspaceId: ws.id,
            workerId: mockWorker.workerId,
            modelId: 'deepseek-chat',
            taskType: 'coding',
            goal: 'Y',
            constraints: [],
            verifyCommands: [],
          },
        ],
      }),
    ).rejects.toThrow(/Cycle detected/i);

    // 2. Hard-rule violation rejected immediately before persisting
    await expect(
      core.orchestrator.submitPlan({
        title: 'Rule Violation Plan',
        nodes: [
          {
            id: 'doc-node',
            dependsOn: [],
            workspaceId: ws.id,
            workerId: mockWorker.workerId,
            modelId: 'claude-opus-4',
            taskType: 'docs',
            goal: 'Write README',
            constraints: [],
            verifyCommands: [],
          },
        ],
      }),
    ).rejects.toThrow(RuleViolationError);

    // 3. Initial model fails -> automatically retries on fallback_chain's deepseek-chat
    const plan = await core.orchestrator.submitPlan({
      title: 'Fallback Recovery Plan',
      nodes: [
        {
          id: 'recover',
          dependsOn: [],
          workspaceId: ws.id,
          workerId: mockWorker.workerId,
          modelId: 'deepseek-reasoner',
          taskType: 'coding',
          goal: 'Implement with automatic fallback',
          constraints: [],
          verifyCommands: [],
        },
      ],
    });

    const finalPlan = await core.orchestrator.waitForPlan(plan.planId, 10_000);
    expect(finalPlan.status).toBe('completed');
    expect(finalPlan.nodes[0]?.modelId).toBe('deepseek-chat');
    expect(mockWorker.startCalls.map((c) => c.modelId)).toEqual([
      'deepseek-reasoner',
      'deepseek-chat',
    ]);
    expect(core.store.getTask(finalPlan.nodes[0]!.taskId)?.retryCount).toBe(1);
  }, 30_000);

  it(
    'serves secured local HTTP REST + WebSocket real-time events and cleans up runtime file on shutdown',
    async () => {
    const tmp = await makeTmpDir();
    const repoPath = await createTempGitRepo(tmp, 'http-repo');
    const runtimeFilePath = path.join(tmp, 'daemon.runtime.json');
    const core = makeCore(path.join(tmp, 'worktrees'));
    const mockWorker = new MockWorkerAdapter({
      models: defaultMockModels(),
      onStart: async (input, emit) => {
        emit({
          kind: 'tool_call',
          toolName: 'edit_file',
          summary: `Editing files for ${input.nodeId}`,
        });
        return {
          summary: `HTTP/WS node ${input.nodeId} done`,
          writeFiles: { 'hello.txt': 'from-http-ws\n' },
        };
      },
    });
    core.workerRegistry.register(mockWorker);

    const handle = await startDaemonServer(core, {
      port: 0,
      runtimeFilePath,
    });
    servers.push(handle);

    // Runtime file written with loopback URL & bearer token
    const runtimeRaw = JSON.parse(await readFile(runtimeFilePath, 'utf8')) as {
      baseUrl: string;
      wsUrl: string;
      token: string;
      pid: number;
    };
    expect(runtimeRaw.baseUrl).toBe(handle.baseUrl);
    expect(runtimeRaw.wsUrl).toBe(handle.wsUrl);
    expect(runtimeRaw.token).toBe(handle.token);
    expect(runtimeRaw.pid).toBe(process.pid);

    const authHeaders = {
      Authorization: `Bearer ${handle.token}`,
      'Content-Type': 'application/json',
    };

    // 1. Auth & Origin security boundaries
    const unauthRes = await fetch(`${handle.baseUrl}/api/health`);
    expect(unauthRes.status).toBe(401);

    const badOriginRes = await fetch(`${handle.baseUrl}/api/health`, {
      headers: {
        ...authHeaders,
        Origin: 'https://evil.attacker.example',
      },
    });
    expect(badOriginRes.status).toBe(403);

    // Unauthenticated WebSocket upgrade must fail
    await expect(
      new Promise<void>((resolve, reject) => {
        const wsBad = new WebSocket(handle.wsUrl);
        wsBad.on('open', () => {
          wsBad.close();
          reject(new Error('Should not connect without token'));
        });
        wsBad.on('error', () => resolve());
      }),
    ).resolves.toBeUndefined();

    // 2. Connect authenticated WebSocket client & collect pushed events
    const receivedEvents: Array<DaemonEvent | { type: string; payload?: unknown }> = [];
    const wsClient = new WebSocket(
      `${handle.wsUrl}?token=${encodeURIComponent(handle.token)}`,
    );

    // Attach message listener BEFORE open resolves so the initial `hello` frame is captured
    wsClient.on('message', (data) => {
      receivedEvents.push(JSON.parse(data.toString('utf8')) as DaemonEvent);
    });

    await new Promise<void>((resolve, reject) => {
      wsClient.once('open', () => resolve());
      wsClient.once('error', reject);
    });

    // Ping/pong check
    wsClient.send(JSON.stringify({ type: 'ping' }));

    // 3. Register workspace, add hard rule, query quotas, submit plan (manual -> 202), approve, merge
    const wsRegRes = await fetch(`${handle.baseUrl}/api/workspaces`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'ws-http', path: repoPath }),
    });
    expect(wsRegRes.status).toBe(201);

    const ruleRes = await fetch(`${handle.baseUrl}/api/rules/docs-cap`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Docs cap',
        enabled: true,
        kind: 'task_type_cost_cap',
        taskTypes: ['docs'],
        maxCostTier: 'low',
      }),
    });
    expect(ruleRes.status).toBe(200);

    const quotaRes = await fetch(
      `${handle.baseUrl}/api/workers/quotas?taskType=docs`,
      { headers: authHeaders },
    );
    expect(quotaRes.status).toBe(200);
    const quotaJson = (await quotaRes.json()) as {
      models: Array<{ snapshot: { modelId: string }; allowed: boolean }>;
    };
    expect(
      quotaJson.models.find((m) => m.snapshot.modelId === 'claude-opus-4')
        ?.allowed,
    ).toBe(false);

    // Violating plan via HTTP returns 422 with structured nodeViolations
    const badPlanRes = await fetch(`${handle.baseUrl}/api/plans`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'Blocked via HTTP',
        nodes: [
          {
            id: 'd1',
            dependsOn: [],
            workspaceId: 'ws-http',
            workerId: mockWorker.workerId,
            modelId: 'claude-opus-4',
            taskType: 'docs',
            goal: 'Write docs with blocked expensive model',
          },
        ],
      }),
    });
    expect(badPlanRes.status).toBe(422);

    // Valid plan in manual mode returns 202 pending_approval
    const planRes = await fetch(`${handle.baseUrl}/api/plans`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'HTTP End-to-End Plan',
        nodes: [
          {
            id: 'step1',
            dependsOn: [],
            workspaceId: 'ws-http',
            workerId: mockWorker.workerId,
            modelId: 'deepseek-chat',
            taskType: 'coding',
            goal: 'Create hello.txt',
          },
        ],
      }),
    });
    expect(planRes.status).toBe(202);
    const createdPlan = (await planRes.json()) as {
      planId: string;
      status: string;
      nodes: Array<{ taskId: string }>;
    };
    expect(createdPlan.status).toBe('pending_approval');

    // Approve plan via HTTP -> executes & pushes events over WebSocket
    const approveRes = await fetch(
      `${handle.baseUrl}/api/plans/${createdPlan.planId}/approve`,
      { method: 'POST', headers: authHeaders, body: '{}' },
    );
    expect(approveRes.status).toBe(200);

    const finishedPlan = await core.orchestrator.waitForPlan(
      createdPlan.planId,
      10_000,
    );
    expect(finishedPlan.status).toBe('completed');

    const taskId = createdPlan.nodes[0]!.taskId;
    const taskResultRes = await fetch(
      `${handle.baseUrl}/api/tasks/${taskId}/result`,
      { headers: authHeaders },
    );
    expect(taskResultRes.status).toBe(200);
    const taskResult = (await taskResultRes.json()) as TaskResultPacket;
    expect(taskResult.changedFiles).toContain('hello.txt');

    const mergeRes = await fetch(`${handle.baseUrl}/api/tasks/${taskId}/merge`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'squash' }),
    });
    expect(mergeRes.status).toBe(200);
    expect(((await mergeRes.json()) as { merged: boolean }).merged).toBe(true);

    const usageRes = await fetch(
      `${handle.baseUrl}/api/usage/summary?planId=${createdPlan.planId}`,
      { headers: authHeaders },
    );
    expect(usageRes.status).toBe(200);
    expect(((await usageRes.json()) as { entryCount: number }).entryCount).toBe(1);

    // Wait briefly for WebSocket delivery & verify live event types arrived
    await delay(50);
    wsClient.close();

    const eventTypes = new Set(receivedEvents.map((e) => e.type));
    expect(eventTypes.has('hello')).toBe(true);
    expect(eventTypes.has('pong')).toBe(true);
    expect(eventTypes.has('plan.created')).toBe(true);
    expect(eventTypes.has('plan.approved')).toBe(true);
    expect(eventTypes.has('task.status')).toBe(true);
    expect(eventTypes.has('task.trace')).toBe(true);
    expect(eventTypes.has('task.completed')).toBe(true);
    expect(eventTypes.has('task.merged')).toBe(true);
    expect(eventTypes.has('plan.updated')).toBe(true);

    // Close daemon and verify runtime file was cleaned up
    await handle.close();
    servers.pop();
    await expect(access(runtimeFilePath)).rejects.toThrow();
  }, 30_000);

  it(
    'enforces per-task budget circuit breaker, cascades downstream cancel, and cleans up cancelled worktrees',
    async () => {
    const tmp = await makeTmpDir();
    const repoPath = await createTempGitRepo(tmp, 'breaker-repo');
    const core = makeCore(path.join(tmp, 'worktrees'));
    const ws = await core.workspaceManager.registerWorkspace({
      id: 'ws-breaker',
      path: repoPath,
    });

    core.store.upsertRoutingRule({
      id: 'cap-2cny',
      name: 'Strict 2 CNY per task',
      enabled: true,
      kind: 'task_budget_cap',
      maxCostPerTask: 2,
      currency: 'CNY',
      maxTurns: 3,
    });
    core.store.upsertRoutingRule({
      id: 'fb-unused',
      name: 'Fallback chain should not loop budget breaches',
      enabled: true,
      kind: 'fallback_chain',
      orderedModelIds: ['free-coder'],
    });

    const mockWorker = new MockWorkerAdapter({
      models: defaultMockModels(),
      onStart: async (input, _emit, isCancelled): Promise<MockBehaviorResult> => {
        if (input.nodeId === 'overspend') {
          return {
            status: 'completed',
            summary: 'Spent way too much',
            usage: {
              inputTokens: 50_000,
              outputTokens: 20_000,
              estimatedCost: 4.5, // exceeds hard cap 2 CNY!
              costUnit: 'CNY',
              turns: 2,
              durationMs: 40,
            },
          };
        }
        // Long-running task to test live cancel & worktree cleanup
        for (let i = 0; i < 40; i += 1) {
          if (isCancelled()) break;
          await delay(25);
        }
        return { summary: 'done' };
      },
    });
    core.workerRegistry.register(mockWorker);
    core.orchestrator.setApprovalMode('auto');

    // 1. Budget circuit breaker: overspend fails without auto-retry, downstream auto-cancels
    const p1 = await core.orchestrator.submitPlan({
      title: 'Budget Breaker Plan',
      nodes: [
        {
          id: 'overspend',
          dependsOn: [],
          workspaceId: ws.id,
          workerId: mockWorker.workerId,
          modelId: 'deepseek-chat',
          taskType: 'coding',
          goal: 'Run expensive task without explicit budgetCap (inherits hard cap)',
          constraints: [],
          verifyCommands: [],
        },
        {
          id: 'after',
          dependsOn: ['overspend'],
          workspaceId: ws.id,
          workerId: mockWorker.workerId,
          modelId: 'free-coder',
          taskType: 'docs',
          goal: 'Should be cascade-cancelled',
          constraints: [],
          verifyCommands: [],
        },
      ],
    });

    const done1 = await core.orchestrator.waitForPlan(p1.planId, 10_000);
    expect(done1.status).toBe('failed');
    const overspendNode = done1.nodes.find((n) => n.nodeId === 'overspend')!;
    const afterNode = done1.nodes.find((n) => n.nodeId === 'after')!;
    expect(overspendNode.status).toBe('failed');
    expect(overspendNode.error).toContain('exceeded budget cap');
    expect(afterNode.status).toBe('cancelled');
    // Must NOT auto-retry on budget breach
    expect(mockWorker.startCalls).toHaveLength(1);

    // 2. Live plan cancellation stops active task and removes its worktree
    const p2 = await core.orchestrator.submitPlan({
      title: 'Cancellable Plan',
      nodes: [
        {
          id: 'slow',
          dependsOn: [],
          workspaceId: ws.id,
          workerId: mockWorker.workerId,
          modelId: 'deepseek-chat',
          taskType: 'coding',
          goal: 'Slow task to cancel',
          constraints: [],
          verifyCommands: [],
        },
      ],
    });

    // Wait until sessionId & worktreePath are established
    let slowTask = core.store.getTask(p2.nodes[0]!.taskId)!;
    const deadline = Date.now() + 5_000;
    while ((!slowTask.sessionId || !slowTask.worktreePath) && Date.now() < deadline) {
      await delay(20);
      slowTask = core.store.getTask(p2.nodes[0]!.taskId)!;
    }
    const wtPath = slowTask.worktreePath!;
    expect(wtPath).toBeTruthy();

    await core.orchestrator.cancelTaskOrPlan({
      planId: p2.planId,
      keepBranch: false,
      reason: 'User aborted',
    });

    // Cancellation now awaits active run worktree cleanup before resolving
    const cancelledPlan = core.orchestrator.getPlanStatus(p2.planId);
    expect(cancelledPlan.status).toBe('cancelled');
    expect(mockWorker.cancelCalls).toContain(slowTask.sessionId);
    await expect(access(wtPath)).rejects.toThrow();
  }, 30_000);

  it(
    'serves static SPA assets safely while keeping API Bearer-protected and exposes plan detail, worktrees, and usage report',
    async () => {
      const tmp = await makeTmpDir();
      const repoPath = await createTempGitRepo(tmp, 'dashboard-repo');
      const staticDir = path.join(tmp, 'ui-dist');
      await mkdir(path.join(staticDir, 'assets'), { recursive: true });
      await writeFile(
        path.join(staticDir, 'index.html'),
        '<!doctype html><html><body><div id="root">AgentMesh UI</div></body></html>',
        'utf8',
      );
      await writeFile(
        path.join(staticDir, 'assets', 'app.js'),
        'console.log("agentmesh");',
        'utf8',
      );

      const core = makeCore(path.join(tmp, 'worktrees'));
      const ws = await core.workspaceManager.registerWorkspace({
        id: 'ws-dash',
        path: repoPath,
        name: 'Dashboard Repo',
      });
      const mockWorker = new MockWorkerAdapter({
        models: defaultMockModels(),
        onStart: async () => ({
          summary: 'Created feature artifact',
          writeFiles: { 'feature.txt': 'ok\n' },
          usage: {
            inputTokens: 1200,
            outputTokens: 600,
            estimatedCost: 0.42,
            costUnit: 'CNY',
            turns: 2,
            durationMs: 250,
          },
        }),
      });
      core.workerRegistry.register(mockWorker);

      const server = await startDaemonServer(core, {
        port: 0,
        runtimeFilePath: null,
        staticDir,
      });
      servers.push(server);

      const authHeaders = {
        Authorization: `Bearer ${server.token}`,
        'Content-Type': 'application/json',
      };

      // Static SPA assets work on loopback without Bearer token (including SPA fallback)
      const rootRes = await fetch(`${server.baseUrl}/`);
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get('content-type')).toContain('text/html');
      expect(await rootRes.text()).toContain('AgentMesh UI');

      const spaRouteRes = await fetch(`${server.baseUrl}/plans`);
      expect(spaRouteRes.status).toBe(200);
      expect(await spaRouteRes.text()).toContain('AgentMesh UI');

      const assetRes = await fetch(`${server.baseUrl}/assets/app.js`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get('content-type')).toContain('javascript');

      // Path traversal must be rejected (never serve outside staticDir)
      const traversalRes = await fetch(
        `${server.baseUrl}/%2e%2e/%2e%2e/package.json`,
      );
      expect([401, 403, 404]).toContain(traversalRes.status);

      // API routes remain strictly Bearer-protected
      const unauthApi = await fetch(`${server.baseUrl}/api/usage/report`);
      expect(unauthApi.status).toBe(401);

      // Submit a manual plan, inspect /detail, approve, then verify /worktrees & /usage/report
      const submitRes = await fetch(`${server.baseUrl}/api/plans`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          title: 'Dashboard E2E Plan',
          description: 'Verify detail, worktrees, and usage report endpoints',
          nodes: [
            {
              id: 'feat',
              title: 'Build Feature',
              dependsOn: [],
              workspaceId: ws.id,
              workerId: mockWorker.workerId,
              modelId: 'deepseek-chat',
              taskType: 'coding',
              goal: 'Write feature.txt',
              constraints: ['Keep minimal'],
              verifyCommands: [],
              routingReason: 'Balanced coding model',
            },
          ],
        }),
      });
      expect(submitRes.status).toBe(202);
      const pending = (await submitRes.json()) as { planId: string };

      const detailRes = await fetch(
        `${server.baseUrl}/api/plans/${encodeURIComponent(pending.planId)}/detail`,
        { headers: authHeaders },
      );
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        description?: string;
        tasks: Array<{ nodeId: string; goal: string; routingReason?: string }>;
      };
      expect(detail.description).toContain('Verify detail');
      expect(detail.tasks[0]?.goal).toBe('Write feature.txt');
      expect(detail.tasks[0]?.routingReason).toBe('Balanced coding model');

      const approveRes = await fetch(
        `${server.baseUrl}/api/plans/${encodeURIComponent(pending.planId)}/approve`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        },
      );
      expect(approveRes.status).toBe(200);
      await core.orchestrator.waitForPlan(pending.planId, 10_000);

      const wtRes = await fetch(`${server.baseUrl}/api/worktrees`, {
        headers: authHeaders,
      });
      expect(wtRes.status).toBe(200);
      const wtJson = (await wtRes.json()) as {
        worktrees: Array<{
          planId: string;
          nodeId: string;
          workspaceName: string;
          active: boolean;
          branch?: string;
        }>;
      };
      expect(wtJson.worktrees).toHaveLength(1);
      expect(wtJson.worktrees[0]?.workspaceName).toBe('Dashboard Repo');
      expect(wtJson.worktrees[0]?.active).toBe(true);
      expect(wtJson.worktrees[0]?.branch).toBeTruthy();

      const reportRes = await fetch(
        `${server.baseUrl}/api/usage/report?days=7&recentLimit=10`,
        { headers: authHeaders },
      );
      expect(reportRes.status).toBe(200);
      const report = (await reportRes.json()) as {
        today: { estimatedCost: number; inputTokens: number; entryCount: number };
        byDay: Array<{ day: string }>;
        byModel: Array<{ modelId: string; estimatedCost: number }>;
        recentEntries: Array<{ planId?: string }>;
      };
      expect(report.byDay).toHaveLength(7);
      expect(report.today.entryCount).toBeGreaterThanOrEqual(1);
      expect(report.today.inputTokens).toBe(1200);
      expect(report.today.estimatedCost).toBeCloseTo(0.42, 4);
      expect(report.byModel[0]?.modelId).toBe('deepseek-chat');
      expect(report.recentEntries[0]?.planId).toBe(pending.planId);
    },
    30_000,
  );

  it('supports authenticated POST /api/system/shutdown when enabled and rejects unauthorized callers', async () => {
    const tmp = await makeTmpDir();
    const core1 = createDaemonCore({
      storeOptions: { dbPath: path.join(tmp, 'no-shutdown.sqlite') },
      worktreeOptions: { worktreeBaseDir: path.join(tmp, 'wt1') },
    });
    const serverNoShutdown = await startDaemonServer(core1, {
      port: 0,
      runtimeFilePath: null,
      closeStoreOnShutdown: true,
    });
    servers.push(serverNoShutdown);

    const unauth = await fetch(`${serverNoShutdown.baseUrl}/api/system/shutdown`, {
      method: 'POST',
    });
    expect(unauth.status).toBe(401);

    const disabled = await fetch(`${serverNoShutdown.baseUrl}/api/system/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${serverNoShutdown.token}` },
    });
    expect(disabled.status).toBe(501);

    let shutdownCalls = 0;
    const core2 = createDaemonCore({
      storeOptions: { dbPath: path.join(tmp, 'with-shutdown.sqlite') },
      worktreeOptions: { worktreeBaseDir: path.join(tmp, 'wt2') },
    });
    const serverWithShutdown = await startDaemonServer(core2, {
      port: 0,
      runtimeFilePath: null,
      closeStoreOnShutdown: true,
      onShutdownRequested: () => {
        shutdownCalls += 1;
      },
    });
    servers.push(serverWithShutdown);

    const okRes = await fetch(`${serverWithShutdown.baseUrl}/api/system/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${serverWithShutdown.token}` },
    });
    expect(okRes.status).toBe(202);
    const body = (await okRes.json()) as { ok: boolean; shuttingDown: boolean };
    expect(body.ok).toBe(true);
    expect(body.shuttingDown).toBe(true);

    await delay(30);
    expect(shutdownCalls).toBe(1);
  });
});
