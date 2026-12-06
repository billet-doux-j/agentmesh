import { describe, expect, it } from 'vitest';
import {
  BridgeHealthResponseSchema,
  CancelTaskOrPlanInputSchema,
  EnsureWorkspaceInputSchema,
  MCP_TOOL_NAMES,
  ModelQuotaSnapshotSchema,
  RoutingRuleSchema,
  SubmitExecutionPlanInputSchema,
  type WorkerAdapter,
} from '../src/index.js';

describe('@agentmesh/shared schemas', () => {
  it('validates a complete ModelQuotaSnapshot', () => {
    const parsed = ModelQuotaSnapshotSchema.parse({
      workerId: 'dsh-desktop',
      providerId: 'workbuddy-cn',
      modelId: 'workbuddy-cn/deepseek-v3.2',
      displayName: 'DeepSeek V3.2 (WorkBuddy)',
      availability: 'ok',
      quota: {
        source: 'agent_native',
        remainingAmount: 420.5,
        unit: 'credits',
        creditMultiplier: 0.5,
        note: 'Pool healthy (3 active accounts)',
        refreshedAt: '2026-12-04T11:30:00.000Z',
      },
      localBudget: {
        dailyUsedCost: 1.25,
        dailyLimitCost: 20,
        monthlyUsedCost: 14.8,
        monthlyLimitCost: 200,
      },
      capabilities: {
        tags: ['coding', 'refactor', 'fast'],
        costTier: 'low',
        qualityTier: 4,
        contextWindow: 128000,
      },
    });

    expect(parsed.localBudget.currency).toBe('CNY');
    expect(parsed.quota.creditMultiplier).toBe(0.5);
  });

  it('validates discriminated RoutingRule variants', () => {
    const floorRule = RoutingRuleSchema.parse({
      id: 'rule-floor-1',
      name: 'DeepSeek API balance guard',
      kind: 'quota_floor',
      providerId: 'deepseek-api',
      unit: 'CNY',
      minRemaining: 10,
      action: 'warn_and_fallback',
      fallbackModelIds: ['our-free-model/default'],
    });
    expect(floorRule.kind).toBe('quota_floor');
    expect(floorRule.enabled).toBe(true);

    const capRule = RoutingRuleSchema.parse({
      id: 'rule-test-cheap',
      name: 'Unit tests use low/free models',
      kind: 'task_type_cost_cap',
      taskTypes: ['unit-test', 'docs'],
      maxCostTier: 'low',
    });
    expect(capRule.kind).toBe('task_type_cost_cap');
  });

  it('accepts a valid diamond DAG plan and rejects cyclic plans', () => {
    const validPlan = SubmitExecutionPlanInputSchema.safeParse({
      title: 'Implement auth module with tests',
      nodes: [
        {
          id: 'spec',
          dependsOn: [],
          workspaceId: 'ws-1',
          workerId: 'dsh-desktop',
          modelId: 'deepseek-reasoner',
          taskType: 'coding',
          goal: 'Create auth types and interfaces',
        },
        {
          id: 'impl',
          dependsOn: ['spec'],
          workspaceId: 'ws-1',
          workerId: 'dsh-desktop',
          modelId: 'deepseek-chat',
          taskType: 'coding',
          goal: 'Implement auth service',
        },
        {
          id: 'tests',
          dependsOn: ['spec'],
          workspaceId: 'ws-1',
          workerId: 'dsh-desktop',
          modelId: 'deepseek-chat',
          taskType: 'unit-test',
          goal: 'Write auth unit tests',
        },
        {
          id: 'integrate',
          dependsOn: ['impl', 'tests'],
          workspaceId: 'ws-1',
          workerId: 'dsh-desktop',
          modelId: 'deepseek-chat',
          taskType: 'review',
          goal: 'Wire auth module and run full test suite',
        },
      ],
    });
    expect(validPlan.success).toBe(true);

    const cyclicPlan = SubmitExecutionPlanInputSchema.safeParse({
      title: 'Cyclic plan',
      nodes: [
        {
          id: 'a',
          dependsOn: ['b'],
          workspaceId: 'ws-1',
          workerId: 'dsh-desktop',
          modelId: 'deepseek-chat',
          goal: 'Step A',
        },
        {
          id: 'b',
          dependsOn: ['a'],
          workspaceId: 'ws-1',
          workerId: 'dsh-desktop',
          modelId: 'deepseek-chat',
          goal: 'Step B',
        },
      ],
    });
    expect(cyclicPlan.success).toBe(false);
  });

  it('enforces safe dirName in EnsureWorkspaceInputSchema', () => {
    expect(
      EnsureWorkspaceInputSchema.safeParse({
        parentRootId: 'root-projects',
        dirName: 'my-demo_app.v1',
      }).success,
    ).toBe(true);

    expect(
      EnsureWorkspaceInputSchema.safeParse({
        parentRootId: 'root-projects',
        dirName: '../escape',
      }).success,
    ).toBe(false);

    expect(
      EnsureWorkspaceInputSchema.safeParse({
        parentRootId: 'root-projects',
        dirName: 'nested/path',
      }).success,
    ).toBe(false);
  });

  it('requires at least one of planId or taskId in CancelTaskOrPlanInputSchema', () => {
    expect(CancelTaskOrPlanInputSchema.safeParse({}).success).toBe(false);
    expect(
      CancelTaskOrPlanInputSchema.safeParse({ planId: 'plan-1' }).success,
    ).toBe(true);
    expect(
      CancelTaskOrPlanInputSchema.safeParse({ taskId: 'task-1' }).success,
    ).toBe(true);
  });

  it('exposes exactly 10 standard MCP tools and valid Bridge schemas', () => {
    expect(MCP_TOOL_NAMES).toHaveLength(10);

    const health = BridgeHealthResponseSchema.parse({
      ok: true,
      bridgeVersion: '0.1.0',
      dshVersion: '0.2.2-rc.5',
      pid: 12345,
      uptimeMs: 5000,
      services: ['llm', 'session'],
      checkedAt: '2026-12-04T11:30:00.000Z',
    });
    expect(health.ok).toBe(true);
  });

  it('supports strongly typed WorkerAdapter implementations', async () => {
    const mockAdapter: WorkerAdapter = {
      workerId: 'mock-dsh',
      kind: 'dsh',
      async healthCheck() {
        return {
          workerId: 'mock-dsh',
          kind: 'dsh',
          status: 'online',
          transport: 'bridge',
          checkedAt: new Date().toISOString(),
        };
      },
      async listModelsAndQuotas() {
        return [];
      },
      async startTask(input) {
        return {
          sessionId: 'sess-1',
          taskId: input.taskId,
          workerId: 'mock-dsh',
          status: 'completed',
          startedAt: new Date().toISOString(),
          async waitForCompletion() {
            return {
              taskId: input.taskId,
              planId: input.planId,
              nodeId: input.nodeId,
              sessionId: 'sess-1',
              status: 'needs_review',
              summary: 'Done',
              changedFiles: [],
              diffStat: '',
              diffPreview: '',
              verifyResults: [],
              usage: { inputTokens: 10, outputTokens: 20, turns: 1, durationMs: 50 },
            };
          },
        };
      },
      async continueSession(input) {
        return {
          sessionId: input.sessionId,
          taskId: input.taskId,
          workerId: 'mock-dsh',
          status: 'completed',
          startedAt: new Date().toISOString(),
          async waitForCompletion() {
            return {
              taskId: input.taskId,
              planId: 'plan-1',
              nodeId: 'node-1',
              sessionId: input.sessionId,
              status: 'needs_review',
              summary: 'Revised',
              changedFiles: [],
              diffStat: '',
              diffPreview: '',
              verifyResults: [],
              usage: { inputTokens: 5, outputTokens: 10, turns: 1, durationMs: 30 },
            };
          },
        };
      },
      async getTrace(sessionId) {
        return {
          sessionId,
          events: [],
          totalCount: 0,
          hasMore: false,
        };
      },
      async cancel() {
        return;
      },
    };

    const health = await mockAdapter.healthCheck();
    expect(health.status).toBe('online');
  });
});
