import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AvailabilityStatus,
  BridgeModelEntry,
  BridgeModelsResponse,
  BridgeQuotasResponse,
  CostTier,
  ModelQuotaSnapshot,
  QualityTier,
} from '@agentmesh/shared';
import type { DshContext, DshLlmService } from './dsh-types.js';

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface CollectorOptions {
  readonly dshHome?: string;
  readonly dshVersion?: string;
  readonly fetchFn?: FetchLike;
  readonly timeoutMs?: number;
  readonly workerId?: string;
}

interface WorkBuddyModelMeta {
  readonly id: string;
  readonly name?: string;
  readonly creditMultiplier?: number;
  readonly busyLevel?: string;
  readonly supportsImages?: boolean;
  readonly supportsToolCall?: boolean;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly promos?: ReadonlyArray<{
    readonly badge?: { readonly label?: string };
    readonly hover?: { readonly textZh?: string; readonly textEn?: string };
  }>;
}

interface WorkBuddyUsageSummary {
  readonly region: 'cn' | 'global';
  readonly signedIn: boolean;
  readonly enabled: boolean;
  readonly totalCredits?: number;
  readonly expiringSoon?: number;
  readonly nearestExpiryMs?: number;
  readonly poolEnabled?: boolean;
  readonly poolAccountCount?: number;
  readonly models: ReadonlyMap<string, WorkBuddyModelMeta>;
  readonly busyLevels: Readonly<Record<string, string>>;
}

interface DeepSeekBalanceSummary {
  readonly source: 'deepseek_account' | 'whale_http' | 'whale_file';
  readonly remainingAmount?: number;
  readonly unit: 'CNY' | 'USD';
  readonly bonusAmount?: number;
  readonly todayUsage?: number;
  readonly monthlyUsage?: number;
  readonly note?: string;
  readonly available: boolean;
}

interface FreeModelAvailability {
  readonly state: string;
  readonly stale?: boolean;
}

function defaultDshHome(): string {
  return process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
}

function resolveLocalizedDescription(
  description: string | Record<string, string> | undefined,
): string | undefined {
  if (typeof description === 'string') {
    return description;
  }
  if (description && typeof description === 'object') {
    return (
      description['zh-CN'] ??
      description.zh ??
      description['en-US'] ??
      description.en ??
      Object.values(description).find((v) => typeof v === 'string')
    );
  }
  return undefined;
}

async function fetchJsonWithTimeout(
  url: string,
  fetchFn: FetchLike,
  timeoutMs: number,
): Promise<unknown | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      return undefined;
    }
    return await res.json();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonFileSafe(filePath: string): Promise<unknown | undefined> {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function parseNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const num = Number(value);
    if (Number.isFinite(num)) {
      return num;
    }
  }
  return undefined;
}

function clampNonNegative(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return value < 0 ? 0 : value;
}

async function fetchWorkBuddySummary(
  origin: string | undefined,
  region: 'cn' | 'global',
  detail: 'fast' | 'full',
  fetchFn: FetchLike,
  timeoutMs: number,
): Promise<WorkBuddyUsageSummary | undefined> {
  if (!origin) return undefined;
  const query = detail === 'fast' ? `region=${region}&detail=fast` : `region=${region}`;
  const data = await fetchJsonWithTimeout(
    `${origin.replace(/\/$/, '')}/plugins/dsh-connect-workbuddy/usage?${query}`,
    fetchFn,
    timeoutMs,
  );
  if (!data || typeof data !== 'object') {
    return undefined;
  }
  const obj = data as Record<string, unknown>;
  const models = new Map<string, WorkBuddyModelMeta>();
  if (Array.isArray(obj.models)) {
    for (const item of obj.models) {
      if (!item || typeof item !== 'object') continue;
      const m = item as Record<string, unknown>;
      if (typeof m.id !== 'string' || !m.id) continue;
      models.set(m.id, {
        id: m.id,
        name: typeof m.name === 'string' ? m.name : undefined,
        creditMultiplier: parseNumber(m.creditMultiplier),
        busyLevel: typeof m.busyLevel === 'string' ? m.busyLevel : undefined,
        supportsImages:
          typeof m.supportsImages === 'boolean' ? m.supportsImages : undefined,
        supportsToolCall:
          typeof m.supportsToolCall === 'boolean' ? m.supportsToolCall : undefined,
        contextWindow: parseNumber(m.contextWindow),
        maxTokens: parseNumber(m.maxTokens),
        promos: Array.isArray(m.promos)
          ? (m.promos as WorkBuddyModelMeta['promos'])
          : undefined,
      });
    }
  }

  let totalCredits: number | undefined;
  let expiringSoon: number | undefined;
  let nearestExpiryMs: number | undefined;
  const creditsObj = obj.credits;
  if (creditsObj && typeof creditsObj === 'object') {
    const c = creditsObj as Record<string, unknown>;
    totalCredits = parseNumber(c.total);
    if (totalCredits === undefined && Array.isArray(c.packages)) {
      let sum = 0;
      let sawRemain = false;
      for (const pkg of c.packages) {
        if (pkg && typeof pkg === 'object') {
          const remain = parseNumber((pkg as Record<string, unknown>).remain);
          if (remain !== undefined) {
            sum += remain;
            sawRemain = true;
          }
        }
      }
      if (sawRemain) {
        totalCredits = sum;
      }
    }
    expiringSoon = parseNumber(c.expiringSoon);
    nearestExpiryMs = parseNumber(c.nearestExpiryMs);
  }

  let poolEnabled: boolean | undefined;
  let poolAccountCount: number | undefined;
  const poolObj = obj.pool;
  if (poolObj && typeof poolObj === 'object') {
    const p = poolObj as Record<string, unknown>;
    if (typeof p.enabled === 'boolean') {
      poolEnabled = p.enabled;
    }
    if (Array.isArray(p.effectiveMemberAccountIds)) {
      poolAccountCount = p.effectiveMemberAccountIds.length;
    } else if (Array.isArray(p.accounts)) {
      poolAccountCount = p.accounts.length;
    }
  }

  const busyLevels: Record<string, string> = {};
  if (obj.busyLevels && typeof obj.busyLevels === 'object') {
    for (const [k, v] of Object.entries(obj.busyLevels as Record<string, unknown>)) {
      if (typeof v === 'string') {
        busyLevels[k] = v;
      }
    }
  }

  return {
    region,
    signedIn: obj.status === 'signed-in',
    enabled: obj.enabled !== false,
    totalCredits,
    expiringSoon,
    nearestExpiryMs,
    poolEnabled,
    poolAccountCount,
    models,
    busyLevels,
  };
}

async function fetchDeepSeekBalance(
  ctx: DshContext,
  origin: string | undefined,
  dshHome: string,
  dshVersion: string,
  fetchFn: FetchLike,
  timeoutMs: number,
): Promise<DeepSeekBalanceSummary | undefined> {
  // 1. Primary: in-process DSH official deepseekAccount service (zero credential file access)
  const account = ctx.get('deepseekAccount');
  if (account) {
    try {
      const state = await account.getState();
      if (state.status === 'credential-stored') {
        const balance = await account.getBalance({
          version: dshVersion,
          locale: 'zh-CN',
          timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
        });
        if (balance && balance.status === 'ready') {
          const wallets = balance.value ?? [];
          const cnyWallet = wallets.find((w) => w.currency === 'CNY') ?? wallets[0];
          const unit: 'CNY' | 'USD' = cnyWallet?.currency === 'USD' ? 'USD' : 'CNY';
          const remaining = parseNumber(cnyWallet?.balance);
          const bonusWallet = (balance.bonusWallets ?? []).find(
            (w) => w.currency === unit,
          );
          const bonusAmount = parseNumber(bonusWallet?.balance);
          const totalRemaining =
            remaining !== undefined
              ? remaining + (bonusAmount ?? 0)
              : bonusAmount;
          const noteParts: string[] = ['DSH native deepseekAccount'];
          if (bonusAmount !== undefined && bonusAmount > 0) {
            noteParts.push(`includes bonus ${bonusAmount.toFixed(2)} ${unit}`);
          }
          return {
            source: 'deepseek_account',
            remainingAmount: clampNonNegative(totalRemaining),
            unit,
            bonusAmount,
            note: noteParts.join('; '),
            available: totalRemaining === undefined || totalRemaining > 0,
          };
        }
      }
    } catch {
      // Fall through to read-only Whale Widget endpoints / local file
    }
  }

  // 2. Secondary: local loopback read from dsh-whale-widget HTTP endpoint
  if (origin) {
    const whale = await fetchJsonWithTimeout(
      `${origin.replace(/\/$/, '')}/dsh-whale/balance.json`,
      fetchFn,
      timeoutMs,
    );
    if (whale && typeof whale === 'object') {
      const w = whale as Record<string, unknown>;
      const totalBalance =
        parseNumber(w.totalBalance) ?? parseNumber(w.remaining);
      const todayUsage = parseNumber(w.todayUsage) ?? parseNumber(w.used);
      if (w.ok === true && totalBalance !== undefined) {
        const unit: 'CNY' | 'USD' = w.currency === 'USD' ? 'USD' : 'CNY';
        const noteParts = ['via dsh-whale-widget'];
        if (todayUsage !== undefined) {
          noteParts.push(`todayUsed=${todayUsage.toFixed(4)} ${unit}`);
        }
        return {
          source: 'whale_http',
          remainingAmount: clampNonNegative(totalBalance),
          unit,
          todayUsage: clampNonNegative(todayUsage),
          note: noteParts.join('; '),
          available: totalBalance > 0,
        };
      }
    }
  }

  // 3. Tertiary: sanitized numeric read of $DSH_HOME/.dshw-usage.json
  const usageFile = await readJsonFileSafe(path.join(dshHome, '.dshw-usage.json'));
  if (usageFile && typeof usageFile === 'object') {
    const u = usageFile as Record<string, unknown>;
    const lastBalance = parseNumber(u.lastBalance);
    if (lastBalance !== undefined) {
      const now = new Date();
      const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      const monthPrefix = todayKey.slice(0, 7);

      let activeBookCurrency: string | undefined;
      let activeBookDays: Record<string, unknown> | undefined;
      if (u.accounting && typeof u.accounting === 'object') {
        const acc = u.accounting as Record<string, unknown>;
        const activeId = typeof acc.active === 'string' ? acc.active : undefined;
        const books = acc.books && typeof acc.books === 'object'
          ? (acc.books as Record<string, unknown>)
          : undefined;
        const activeBook =
          activeId && books && books[activeId] && typeof books[activeId] === 'object'
            ? (books[activeId] as Record<string, unknown>)
            : undefined;
        if (activeBook) {
          if (typeof activeBook.currency === 'string') {
            activeBookCurrency = activeBook.currency;
          }
          if (activeBook.days && typeof activeBook.days === 'object') {
            activeBookDays = activeBook.days as Record<string, unknown>;
          }
        }
      }

      const rawCurrency = activeBookCurrency ?? (typeof u.currency === 'string' ? u.currency : undefined);
      const unit: 'CNY' | 'USD' = rawCurrency === 'USD' ? 'USD' : 'CNY';
      const dateStr = typeof u.date === 'string' ? u.date : undefined;
      const historyMap =
        activeBookDays ??
        (u.history && typeof u.history === 'object'
          ? (u.history as Record<string, unknown>)
          : undefined);

      let todayUsage =
        dateStr === todayKey ? parseNumber(u.todayUsage) : undefined;
      if (todayUsage === undefined && historyMap) {
        todayUsage = parseNumber(historyMap[todayKey]);
      }
      if (todayUsage === undefined && !dateStr) {
        todayUsage = parseNumber(u.todayUsage);
      }

      let monthlyUsage: number | undefined;
      if (historyMap) {
        let sum = 0;
        let hasMonthEntry = false;
        for (const [day, val] of Object.entries(historyMap)) {
          if (day.startsWith(`${monthPrefix}-`)) {
            const num = parseNumber(val);
            if (num !== undefined && num >= 0) {
              sum += num;
              hasMonthEntry = true;
            }
          }
        }
        if (hasMonthEntry) {
          monthlyUsage = Number(sum.toFixed(6));
        }
      }

      const noteParts = ['via .dshw-usage.json cache'];
      if (dateStr) noteParts.push(`date=${dateStr}`);
      if (todayUsage !== undefined) {
        noteParts.push(`todayUsed=${todayUsage.toFixed(4)} ${unit}`);
      }
      return {
        source: 'whale_file',
        remainingAmount: clampNonNegative(lastBalance),
        unit,
        todayUsage: clampNonNegative(todayUsage),
        monthlyUsage: clampNonNegative(monthlyUsage),
        note: noteParts.join('; '),
        available: lastBalance > 0,
      };
    }
  }

  return undefined;
}

async function readFreeModelAvailability(
  dshHome: string,
): Promise<ReadonlyMap<string, FreeModelAvailability>> {
  const map = new Map<string, FreeModelAvailability>();
  const data = await readJsonFileSafe(
    path.join(dshHome, 'our-free-model', 'availability.json'),
  );
  if (!data || typeof data !== 'object') {
    return map;
  }
  const results = (data as Record<string, unknown>).results;
  if (!results || typeof results !== 'object') {
    return map;
  }
  for (const [modelId, raw] of Object.entries(results as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.state === 'string') {
      map.set(modelId, {
        state: entry.state,
        stale: typeof entry.stale === 'boolean' ? entry.stale : undefined,
      });
    }
  }
  return map;
}

function inferCostTier(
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

function inferQualityTier(modelId: string, costTier: CostTier): QualityTier {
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

function inferCapabilityTags(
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
  if (lower.includes('flash') || lower.includes('mini') || lower.includes('fast')) {
    tags.add('fast');
    tags.add('test');
    tags.add('docs');
  }
  if (contextWindow !== undefined && contextWindow >= 200_000) {
    tags.add('long-context');
  }
  return [...tags];
}

function getWebServerOrigin(ctx: DshContext): string | undefined {
  const ws = ctx.get('webServer');
  if (!ws || typeof ws.getOrigin !== 'function') {
    return undefined;
  }
  try {
    return ws.getOrigin();
  } catch {
    return undefined;
  }
}

export async function collectModels(
  ctx: DshContext,
  llm: DshLlmService,
  options: CollectorOptions = {},
): Promise<BridgeModelsResponse> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 4_000;
  const origin = getWebServerOrigin(ctx);

  const providers = llm.listProviders();
  const hasWorkBuddyCn = providers.some((p) => p.id === 'workbuddy');
  const hasWorkBuddyGlobal = providers.some((p) => p.id === 'workbuddy-global');

  const [wbCn, wbGlobal] = await Promise.all([
    hasWorkBuddyCn
      ? fetchWorkBuddySummary(origin, 'cn', 'fast', fetchFn, timeoutMs)
      : Promise.resolve(undefined),
    hasWorkBuddyGlobal
      ? fetchWorkBuddySummary(origin, 'global', 'fast', fetchFn, timeoutMs)
      : Promise.resolve(undefined),
  ]);

  const wbByProvider = new Map<string, WorkBuddyUsageSummary>();
  if (wbCn) wbByProvider.set('workbuddy', wbCn);
  if (wbGlobal) wbByProvider.set('workbuddy-global', wbGlobal);

  const models: BridgeModelEntry[] = [];

  await Promise.all(
    providers.map(async (provider) => {
      try {
        const providerModels = await llm.listModels(provider.id);
        const wbSummary = wbByProvider.get(provider.id);

        const entries = await Promise.all(
          providerModels.map(async (model): Promise<BridgeModelEntry> => {
            let resolved:
              | Awaited<ReturnType<NonNullable<DshLlmService['resolveModelInfo']>>>
              | undefined;
            if (typeof llm.resolveModelInfo === 'function') {
              try {
                resolved = await llm.resolveModelInfo(provider.id, model.id);
              } catch {
                // Keep basic metadata if resolveModelInfo fails for one model.
              }
            }

            const wbMeta = wbSummary?.models.get(model.id);
            const modalities =
              resolved?.inputModalities ?? model.inputModalities ?? [];
            const supportsVision =
              modalities.includes('image') || wbMeta?.supportsImages === true;
            const contextWindow =
              resolved?.context?.contextWindow ?? wbMeta?.contextWindow;
            const maxOutputTokens =
              resolved?.defaultMaxTokens ??
              resolved?.context?.maxOutputTokens ??
              wbMeta?.maxTokens;

            const metadata: Record<string, unknown> = {
              providerName: provider.name,
            };
            const desc = resolveLocalizedDescription(model.description);
            if (desc) metadata.description = desc;
            if (model.badge) {
              metadata.badge =
                typeof model.badge === 'string'
                  ? model.badge
                  : model.badge.label ?? model.badge.shortLabel;
            }
            if (resolved?.reasoning) {
              metadata.reasoningEfforts = resolved.reasoning.efforts.map(
                (e) => e.id,
              );
              if (resolved.reasoning.defaultEffort) {
                metadata.defaultReasoningEffort =
                  resolved.reasoning.defaultEffort;
              }
            }
            if (wbMeta?.busyLevel) {
              metadata.busyLevel = wbMeta.busyLevel;
            } else if (wbSummary?.busyLevels[model.id]) {
              metadata.busyLevel = wbSummary.busyLevels[model.id];
            }

            return {
              providerId: provider.id,
              modelId: model.id,
              displayName: model.name || model.id,
              available: true,
              ...(contextWindow && contextWindow > 0 ? { contextWindow } : {}),
              ...(maxOutputTokens && maxOutputTokens > 0
                ? { maxOutputTokens }
                : {}),
              supportsTools: wbMeta?.supportsToolCall ?? true,
              supportsVision,
              ...(wbMeta?.creditMultiplier !== undefined
                ? { creditMultiplier: wbMeta.creditMultiplier }
                : {}),
              metadata,
            };
          }),
        );

        models.push(...entries);
      } catch {
        // Isolate broken providers so healthy providers are still reported.
      }
    }),
  );

  // Deterministic ordering by providerId then modelId
  models.sort((a, b) =>
    a.providerId === b.providerId
      ? a.modelId.localeCompare(b.modelId)
      : a.providerId.localeCompare(b.providerId),
  );

  return {
    models,
    refreshedAt: new Date().toISOString(),
  };
}

export async function collectQuotas(
  ctx: DshContext,
  llm: DshLlmService,
  options: CollectorOptions = {},
): Promise<BridgeQuotasResponse> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 6_000;
  const dshHome = options.dshHome ?? defaultDshHome();
  const dshVersion = options.dshVersion ?? '0.2.2-rc.5';
  const workerId = options.workerId ?? 'dsh-desktop';
  const origin = getWebServerOrigin(ctx);

  const [modelsResp, dsBalance, wbCn, wbGlobal, freeMap] = await Promise.all([
    collectModels(ctx, llm, options),
    fetchDeepSeekBalance(ctx, origin, dshHome, dshVersion, fetchFn, timeoutMs),
    fetchWorkBuddySummary(origin, 'cn', 'full', fetchFn, timeoutMs),
    fetchWorkBuddySummary(origin, 'global', 'full', fetchFn, timeoutMs),
    readFreeModelAvailability(dshHome),
  ]);

  const refreshedAt = new Date().toISOString();
  const snapshots: ModelQuotaSnapshot[] = [];

  for (const model of modelsResp.models) {
    const isWorkBuddyCn = model.providerId === 'workbuddy';
    const isWorkBuddyGlobal = model.providerId === 'workbuddy-global';
    const isDeepSeekAccount = model.providerId === 'deepseek-account';
    const isDeepSeekApi =
      model.providerId === 'deepseek-official' ||
      model.providerId === 'deepseek-api-key' ||
      model.providerId === 'deepseek-api';

    const wb = isWorkBuddyCn
      ? wbCn
      : isWorkBuddyGlobal
        ? wbGlobal
        : undefined;
    const wbModel = wb?.models.get(model.modelId);
    const creditMultiplier =
      wbModel?.creditMultiplier ?? model.creditMultiplier;
    const freeEntry = freeMap.get(model.modelId);

    const hasReasoning = Array.isArray(model.metadata?.reasoningEfforts);
    const costTier = inferCostTier(
      model.providerId,
      model.modelId,
      creditMultiplier,
    );
    const qualityTier = inferQualityTier(model.modelId, costTier);
    const tags = inferCapabilityTags(
      model.modelId,
      model.supportsVision === true,
      hasReasoning,
      model.contextWindow,
    );

    let availability: AvailabilityStatus = model.available ? 'ok' : 'offline';
    let quotaSource: ModelQuotaSnapshot['quota']['source'] = 'local_budget';
    let remainingAmount: number | undefined;
    let unit: ModelQuotaSnapshot['quota']['unit'] = 'requests';
    let note: string | undefined;
    let dailyUsedCost = 0;
    let monthlyUsedCost = 0;
    let budgetCurrency: 'CNY' | 'USD' = 'CNY';

    if (wb) {
      quotaSource = 'agent_native';
      unit = 'credits';
      remainingAmount = clampNonNegative(wb.totalCredits);
      const noteParts: string[] = [`workbuddy-${wb.region}`];
      if (!wb.signedIn) {
        availability = 'offline';
        noteParts.push('signed-out');
      } else if (
        creditMultiplier !== 0 &&
        remainingAmount !== undefined &&
        remainingAmount <= 0
      ) {
        availability = 'exhausted';
      }
      if (wb.poolEnabled && wb.poolAccountCount !== undefined) {
        noteParts.push(`pool:${wb.poolAccountCount}acct`);
      }
      if (wb.expiringSoon !== undefined && wb.expiringSoon > 0) {
        noteParts.push(`expiringSoon:${wb.expiringSoon}`);
      }
      const busy = wbModel?.busyLevel ?? wb.busyLevels[model.modelId];
      if (busy) {
        noteParts.push(`busy:${busy}`);
        if (busy === 'congested' || busy === 'busy') {
          availability = availability === 'ok' ? 'throttled' : availability;
        }
      }
      if (creditMultiplier === 0) {
        noteParts.push('free-tier');
      }
      note = noteParts.join('; ');
    } else if (isDeepSeekAccount && dsBalance) {
      quotaSource = 'agent_native';
      unit = dsBalance.unit;
      budgetCurrency = dsBalance.unit;
      remainingAmount = dsBalance.remainingAmount;
      dailyUsedCost = dsBalance.todayUsage ?? 0;
      monthlyUsedCost = dsBalance.monthlyUsage ?? dailyUsedCost;
      note = dsBalance.note;
      if (!dsBalance.available) {
        availability = 'exhausted';
      }
    } else if (isDeepSeekApi) {
      availability = model.available ? 'ok' : 'offline';
      quotaSource = 'local_budget';
      unit = 'CNY';
      budgetCurrency = 'CNY';
      note = 'deepseek-api: awaiting /user/balance probe';
    } else if (freeEntry) {
      quotaSource = 'agent_native';
      unit = 'requests';
      if (freeEntry.state === 'available' || freeEntry.state === 'ok') {
        availability = 'ok';
      } else if (freeEntry.state === 'degraded' || freeEntry.state === 'throttled') {
        availability = 'throttled';
      } else if (freeEntry.state === 'unavailable' || freeEntry.state === 'down') {
        availability = 'offline';
      } else {
        availability = 'unknown';
      }
      note = `our-free-model:${freeEntry.state}${freeEntry.stale ? ' (stale)' : ''}`;
    } else {
      availability = 'ok';
      quotaSource = 'local_budget';
      unit = 'requests';
      note = `provider:${model.providerId}`;
    }

    snapshots.push({
      workerId,
      providerId: model.providerId,
      modelId: model.modelId,
      displayName: model.displayName,
      availability,
      quota: {
        source: quotaSource,
        ...(remainingAmount !== undefined ? { remainingAmount } : {}),
        unit,
        ...(creditMultiplier !== undefined ? { creditMultiplier } : {}),
        ...(note ? { note } : {}),
        refreshedAt,
      },
      localBudget: {
        dailyUsedCost,
        monthlyUsedCost,
        currency: budgetCurrency,
      },
      capabilities: {
        tags,
        costTier,
        qualityTier,
        ...(model.contextWindow !== undefined
          ? { contextWindow: model.contextWindow }
          : {}),
        ...(model.maxOutputTokens !== undefined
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

  return {
    snapshots,
    refreshedAt,
  };
}
