import { createHash } from 'node:crypto';
import path from 'node:path';
import YAML from 'yaml';
import type { LocalBudget } from '@agentmesh/shared';
import {
  redactSecret,
  safeReadDshJsonFile,
  safeReadDshTextFile,
} from './quota-guard.js';

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

interface CacheEntry<T> {
  readonly value: T;
  readonly fetchedAtMs: number;
  readonly expiresAtMs: number;
}

export class TtlCache<T> {
  private entry: CacheEntry<T> | undefined;

  constructor(
    private readonly ttlMs: number,
    private readonly staleMaxAgeMs = ttlMs * 5,
  ) {}

  get(nowMs: number): { value: T; stale: boolean; fetchedAtMs: number } | undefined {
    if (!this.entry) return undefined;
    if (nowMs <= this.entry.expiresAtMs) {
      return {
        value: this.entry.value,
        stale: false,
        fetchedAtMs: this.entry.fetchedAtMs,
      };
    }
    if (nowMs - this.entry.fetchedAtMs <= this.staleMaxAgeMs) {
      return {
        value: this.entry.value,
        stale: true,
        fetchedAtMs: this.entry.fetchedAtMs,
      };
    }
    return undefined;
  }

  set(value: T, nowMs: number): void {
    this.entry = {
      value,
      fetchedAtMs: nowMs,
      expiresAtMs: nowMs + Math.max(0, this.ttlMs),
    };
  }

  clear(): void {
    this.entry = undefined;
  }
}

export function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const num = Number(value.trim());
    if (Number.isFinite(num)) {
      return num;
    }
  }
  return undefined;
}

export function clampNonNegative(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return value < 0 ? 0 : value;
}

function formatLocalYmd(nowMs: number): string {
  const d = new Date(nowMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function hashFingerprint(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 16);
}

// ============================================================================
// Channel 1: DSH Official Account Probe (offline .dshw-usage.json)
// ============================================================================

export interface DshAccountOfflineQuota {
  readonly found: boolean;
  readonly remainingAmount?: number;
  readonly currency: 'CNY' | 'USD';
  readonly todayUsage: number;
  readonly monthlyUsage: number;
  readonly date?: string;
  readonly available: boolean;
  readonly stale: boolean;
  readonly note: string;
  readonly refreshedAt: string;
}

export interface DshAccountProbeOptions {
  readonly dshHome: string;
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

export class DshAccountQuotaProbe {
  private readonly dshHome: string;
  private readonly cache: TtlCache<DshAccountOfflineQuota>;
  private readonly now: () => number;

  constructor(options: DshAccountProbeOptions) {
    this.dshHome = options.dshHome;
    this.cache = new TtlCache(options.cacheTtlMs ?? 15_000, 60_000);
    this.now = options.now ?? Date.now;
  }

  clearCache(): void {
    this.cache.clear();
  }

  async probe(forceRefresh = false): Promise<DshAccountOfflineQuota> {
    const nowMs = this.now();
    if (!forceRefresh) {
      const cached = this.cache.get(nowMs);
      if (cached && !cached.stale) {
        return cached.value;
      }
    }

    const refreshedAt = new Date(nowMs).toISOString();
    const raw = await safeReadDshJsonFile(this.dshHome, '.dshw-usage.json');
    if (!raw || typeof raw !== 'object') {
      const missing: DshAccountOfflineQuota = {
        found: false,
        currency: 'CNY',
        todayUsage: 0,
        monthlyUsage: 0,
        available: false,
        stale: false,
        note: 'offline .dshw-usage.json not found',
        refreshedAt,
      };
      this.cache.set(missing, nowMs);
      return missing;
    }

    const u = raw as Record<string, unknown>;
    const todayKey = formatLocalYmd(nowMs);
    const monthPrefix = `${todayKey.slice(0, 7)}-`;

    let activeBookCurrency: string | undefined;
    let activeBookDays: Record<string, unknown> | undefined;
    if (u.accounting && typeof u.accounting === 'object') {
      const acc = u.accounting as Record<string, unknown>;
      const activeId = typeof acc.active === 'string' ? acc.active : undefined;
      const books =
        acc.books && typeof acc.books === 'object'
          ? (acc.books as Record<string, unknown>)
          : undefined;
      const activeBook =
        activeId &&
        books &&
        books[activeId] &&
        typeof books[activeId] === 'object'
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

    const rawCurrency =
      activeBookCurrency ??
      (typeof u.currency === 'string' ? u.currency : undefined);
    const currency: 'CNY' | 'USD' = rawCurrency === 'USD' ? 'USD' : 'CNY';

    const lastBalance = clampNonNegative(parseFiniteNumber(u.lastBalance));
    const dateStr = typeof u.date === 'string' ? u.date : undefined;

    const historyMap =
      activeBookDays ??
      (u.history && typeof u.history === 'object'
        ? (u.history as Record<string, unknown>)
        : undefined);

    let todayUsage =
      dateStr === todayKey ? parseFiniteNumber(u.todayUsage) : undefined;
    if (todayUsage === undefined && historyMap) {
      todayUsage = parseFiniteNumber(historyMap[todayKey]);
    }
    if (todayUsage === undefined && !dateStr) {
      todayUsage = parseFiniteNumber(u.todayUsage);
    }
    const safeTodayUsage = clampNonNegative(todayUsage) ?? 0;

    let monthlyUsage = safeTodayUsage;
    if (historyMap) {
      let sum = 0;
      let sawEntry = false;
      for (const [day, val] of Object.entries(historyMap)) {
        if (day.startsWith(monthPrefix)) {
          const num = parseFiniteNumber(val);
          if (num !== undefined && num >= 0) {
            sum += num;
            sawEntry = true;
          }
        }
      }
      if (sawEntry) {
        monthlyUsage = Number(Math.max(sum, safeTodayUsage).toFixed(6));
      }
    }

    const isDateStale = dateStr !== undefined && dateStr !== todayKey;
    const noteParts = ['offline .dshw-usage.json'];
    if (dateStr) noteParts.push(`date=${dateStr}`);
    if (safeTodayUsage > 0) {
      noteParts.push(`todayUsed=${safeTodayUsage.toFixed(4)} ${currency}`);
    }
    if (isDateStale) {
      noteParts.push('stale-day');
    }

    const result: DshAccountOfflineQuota = {
      found: lastBalance !== undefined,
      ...(lastBalance !== undefined ? { remainingAmount: lastBalance } : {}),
      currency,
      todayUsage: safeTodayUsage,
      monthlyUsage,
      ...(dateStr ? { date: dateStr } : {}),
      available: lastBalance !== undefined ? lastBalance > 0 : false,
      stale: isDateStale,
      note: noteParts.join('; '),
      refreshedAt,
    };

    this.cache.set(result, nowMs);
    return result;
  }
}

// ============================================================================
// Channel 2: DeepSeek Official API Key Probe (GET /user/balance)
// ============================================================================

export type DeepSeekApiBalanceStatus =
  | 'ok'
  | 'stale'
  | 'unconfigured'
  | 'auth_error'
  | 'rate_limited'
  | 'error';

export interface DeepSeekApiBalanceResult {
  readonly status: DeepSeekApiBalanceStatus;
  readonly isAvailable?: boolean;
  readonly remainingAmount?: number;
  readonly grantedBalance?: number;
  readonly toppedUpBalance?: number;
  readonly currency: 'CNY' | 'USD';
  readonly cached: boolean;
  readonly stale: boolean;
  readonly note: string;
  readonly error?: string;
  readonly refreshedAt: string;
}

export interface DeepSeekApiProbeOptions {
  readonly apiKey?: string;
  readonly apiKeyProvider?: () => string | undefined | Promise<string | undefined>;
  readonly allowEnvFallback?: boolean;
  readonly envVarNames?: readonly string[];
  readonly baseUrl?: string;
  readonly preferredCurrency?: 'CNY' | 'USD';
  readonly timeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly staleMaxAgeMs?: number;
  readonly fetchFn?: FetchLike;
  readonly now?: () => number;
}

const DEFAULT_DEEPSEEK_ENV_VARS = [
  'AGENTMESH_DEEPSEEK_BALANCE_API_KEY',
  'DEEPSEEK_API_KEY',
] as const;

export class DeepSeekApiBalanceProbe {
  private readonly explicitApiKey?: string;
  private readonly apiKeyProvider?: DeepSeekApiProbeOptions['apiKeyProvider'];
  private readonly allowEnvFallback: boolean;
  private readonly envVarNames: readonly string[];
  private readonly baseUrl: string;
  private readonly preferredCurrency: 'CNY' | 'USD';
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private readonly cache: TtlCache<DeepSeekApiBalanceResult>;
  private lastKeyFingerprint: string | undefined;

  constructor(options: DeepSeekApiProbeOptions = {}) {
    this.explicitApiKey = options.apiKey;
    this.apiKeyProvider = options.apiKeyProvider;
    this.allowEnvFallback = options.allowEnvFallback ?? true;
    this.envVarNames = options.envVarNames ?? DEFAULT_DEEPSEEK_ENV_VARS;
    this.baseUrl = (options.baseUrl ?? 'https://api.deepseek.com').replace(/\/$/, '');
    this.preferredCurrency = options.preferredCurrency ?? 'CNY';
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
    const ttl = options.cacheTtlMs ?? 60_000;
    this.cache = new TtlCache(ttl, options.staleMaxAgeMs ?? Math.max(ttl * 5, 300_000));
  }

  clearCache(): void {
    this.cache.clear();
    this.lastKeyFingerprint = undefined;
  }

  private async resolveApiKey(): Promise<string | undefined> {
    const direct = this.explicitApiKey?.trim();
    if (direct) return direct;

    if (this.apiKeyProvider) {
      const provided = (await this.apiKeyProvider())?.trim();
      if (provided) return provided;
    }

    if (this.allowEnvFallback) {
      for (const name of this.envVarNames) {
        const val = process.env[name]?.trim();
        if (val) return val;
      }
    }
    return undefined;
  }

  async probe(forceRefresh = false): Promise<DeepSeekApiBalanceResult> {
    const nowMs = this.now();
    const refreshedAt = new Date(nowMs).toISOString();
    const apiKey = await this.resolveApiKey();

    if (!apiKey) {
      this.clearCache();
      return {
        status: 'unconfigured',
        currency: this.preferredCurrency,
        cached: false,
        stale: false,
        note: 'DeepSeek API balance unconfigured; pass deepSeekApi.apiKey or set AGENTMESH_DEEPSEEK_BALANCE_API_KEY',
        refreshedAt,
      };
    }

    const fingerprint = hashFingerprint(apiKey);
    if (this.lastKeyFingerprint && this.lastKeyFingerprint !== fingerprint) {
      this.cache.clear();
    }
    this.lastKeyFingerprint = fingerprint;

    const cachedEntry = this.cache.get(nowMs);
    if (!forceRefresh && cachedEntry && !cachedEntry.stale) {
      return {
        ...cachedEntry.value,
        cached: true,
        stale: false,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(`${this.baseUrl}/user/balance`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });

      if (res.status === 401 || res.status === 403) {
        this.cache.clear();
        const errMsg = `HTTP ${String(res.status)} unauthorized`;
        return {
          status: 'auth_error',
          isAvailable: false,
          currency: this.preferredCurrency,
          cached: false,
          stale: false,
          note: `DeepSeek API /user/balance unauthorized (HTTP ${String(res.status)})`,
          error: errMsg,
          refreshedAt,
        };
      }

      if (res.status === 429) {
        const prev = cachedEntry?.value;
        return {
          status: 'rate_limited',
          ...(prev?.isAvailable !== undefined ? { isAvailable: prev.isAvailable } : {}),
          ...(prev?.remainingAmount !== undefined
            ? { remainingAmount: prev.remainingAmount }
            : {}),
          ...(prev?.grantedBalance !== undefined
            ? { grantedBalance: prev.grantedBalance }
            : {}),
          ...(prev?.toppedUpBalance !== undefined
            ? { toppedUpBalance: prev.toppedUpBalance }
            : {}),
          currency: prev?.currency ?? this.preferredCurrency,
          cached: prev !== undefined,
          stale: prev !== undefined,
          note: prev
            ? `${prev.note}; rate-limited (HTTP 429, using cached balance)`
            : 'DeepSeek API /user/balance rate-limited (HTTP 429)',
          error: 'HTTP 429 rate limited',
          refreshedAt,
        };
      }

      if (!res.ok) {
        throw new Error(`HTTP ${String(res.status)}`);
      }

      const raw = (await res.json()) as Record<string, unknown>;
      const isAvailable = raw.is_available === true;
      const infos = Array.isArray(raw.balance_infos)
        ? (raw.balance_infos as Array<Record<string, unknown>>)
        : [];

      const chosen =
        infos.find(
          (i) =>
            typeof i?.currency === 'string' &&
            i.currency.toUpperCase() === this.preferredCurrency,
        ) ?? infos[0];

      const currency: 'CNY' | 'USD' =
        typeof chosen?.currency === 'string' &&
        chosen.currency.toUpperCase() === 'USD'
          ? 'USD'
          : 'CNY';

      const remainingAmount = clampNonNegative(
        parseFiniteNumber(chosen?.total_balance),
      );
      const grantedBalance = clampNonNegative(
        parseFiniteNumber(chosen?.granted_balance),
      );
      const toppedUpBalance = clampNonNegative(
        parseFiniteNumber(chosen?.topped_up_balance),
      );

      const noteParts = ['DeepSeek API /user/balance'];
      if (toppedUpBalance !== undefined || grantedBalance !== undefined) {
        noteParts.push(
          `toppedUp=${(toppedUpBalance ?? 0).toFixed(2)}, granted=${(grantedBalance ?? 0).toFixed(2)} ${currency}`,
        );
      }
      if (!isAvailable) {
        noteParts.push('unavailable');
      }

      const fresh: DeepSeekApiBalanceResult = {
        status: 'ok',
        isAvailable,
        ...(remainingAmount !== undefined ? { remainingAmount } : {}),
        ...(grantedBalance !== undefined ? { grantedBalance } : {}),
        ...(toppedUpBalance !== undefined ? { toppedUpBalance } : {}),
        currency,
        cached: false,
        stale: false,
        note: noteParts.join('; '),
        refreshedAt,
      };
      this.cache.set(fresh, nowMs);
      return fresh;
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeError = redactSecret(rawMsg, apiKey);

      if (cachedEntry) {
        return {
          ...cachedEntry.value,
          status: 'stale',
          cached: true,
          stale: true,
          note: `${cachedEntry.value.note}; stale cache (refresh failed: ${safeError})`,
          error: safeError,
        };
      }

      return {
        status: 'error',
        currency: this.preferredCurrency,
        cached: false,
        stale: false,
        note: `DeepSeek API /user/balance probe failed: ${safeError}`,
        error: safeError,
        refreshedAt,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

// ============================================================================
// Channel 3: WorkBuddy Offline Catalog + Promo Schedule + Pool Health Probe
// ============================================================================

export interface WorkBuddyDailyWindow {
  readonly start: string; // HH:MM
  readonly end: string; // HH:MM
}

export interface WorkBuddyPromo {
  readonly id: string;
  readonly label?: string;
  readonly hoverText?: string;
  readonly timezone?: string;
  readonly daily?: readonly WorkBuddyDailyWindow[];
  readonly startAtMs?: number;
  readonly endAtMs?: number;
  readonly discountMultiplier?: number;
  readonly priority: number;
}

export interface WorkBuddyOfflineModel {
  readonly id: string;
  readonly name: string;
  readonly creditMultiplier?: number;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly supportsVision?: boolean;
  readonly supportsTools?: boolean;
  readonly reasoningEfforts?: readonly string[];
  readonly promos: readonly WorkBuddyPromo[];
}

export interface WorkBuddyPoolHealth {
  readonly found: boolean;
  readonly totalAccounts: number;
  readonly okAccounts: number;
  readonly throttledAccounts: number;
  readonly exhaustedAccounts: number;
  readonly failedAccounts: number;
  readonly outcomes: Readonly<Record<string, number>>;
  readonly latestProbeAtMs?: number;
}

export interface WorkBuddyRegionOfflineData {
  readonly region: 'cn' | 'global';
  readonly providerId: 'workbuddy' | 'workbuddy-global';
  readonly enabled: boolean;
  readonly poolEnabled: boolean;
  readonly poolTargetModelId?: string;
  readonly configuredPoolMemberCount: number;
  readonly enabledModelIds: readonly string[];
  readonly offModelIds: readonly string[];
  readonly models: ReadonlyMap<string, WorkBuddyOfflineModel>;
  readonly poolHealth: WorkBuddyPoolHealth;
}

export interface WorkBuddyOfflineSnapshot {
  readonly found: boolean;
  readonly cn?: WorkBuddyRegionOfflineData;
  readonly global?: WorkBuddyRegionOfflineData;
  readonly refreshedAt: string;
}

export interface PromoEvaluationResult {
  readonly effectiveMultiplier?: number;
  readonly activePromoLabel?: string;
  readonly activeDiscountMultiplier?: number;
  readonly scheduledHint?: string;
}

function parseClockMinutes(hhmm: string): number | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 24 || min < 0 || min > 59) return undefined;
  return h * 60 + min;
}

function getMinutesInTimezone(nowMs: number, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(nowMs));
    const hourStr = parts.find((p) => p.type === 'hour')?.value ?? '0';
    const minStr = parts.find((p) => p.type === 'minute')?.value ?? '0';
    const hour = Number(hourStr) % 24;
    const minute = Number(minStr);
    if (Number.isFinite(hour) && Number.isFinite(minute)) {
      return hour * 60 + minute;
    }
  } catch {
    // Fallback to local clock if timezone identifier is invalid.
  }
  const d = new Date(nowMs);
  return d.getHours() * 60 + d.getMinutes();
}

function isInDailyWindow(
  currentMinutes: number,
  window: WorkBuddyDailyWindow,
): boolean {
  const start = parseClockMinutes(window.start);
  const end = parseClockMinutes(window.end);
  if (start === undefined || end === undefined) return false;
  if (start === end) return true;
  if (start < end) {
    return currentMinutes >= start && currentMinutes < end;
  }
  // Overnight wraparound (e.g. 23:00 -> 07:50)
  return currentMinutes >= start || currentMinutes < end;
}

/**
 * Evaluates WorkBuddy promotional/off-peak schedules against `nowMs` and
 * returns the effective credit multiplier and concise peak/off-peak hints.
 */
export function evaluateWorkBuddyPromos(
  promos: readonly WorkBuddyPromo[],
  baseMultiplier: number | undefined,
  nowMs: number,
): PromoEvaluationResult {
  if (promos.length === 0) {
    return baseMultiplier !== undefined
      ? { effectiveMultiplier: baseMultiplier }
      : {};
  }

  const sorted = [...promos].sort((a, b) => b.priority - a.priority);
  let scheduledHint: string | undefined;

  for (const promo of sorted) {
    if (promo.startAtMs !== undefined && nowMs < promo.startAtMs) continue;
    if (promo.endAtMs !== undefined && nowMs > promo.endAtMs) continue;

    const hasDaily = promo.daily !== undefined && promo.daily.length > 0;
    let activeNow = true;
    if (hasDaily) {
      const tz = promo.timezone ?? 'Asia/Shanghai';
      const curMin = getMinutesInTimezone(nowMs, tz);
      activeNow = promo.daily!.some((w) => isInDailyWindow(curMin, w));
      if (!activeNow && !scheduledHint && promo.discountMultiplier !== undefined) {
        const first = promo.daily![0];
        if (first) {
          const tag = promo.label ?? promo.id;
          scheduledHint = `${tag}(x${String(promo.discountMultiplier)} @ ${first.start}-${first.end})`;
        }
      }
    }

    if (activeNow && promo.discountMultiplier !== undefined) {
      const effectiveMultiplier =
        baseMultiplier !== undefined
          ? Number(
              Math.max(0, baseMultiplier * promo.discountMultiplier).toFixed(4),
            )
          : promo.discountMultiplier === 0
            ? 0
            : undefined;
      return {
        ...(effectiveMultiplier !== undefined ? { effectiveMultiplier } : {}),
        activePromoLabel: promo.label ?? promo.id,
        activeDiscountMultiplier: promo.discountMultiplier,
      };
    }
  }

  return {
    ...(baseMultiplier !== undefined ? { effectiveMultiplier: baseMultiplier } : {}),
    ...(scheduledHint ? { scheduledHint } : {}),
  };
}

function parseTimestampMs(value: unknown): number | undefined {
  const num = parseFiniteNumber(value);
  if (num !== undefined) return num;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function parsePromos(raw: unknown): WorkBuddyPromo[] {
  if (!Array.isArray(raw)) return [];
  const promos: WorkBuddyPromo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Record<string, unknown>;
    if (typeof p.id !== 'string' || !p.id) continue;

    const badge =
      p.badge && typeof p.badge === 'object'
        ? (p.badge as Record<string, unknown>)
        : undefined;
    const hover =
      p.hover && typeof p.hover === 'object'
        ? (p.hover as Record<string, unknown>)
        : undefined;
    const schedule =
      p.schedule && typeof p.schedule === 'object'
        ? (p.schedule as Record<string, unknown>)
        : undefined;
    const discount =
      p.discount && typeof p.discount === 'object'
        ? (p.discount as Record<string, unknown>)
        : undefined;

    const daily: WorkBuddyDailyWindow[] = [];
    if (schedule && Array.isArray(schedule.daily)) {
      for (const w of schedule.daily) {
        if (w && typeof w === 'object') {
          const win = w as Record<string, unknown>;
          if (typeof win.start === 'string' && typeof win.end === 'string') {
            daily.push({ start: win.start, end: win.end });
          }
        }
      }
    }

    const label = typeof badge?.label === 'string' ? badge.label : undefined;
    const hoverText =
      typeof hover?.textZh === 'string'
        ? hover.textZh
        : typeof hover?.textEn === 'string'
          ? hover.textEn
          : undefined;
    const timezone =
      typeof schedule?.timezone === 'string' ? schedule.timezone : undefined;
    const startAtMs = parseTimestampMs(schedule?.startAt);
    const endAtMs = parseTimestampMs(schedule?.endAt);
    const discountMultiplier = clampNonNegative(
      parseFiniteNumber(discount?.multiplier),
    );
    const priority = parseFiniteNumber(p.priority) ?? 0;

    promos.push({
      id: p.id,
      ...(label ? { label } : {}),
      ...(hoverText ? { hoverText } : {}),
      ...(timezone ? { timezone } : {}),
      ...(daily.length > 0 ? { daily } : {}),
      ...(startAtMs !== undefined ? { startAtMs } : {}),
      ...(endAtMs !== undefined ? { endAtMs } : {}),
      ...(discountMultiplier !== undefined ? { discountMultiplier } : {}),
      priority,
    });
  }
  return promos;
}

function findWorkBuddyPluginConfig(parsed: unknown): Record<string, unknown> | undefined {
  const candidates: unknown[] = [];
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      candidates.push(obj);
      if (Array.isArray(obj.insert)) candidates.push(...obj.insert);
      if (Array.isArray(obj.update)) candidates.push(...obj.update);
    }
  } else if (parsed && typeof parsed === 'object') {
    candidates.push(parsed);
  }

  for (const item of candidates) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (
      obj.id === 'dsh-connect-workbuddy' ||
      obj.name === 'dsh-connect-workbuddy'
    ) {
      if (obj.config && typeof obj.config === 'object') {
        return obj.config as Record<string, unknown>;
      }
    }
  }
  return undefined;
}

function parseWorkBuddyPoolFile(raw: unknown): WorkBuddyPoolHealth {
  if (!raw || typeof raw !== 'object') {
    return {
      found: false,
      totalAccounts: 0,
      okAccounts: 0,
      throttledAccounts: 0,
      exhaustedAccounts: 0,
      failedAccounts: 0,
      outcomes: {},
    };
  }
  const obj = raw as Record<string, unknown>;
  const probes =
    obj.probes && typeof obj.probes === 'object'
      ? (obj.probes as Record<string, unknown>)
      : undefined;
  if (!probes) {
    return {
      found: true,
      totalAccounts: 0,
      okAccounts: 0,
      throttledAccounts: 0,
      exhaustedAccounts: 0,
      failedAccounts: 0,
      outcomes: {},
    };
  }

  let totalAccounts = 0;
  let okAccounts = 0;
  let throttledAccounts = 0;
  let exhaustedAccounts = 0;
  let failedAccounts = 0;
  let latestProbeAtMs: number | undefined;
  const outcomes: Record<string, number> = {};

  // Strictly iterate values only; drop accountId keys and accountName fields.
  for (const entry of Object.values(probes)) {
    if (!entry || typeof entry !== 'object') continue;
    const p = entry as Record<string, unknown>;
    totalAccounts += 1;
    const outcome =
      typeof p.outcome === 'string' && p.outcome.trim()
        ? p.outcome.trim().toLowerCase()
        : 'unknown';
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;

    if (outcome === 'ok' || outcome === 'healthy' || outcome === 'available') {
      okAccounts += 1;
    } else if (
      outcome.includes('rate') ||
      outcome.includes('throttle') ||
      outcome.includes('busy') ||
      outcome.includes('429')
    ) {
      throttledAccounts += 1;
    } else if (
      outcome.includes('exhaust') ||
      outcome.includes('quota') ||
      outcome.includes('credit') ||
      outcome.includes('insufficient')
    ) {
      exhaustedAccounts += 1;
    } else {
      failedAccounts += 1;
    }

    const atMs = parseFiniteNumber(p.atMs);
    if (atMs !== undefined && (latestProbeAtMs === undefined || atMs > latestProbeAtMs)) {
      latestProbeAtMs = atMs;
    }
  }

  return {
    found: true,
    totalAccounts,
    okAccounts,
    throttledAccounts,
    exhaustedAccounts,
    failedAccounts,
    outcomes,
    ...(latestProbeAtMs !== undefined ? { latestProbeAtMs } : {}),
  };
}

function parseWorkBuddyRegion(
  region: 'cn' | 'global',
  rawRegion: unknown,
  poolHealth: WorkBuddyPoolHealth,
): WorkBuddyRegionOfflineData | undefined {
  if (!rawRegion || typeof rawRegion !== 'object') {
    if (!poolHealth.found) return undefined;
    return {
      region,
      providerId: region === 'cn' ? 'workbuddy' : 'workbuddy-global',
      enabled: true,
      poolEnabled: poolHealth.totalAccounts > 0,
      configuredPoolMemberCount: poolHealth.totalAccounts,
      enabledModelIds: [],
      offModelIds: [],
      models: new Map(),
      poolHealth,
    };
  }

  const r = rawRegion as Record<string, unknown>;
  const enabled = r.enabled === true;
  const enabledModelIds = Array.isArray(r.enabledModelIds)
    ? r.enabledModelIds.filter((x): x is string => typeof x === 'string')
    : [];
  const offModelIds = Array.isArray(r.offModelIds)
    ? r.offModelIds.filter((x): x is string => typeof x === 'string')
    : [];

  const poolObj =
    r.pool && typeof r.pool === 'object'
      ? (r.pool as Record<string, unknown>)
      : undefined;
  const poolEnabled = poolObj?.enabled === true;
  const poolTargetModelId =
    typeof poolObj?.targetModelId === 'string' && poolObj.targetModelId
      ? poolObj.targetModelId
      : undefined;
  // Count members only; NEVER extract or retain account IDs.
  const memberArr =
    (Array.isArray(poolObj?.memberAccountIds) ? poolObj?.memberAccountIds : undefined) ??
    (Array.isArray(poolObj?.accounts) ? poolObj?.accounts : undefined);
  const configuredPoolMemberCount = memberArr ? memberArr.length : 0;

  const models = new Map<string, WorkBuddyOfflineModel>();
  if (Array.isArray(r.lastCatalog)) {
    for (const item of r.lastCatalog) {
      if (!item || typeof item !== 'object') continue;
      const m = item as Record<string, unknown>;
      if (typeof m.id !== 'string' || !m.id) continue;
      const creditMultiplier = clampNonNegative(
        parseFiniteNumber(m.creditMultiplier),
      );
      const contextWindow = parseFiniteNumber(m.contextWindow);
      const maxOutputTokens =
        parseFiniteNumber(m.maxTokens) ?? parseFiniteNumber(m.maxOutputTokens);
      const reasoningObj =
        m.reasoning && typeof m.reasoning === 'object'
          ? (m.reasoning as Record<string, unknown>)
          : undefined;
      const reasoningEfforts = Array.isArray(reasoningObj?.supportedEfforts)
        ? reasoningObj.supportedEfforts.filter(
            (x): x is string => typeof x === 'string',
          )
        : undefined;

      models.set(m.id, {
        id: m.id,
        name: typeof m.name === 'string' && m.name ? m.name : m.id,
        ...(creditMultiplier !== undefined ? { creditMultiplier } : {}),
        ...(contextWindow !== undefined && contextWindow > 0
          ? { contextWindow: Math.round(contextWindow) }
          : {}),
        ...(maxOutputTokens !== undefined && maxOutputTokens > 0
          ? { maxOutputTokens: Math.round(maxOutputTokens) }
          : {}),
        ...(typeof m.supportsImages === 'boolean'
          ? { supportsVision: m.supportsImages }
          : {}),
        ...(typeof m.supportsToolCall === 'boolean'
          ? { supportsTools: m.supportsToolCall }
          : {}),
        ...(reasoningEfforts && reasoningEfforts.length > 0
          ? { reasoningEfforts }
          : {}),
        promos: parsePromos(m.promos),
      });
    }
  }

  return {
    region,
    providerId: region === 'cn' ? 'workbuddy' : 'workbuddy-global',
    enabled,
    poolEnabled,
    ...(poolTargetModelId ? { poolTargetModelId } : {}),
    configuredPoolMemberCount,
    enabledModelIds,
    offModelIds,
    models,
    poolHealth,
  };
}

export interface WorkBuddyOfflineProbeOptions {
  readonly dshHome: string;
  readonly profile?: string;
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

export class WorkBuddyOfflineProbe {
  private readonly dshHome: string;
  private readonly profile: string;
  private readonly cache: TtlCache<WorkBuddyOfflineSnapshot>;
  private readonly now: () => number;

  constructor(options: WorkBuddyOfflineProbeOptions) {
    this.dshHome = options.dshHome;
    this.profile = options.profile ?? 'desktop';
    this.cache = new TtlCache(options.cacheTtlMs ?? 30_000, 120_000);
    this.now = options.now ?? Date.now;
  }

  clearCache(): void {
    this.cache.clear();
  }

  async probe(forceRefresh = false): Promise<WorkBuddyOfflineSnapshot> {
    const nowMs = this.now();
    if (!forceRefresh) {
      const cached = this.cache.get(nowMs);
      if (cached && !cached.stale) {
        return cached.value;
      }
    }

    const refreshedAt = new Date(nowMs).toISOString();
    const [patchRaw, poolCnRaw, poolGlobalRaw] = await Promise.all([
      safeReadDshTextFile(
        this.dshHome,
        path.join('profiles', this.profile, 'cordis.patch.yml'),
      ),
      safeReadDshJsonFile(this.dshHome, '.workbuddy-pool.cn.json'),
      safeReadDshJsonFile(this.dshHome, '.workbuddy-pool.global.json'),
    ]);

    let wbConfig: Record<string, unknown> | undefined;
    if (patchRaw) {
      try {
        const parsed = YAML.parse(patchRaw) as unknown;
        wbConfig = findWorkBuddyPluginConfig(parsed);
      } catch {
        // Ignore malformed YAML gracefully and rely on pool files if available.
      }
    }

    const regions =
      wbConfig?.regions && typeof wbConfig.regions === 'object'
        ? (wbConfig.regions as Record<string, unknown>)
        : undefined;

    const cnPool = parseWorkBuddyPoolFile(poolCnRaw);
    const globalPool = parseWorkBuddyPoolFile(poolGlobalRaw);

    const cn = parseWorkBuddyRegion('cn', regions?.cn, cnPool);
    const global = parseWorkBuddyRegion('global', regions?.global, globalPool);

    const result: WorkBuddyOfflineSnapshot = {
      found: Boolean(cn || global),
      ...(cn ? { cn } : {}),
      ...(global ? { global } : {}),
      refreshedAt,
    };
    this.cache.set(result, nowMs);
    return result;
  }
}

// ============================================================================
// Channel 4: our-free-model Probe + Local Budget Tracker / Callback
// ============================================================================

export interface FreeModelRecord {
  readonly modelId: string;
  readonly displayName: string;
  readonly channel?: string;
  readonly state?: string;
  readonly stale?: boolean;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly supportsVision?: boolean;
  readonly supportsReasoning?: boolean;
  readonly calls: number;
  readonly failedCalls: number;
  readonly logicalTurns: number;
  readonly logicalFailed: number;
}

export interface OurFreeModelSnapshot {
  readonly found: boolean;
  readonly laneState?: string;
  readonly models: ReadonlyMap<string, FreeModelRecord>;
  readonly refreshedAt: string;
}

export interface OurFreeModelProbeOptions {
  readonly dshHome: string;
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

export class OurFreeModelProbe {
  private readonly dshHome: string;
  private readonly cache: TtlCache<OurFreeModelSnapshot>;
  private readonly now: () => number;

  constructor(options: OurFreeModelProbeOptions) {
    this.dshHome = options.dshHome;
    this.cache = new TtlCache(options.cacheTtlMs ?? 15_000, 60_000);
    this.now = options.now ?? Date.now;
  }

  clearCache(): void {
    this.cache.clear();
  }

  async probe(forceRefresh = false): Promise<OurFreeModelSnapshot> {
    const nowMs = this.now();
    if (!forceRefresh) {
      const cached = this.cache.get(nowMs);
      if (cached && !cached.stale) {
        return cached.value;
      }
    }

    const refreshedAt = new Date(nowMs).toISOString();
    const [availRaw, catalogRaw, statsRaw] = await Promise.all([
      safeReadDshJsonFile(
        this.dshHome,
        path.join('our-free-model', 'availability.json'),
      ),
      safeReadDshJsonFile(
        this.dshHome,
        path.join('our-free-model', 'catalog.json'),
      ),
      safeReadDshJsonFile(
        this.dshHome,
        path.join('our-free-model', 'stats.json'),
      ),
    ]);

    const found = Boolean(availRaw || catalogRaw || statsRaw);
    const map = new Map<
      string,
      {
        modelId: string;
        displayName: string;
        channel?: string;
        state?: string;
        stale?: boolean;
        contextWindow?: number;
        maxOutputTokens?: number;
        supportsVision?: boolean;
        supportsReasoning?: boolean;
        calls: number;
        failedCalls: number;
        logicalTurns: number;
        logicalFailed: number;
      }
    >();

    const ensure = (modelId: string) => {
      let existing = map.get(modelId);
      if (!existing) {
        existing = {
          modelId,
          displayName: modelId,
          calls: 0,
          failedCalls: 0,
          logicalTurns: 0,
          logicalFailed: 0,
        };
        map.set(modelId, existing);
      }
      return existing;
    };

    let laneState: string | undefined;
    if (availRaw && typeof availRaw === 'object') {
      const a = availRaw as Record<string, unknown>;
      // Deliberately ignore `egress` (contains public IP).
      if (a.lane && typeof a.lane === 'object') {
        const ls = (a.lane as Record<string, unknown>).state;
        if (typeof ls === 'string') laneState = ls;
      }
      const results =
        a.results && typeof a.results === 'object'
          ? (a.results as Record<string, unknown>)
          : undefined;
      if (results) {
        for (const [modelId, raw] of Object.entries(results)) {
          if (!raw || typeof raw !== 'object') continue;
          const r = raw as Record<string, unknown>;
          const rec = ensure(modelId);
          if (typeof r.state === 'string') rec.state = r.state;
          if (typeof r.stale === 'boolean') rec.stale = r.stale;
        }
      }
    }

    if (catalogRaw && typeof catalogRaw === 'object') {
      const c = catalogRaw as Record<string, unknown>;
      if (Array.isArray(c.entries)) {
        for (const id of c.entries) {
          if (typeof id === 'string' && id.trim()) {
            ensure(id.trim());
          }
        }
      }
      if (Array.isArray(c.kiloRows)) {
        for (const row of c.kiloRows) {
          if (!row || typeof row !== 'object') continue;
          const r = row as Record<string, unknown>;
          if (typeof r.id !== 'string' || !r.id) continue;
          const rec = ensure(r.id);
          if (typeof r.name === 'string' && r.name) rec.displayName = r.name;
          if (typeof r.channel === 'string') rec.channel = r.channel;
          const cw = parseFiniteNumber(r.contextWindow);
          if (cw && cw > 0) rec.contextWindow = Math.round(cw);
          const mo = parseFiniteNumber(r.maxOutput);
          if (mo && mo > 0) rec.maxOutputTokens = Math.round(mo);
          if (typeof r.vision === 'boolean') rec.supportsVision = r.vision;
          if (typeof r.reasoning === 'boolean') rec.supportsReasoning = r.reasoning;
        }
      }
    }

    if (statsRaw && typeof statsRaw === 'object') {
      const s = statsRaw as Record<string, unknown>;
      const modelsObj =
        s.models && typeof s.models === 'object'
          ? (s.models as Record<string, unknown>)
          : undefined;
      if (modelsObj) {
        for (const [modelId, raw] of Object.entries(modelsObj)) {
          if (!raw || typeof raw !== 'object') continue;
          const m = raw as Record<string, unknown>;
          const rec = ensure(modelId);
          rec.calls = clampNonNegative(parseFiniteNumber(m.calls)) ?? rec.calls;
          rec.failedCalls =
            clampNonNegative(parseFiniteNumber(m.failed)) ?? rec.failedCalls;
        }
      }
      const logical =
        s.logical && typeof s.logical === 'object'
          ? (s.logical as Record<string, unknown>)
          : undefined;
      const logicalModels =
        logical?.models && typeof logical.models === 'object'
          ? (logical.models as Record<string, unknown>)
          : undefined;
      if (logicalModels) {
        for (const [modelId, raw] of Object.entries(logicalModels)) {
          if (!raw || typeof raw !== 'object') continue;
          const lm = raw as Record<string, unknown>;
          const rec = ensure(modelId);
          rec.logicalTurns =
            clampNonNegative(parseFiniteNumber(lm.turns)) ?? rec.logicalTurns;
          rec.logicalFailed =
            clampNonNegative(parseFiniteNumber(lm.failed)) ?? rec.logicalFailed;
        }
      }
    }

    const result: OurFreeModelSnapshot = {
      found,
      ...(laneState ? { laneState } : {}),
      models: map,
      refreshedAt,
    };
    this.cache.set(result, nowMs);
    return result;
  }
}

export interface LocalBudgetQuery {
  readonly workerId: string;
  readonly providerId: string;
  readonly modelId: string;
}

export interface LocalBudgetLimits {
  readonly dailyLimitCost?: number;
  readonly monthlyLimitCost?: number;
  readonly currency?: 'CNY' | 'USD';
}

export type LocalBudgetProvider = (
  query: LocalBudgetQuery,
) => LocalBudget | undefined | Promise<LocalBudget | undefined>;

export interface LocalBudgetConfig {
  readonly provider?: LocalBudgetProvider;
  readonly defaultLimits?: LocalBudgetLimits;
  readonly perProviderLimits?: Readonly<Record<string, LocalBudgetLimits>>;
  readonly perModelLimits?: Readonly<Record<string, LocalBudgetLimits>>;
  readonly now?: () => number;
}

interface UsageAccumulator {
  dayKey: string;
  monthKey: string;
  dailyCost: number;
  monthlyCost: number;
  currency: 'CNY' | 'USD';
}

export class LocalBudgetTracker {
  private readonly provider?: LocalBudgetProvider;
  private readonly defaultLimits?: LocalBudgetLimits;
  private readonly perProviderLimits?: Readonly<Record<string, LocalBudgetLimits>>;
  private readonly perModelLimits?: Readonly<Record<string, LocalBudgetLimits>>;
  private readonly now: () => number;
  private readonly usageByKey = new Map<string, UsageAccumulator>();

  constructor(config: LocalBudgetConfig = {}) {
    this.provider = config.provider;
    this.defaultLimits = config.defaultLimits;
    this.perProviderLimits = config.perProviderLimits;
    this.perModelLimits = config.perModelLimits;
    this.now = config.now ?? Date.now;
  }

  recordUsage(
    providerId: string,
    modelId: string,
    cost: number,
    currency: 'CNY' | 'USD' = 'CNY',
  ): void {
    if (!Number.isFinite(cost) || cost <= 0) return;
    const nowMs = this.now();
    const dayKey = formatLocalYmd(nowMs);
    const monthKey = dayKey.slice(0, 7);
    const key = `${providerId}::${modelId}`;
    const existing = this.usageByKey.get(key);
    if (!existing) {
      this.usageByKey.set(key, {
        dayKey,
        monthKey,
        dailyCost: Number(cost.toFixed(6)),
        monthlyCost: Number(cost.toFixed(6)),
        currency,
      });
      return;
    }
    if (existing.monthKey !== monthKey) {
      existing.monthKey = monthKey;
      existing.monthlyCost = 0;
    }
    if (existing.dayKey !== dayKey) {
      existing.dayKey = dayKey;
      existing.dailyCost = 0;
    }
    existing.dailyCost = Number((existing.dailyCost + cost).toFixed(6));
    existing.monthlyCost = Number((existing.monthlyCost + cost).toFixed(6));
    existing.currency = currency;
  }

  async resolve(
    query: LocalBudgetQuery,
    fallback?: Partial<LocalBudget>,
  ): Promise<LocalBudget> {
    const limits: LocalBudgetLimits = {
      ...this.defaultLimits,
      ...this.perProviderLimits?.[query.providerId],
      ...this.perModelLimits?.[`${query.providerId}/${query.modelId}`],
      ...this.perModelLimits?.[query.modelId],
    };

    let external: LocalBudget | undefined;
    if (this.provider) {
      try {
        external = await this.provider(query);
      } catch {
        // Degrade safely if external ledger callback fails.
      }
    }

    const nowMs = this.now();
    const dayKey = formatLocalYmd(nowMs);
    const monthKey = dayKey.slice(0, 7);
    const acc = this.usageByKey.get(`${query.providerId}::${query.modelId}`);
    const trackedDaily = acc && acc.dayKey === dayKey ? acc.dailyCost : 0;
    const trackedMonthly = acc && acc.monthKey === monthKey ? acc.monthlyCost : 0;

    const dailyUsedCost =
      external?.dailyUsedCost ??
      (trackedDaily > 0 ? trackedDaily : fallback?.dailyUsedCost ?? 0);
    const monthlyUsedCost =
      external?.monthlyUsedCost ??
      Math.max(
        trackedMonthly > 0 ? trackedMonthly : fallback?.monthlyUsedCost ?? 0,
        dailyUsedCost,
      );
    const dailyLimitCost =
      external?.dailyLimitCost ?? limits.dailyLimitCost ?? fallback?.dailyLimitCost;
    const monthlyLimitCost =
      external?.monthlyLimitCost ??
      limits.monthlyLimitCost ??
      fallback?.monthlyLimitCost;
    const currency =
      external?.currency ??
      limits.currency ??
      acc?.currency ??
      fallback?.currency ??
      'CNY';

    return {
      dailyUsedCost: Math.max(0, dailyUsedCost),
      ...(dailyLimitCost !== undefined
        ? { dailyLimitCost: Math.max(0, dailyLimitCost) }
        : {}),
      monthlyUsedCost: Math.max(0, monthlyUsedCost),
      ...(monthlyLimitCost !== undefined
        ? { monthlyLimitCost: Math.max(0, monthlyLimitCost) }
        : {}),
      currency,
    };
  }
}
