import os from 'node:os';
import path from 'node:path';
import {
  ModelQuotaSnapshotSchema,
  type AvailabilityStatus,
  type CostTier,
  type ModelQuotaSnapshot,
  type QualityTier,
} from '@agentmesh/shared';
import {
  DeepSeekApiBalanceProbe,
  DshAccountQuotaProbe,
  evaluateWorkBuddyPromos,
  LocalBudgetTracker,
  OurFreeModelProbe,
  WorkBuddyOfflineProbe,
  type DeepSeekApiBalanceResult,
  type DeepSeekApiProbeOptions,
  type DshAccountOfflineQuota,
  type FreeModelRecord,
  type LocalBudgetConfig,
  type OurFreeModelSnapshot,
  type WorkBuddyOfflineModel,
  type WorkBuddyOfflineSnapshot,
  type WorkBuddyRegionOfflineData,
} from './quota-probes.js';

export type QuotaDiscoverySource = 'bridge' | 'acp' | 'offline_catalog';

export interface DshQuotaAggregatorOptions {
  readonly workerId?: string;
  readonly dshHome?: string;
  readonly dshProfile?: string;
  readonly deepSeekApi?: DeepSeekApiProbeOptions;
  readonly localBudget?: LocalBudgetConfig;
  readonly fileCacheTtlMs?: number;
  readonly includeOfflineCatalog?: boolean;
  readonly now?: () => number;
}

export interface AggregatorCollectInput {
  readonly discoverySource: QuotaDiscoverySource;
  readonly discoveredSnapshots?: readonly ModelQuotaSnapshot[];
  readonly forceRefresh?: boolean;
}

export interface AggregatedQuotaReport {
  readonly workerId: string;
  readonly discoverySource: QuotaDiscoverySource;
  readonly snapshots: ModelQuotaSnapshot[];
  readonly channels: {
    readonly dshAccount: DshAccountOfflineQuota;
    readonly deepSeekApi: DeepSeekApiBalanceResult;
    readonly workBuddy: {
      readonly found: boolean;
      readonly cnEnabled: boolean;
      readonly cnCatalogCount: number;
      readonly cnPoolOk: number;
      readonly cnPoolTotal: number;
      readonly globalEnabled: boolean;
      readonly globalCatalogCount: number;
      readonly globalPoolOk: number;
      readonly globalPoolTotal: number;
    };
    readonly freeModels: {
      readonly found: boolean;
      readonly laneState?: string;
      readonly count: number;
    };
  };
  readonly refreshedAt: string;
}

function defaultDshHome(): string {
  return process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
}

export function isDeepSeekAccountProvider(providerId: string): boolean {
  return providerId === 'deepseek-account';
}

export function isDeepSeekApiProvider(providerId: string): boolean {
  return (
    providerId === 'deepseek-official' ||
    providerId === 'deepseek-api-key' ||
    providerId === 'deepseek-api'
  );
}

export function isWorkBuddyProvider(providerId: string): boolean {
  return providerId === 'workbuddy' || providerId === 'workbuddy-global';
}

export function inferCostTier(
  providerId: string,
  modelId: string,
  creditMultiplier?: number,
): CostTier {
  const lowerModel = modelId.toLowerCase();
  if (
    creditMultiplier === 0 ||
    providerId.includes('free') ||
    lowerModel.includes('free')
  ) {
    return 'free';
  }
  if (creditMultiplier !== undefined) {
    if (creditMultiplier <= 0.15) return 'low';
    if (creditMultiplier <= 0.6) return 'medium';
    return 'high';
  }
  if (
    lowerModel.includes('flash') ||
    lowerModel.includes('mini') ||
    lowerModel.includes('haiku') ||
    lowerModel.includes('chat')
  ) {
    return 'low';
  }
  if (lowerModel.includes('reasoner') || lowerModel.includes('pro')) {
    return 'medium';
  }
  return 'medium';
}

export function inferQualityTier(
  modelId: string,
  costTier: CostTier,
): QualityTier {
  const lower = modelId.toLowerCase();
  if (
    lower.includes('pro') ||
    lower.includes('reasoner') ||
    lower.includes('glm-5.3') ||
    lower.includes('glm-5.4') ||
    lower.includes('kimi-k3') ||
    lower.includes('step-5')
  ) {
    return 4;
  }
  if (lower.includes('flash') || lower.includes('mini')) {
    return 3;
  }
  return costTier === 'free' ? 3 : 4;
}

export function inferCapabilityTags(
  modelId: string,
  supportsVision: boolean,
  hasReasoning: boolean,
  contextWindow?: number,
): string[] {
  const tags = new Set<string>(['coding', 'agentic']);
  const lower = modelId.toLowerCase();
  if (supportsVision) tags.add('vision');
  if (hasReasoning || lower.includes('reasoner') || lower.includes('pro')) {
    tags.add('reasoning');
  }
  if (
    lower.includes('flash') ||
    lower.includes('mini') ||
    lower.includes('fast') ||
    lower.includes('free')
  ) {
    tags.add('fast');
    tags.add('test');
    tags.add('docs');
  }
  if (contextWindow !== undefined && contextWindow >= 200_000) {
    tags.add('long-context');
  }
  return [...tags];
}

function mapFreeModelState(state: string | undefined): AvailabilityStatus {
  if (!state) return 'unknown';
  const s = state.toLowerCase();
  if (s === 'available' || s === 'ok' || s === 'healthy') return 'ok';
  if (s === 'degraded' || s === 'throttled' || s === 'busy' || s === 'rate_limited') {
    return 'throttled';
  }
  if (s === 'unavailable' || s === 'down' || s === 'offline' || s === 'error') {
    return 'offline';
  }
  if (s === 'exhausted') return 'exhausted';
  return 'unknown';
}

function mapWorkBuddyPoolAvailability(
  region: WorkBuddyRegionOfflineData,
): AvailabilityStatus {
  if (!region.enabled) return 'offline';
  const ph = region.poolHealth;
  if (!ph.found || ph.totalAccounts === 0) return 'unknown';
  if (ph.okAccounts > 0) return 'ok';
  if (ph.throttledAccounts > 0) return 'throttled';
  if (ph.exhaustedAccounts > 0) return 'exhausted';
  return 'offline';
}

function formatWorkBuddyPoolNote(region: WorkBuddyRegionOfflineData): string | undefined {
  const ph = region.poolHealth;
  if (ph.found && ph.totalAccounts > 0) {
    return `pool:${String(ph.okAccounts)}/${String(ph.totalAccounts)}ok`;
  }
  if (region.poolEnabled && region.configuredPoolMemberCount > 0) {
    return `pool:${String(region.configuredPoolMemberCount)}acct`;
  }
  return undefined;
}

function formatFreeModelNote(
  entry: FreeModelRecord,
  laneState?: string,
): string {
  const parts: string[] = [
    `our-free-model:${entry.state ?? 'catalog'}${entry.stale ? ' (stale)' : ''}`,
  ];
  if (entry.calls > 0) {
    parts.push(`calls=${String(entry.calls)}/fail=${String(entry.failedCalls)}`);
  }
  if (laneState) {
    parts.push(`lane=${laneState}`);
  }
  return parts.join('; ');
}

function appendNote(base: string | undefined, extra: string | undefined): string | undefined {
  if (!extra) return base;
  if (!base) return extra;
  if (base.includes(extra)) return base;
  return `${base}; ${extra}`;
}

function snapshotKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`;
}

/**
 * 4-source DSH quota aggregator:
 * 1. DSH Official Account (Bridge online `ctx.deepseekAccount` + offline `.dshw-usage.json`)
 * 2. DeepSeek Official API Key (read-only `GET /user/balance` with TTL cache + stale degradation)
 * 3. WorkBuddy Proxy (Bridge online usage/credits + offline `cordis.patch.yml` multipliers/promos + `.workbuddy-pool.*.json`)
 * 4. Local Budget Tracker/Callback + `our-free-model/{availability,catalog,stats}.json`
 */
export class DshQuotaAggregator {
  private readonly workerId: string;
  private readonly includeOfflineCatalog: boolean;
  private readonly now: () => number;

  private readonly dshAccountProbe: DshAccountQuotaProbe;
  private readonly deepSeekApiProbe: DeepSeekApiBalanceProbe;
  private readonly workBuddyProbe: WorkBuddyOfflineProbe;
  private readonly freeModelProbe: OurFreeModelProbe;
  private readonly localBudgetTracker: LocalBudgetTracker;

  constructor(options: DshQuotaAggregatorOptions = {}) {
    const dshHome = options.dshHome ?? defaultDshHome();
    const now = options.now ?? Date.now;
    this.workerId = options.workerId ?? 'dsh-desktop';
    this.includeOfflineCatalog = options.includeOfflineCatalog ?? true;
    this.now = now;

    this.dshAccountProbe = new DshAccountQuotaProbe({
      dshHome,
      ...(options.fileCacheTtlMs !== undefined
        ? { cacheTtlMs: options.fileCacheTtlMs }
        : {}),
      now,
    });
    this.deepSeekApiProbe = new DeepSeekApiBalanceProbe({
      ...options.deepSeekApi,
      now: options.deepSeekApi?.now ?? now,
    });
    this.workBuddyProbe = new WorkBuddyOfflineProbe({
      dshHome,
      ...(options.dshProfile ? { profile: options.dshProfile } : {}),
      ...(options.fileCacheTtlMs !== undefined
        ? { cacheTtlMs: options.fileCacheTtlMs }
        : {}),
      now,
    });
    this.freeModelProbe = new OurFreeModelProbe({
      dshHome,
      ...(options.fileCacheTtlMs !== undefined
        ? { cacheTtlMs: options.fileCacheTtlMs }
        : {}),
      now,
    });
    this.localBudgetTracker = new LocalBudgetTracker({
      ...options.localBudget,
      now: options.localBudget?.now ?? now,
    });
  }

  clearCache(): void {
    this.dshAccountProbe.clearCache();
    this.deepSeekApiProbe.clearCache();
    this.workBuddyProbe.clearCache();
    this.freeModelProbe.clearCache();
  }

  recordLocalUsage(
    providerId: string,
    modelId: string,
    cost: number,
    currency: 'CNY' | 'USD' = 'CNY',
  ): void {
    this.localBudgetTracker.recordUsage(providerId, modelId, cost, currency);
  }

  async collectSnapshots(
    input: AggregatorCollectInput,
  ): Promise<ModelQuotaSnapshot[]> {
    const report = await this.collectDetailed(input);
    return report.snapshots;
  }

  async collectDetailed(
    input: AggregatorCollectInput,
  ): Promise<AggregatedQuotaReport> {
    const nowMs = this.now();
    const refreshedAt = new Date(nowMs).toISOString();
    const force = input.forceRefresh === true;

    const [dshAccount, deepSeekApi, workBuddy, freeModels] = await Promise.all([
      this.dshAccountProbe.probe(force),
      this.deepSeekApiProbe.probe(force),
      this.workBuddyProbe.probe(force),
      this.freeModelProbe.probe(force),
    ]);

    const snapshotMap = new Map<string, ModelQuotaSnapshot>();

    // 1. Enrich all discovered models from active transport (Bridge or ACP)
    for (const rawSnap of input.discoveredSnapshots ?? []) {
      const enriched = await this.enrichDiscoveredSnapshot(
        rawSnap,
        input.discoverySource,
        dshAccount,
        deepSeekApi,
        workBuddy,
        freeModels,
        nowMs,
        refreshedAt,
      );
      snapshotMap.set(snapshotKey(enriched.providerId, enriched.modelId), enriched);
    }

    // 2. Supplement offline-known catalog models when Bridge is unavailable
    if (this.includeOfflineCatalog && input.discoverySource !== 'bridge') {
      await this.appendOfflineCatalogSnapshots(
        snapshotMap,
        input.discoverySource,
        dshAccount,
        deepSeekApi,
        workBuddy,
        freeModels,
        nowMs,
        refreshedAt,
      );
    }

    const snapshots = [...snapshotMap.values()].sort((a, b) =>
      a.providerId === b.providerId
        ? a.modelId.localeCompare(b.modelId)
        : a.providerId.localeCompare(b.providerId),
    );

    return {
      workerId: this.workerId,
      discoverySource: input.discoverySource,
      snapshots,
      channels: {
        dshAccount,
        deepSeekApi,
        workBuddy: {
          found: workBuddy.found,
          cnEnabled: workBuddy.cn?.enabled ?? false,
          cnCatalogCount: workBuddy.cn?.models.size ?? 0,
          cnPoolOk: workBuddy.cn?.poolHealth.okAccounts ?? 0,
          cnPoolTotal: workBuddy.cn?.poolHealth.totalAccounts ?? 0,
          globalEnabled: workBuddy.global?.enabled ?? false,
          globalCatalogCount: workBuddy.global?.models.size ?? 0,
          globalPoolOk: workBuddy.global?.poolHealth.okAccounts ?? 0,
          globalPoolTotal: workBuddy.global?.poolHealth.totalAccounts ?? 0,
        },
        freeModels: {
          found: freeModels.found,
          ...(freeModels.laneState ? { laneState: freeModels.laneState } : {}),
          count: freeModels.models.size,
        },
      },
      refreshedAt,
    };
  }

  private async enrichDiscoveredSnapshot(
    base: ModelQuotaSnapshot,
    discoverySource: QuotaDiscoverySource,
    dshAccount: DshAccountOfflineQuota,
    deepSeekApi: DeepSeekApiBalanceResult,
    workBuddy: WorkBuddyOfflineSnapshot,
    freeModels: OurFreeModelSnapshot,
    nowMs: number,
    refreshedAt: string,
  ): Promise<ModelQuotaSnapshot> {
    let availability: AvailabilityStatus = base.availability;
    let quotaSource = base.quota.source;
    let remainingAmount = base.quota.remainingAmount;
    let unit = base.quota.unit;
    let creditMultiplier = base.quota.creditMultiplier;
    let note = base.quota.note;
    let resetWindow = base.quota.resetWindow;
    let capabilities = { ...base.capabilities };
    let supplementalDaily = base.localBudget.dailyUsedCost;
    let supplementalMonthly = base.localBudget.monthlyUsedCost;
    let budgetCurrency: 'CNY' | 'USD' = base.localBudget.currency;

    // Channel 1: DSH Official Account
    if (isDeepSeekAccountProvider(base.providerId)) {
      if (remainingAmount === undefined && dshAccount.found) {
        quotaSource = 'agent_native';
        remainingAmount = dshAccount.remainingAmount;
        unit = dshAccount.currency;
        budgetCurrency = dshAccount.currency;
        availability = dshAccount.available ? 'ok' : 'exhausted';
        note = appendNote(
          discoverySource === 'acp' ? 'via DSH ACP' : undefined,
          dshAccount.note,
        );
      } else if (dshAccount.found && dshAccount.todayUsage > 0 && supplementalDaily === 0) {
        note = appendNote(
          note,
          `todayUsed=${dshAccount.todayUsage.toFixed(4)} ${dshAccount.currency}`,
        );
      }
      if (dshAccount.found) {
        if (supplementalDaily === 0 && dshAccount.todayUsage > 0) {
          supplementalDaily = dshAccount.todayUsage;
        }
        if (supplementalMonthly < dshAccount.monthlyUsage) {
          supplementalMonthly = dshAccount.monthlyUsage;
        }
        budgetCurrency = dshAccount.currency;
      }
    }

    // Channel 2: DeepSeek Official API Key (/user/balance)
    else if (isDeepSeekApiProvider(base.providerId)) {
      if (deepSeekApi.status === 'ok' || deepSeekApi.status === 'stale') {
        quotaSource = 'provider_api';
        unit = deepSeekApi.currency;
        budgetCurrency = deepSeekApi.currency;
        remainingAmount = deepSeekApi.remainingAmount;
        note = deepSeekApi.note;
        if (
          deepSeekApi.isAvailable === false ||
          (remainingAmount !== undefined && remainingAmount <= 0)
        ) {
          availability = 'exhausted';
        } else {
          availability = 'ok';
        }
      } else if (deepSeekApi.status === 'auth_error') {
        quotaSource = 'provider_api';
        unit = deepSeekApi.currency;
        remainingAmount = undefined;
        availability = 'offline';
        note = deepSeekApi.note;
      } else if (deepSeekApi.status === 'rate_limited') {
        quotaSource = 'provider_api';
        unit = deepSeekApi.currency;
        remainingAmount = deepSeekApi.remainingAmount;
        availability = 'throttled';
        note = deepSeekApi.note;
      } else if (deepSeekApi.status === 'error') {
        quotaSource = 'local_budget';
        unit = deepSeekApi.currency;
        remainingAmount = undefined;
        note = deepSeekApi.note;
      } else {
        // unconfigured
        quotaSource = 'local_budget';
        unit = deepSeekApi.currency;
        remainingAmount = undefined;
        note = deepSeekApi.note;
      }
    }

    // Channel 3: WorkBuddy Proxy (multipliers, off-peak promos, pool health)
    else if (isWorkBuddyProvider(base.providerId)) {
      const regionData =
        base.providerId === 'workbuddy' ? workBuddy.cn : workBuddy.global;
      const offlineModel = regionData?.models.get(base.modelId);
      const baseMult = creditMultiplier ?? offlineModel?.creditMultiplier;

      if (offlineModel) {
        const promoEval = evaluateWorkBuddyPromos(
          offlineModel.promos,
          baseMult,
          nowMs,
        );
        if (promoEval.effectiveMultiplier !== undefined) {
          creditMultiplier = promoEval.effectiveMultiplier;
        }
        if (promoEval.activePromoLabel && promoEval.activeDiscountMultiplier !== undefined) {
          note = appendNote(
            note,
            `promo:${promoEval.activePromoLabel}(x${String(promoEval.activeDiscountMultiplier)} active)`,
          );
        } else if (promoEval.scheduledHint) {
          note = appendNote(note, `off-peak:${promoEval.scheduledHint}`);
        }
        if (!capabilities.contextWindow && offlineModel.contextWindow) {
          capabilities.contextWindow = offlineModel.contextWindow;
        }
        if (!capabilities.maxOutputTokens && offlineModel.maxOutputTokens) {
          capabilities.maxOutputTokens = offlineModel.maxOutputTokens;
        }
      }

      if (regionData && !note?.includes('pool:')) {
        const poolNote = formatWorkBuddyPoolNote(regionData);
        if (poolNote) note = appendNote(note, poolNote);
      }

      // Recompute cost tier if active promo reduced multiplier (e.g. 0 => free)
      if (creditMultiplier !== undefined) {
        capabilities.costTier = inferCostTier(
          base.providerId,
          base.modelId,
          creditMultiplier,
        );
      }
    }

    // Channel 4a: our-free-model enrichment for matching free models
    const freeEntry = freeModels.models.get(base.modelId);
    if (
      freeEntry &&
      !isWorkBuddyProvider(base.providerId) &&
      !isDeepSeekAccountProvider(base.providerId) &&
      !isDeepSeekApiProvider(base.providerId)
    ) {
      quotaSource = 'agent_native';
      unit = 'requests';
      availability = mapFreeModelState(freeEntry.state);
      note = formatFreeModelNote(freeEntry, freeModels.laneState);
      capabilities.costTier = 'free';
    }

    // Channel 4b: Local Budget Tracker / Callback (Core Daemon SQLite ledger)
    const localBudget = await this.localBudgetTracker.resolve(
      {
        workerId: this.workerId,
        providerId: base.providerId,
        modelId: base.modelId,
      },
      {
        dailyUsedCost: supplementalDaily,
        monthlyUsedCost: supplementalMonthly,
        dailyLimitCost: base.localBudget.dailyLimitCost,
        monthlyLimitCost: base.localBudget.monthlyLimitCost,
        currency: budgetCurrency,
      },
    );

    const budgetExceeded =
      (localBudget.dailyLimitCost !== undefined &&
        localBudget.dailyUsedCost >= localBudget.dailyLimitCost) ||
      (localBudget.monthlyLimitCost !== undefined &&
        localBudget.monthlyUsedCost >= localBudget.monthlyLimitCost);

    if (budgetExceeded && availability !== 'offline') {
      availability = 'exhausted';
      note = appendNote(note, 'local-budget-exceeded');
    }

    return ModelQuotaSnapshotSchema.parse({
      workerId: this.workerId,
      providerId: base.providerId,
      modelId: base.modelId,
      displayName: base.displayName,
      availability,
      quota: {
        source: quotaSource,
        ...(remainingAmount !== undefined ? { remainingAmount } : {}),
        unit,
        ...(resetWindow ? { resetWindow } : {}),
        ...(creditMultiplier !== undefined ? { creditMultiplier } : {}),
        ...(note ? { note } : {}),
        refreshedAt,
      },
      localBudget,
      capabilities,
    });
  }

  private async appendOfflineCatalogSnapshots(
    snapshotMap: Map<string, ModelQuotaSnapshot>,
    discoverySource: QuotaDiscoverySource,
    dshAccount: DshAccountOfflineQuota,
    deepSeekApi: DeepSeekApiBalanceResult,
    workBuddy: WorkBuddyOfflineSnapshot,
    freeModels: OurFreeModelSnapshot,
    nowMs: number,
    refreshedAt: string,
  ): Promise<void> {
    const bridgeRequiredOffline = discoverySource === 'acp';

    // 1. Channel 1 offline fallback models (if not already discovered by ACP)
    const hasAccountModels = [...snapshotMap.values()].some((s) =>
      isDeepSeekAccountProvider(s.providerId),
    );
    if (!hasAccountModels && dshAccount.found) {
      for (const def of [
        { id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: false },
        { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', reasoning: true },
      ]) {
        const key = snapshotKey('deepseek-account', def.id);
        if (snapshotMap.has(key)) continue;
        const costTier = inferCostTier('deepseek-account', def.id);
        const localBudget = await this.localBudgetTracker.resolve(
          {
            workerId: this.workerId,
            providerId: 'deepseek-account',
            modelId: def.id,
          },
          {
            dailyUsedCost: dshAccount.todayUsage,
            monthlyUsedCost: dshAccount.monthlyUsage,
            currency: dshAccount.currency,
          },
        );
        let availability: AvailabilityStatus = dshAccount.available
          ? 'ok'
          : 'exhausted';
        let note = dshAccount.note;
        if (
          (localBudget.dailyLimitCost !== undefined &&
            localBudget.dailyUsedCost >= localBudget.dailyLimitCost) ||
          (localBudget.monthlyLimitCost !== undefined &&
            localBudget.monthlyUsedCost >= localBudget.monthlyLimitCost)
        ) {
          availability = 'exhausted';
          note = appendNote(note, 'local-budget-exceeded') ?? note;
        }
        snapshotMap.set(
          key,
          ModelQuotaSnapshotSchema.parse({
            workerId: this.workerId,
            providerId: 'deepseek-account',
            modelId: def.id,
            displayName: def.name,
            availability,
            quota: {
              source: 'agent_native',
              ...(dshAccount.remainingAmount !== undefined
                ? { remainingAmount: dshAccount.remainingAmount }
                : {}),
              unit: dshAccount.currency,
              note,
              refreshedAt,
            },
            localBudget,
            capabilities: {
              tags: inferCapabilityTags(def.id, false, def.reasoning, 128_000),
              costTier,
              qualityTier: inferQualityTier(def.id, costTier),
              contextWindow: 128_000,
              supportsTools: true,
              supportsVision: false,
            },
          }),
        );
      }
    }

    // 2. Channel 2 offline models (only when DeepSeek API key is configured)
    const hasApiModels = [...snapshotMap.values()].some((s) =>
      isDeepSeekApiProvider(s.providerId),
    );
    if (!hasApiModels && deepSeekApi.status !== 'unconfigured') {
      for (const def of [
        { id: 'deepseek-chat', name: 'DeepSeek Chat (API)', reasoning: false },
        {
          id: 'deepseek-reasoner',
          name: 'DeepSeek Reasoner (API)',
          reasoning: true,
        },
      ]) {
        const key = snapshotKey('deepseek-official', def.id);
        if (snapshotMap.has(key)) continue;
        const costTier = inferCostTier('deepseek-official', def.id);
        const localBudget = await this.localBudgetTracker.resolve(
          {
            workerId: this.workerId,
            providerId: 'deepseek-official',
            modelId: def.id,
          },
          { currency: deepSeekApi.currency },
        );
        let availability: AvailabilityStatus;
        if (bridgeRequiredOffline) {
          availability = 'offline';
        } else if (deepSeekApi.status === 'auth_error') {
          availability = 'offline';
        } else if (deepSeekApi.status === 'rate_limited') {
          availability = 'throttled';
        } else if (deepSeekApi.status === 'error') {
          availability = 'unknown';
        } else if (
          deepSeekApi.isAvailable === false ||
          (deepSeekApi.remainingAmount !== undefined &&
            deepSeekApi.remainingAmount <= 0)
        ) {
          availability = 'exhausted';
        } else {
          availability = 'ok';
        }
        let note = bridgeRequiredOffline
          ? `not listed in active ACP profile; ${deepSeekApi.note}`
          : deepSeekApi.note;
        if (
          availability !== 'offline' &&
          ((localBudget.dailyLimitCost !== undefined &&
            localBudget.dailyUsedCost >= localBudget.dailyLimitCost) ||
            (localBudget.monthlyLimitCost !== undefined &&
              localBudget.monthlyUsedCost >= localBudget.monthlyLimitCost))
        ) {
          availability = 'exhausted';
          note = appendNote(note, 'local-budget-exceeded') ?? note;
        }
        snapshotMap.set(
          key,
          ModelQuotaSnapshotSchema.parse({
            workerId: this.workerId,
            providerId: 'deepseek-official',
            modelId: def.id,
            displayName: def.name,
            availability,
            quota: {
              source: 'provider_api',
              ...(deepSeekApi.remainingAmount !== undefined
                ? { remainingAmount: deepSeekApi.remainingAmount }
                : {}),
              unit: deepSeekApi.currency,
              note,
              refreshedAt,
            },
            localBudget,
            capabilities: {
              tags: inferCapabilityTags(def.id, false, def.reasoning, 128_000),
              costTier,
              qualityTier: inferQualityTier(def.id, costTier),
              contextWindow: 128_000,
              supportsTools: true,
              supportsVision: false,
            },
          }),
        );
      }
    }

    // 3. Channel 3 offline WorkBuddy catalog (CN + Global)
    const regions = [workBuddy.cn, workBuddy.global].filter(
      (r): r is WorkBuddyRegionOfflineData => r !== undefined && r.enabled,
    );
    for (const region of regions) {
      const offSet = new Set(region.offModelIds);
      const poolAvailability = mapWorkBuddyPoolAvailability(region);
      const poolNote = formatWorkBuddyPoolNote(region);

      for (const m of region.models.values()) {
        if (offSet.has(m.id)) continue;
        const key = snapshotKey(region.providerId, m.id);
        if (snapshotMap.has(key)) continue;

        const snap = await this.buildOfflineWorkBuddySnapshot(
          region,
          m,
          poolAvailability,
          poolNote,
          bridgeRequiredOffline,
          nowMs,
          refreshedAt,
        );
        snapshotMap.set(key, snap);
      }
    }

    // 4. Channel 4 offline our-free-model catalog
    if (freeModels.found) {
      for (const entry of freeModels.models.values()) {
        // Include models that either have availability status or stats or are in catalog
        const key = snapshotKey('our-free-model', entry.modelId);
        if (snapshotMap.has(key)) continue;
        const localBudget = await this.localBudgetTracker.resolve({
          workerId: this.workerId,
          providerId: 'our-free-model',
          modelId: entry.modelId,
        });
        let availability: AvailabilityStatus = bridgeRequiredOffline
          ? 'offline'
          : mapFreeModelState(entry.state);
        let note = formatFreeModelNote(entry, freeModels.laneState);
        if (bridgeRequiredOffline) {
          note = `bridge offline (desktop required); ${note}`;
        }
        if (
          availability !== 'offline' &&
          ((localBudget.dailyLimitCost !== undefined &&
            localBudget.dailyUsedCost >= localBudget.dailyLimitCost) ||
            (localBudget.monthlyLimitCost !== undefined &&
              localBudget.monthlyUsedCost >= localBudget.monthlyLimitCost))
        ) {
          availability = 'exhausted';
          note = appendNote(note, 'local-budget-exceeded') ?? note;
        }
        snapshotMap.set(
          key,
          ModelQuotaSnapshotSchema.parse({
            workerId: this.workerId,
            providerId: 'our-free-model',
            modelId: entry.modelId,
            displayName: entry.displayName,
            availability,
            quota: {
              source: 'agent_native',
              unit: 'requests',
              creditMultiplier: 0,
              note,
              refreshedAt,
            },
            localBudget,
            capabilities: {
              tags: inferCapabilityTags(
                entry.modelId,
                entry.supportsVision === true,
                entry.supportsReasoning === true,
                entry.contextWindow,
              ),
              costTier: 'free',
              qualityTier: inferQualityTier(entry.modelId, 'free'),
              ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
              ...(entry.maxOutputTokens
                ? { maxOutputTokens: entry.maxOutputTokens }
                : {}),
              supportsTools: true,
              supportsVision: entry.supportsVision ?? false,
            },
          }),
        );
      }
    }
  }

  private async buildOfflineWorkBuddySnapshot(
    region: WorkBuddyRegionOfflineData,
    model: WorkBuddyOfflineModel,
    poolAvailability: AvailabilityStatus,
    poolNote: string | undefined,
    bridgeRequiredOffline: boolean,
    nowMs: number,
    refreshedAt: string,
  ): Promise<ModelQuotaSnapshot> {
    const promoEval = evaluateWorkBuddyPromos(
      model.promos,
      model.creditMultiplier,
      nowMs,
    );
    const effectiveMult = promoEval.effectiveMultiplier ?? model.creditMultiplier;
    const costTier = inferCostTier(region.providerId, model.id, effectiveMult);
    const qualityTier = inferQualityTier(model.id, costTier);
    const tags = inferCapabilityTags(
      model.id,
      model.supportsVision === true,
      Boolean(model.reasoningEfforts && model.reasoningEfforts.length > 0),
      model.contextWindow,
    );

    const noteParts: string[] = [];
    if (bridgeRequiredOffline) {
      noteParts.push('bridge offline (desktop required)');
    }
    noteParts.push(`workbuddy-${region.region} offline`);
    if (poolNote) noteParts.push(poolNote);
    if (
      promoEval.activePromoLabel &&
      promoEval.activeDiscountMultiplier !== undefined
    ) {
      noteParts.push(
        `promo:${promoEval.activePromoLabel}(x${String(promoEval.activeDiscountMultiplier)} active)`,
      );
    } else if (promoEval.scheduledHint) {
      noteParts.push(`off-peak:${promoEval.scheduledHint}`);
    }
    if (effectiveMult === 0) {
      noteParts.push('free-tier');
    }

    const localBudget = await this.localBudgetTracker.resolve({
      workerId: this.workerId,
      providerId: region.providerId,
      modelId: model.id,
    });

    let availability: AvailabilityStatus = bridgeRequiredOffline
      ? 'offline'
      : poolAvailability;
    let note = noteParts.join('; ');
    if (
      availability !== 'offline' &&
      ((localBudget.dailyLimitCost !== undefined &&
        localBudget.dailyUsedCost >= localBudget.dailyLimitCost) ||
        (localBudget.monthlyLimitCost !== undefined &&
          localBudget.monthlyUsedCost >= localBudget.monthlyLimitCost))
    ) {
      availability = 'exhausted';
      note = appendNote(note, 'local-budget-exceeded') ?? note;
    }

    return ModelQuotaSnapshotSchema.parse({
      workerId: this.workerId,
      providerId: region.providerId,
      modelId: model.id,
      displayName: model.name,
      availability,
      quota: {
        source: 'agent_native',
        unit: 'credits',
        ...(effectiveMult !== undefined ? { creditMultiplier: effectiveMult } : {}),
        note,
        refreshedAt,
      },
      localBudget,
      capabilities: {
        tags,
        costTier,
        qualityTier,
        ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
        ...(model.maxOutputTokens
          ? { maxOutputTokens: model.maxOutputTokens }
          : {}),
        ...(model.supportsTools !== undefined
          ? { supportsTools: model.supportsTools }
          : {}),
        ...(model.supportsVision !== undefined
          ? { supportsVision: model.supportsVision }
          : {}),
      },
    });
  }
}
