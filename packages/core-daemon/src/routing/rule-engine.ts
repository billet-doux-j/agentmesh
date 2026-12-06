import {
  COST_TIER_RANK,
  FilteredModelDecisionSchema,
  ModelQuotaSnapshotSchema,
  TaskBudgetCapSchema,
  type FilteredModelDecision,
  type ModelCapabilityProfile,
  type ModelQuotaSnapshot,
  type RoutingRule,
  type RuleViolation,
  type TaskBudgetCap,
  type TaskType,
} from '@agentmesh/shared';
import type { SqliteStateStore } from '../storage/sqlite-store.js';

export interface EvaluateModelsOptions {
  readonly workerId?: string;
  readonly taskType?: TaskType;
  readonly budgetCap?: TaskBudgetCap;
  readonly rules?: readonly RoutingRule[];
  readonly profiles?: readonly ModelCapabilityProfile[];
}

export interface NodeAssignmentInput {
  readonly nodeId?: string;
  readonly workerId: string;
  readonly modelId: string;
  readonly providerId?: string;
  readonly taskType: TaskType;
  readonly budgetCap?: TaskBudgetCap;
}

export interface NodeRuleValidationResult {
  readonly allowed: boolean;
  readonly matchedSnapshot?: ModelQuotaSnapshot;
  readonly decision?: FilteredModelDecision;
  readonly violations: RuleViolation[];
  readonly warnings: string[];
  readonly effectiveBudgetCap?: TaskBudgetCap;
}

export interface NodeViolationSummary {
  readonly nodeId: string;
  readonly workerId: string;
  readonly modelId: string;
  readonly violations: readonly RuleViolation[];
}

export class RuleViolationError extends Error {
  readonly nodeViolations: readonly NodeViolationSummary[];

  constructor(
    message: string,
    nodeViolations: readonly NodeViolationSummary[],
  ) {
    super(message);
    this.name = 'RuleViolationError';
    this.nodeViolations = nodeViolations;
  }
}

interface ProfiledSnapshot {
  readonly snapshot: ModelQuotaSnapshot;
  readonly profileEnabled: boolean;
  readonly profilePriority: number;
  readonly profileNotes?: string;
}

function modelCompositeKey(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`;
}

function snapshotIdentityKey(snapshot: ModelQuotaSnapshot): string {
  return `${snapshot.workerId}::${snapshot.providerId}::${snapshot.modelId}`;
}

function matchesModelSelector(
  snapshot: ModelQuotaSnapshot,
  selector: string,
): boolean {
  const trimmed = selector.trim();
  if (!trimmed) return false;
  return (
    snapshot.modelId === trimmed ||
    modelCompositeKey(snapshot.providerId, snapshot.modelId) === trimmed ||
    `${snapshot.workerId}/${snapshot.providerId}/${snapshot.modelId}` === trimmed
  );
}

function findMatchingProfile(
  snapshot: ModelQuotaSnapshot,
  profiles: readonly ModelCapabilityProfile[],
): ModelCapabilityProfile | undefined {
  let wildcardMatch: ModelCapabilityProfile | undefined;
  for (const profile of profiles) {
    if (profile.workerId !== snapshot.workerId) continue;
    if (profile.modelId !== snapshot.modelId) continue;
    if (profile.providerId === snapshot.providerId) {
      return profile;
    }
    if (profile.providerId === '*') {
      wildcardMatch = profile;
    }
  }
  return wildcardMatch;
}

function applyProfileToSnapshot(
  snapshot: ModelQuotaSnapshot,
  profile: ModelCapabilityProfile | undefined,
): ProfiledSnapshot {
  if (!profile) {
    return {
      snapshot,
      profileEnabled: true,
      profilePriority: 0,
    };
  }

  const mergedCapabilities = {
    ...snapshot.capabilities,
    ...profile.capabilities,
    tags: [...profile.capabilities.tags],
    ...(profile.capabilities.contextWindow !== undefined
      ? { contextWindow: profile.capabilities.contextWindow }
      : snapshot.capabilities.contextWindow !== undefined
        ? { contextWindow: snapshot.capabilities.contextWindow }
        : {}),
    ...(profile.capabilities.maxOutputTokens !== undefined
      ? { maxOutputTokens: profile.capabilities.maxOutputTokens }
      : snapshot.capabilities.maxOutputTokens !== undefined
        ? { maxOutputTokens: snapshot.capabilities.maxOutputTokens }
        : {}),
    ...(profile.capabilities.supportsTools !== undefined
      ? { supportsTools: profile.capabilities.supportsTools }
      : snapshot.capabilities.supportsTools !== undefined
        ? { supportsTools: snapshot.capabilities.supportsTools }
        : {}),
    ...(profile.capabilities.supportsVision !== undefined
      ? { supportsVision: profile.capabilities.supportsVision }
      : snapshot.capabilities.supportsVision !== undefined
        ? { supportsVision: snapshot.capabilities.supportsVision }
        : {}),
  };

  const mergedSnapshot = ModelQuotaSnapshotSchema.parse({
    ...snapshot,
    displayName: profile.displayName ?? snapshot.displayName,
    capabilities: mergedCapabilities,
  });

  return {
    snapshot: mergedSnapshot,
    profileEnabled: profile.enabled,
    profilePriority: profile.priority,
    ...(profile.notes ? { profileNotes: profile.notes } : {}),
  };
}

function resolveBudgetCapPolicy(
  requested: TaskBudgetCap | undefined,
  rules: readonly RoutingRule[],
): {
  readonly effectiveBudgetCap?: TaskBudgetCap;
  readonly violations: RuleViolation[];
} {
  const violations: RuleViolation[] = [];
  const capRules = rules.filter(
    (r): r is Extract<RoutingRule, { kind: 'task_budget_cap' }> =>
      r.enabled && r.kind === 'task_budget_cap',
  );

  if (capRules.length === 0) {
    return {
      ...(requested ? { effectiveBudgetCap: TaskBudgetCapSchema.parse(requested) } : {}),
      violations,
    };
  }

  const currency: 'CNY' | 'USD' =
    requested?.currency ?? capRules[0]?.currency ?? 'CNY';

  let strictestCost: number | undefined;
  let strictestTurns: number | undefined;

  for (const rule of capRules) {
    if (rule.currency === currency) {
      if (
        requested?.maxCost !== undefined &&
        requested.maxCost > rule.maxCostPerTask
      ) {
        violations.push({
          ruleId: rule.id,
          ruleName: rule.name,
          reason: `Requested task maxCost (${String(requested.maxCost)} ${currency}) exceeds hard cap (${String(rule.maxCostPerTask)} ${rule.currency})`,
        });
      }
      strictestCost =
        strictestCost === undefined
          ? rule.maxCostPerTask
          : Math.min(strictestCost, rule.maxCostPerTask);
    }

    if (rule.maxTurns !== undefined) {
      if (
        requested?.maxTurns !== undefined &&
        requested.maxTurns > rule.maxTurns
      ) {
        violations.push({
          ruleId: rule.id,
          ruleName: rule.name,
          reason: `Requested task maxTurns (${String(requested.maxTurns)}) exceeds hard cap (${String(rule.maxTurns)})`,
        });
      }
      strictestTurns =
        strictestTurns === undefined
          ? rule.maxTurns
          : Math.min(strictestTurns, rule.maxTurns);
    }
  }

  const effectiveCost =
    requested?.maxCost !== undefined && strictestCost !== undefined
      ? Math.min(requested.maxCost, strictestCost)
      : requested?.maxCost ?? strictestCost;

  const effectiveTurns =
    requested?.maxTurns !== undefined && strictestTurns !== undefined
      ? Math.min(requested.maxTurns, strictestTurns)
      : requested?.maxTurns ?? strictestTurns;

  const hasAnyLimit =
    effectiveCost !== undefined ||
    effectiveTurns !== undefined ||
    requested?.timeoutSeconds !== undefined;

  return {
    ...(hasAnyLimit
      ? {
          effectiveBudgetCap: TaskBudgetCapSchema.parse({
            currency,
            ...(effectiveCost !== undefined ? { maxCost: effectiveCost } : {}),
            ...(effectiveTurns !== undefined ? { maxTurns: effectiveTurns } : {}),
            ...(requested?.timeoutSeconds !== undefined
              ? { timeoutSeconds: requested.timeoutSeconds }
              : {}),
          }),
        }
      : {}),
    violations,
  };
}

function buildFallbackRankMap(
  rules: readonly RoutingRule[],
  taskType: TaskType | undefined,
): Map<string, number> {
  const rankMap = new Map<string, number>();
  const specific: string[] = [];
  const generic: string[] = [];

  for (const rule of rules) {
    if (!rule.enabled || rule.kind !== 'fallback_chain') continue;
    if (rule.taskTypes && rule.taskTypes.length > 0) {
      if (taskType && rule.taskTypes.includes(taskType)) {
        specific.push(...rule.orderedModelIds);
      }
    } else {
      generic.push(...rule.orderedModelIds);
    }
  }

  const combined = [...specific, ...generic];
  for (let i = 0; i < combined.length; i += 1) {
    const id = combined[i];
    if (id && !rankMap.has(id)) {
      rankMap.set(id, i);
    }
  }
  return rankMap;
}

function resolveFallbackRank(
  snapshot: ModelQuotaSnapshot,
  rankMap: ReadonlyMap<string, number>,
): number {
  const direct = rankMap.get(snapshot.modelId);
  const composite = rankMap.get(
    modelCompositeKey(snapshot.providerId, snapshot.modelId),
  );
  const full = rankMap.get(
    `${snapshot.workerId}/${snapshot.providerId}/${snapshot.modelId}`,
  );
  const candidates = [direct, composite, full].filter(
    (v): v is number => v !== undefined,
  );
  if (candidates.length === 0) return Number.POSITIVE_INFINITY;
  return Math.min(...candidates);
}

/**
 * Capability-profile overlay and authoritative hard-rule routing engine.
 * Enforces user-configured routing rules and budget caps so that master agents
 * cannot bypass cost, quota, or provider guardrails.
 */
export class RoutingRuleEngine {
  constructor(private readonly store: SqliteStateStore) {}

  getActiveRules(): RoutingRule[] {
    return this.store.listRoutingRules(true);
  }

  getModelProfiles(workerId?: string): ModelCapabilityProfile[] {
    return this.store.listModelProfiles(workerId);
  }

  /**
   * Overlays user-configured `ModelCapabilityProfile` entries onto raw worker
   * snapshots without mutating the input array.
   */
  applyModelProfiles(
    snapshots: readonly ModelQuotaSnapshot[],
    profiles?: readonly ModelCapabilityProfile[],
  ): ModelQuotaSnapshot[] {
    const activeProfiles = profiles ?? this.store.listModelProfiles();
    return snapshots.map(
      (s) => applyProfileToSnapshot(s, findMatchingProfile(s, activeProfiles)).snapshot,
    );
  }

  /**
   * Evaluates all candidate models against capability profiles, availability,
   * local daily/monthly budgets, and all enabled `RoutingRule` constraints.
   */
  evaluateModels(
    snapshots: readonly ModelQuotaSnapshot[],
    options: EvaluateModelsOptions = {},
  ): FilteredModelDecision[] {
    const activeRules = (
      options.rules ?? this.store.listRoutingRules(true)
    ).filter((r) => r.enabled);
    const activeProfiles =
      options.profiles ?? this.store.listModelProfiles(options.workerId);
    const fallbackRankMap = buildFallbackRankMap(activeRules, options.taskType);

    const budgetCheck = options.budgetCap
      ? resolveBudgetCapPolicy(options.budgetCap, activeRules)
      : { violations: [] };

    const scoped = options.workerId
      ? snapshots.filter((s) => s.workerId === options.workerId)
      : snapshots;

    const evaluated = scoped.map((rawSnapshot) => {
      const profiled = applyProfileToSnapshot(
        rawSnapshot,
        findMatchingProfile(rawSnapshot, activeProfiles),
      );
      const snapshot = profiled.snapshot;
      const blockedByRules: RuleViolation[] = [];
      const warnings: string[] = [];

      // 1. User model profile disablement
      if (!profiled.profileEnabled) {
        blockedByRules.push({
          ruleId: 'model_profile_disabled',
          ruleName: 'Model Profile Disabled',
          reason:
            profiled.profileNotes ??
            `Model "${snapshot.modelId}" is disabled by user capability profile`,
        });
      }

      // 2. Built-in availability gate
      if (snapshot.availability === 'exhausted') {
        blockedByRules.push({
          ruleId: 'builtin_availability',
          ruleName: 'Model Availability',
          reason: `Model "${snapshot.modelId}" (${snapshot.providerId}) quota is exhausted`,
        });
      } else if (snapshot.availability === 'offline') {
        blockedByRules.push({
          ruleId: 'builtin_availability',
          ruleName: 'Model Availability',
          reason: `Model "${snapshot.modelId}" (${snapshot.providerId}) is offline`,
        });
      } else if (snapshot.availability === 'throttled') {
        warnings.push(
          `Model "${snapshot.modelId}" is currently throttled; expect slower responses`,
        );
      }

      // 3. Built-in local daily / monthly budget guardrails
      const { dailyUsedCost, dailyLimitCost, monthlyUsedCost, monthlyLimitCost, currency } =
        snapshot.localBudget;
      if (dailyLimitCost !== undefined && dailyUsedCost >= dailyLimitCost) {
        blockedByRules.push({
          ruleId: 'builtin_local_daily_budget',
          ruleName: 'Local Daily Budget Limit',
          reason: `Daily spend (${String(dailyUsedCost)} ${currency}) reached or exceeded limit (${String(dailyLimitCost)} ${currency})`,
        });
      } else if (
        dailyLimitCost !== undefined &&
        dailyLimitCost > 0 &&
        dailyUsedCost / dailyLimitCost >= 0.85
      ) {
        warnings.push(
          `Daily spend is at ${String(Math.round((dailyUsedCost / dailyLimitCost) * 100))}% of limit (${String(dailyUsedCost)}/${String(dailyLimitCost)} ${currency})`,
        );
      }

      if (monthlyLimitCost !== undefined && monthlyUsedCost >= monthlyLimitCost) {
        blockedByRules.push({
          ruleId: 'builtin_local_monthly_budget',
          ruleName: 'Local Monthly Budget Limit',
          reason: `Monthly spend (${String(monthlyUsedCost)} ${currency}) reached or exceeded limit (${String(monthlyLimitCost)} ${currency})`,
        });
      } else if (
        monthlyLimitCost !== undefined &&
        monthlyLimitCost > 0 &&
        monthlyUsedCost / monthlyLimitCost >= 0.85
      ) {
        warnings.push(
          `Monthly spend is at ${String(Math.round((monthlyUsedCost / monthlyLimitCost) * 100))}% of limit (${String(monthlyUsedCost)}/${String(monthlyLimitCost)} ${currency})`,
        );
      }

      // 4. Configured hard rules
      for (const rule of activeRules) {
        switch (rule.kind) {
          case 'provider_blocklist': {
            const blockedProvider = rule.providerIds.includes(
              snapshot.providerId,
            );
            const blockedModel = rule.modelIds.some((selector) =>
              matchesModelSelector(snapshot, selector),
            );
            if (blockedProvider || blockedModel) {
              blockedByRules.push({
                ruleId: rule.id,
                ruleName: rule.name,
                reason: rule.reason,
              });
            }
            break;
          }

          case 'quota_floor': {
            if (rule.providerId && rule.providerId !== snapshot.providerId) {
              break;
            }
            if (snapshot.quota.unit !== rule.unit) {
              break;
            }
            if (
              snapshot.quota.remainingAmount !== undefined &&
              snapshot.quota.remainingAmount < rule.minRemaining
            ) {
              const fallbackHint =
                rule.fallbackModelIds.length > 0
                  ? `; recommended fallback: ${rule.fallbackModelIds.join(', ')}`
                  : '';
              const detail = `Remaining quota (${String(snapshot.quota.remainingAmount)} ${snapshot.quota.unit}) is below floor (${String(rule.minRemaining)} ${rule.unit})${fallbackHint}`;
              if (rule.action === 'disable') {
                blockedByRules.push({
                  ruleId: rule.id,
                  ruleName: rule.name,
                  reason: detail,
                });
              } else {
                warnings.push(`[${rule.name}] ${detail}`);
              }
            }
            break;
          }

          case 'task_type_cost_cap': {
            if (!options.taskType) break;
            if (!rule.taskTypes.includes(options.taskType)) break;
            const modelRank = COST_TIER_RANK[snapshot.capabilities.costTier];
            const capRank = COST_TIER_RANK[rule.maxCostTier];
            if (modelRank > capRank) {
              blockedByRules.push({
                ruleId: rule.id,
                ruleName: rule.name,
                reason: `Task type "${options.taskType}" restricts costTier to "${rule.maxCostTier}" or lower, but "${snapshot.modelId}" is "${snapshot.capabilities.costTier}"`,
              });
            }
            break;
          }

          case 'task_budget_cap':
          case 'fallback_chain':
            // Handled via budgetCheck & fallbackRankMap
            break;
        }
      }

      if (budgetCheck.violations.length > 0) {
        blockedByRules.push(...budgetCheck.violations);
      }

      const decision = FilteredModelDecisionSchema.parse({
        snapshot,
        allowed: blockedByRules.length === 0,
        blockedByRules,
        warnings,
      });

      return {
        decision,
        profilePriority: profiled.profilePriority,
        fallbackRank: resolveFallbackRank(snapshot, fallbackRankMap),
      };
    });

    evaluated.sort((a, b) => {
      if (a.decision.allowed !== b.decision.allowed) {
        return a.decision.allowed ? -1 : 1;
      }
      if (a.profilePriority !== b.profilePriority) {
        return b.profilePriority - a.profilePriority;
      }
      if (a.fallbackRank !== b.fallbackRank) {
        return a.fallbackRank - b.fallbackRank;
      }
      if (
        a.decision.snapshot.capabilities.qualityTier !==
        b.decision.snapshot.capabilities.qualityTier
      ) {
        return (
          b.decision.snapshot.capabilities.qualityTier -
          a.decision.snapshot.capabilities.qualityTier
        );
      }
      const costDiff =
        COST_TIER_RANK[a.decision.snapshot.capabilities.costTier] -
        COST_TIER_RANK[b.decision.snapshot.capabilities.costTier];
      if (costDiff !== 0) return costDiff;
      return a.decision.snapshot.modelId.localeCompare(
        b.decision.snapshot.modelId,
      );
    });

    return evaluated.map((e) => e.decision);
  }

  /**
   * Authoritative validation gate executed before accepting or dispatching any
   * DAG node (or continue-session model switch). Master agents cannot bypass this.
   */
  validateNodeAssignment(
    node: NodeAssignmentInput,
    snapshots: readonly ModelQuotaSnapshot[],
    options: {
      readonly rules?: readonly RoutingRule[];
      readonly profiles?: readonly ModelCapabilityProfile[];
    } = {},
  ): NodeRuleValidationResult {
    const activeRules = (
      options.rules ?? this.store.listRoutingRules(true)
    ).filter((r) => r.enabled);
    const activeProfiles =
      options.profiles ?? this.store.listModelProfiles(node.workerId);

    const budgetPolicy = resolveBudgetCapPolicy(node.budgetCap, activeRules);

    const matchedRaw = this.findSnapshotForNode(node, snapshots);
    if (!matchedRaw) {
      const violations: RuleViolation[] = [...budgetPolicy.violations];
      // Still surface explicit blocklist hits when providerId/modelId is named
      for (const rule of activeRules) {
        if (rule.kind !== 'provider_blocklist') continue;
        const hitProvider =
          node.providerId !== undefined &&
          rule.providerIds.includes(node.providerId);
        const hitModel = rule.modelIds.some(
          (selector) =>
            selector === node.modelId ||
            (node.providerId !== undefined &&
              selector === modelCompositeKey(node.providerId, node.modelId)),
        );
        if (hitProvider || hitModel) {
          violations.push({
            ruleId: rule.id,
            ruleName: rule.name,
            reason: rule.reason,
          });
        }
      }
      violations.push({
        ruleId: 'builtin_unknown_model',
        ruleName: 'Unknown Model',
        reason: `Model "${node.modelId}"${node.providerId ? ` (provider "${node.providerId}")` : ''} is not available on worker "${node.workerId}"`,
      });
      return {
        allowed: false,
        violations,
        warnings: [],
        ...(budgetPolicy.effectiveBudgetCap
          ? { effectiveBudgetCap: budgetPolicy.effectiveBudgetCap }
          : {}),
      };
    }

    const decisions = this.evaluateModels([matchedRaw], {
      workerId: node.workerId,
      taskType: node.taskType,
      ...(node.budgetCap ? { budgetCap: node.budgetCap } : {}),
      rules: activeRules,
      profiles: activeProfiles,
    });
    const decision = decisions[0];
    if (!decision) {
      return {
        allowed: false,
        violations: [
          {
            ruleId: 'builtin_unknown_model',
            ruleName: 'Unknown Model',
            reason: `Unable to evaluate model "${node.modelId}" on worker "${node.workerId}"`,
          },
        ],
        warnings: [],
        ...(budgetPolicy.effectiveBudgetCap
          ? { effectiveBudgetCap: budgetPolicy.effectiveBudgetCap }
          : {}),
      };
    }

    return {
      allowed: decision.allowed,
      matchedSnapshot: decision.snapshot,
      decision,
      violations: [...decision.blockedByRules],
      warnings: [...decision.warnings],
      ...(budgetPolicy.effectiveBudgetCap
        ? { effectiveBudgetCap: budgetPolicy.effectiveBudgetCap }
        : {}),
    };
  }

  /**
   * Resolves ordered fallback model candidates for automatic failure recovery,
   * keeping only models that currently pass every hard rule and have not yet
   * been tried for the task.
   */
  resolveFallbackCandidates(
    node: NodeAssignmentInput,
    snapshots: readonly ModelQuotaSnapshot[],
    triedKeys: ReadonlySet<string>,
    options: {
      readonly rules?: readonly RoutingRule[];
      readonly profiles?: readonly ModelCapabilityProfile[];
      readonly allowCrossWorker?: boolean;
    } = {},
  ): ModelQuotaSnapshot[] {
    const activeRules = (
      options.rules ?? this.store.listRoutingRules(true)
    ).filter((r) => r.enabled);
    const activeProfiles = options.profiles ?? this.store.listModelProfiles();
    const allowCrossWorker = options.allowCrossWorker ?? true;

    const preferredSelectors: string[] = [];

    // 1. Quota-floor explicit fallbacks matching this provider (or global)
    for (const rule of activeRules) {
      if (rule.kind !== 'quota_floor') continue;
      if (
        !rule.providerId ||
        !node.providerId ||
        rule.providerId === node.providerId
      ) {
        preferredSelectors.push(...rule.fallbackModelIds);
      }
    }

    // 2. Task-type specific fallback chains
    for (const rule of activeRules) {
      if (rule.kind !== 'fallback_chain') continue;
      if (rule.taskTypes && rule.taskTypes.includes(node.taskType)) {
        preferredSelectors.push(...rule.orderedModelIds);
      }
    }

    // 3. Generic fallback chains
    for (const rule of activeRules) {
      if (rule.kind !== 'fallback_chain') continue;
      if (!rule.taskTypes || rule.taskTypes.length === 0) {
        preferredSelectors.push(...rule.orderedModelIds);
      }
    }

    const candidates: ModelQuotaSnapshot[] = [];
    const seen = new Set<string>();

    for (const selector of preferredSelectors) {
      // Prefer same-worker matches first, then cross-worker if allowed
      const matches = snapshots
        .filter((s) => matchesModelSelector(s, selector))
        .filter((s) => allowCrossWorker || s.workerId === node.workerId)
        .sort((a, b) => {
          const aSame = a.workerId === node.workerId ? 0 : 1;
          const bSame = b.workerId === node.workerId ? 0 : 1;
          return aSame - bSame;
        });

      for (const match of matches) {
        const key = snapshotIdentityKey(match);
        if (seen.has(key) || triedKeys.has(key)) continue;
        if (triedKeys.has(match.modelId)) continue;

        const check = this.validateNodeAssignment(
          {
            workerId: match.workerId,
            providerId: match.providerId,
            modelId: match.modelId,
            taskType: node.taskType,
            ...(node.budgetCap ? { budgetCap: node.budgetCap } : {}),
          },
          snapshots,
          { rules: activeRules, profiles: activeProfiles },
        );
        if (check.allowed && check.matchedSnapshot) {
          seen.add(key);
          candidates.push(check.matchedSnapshot);
        }
      }
    }

    return candidates;
  }

  private findSnapshotForNode(
    node: NodeAssignmentInput,
    snapshots: readonly ModelQuotaSnapshot[],
  ): ModelQuotaSnapshot | undefined {
    const workerScoped = snapshots.filter((s) => s.workerId === node.workerId);
    if (node.providerId) {
      const exact = workerScoped.find(
        (s) => s.providerId === node.providerId && s.modelId === node.modelId,
      );
      if (exact) return exact;
    }

    const byModelId = workerScoped.find((s) => s.modelId === node.modelId);
    if (byModelId) return byModelId;

    const byComposite = workerScoped.find(
      (s) => modelCompositeKey(s.providerId, s.modelId) === node.modelId,
    );
    return byComposite;
  }
}

export function buildTaskModelTriedKey(
  workerId: string,
  providerId: string | undefined,
  modelId: string,
): string {
  return providerId
    ? `${workerId}::${providerId}::${modelId}`
    : `${workerId}::*::${modelId}`;
}
