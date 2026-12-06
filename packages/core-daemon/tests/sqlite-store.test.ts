import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DshQuotaAggregator } from '@agentmesh/adapter-dsh';
import { SqliteStateStore } from '../src/index.js';

describe('@agentmesh/core-daemon SqliteStateStore', () => {
  let tempDir: string;
  let dbPath: string;
  let store: SqliteStateStore | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'agentmesh-sqlite-test-'));
    dbPath = path.join(tempDir, 'state', 'agentmesh.db');
  });

  afterEach(async () => {
    store?.close();
    store = undefined;
    await rm(tempDir, { recursive: true, force: true });
  });

  it('persists settings, rules, model profiles, budgets, plans, tasks, and usage across DB restarts', () => {
    const fixedNow = Date.parse('2026-12-04T15:00:00+08:00');
    store = new SqliteStateStore({ dbPath, now: () => fixedNow });

    // Default approval mode is manual, toggles cleanly
    expect(store.getApprovalMode()).toBe('manual');
    store.setApprovalMode('auto');
    expect(store.getApprovalMode()).toBe('auto');

    // Routing rules
    store.upsertRoutingRule(
      {
        id: 'rule-unit-test-low',
        name: 'Force low cost for unit tests',
        enabled: true,
        kind: 'task_type_cost_cap',
        taskTypes: ['unit-test', 'docs'],
        maxCostTier: 'low',
      },
      10,
    );
    store.upsertRoutingRule(
      {
        id: 'rule-floor',
        name: 'DeepSeek account floor',
        enabled: true,
        kind: 'quota_floor',
        providerId: 'deepseek-account',
        unit: 'CNY',
        minRemaining: 5,
        action: 'warn_and_fallback',
        fallbackModelIds: ['hy4flash-free'],
      },
      20,
    );

    // Model profiles
    store.upsertModelProfile({
      workerId: 'dsh-desktop',
      providerId: 'workbuddy',
      modelId: 'glm-5.2',
      displayName: 'GLM-5.2',
      capabilities: {
        tags: ['coding', 'refactor', 'long-context'],
        costTier: 'high',
        qualityTier: 5,
        contextWindow: 1_000_000,
      },
      enabled: true,
      priority: 90,
      notes: 'Prefer during night discount',
      updatedAt: new Date(fixedNow).toISOString(),
    });

    // Budgets
    store.upsertBudget({
      id: 'budget-global',
      scopeType: 'global',
      scopeKey: '*',
      dailyLimitCost: 50,
      monthlyLimitCost: 500,
      currency: 'CNY',
      enabled: true,
    });
    store.upsertBudget({
      id: 'budget-provider-api',
      scopeType: 'provider',
      scopeKey: 'deepseek-official',
      dailyLimitCost: 10,
      monthlyLimitCost: 100,
      currency: 'CNY',
      enabled: true,
    });

    // Plan + Tasks
    const created = store.createPlanWithTasks({
      planId: 'plan-01',
      title: 'Implement auth & tests',
      description: 'Two-node DAG',
      approvalMode: 'manual',
      initialStatus: 'pending_approval',
      initialTaskStatus: 'pending_approval',
      nodes: [
        {
          taskId: 'task-a',
          id: 'node-a',
          title: 'Write module',
          dependsOn: [],
          workspaceId: 'ws-1',
          workerId: 'dsh-desktop',
          providerId: 'deepseek-account',
          modelId: 'deepseek-chat',
          taskType: 'coding',
          goal: 'Implement feature',
          constraints: ['No extra deps'],
          verifyCommands: ['npm test'],
        },
        {
          taskId: 'task-b',
          id: 'node-b',
          title: 'Write unit tests',
          dependsOn: ['node-a'],
          workspaceId: 'ws-1',
          workerId: 'dsh-desktop',
          providerId: 'workbuddy',
          modelId: 'hy4flash-free',
          taskType: 'unit-test',
          goal: 'Add unit tests',
          constraints: [],
          verifyCommands: [],
        },
      ],
    });
    expect(created.plan.id).toBe('plan-01');
    expect(created.tasks).toHaveLength(2);

    store.updateTask('task-a', {
      status: 'running',
      sessionId: 'sess-a1',
      worktreeBranch: 'agentmesh/plan-01-node-a',
    });

    // Usage ledger entries
    store.recordUsage({
      planId: 'plan-01',
      taskId: 'task-a',
      sessionId: 'sess-a1',
      workerId: 'dsh-desktop',
      providerId: 'deepseek-official',
      modelId: 'deepseek-reasoner',
      inputTokens: 1200,
      outputTokens: 400,
      estimatedCost: 4.5,
      costUnit: 'CNY',
      turns: 2,
      durationMs: 3200,
    });
    store.recordUsage({
      planId: 'plan-01',
      taskId: 'task-a',
      sessionId: 'sess-a1',
      workerId: 'dsh-desktop',
      providerId: 'deepseek-official',
      modelId: 'deepseek-reasoner',
      inputTokens: 800,
      outputTokens: 200,
      estimatedCost: 6.0,
      costUnit: 'CNY',
      turns: 1,
      durationMs: 1800,
    });

    // Close and reopen DB file to verify durable persistence
    store.close();
    store = new SqliteStateStore({ dbPath, now: () => fixedNow });

    expect(store.getApprovalMode()).toBe('auto');
    expect(store.listRoutingRules(true)).toHaveLength(2);
    expect(store.getModelProfile('dsh-desktop', 'workbuddy', 'glm-5.2')?.priority).toBe(90);
    expect(store.listBudgets(true)).toHaveLength(2);

    const plan = store.getPlan('plan-01');
    expect(plan?.title).toBe('Implement auth & tests');
    const bySession = store.getTaskBySessionId('sess-a1');
    expect(bySession?.id).toBe('task-a');
    expect(bySession?.status).toBe('running');

    const summary = store.queryUsageSummary({
      providerId: 'deepseek-official',
      day: '2026-12-04',
    });
    expect(summary.inputTokens).toBe(2000);
    expect(summary.outputTokens).toBe(600);
    expect(summary.estimatedCost).toBe(10.5);
    expect(summary.entryCount).toBe(2);
  });

  it('connects SQLite usage_ledger & budgets directly into DshQuotaAggregator via createLocalBudgetProvider()', async () => {
    const fixedNow = Date.parse('2026-12-04T15:00:00+08:00');
    store = new SqliteStateStore({ dbPath: ':memory:', now: () => fixedNow });

    store.upsertBudget({
      id: 'b-global',
      scopeType: 'global',
      scopeKey: '*',
      dailyLimitCost: 100,
      monthlyLimitCost: 1000,
      currency: 'CNY',
      enabled: true,
    });
    store.upsertBudget({
      id: 'b-api',
      scopeType: 'provider',
      scopeKey: 'deepseek-official',
      dailyLimitCost: 5,
      monthlyLimitCost: 50,
      currency: 'CNY',
      enabled: true,
    });

    // Spend 5.20 CNY on deepseek-official today -> exceeds provider daily limit of 5
    store.recordUsage({
      workerId: 'dsh-desktop',
      providerId: 'deepseek-official',
      modelId: 'deepseek-chat',
      estimatedCost: 5.2,
      costUnit: 'CNY',
    });

    const aggregator = new DshQuotaAggregator({
      workerId: 'dsh-desktop',
      dshHome: path.join(tempDir, 'empty-dsh-home'),
      now: () => fixedNow,
      deepSeekApi: { allowEnvFallback: false },
      localBudget: {
        provider: store.createLocalBudgetProvider(),
      },
    });

    const snapshots = await aggregator.collectSnapshots({
      discoverySource: 'bridge',
      discoveredSnapshots: [
        {
          workerId: 'dsh-desktop',
          providerId: 'deepseek-official',
          modelId: 'deepseek-chat',
          displayName: 'DeepSeek Chat',
          availability: 'ok',
          quota: {
            source: 'local_budget',
            unit: 'CNY',
            refreshedAt: new Date(fixedNow).toISOString(),
          },
          localBudget: { dailyUsedCost: 0, monthlyUsedCost: 0, currency: 'CNY' },
          capabilities: { tags: ['coding'], costTier: 'low', qualityTier: 4 },
        },
      ],
    });

    expect(snapshots).toHaveLength(1);
    const snap = snapshots[0]!;
    expect(snap.localBudget.dailyUsedCost).toBe(5.2);
    expect(snap.localBudget.dailyLimitCost).toBe(5);
    expect(snap.availability).toBe('exhausted');
    expect(snap.quota.note).toContain('local-budget-exceeded');
  });
});
