import type {
  ModelCapabilityProfile,
  ModelQuotaSnapshot,
  RoutingRule,
} from '@agentmesh/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildTaskModelTriedKey,
  RoutingRuleEngine,
  SqliteStateStore,
} from '../src/index.js';

const NOW_ISO = '2026-12-04T12:00:00.000Z';

function makeSnapshot(
  overrides: Partial<ModelQuotaSnapshot> & {
    workerId?: string;
    providerId?: string;
    modelId?: string;
  } = {},
): ModelQuotaSnapshot {
  return {
    workerId: overrides.workerId ?? 'dsh-desktop',
    providerId: overrides.providerId ?? 'deepseek-account',
    modelId: overrides.modelId ?? 'deepseek-chat',
    displayName: overrides.displayName ?? overrides.modelId ?? 'DeepSeek Chat',
    availability: overrides.availability ?? 'ok',
    quota: overrides.quota ?? {
      source: 'agent_native',
      remainingAmount: 50,
      unit: 'CNY',
      refreshedAt: NOW_ISO,
    },
    localBudget: overrides.localBudget ?? {
      dailyUsedCost: 1,
      dailyLimitCost: 20,
      monthlyUsedCost: 10,
      monthlyLimitCost: 200,
      currency: 'CNY',
    },
    capabilities: overrides.capabilities ?? {
      tags: ['coding', 'refactor'],
      costTier: 'low',
      qualityTier: 4,
      contextWindow: 128_000,
      supportsTools: true,
    },
  };
}

describe('RoutingRuleEngine', () => {
  const stores: SqliteStateStore[] = [];

  function createEngine(): {
    store: SqliteStateStore;
    engine: RoutingRuleEngine;
  } {
    const store = new SqliteStateStore({ dbPath: ':memory:' });
    stores.push(store);
    return { store, engine: new RoutingRuleEngine(store) };
  }

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop()?.close();
    }
  });

  it('overlays user ModelCapabilityProfile overrides, disablement, and priority sorting', () => {
    const { store, engine } = createEngine();

    const cheap = makeSnapshot({
      modelId: 'deepseek-chat',
      capabilities: {
        tags: ['coding'],
        costTier: 'low',
        qualityTier: 3,
        contextWindow: 64_000,
      },
    });
    const strong = makeSnapshot({
      providerId: 'workbuddy-cn',
      modelId: 'claude-sonnet-4',
      capabilities: {
        tags: ['coding', 'reasoning'],
        costTier: 'high',
        qualityTier: 5,
        contextWindow: 200_000,
      },
    });
    const disabledModel = makeSnapshot({
      providerId: 'our-free-model',
      modelId: 'free-beta',
      capabilities: { tags: ['fast'], costTier: 'free', qualityTier: 2 },
    });

    const profileOverride: ModelCapabilityProfile = {
      workerId: 'dsh-desktop',
      providerId: 'deepseek-account',
      modelId: 'deepseek-chat',
      displayName: 'DeepSeek Custom Preferred',
      capabilities: {
        tags: ['coding', 'test', 'fast'],
        costTier: 'low',
        qualityTier: 4,
      },
      enabled: true,
      priority: 100,
      updatedAt: NOW_ISO,
    };
    const disableProfile: ModelCapabilityProfile = {
      workerId: 'dsh-desktop',
      providerId: 'our-free-model',
      modelId: 'free-beta',
      capabilities: { tags: ['fast'], costTier: 'free', qualityTier: 2 },
      enabled: false,
      priority: 0,
      notes: 'Unstable free endpoint',
      updatedAt: NOW_ISO,
    };

    store.upsertModelProfile(profileOverride);
    store.upsertModelProfile(disableProfile);

    const decisions = engine.evaluateModels([strong, disabledModel, cheap]);
    expect(decisions).toHaveLength(3);

    // Priority 100 model sorted first with merged displayName & preserved contextWindow
    expect(decisions[0]?.snapshot.modelId).toBe('deepseek-chat');
    expect(decisions[0]?.snapshot.displayName).toBe('DeepSeek Custom Preferred');
    expect(decisions[0]?.snapshot.capabilities.contextWindow).toBe(64_000);
    expect(decisions[0]?.allowed).toBe(true);

    // Next allowed model
    expect(decisions[1]?.snapshot.modelId).toBe('claude-sonnet-4');
    expect(decisions[1]?.allowed).toBe(true);

    // Disabled model sorted last with explicit violation
    expect(decisions[2]?.snapshot.modelId).toBe('free-beta');
    expect(decisions[2]?.allowed).toBe(false);
    expect(decisions[2]?.blockedByRules[0]?.ruleId).toBe(
      'model_profile_disabled',
    );
    expect(decisions[2]?.blockedByRules[0]?.reason).toContain('Unstable');
  });

  it('enforces all 5 RoutingRule kinds and built-in availability/budget gates', () => {
    const { store, engine } = createEngine();

    const rules: RoutingRule[] = [
      {
        id: 'r-block',
        name: 'Block risky provider',
        enabled: true,
        kind: 'provider_blocklist',
        providerIds: ['blocked-provider'],
        modelIds: ['workbuddy-cn/gpt-expensive'],
        reason: 'Disabled by cost policy',
      },
      {
        id: 'r-floor-disable',
        name: 'DeepSeek account balance floor',
        enabled: true,
        kind: 'quota_floor',
        providerId: 'deepseek-account',
        unit: 'CNY',
        minRemaining: 10,
        action: 'disable',
        fallbackModelIds: ['deepseek-api/deepseek-chat'],
      },
      {
        id: 'r-floor-warn',
        name: 'WorkBuddy low credit warning',
        enabled: true,
        kind: 'quota_floor',
        providerId: 'workbuddy-cn',
        unit: 'credits',
        minRemaining: 100,
        action: 'warn_and_fallback',
        fallbackModelIds: ['deepseek-api/deepseek-chat'],
      },
      {
        id: 'r-cost-cap',
        name: 'Low-cost models for unit tests and docs',
        enabled: true,
        kind: 'task_type_cost_cap',
        taskTypes: ['unit-test', 'docs'],
        maxCostTier: 'low',
      },
      {
        id: 'r-budget-cap',
        name: 'Per-task spend & turn cap',
        enabled: true,
        kind: 'task_budget_cap',
        maxCostPerTask: 5,
        currency: 'CNY',
        maxTurns: 12,
      },
      {
        id: 'r-fallback',
        name: 'Coding fallback chain',
        enabled: true,
        kind: 'fallback_chain',
        taskTypes: ['coding'],
        orderedModelIds: [
          'deepseek-api/deepseek-chat',
          'our-free-model/free-coder',
        ],
      },
    ];
    rules.forEach((r, idx) => store.upsertRoutingRule(r, idx));

    const snapshots: ModelQuotaSnapshot[] = [
      makeSnapshot({
        providerId: 'blocked-provider',
        modelId: 'any-model',
      }),
      makeSnapshot({
        providerId: 'deepseek-account',
        modelId: 'deepseek-reasoner',
        quota: {
          source: 'agent_native',
          remainingAmount: 4.5, // below floor 10
          unit: 'CNY',
          refreshedAt: NOW_ISO,
        },
        capabilities: { tags: ['reasoning'], costTier: 'medium', qualityTier: 5 },
      }),
      makeSnapshot({
        providerId: 'workbuddy-cn',
        modelId: 'claude-opus',
        quota: {
          source: 'agent_native',
          remainingAmount: 40, // below 100 -> warn_and_fallback
          unit: 'credits',
          refreshedAt: NOW_ISO,
        },
        capabilities: { tags: ['coding'], costTier: 'high', qualityTier: 5 },
      }),
      makeSnapshot({
        providerId: 'deepseek-api',
        modelId: 'deepseek-chat',
        quota: {
          source: 'provider_api',
          remainingAmount: 80,
          unit: 'CNY',
          refreshedAt: NOW_ISO,
        },
        capabilities: { tags: ['coding', 'test'], costTier: 'low', qualityTier: 4 },
      }),
      makeSnapshot({
        providerId: 'our-free-model',
        modelId: 'free-coder',
        quota: {
          source: 'local_budget',
          remainingAmount: 999,
          unit: 'requests',
          refreshedAt: NOW_ISO,
        },
        capabilities: { tags: ['coding', 'fast'], costTier: 'free', qualityTier: 3 },
      }),
      makeSnapshot({
        providerId: 'local-over-budget',
        modelId: 'capped-model',
        localBudget: {
          dailyUsedCost: 25,
          dailyLimitCost: 20,
          monthlyUsedCost: 25,
          monthlyLimitCost: 200,
          currency: 'CNY',
        },
      }),
    ];

    // Evaluate for unit-test: high-cost claude-opus must be blocked by task_type_cost_cap
    const unitTestDecisions = engine.evaluateModels(snapshots, {
      taskType: 'unit-test',
    });
    const byKey = new Map(
      unitTestDecisions.map((d) => [
        `${d.snapshot.providerId}/${d.snapshot.modelId}`,
        d,
      ]),
    );

    expect(byKey.get('blocked-provider/any-model')?.allowed).toBe(false);
    expect(byKey.get('deepseek-account/deepseek-reasoner')?.allowed).toBe(false);
    expect(
      byKey.get('deepseek-account/deepseek-reasoner')?.blockedByRules.map((v) => v.ruleId),
    ).toContain('r-floor-disable');
    expect(byKey.get('workbuddy-cn/claude-opus')?.allowed).toBe(false);
    expect(
      byKey.get('workbuddy-cn/claude-opus')?.blockedByRules.map((v) => v.ruleId),
    ).toContain('r-cost-cap');
    expect(byKey.get('workbuddy-cn/claude-opus')?.warnings[0]).toContain(
      'WorkBuddy low credit warning',
    );
    expect(byKey.get('local-over-budget/capped-model')?.allowed).toBe(false);
    expect(
      byKey.get('local-over-budget/capped-model')?.blockedByRules[0]?.ruleId,
    ).toBe('builtin_local_daily_budget');
    expect(byKey.get('deepseek-api/deepseek-chat')?.allowed).toBe(true);
    expect(byKey.get('our-free-model/free-coder')?.allowed).toBe(true);

    // Evaluate for coding: claude-opus is allowed (only warned by warn_and_fallback)
    const codingCheck = engine.validateNodeAssignment(
      {
        workerId: 'dsh-desktop',
        providerId: 'workbuddy-cn',
        modelId: 'claude-opus',
        taskType: 'coding',
      },
      snapshots,
    );
    expect(codingCheck.allowed).toBe(true);
    expect(codingCheck.warnings.length).toBeGreaterThan(0);
    // Omitted budgetCap automatically inherits hard rule caps!
    expect(codingCheck.effectiveBudgetCap).toEqual({
      currency: 'CNY',
      maxCost: 5,
      maxTurns: 12,
    });

    // Requesting budgetCap above task_budget_cap is hard-rejected
    const overCapCheck = engine.validateNodeAssignment(
      {
        workerId: 'dsh-desktop',
        providerId: 'deepseek-api',
        modelId: 'deepseek-chat',
        taskType: 'coding',
        budgetCap: { currency: 'CNY', maxCost: 15, maxTurns: 30 },
      },
      snapshots,
    );
    expect(overCapCheck.allowed).toBe(false);
    expect(overCapCheck.violations.map((v) => v.ruleId)).toEqual([
      'r-budget-cap',
      'r-budget-cap',
    ]);

    // Unknown/fabricated model cannot bypass hard rules
    const unknownCheck = engine.validateNodeAssignment(
      {
        workerId: 'dsh-desktop',
        modelId: 'hallucinated-super-model',
        taskType: 'coding',
      },
      snapshots,
    );
    expect(unknownCheck.allowed).toBe(false);
    expect(unknownCheck.violations[0]?.ruleId).toBe('builtin_unknown_model');

    // Fallback chain resolution skips already-tried models and returns valid ordered fallbacks
    const tried = new Set<string>([
      buildTaskModelTriedKey('dsh-desktop', 'deepseek-api', 'deepseek-chat'),
    ]);
    const fallbacks = engine.resolveFallbackCandidates(
      {
        workerId: 'dsh-desktop',
        providerId: 'deepseek-api',
        modelId: 'deepseek-chat',
        taskType: 'coding',
      },
      snapshots,
      tried,
    );
    expect(fallbacks.map((m) => `${m.providerId}/${m.modelId}`)).toEqual([
      'our-free-model/free-coder',
    ]);
  });
});
