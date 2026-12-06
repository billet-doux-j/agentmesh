import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelQuotaSnapshot } from '@agentmesh/shared';
import {
  DeepSeekApiBalanceProbe,
  DshQuotaAggregator,
  DshWorkerAdapter,
  QuotaPrivacyError,
  assertSafeDshDataPath,
  evaluateWorkBuddyPromos,
  redactSecret,
  safeReadDshTextFile,
  type FetchLike,
} from '../src/index.js';

const SAMPLE_CORDIS_PATCH_YML = `
- id: ui-settings
  name: "@deepseek-ai/dsh-client-ui-settings"
- id: dsh-connect-workbuddy
  name: dsh-connect-workbuddy
  config:
    regions:
      global:
        enabled: false
        lastCatalog: []
      cn:
        enabled: true
        offModelIds:
          - disabled-model
        pool:
          enabled: true
          targetModelId: deepseek-v4.1-flash
          memberAccountIds:
            - SECRET_WB_MEMBER_01
            - SECRET_WB_MEMBER_02
        lastCatalog:
          - id: hy4flash-free
            name: Hy4 flash
            contextWindow: 256000
            maxTokens: 16384
            creditMultiplier: 0
            supportsImages: true
            supportsToolCall: true
          - id: glm-5.2
            name: GLM-5.2
            contextWindow: 1000000
            maxTokens: 65536
            creditMultiplier: 0.79
            supportsImages: true
            supportsToolCall: true
            reasoning:
              supportedEfforts:
                - high
                - xhigh
            promos:
              - id: glm-52-night-discount
                badge:
                  label: 夜间折扣
                hover:
                  textZh: 每晚 23:00—次日 7:50 积分限时立减
                schedule:
                  timezone: Asia/Shanghai
                  daily:
                    - start: "23:00"
                      end: "7:50"
                discount:
                  multiplier: 0.5
                priority: 100
          - id: disabled-model
            name: Disabled Model
            creditMultiplier: 1.0
`;

async function seedDshHome(dshHome: string, todayYmd: string): Promise<void> {
  const monthPrefix = todayYmd.slice(0, 7);
  await mkdir(path.join(dshHome, 'profiles', 'desktop'), { recursive: true });
  await mkdir(path.join(dshHome, 'our-free-model'), { recursive: true });

  // Channel 1: .dshw-usage.json
  await writeFile(
    path.join(dshHome, '.dshw-usage.json'),
    JSON.stringify({
      date: todayYmd,
      lastBalance: 38.42,
      todayUsage: 1.58,
      history: {
        [`${monthPrefix}-01`]: 4.0,
        [todayYmd]: 1.58,
      },
      accounting: {
        version: 1,
        active: 'SECRET_BOOK_HASH_12345-CNY',
        books: {
          'SECRET_BOOK_HASH_12345-CNY': {
            currency: 'CNY',
            days: {
              [`${monthPrefix}-01`]: 4.0,
              [`${monthPrefix}-02`]: 2.42,
              [todayYmd]: 1.58,
            },
          },
        },
      },
    }),
    'utf8',
  );

  // Channel 3: cordis.patch.yml + .workbuddy-pool.cn.json
  await writeFile(
    path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'),
    SAMPLE_CORDIS_PATCH_YML,
    'utf8',
  );
  await writeFile(
    path.join(dshHome, '.workbuddy-pool.cn.json'),
    JSON.stringify({
      version: 1,
      probes: {
        'SECRET_POOL_ACCT_ID_1': {
          outcome: 'ok',
          atMs: 1764800000000,
          source: 'probe',
          modelId: 'deepseek-v4.1-flash',
          accountName: 'SECRET_PERSON_NAME_1',
          message: 'healthy',
        },
        'SECRET_POOL_ACCT_ID_2': {
          outcome: 'rate_limited',
          atMs: 1764800001000,
          source: 'probe',
          modelId: 'deepseek-v4.1-flash',
          accountName: 'SECRET_PERSON_NAME_2',
          message: '429',
        },
      },
    }),
    'utf8',
  );

  // Channel 4: our-free-model/{availability,catalog,stats}.json
  await writeFile(
    path.join(dshHome, 'our-free-model', 'availability.json'),
    JSON.stringify({
      version: 1,
      at: 1764800000000,
      egress: { ip: '203.0.113.99', country: 'XX' },
      results: {
        'deepseek-v4.1-flash-free': {
          state: 'throttled',
          source: 'auto',
          at: 1764800000000,
          stale: true,
        },
        'mimo-v2.6-flash-free': {
          state: 'available',
          source: 'auto',
          at: 1764800000000,
          stale: false,
        },
      },
      lane: { state: 'ok', at: 1764800000000 },
    }),
    'utf8',
  );
  await writeFile(
    path.join(dshHome, 'our-free-model', 'catalog.json'),
    JSON.stringify({
      version: 1,
      entries: ['deepseek-v4.1-flash-free', 'mimo-v2.6-flash-free'],
      kiloRows: [
        {
          id: 'mimo-v2.6-flash-free',
          name: 'MiMo V2.6 Flash Free',
          channel: 'free',
          vision: false,
          reasoning: true,
          contextWindow: 131072,
          maxOutput: 8192,
        },
      ],
    }),
    'utf8',
  );
  await writeFile(
    path.join(dshHome, 'our-free-model', 'stats.json'),
    JSON.stringify({
      version: 1,
      models: {
        'deepseek-v4.1-flash-free': {
          input: 1000,
          output: 200,
          calls: 15,
          failed: 2,
        },
      },
      logical: {
        turns: 15,
        failed: 2,
        recovered: 1,
        models: {
          'deepseek-v4.1-flash-free': { turns: 15, failed: 2, recovered: 1 },
        },
      },
    }),
    'utf8',
  );

  // Place decoy sensitive files to guarantee probes NEVER read them
  await writeFile(
    path.join(dshHome, '.credentials.yaml'),
    'deepseek_api_key: sk-DO_NOT_EVER_READ_CREDENTIALS_YAML\n',
    'utf8',
  );
  await mkdir(path.join(dshHome, 'workbuddy-vault'), { recursive: true });
  await writeFile(
    path.join(dshHome, 'workbuddy-vault', 'tokens.json'),
    '{"token":"DO_NOT_EVER_READ_WORKBUDDY_VAULT"}',
    'utf8',
  );
}

describe('@agentmesh/adapter-dsh 4-source quota aggregator', () => {
  let tempDir: string;
  let dshHome: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'agentmesh-quota-test-'));
    dshHome = path.join(tempDir, 'dsh-home');
    await seedDshHome(dshHome, '2026-12-04');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('enforces strict privacy guardrails against credential files, vaults, path traversal, and secret leakage', async () => {
    expect(() =>
      assertSafeDshDataPath(path.join(dshHome, '.credentials.yaml'), dshHome),
    ).toThrow(QuotaPrivacyError);
    expect(() =>
      assertSafeDshDataPath(path.join(dshHome, '.credentials.yml'), dshHome),
    ).toThrow(QuotaPrivacyError);
    expect(() =>
      assertSafeDshDataPath(
        path.join(dshHome, 'workbuddy-vault', 'tokens.json'),
        dshHome,
      ),
    ).toThrow(QuotaPrivacyError);
    expect(() =>
      assertSafeDshDataPath(path.join(dshHome, '..', 'outside.json'), dshHome),
    ).toThrow(QuotaPrivacyError);

    await expect(
      safeReadDshTextFile(dshHome, '.credentials.yaml'),
    ).rejects.toThrow(QuotaPrivacyError);
    await expect(
      safeReadDshTextFile(dshHome, 'workbuddy-vault/tokens.json'),
    ).rejects.toThrow(QuotaPrivacyError);

    const scrubbed = redactSecret(
      'Failed for Bearer sk-abc1234567890 with key sk-testsecret999',
      'sk-testsecret999',
    );
    expect(scrubbed).not.toContain('sk-abc1234567890');
    expect(scrubbed).not.toContain('sk-testsecret999');
  });

  it('evaluates WorkBuddy overnight off-peak promo schedules accurately across daytime and night', () => {
    const promos = [
      {
        id: 'night-50',
        label: '夜间折扣',
        timezone: 'Asia/Shanghai',
        daily: [{ start: '23:00', end: '7:50' }],
        discountMultiplier: 0.5,
        priority: 100,
      },
    ];

    // 23:30 Asia/Shanghai -> active 0.5x discount
    const nightEval = evaluateWorkBuddyPromos(
      promos,
      0.79,
      Date.parse('2026-12-04T23:30:00+08:00'),
    );
    expect(nightEval.effectiveMultiplier).toBe(0.395);
    expect(nightEval.activePromoLabel).toBe('夜间折扣');
    expect(nightEval.activeDiscountMultiplier).toBe(0.5);

    // 06:15 Asia/Shanghai (after midnight, before 07:50) -> still active
    const earlyMorningEval = evaluateWorkBuddyPromos(
      promos,
      0.79,
      Date.parse('2026-12-05T06:15:00+08:00'),
    );
    expect(earlyMorningEval.effectiveMultiplier).toBe(0.395);

    // 14:00 Asia/Shanghai (daytime) -> base multiplier + off-peak hint
    const dayEval = evaluateWorkBuddyPromos(
      promos,
      0.79,
      Date.parse('2026-12-04T14:00:00+08:00'),
    );
    expect(dayEval.effectiveMultiplier).toBe(0.79);
    expect(dayEval.activePromoLabel).toBeUndefined();
    expect(dayEval.scheduledHint).toContain('23:00-7:50');
  });

  it('caches DeepSeek API /user/balance within TTL, degrades to stale cache on 5xx, and handles 401/429 without leaking key', async () => {
    let fakeNow = Date.parse('2026-12-04T14:00:00+08:00');
    const secretKey = 'sk-super-secret-balance-key-9999';
    let callCount = 0;
    let nextBehavior: 'ok' | 'fail500' | 'rate429' | 'auth401' | 'empty' = 'ok';

    const fakeFetch: FetchLike = async (input, init) => {
      callCount += 1;
      expect(String(input)).toBe('https://api.deepseek.com/user/balance');
      expect((init?.headers as Record<string, string>)?.Authorization).toBe(
        `Bearer ${secretKey}`,
      );
      if (nextBehavior === 'ok') {
        return new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              {
                currency: 'CNY',
                total_balance: '25.60',
                granted_balance: '5.60',
                topped_up_balance: '20.00',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (nextBehavior === 'fail500') {
        throw new Error(`Upstream failure with Bearer ${secretKey}`);
      }
      if (nextBehavior === 'rate429') {
        return new Response('Too Many Requests', { status: 429 });
      }
      if (nextBehavior === 'auth401') {
        return new Response('Unauthorized', { status: 401 });
      }
      return new Response(
        JSON.stringify({
          is_available: false,
          balance_infos: [{ currency: 'USD', total_balance: '0.00' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const probe = new DeepSeekApiBalanceProbe({
      apiKey: secretKey,
      allowEnvFallback: false,
      cacheTtlMs: 30_000,
      staleMaxAgeMs: 120_000,
      fetchFn: fakeFetch,
      now: () => fakeNow,
    });

    // 1. Fresh fetch
    const r1 = await probe.probe();
    expect(r1.status).toBe('ok');
    expect(r1.remainingAmount).toBe(25.6);
    expect(r1.currency).toBe('CNY');
    expect(r1.cached).toBe(false);
    expect(callCount).toBe(1);

    // 2. Within TTL -> served from cache (no network call)
    fakeNow += 10_000;
    const r2 = await probe.probe();
    expect(r2.status).toBe('ok');
    expect(r2.cached).toBe(true);
    expect(r2.remainingAmount).toBe(25.6);
    expect(callCount).toBe(1);

    // 3. Past TTL + upstream error -> degrades to stale cache & redacts secret
    fakeNow += 30_000;
    nextBehavior = 'fail500';
    const r3 = await probe.probe();
    expect(r3.status).toBe('stale');
    expect(r3.stale).toBe(true);
    expect(r3.remainingAmount).toBe(25.6);
    expect(r3.error).not.toContain(secretKey);
    expect(r3.note).not.toContain(secretKey);
    expect(callCount).toBe(2);

    // 4. 429 rate-limit -> preserves last known balance with rate_limited status
    nextBehavior = 'rate429';
    const r4 = await probe.probe(true);
    expect(r4.status).toBe('rate_limited');
    expect(r4.remainingAmount).toBe(25.6);
    expect(callCount).toBe(3);

    // 5. 401 auth error -> clears cache and reports auth_error
    nextBehavior = 'auth401';
    const r5 = await probe.probe(true);
    expect(r5.status).toBe('auth_error');
    expect(r5.remainingAmount).toBeUndefined();
    expect(r5.isAvailable).toBe(false);
    expect(callCount).toBe(4);

    // 6. Unconfigured probe makes zero network calls
    const unconfiguredFetch = vi.fn<FetchLike>();
    const unconfProbe = new DeepSeekApiBalanceProbe({
      allowEnvFallback: false,
      fetchFn: unconfiguredFetch,
    });
    const rUnconf = await unconfProbe.probe();
    expect(rUnconf.status).toBe('unconfigured');
    expect(unconfiguredFetch).not.toHaveBeenCalled();
  });

  it('aggregates all 4 offline channels cleanly without leaking any sensitive identifiers', async () => {
    const nightMs = Date.parse('2026-12-04T23:30:00+08:00');
    const apiKey = 'sk-offline-test-key-4242';
    const fakeFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [
            {
              currency: 'CNY',
              total_balance: '100.00',
              granted_balance: '10.00',
              topped_up_balance: '90.00',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const aggregator = new DshQuotaAggregator({
      workerId: 'dsh-desktop',
      dshHome,
      now: () => nightMs,
      deepSeekApi: {
        apiKey,
        allowEnvFallback: false,
        fetchFn: fakeFetch,
      },
      localBudget: {
        defaultLimits: { dailyLimitCost: 50, monthlyLimitCost: 500, currency: 'CNY' },
      },
    });

    const report = await aggregator.collectDetailed({
      discoverySource: 'offline_catalog',
    });

    // Zero sensitive leakage across serialized report
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('DO_NOT_EVER_READ_CREDENTIALS_YAML');
    expect(serialized).not.toContain('DO_NOT_EVER_READ_WORKBUDDY_VAULT');
    expect(serialized).not.toContain('SECRET_WB_MEMBER_01');
    expect(serialized).not.toContain('SECRET_POOL_ACCT_ID_1');
    expect(serialized).not.toContain('SECRET_PERSON_NAME_1');
    expect(serialized).not.toContain('SECRET_BOOK_HASH_12345');
    expect(serialized).not.toContain('203.0.113.99');
    expect(serialized).not.toContain(apiKey);

    // Channel 1: DSH Account (.dshw-usage.json)
    const acctChat = report.snapshots.find(
      (s) => s.providerId === 'deepseek-account' && s.modelId === 'deepseek-chat',
    );
    expect(acctChat).toBeDefined();
    expect(acctChat?.availability).toBe('ok');
    expect(acctChat?.quota.source).toBe('agent_native');
    expect(acctChat?.quota.remainingAmount).toBe(38.42);
    expect(acctChat?.quota.unit).toBe('CNY');
    expect(acctChat?.localBudget.dailyUsedCost).toBe(1.58);
    expect(acctChat?.localBudget.monthlyUsedCost).toBe(8);
    expect(acctChat?.localBudget.dailyLimitCost).toBe(50);

    // Channel 2: DeepSeek API (/user/balance)
    const apiReasoner = report.snapshots.find(
      (s) =>
        s.providerId === 'deepseek-official' &&
        s.modelId === 'deepseek-reasoner',
    );
    expect(apiReasoner).toBeDefined();
    expect(apiReasoner?.availability).toBe('ok');
    expect(apiReasoner?.quota.source).toBe('provider_api');
    expect(apiReasoner?.quota.remainingAmount).toBe(100);

    // Channel 3: WorkBuddy offline catalog + night promo + pool count (and disabled-model skipped)
    expect(
      report.snapshots.some(
        (s) => s.providerId === 'workbuddy' && s.modelId === 'disabled-model',
      ),
    ).toBe(false);
    const wbGlm = report.snapshots.find(
      (s) => s.providerId === 'workbuddy' && s.modelId === 'glm-5.2',
    );
    expect(wbGlm).toBeDefined();
    expect(wbGlm?.availability).toBe('ok');
    expect(wbGlm?.quota.creditMultiplier).toBe(0.395);
    expect(wbGlm?.quota.note).toContain('pool:1/2ok');
    expect(wbGlm?.quota.note).toContain('promo:夜间折扣(x0.5 active)');
    expect(wbGlm?.capabilities.costTier).toBe('medium');

    const wbFree = report.snapshots.find(
      (s) => s.providerId === 'workbuddy' && s.modelId === 'hy4flash-free',
    );
    expect(wbFree?.capabilities.costTier).toBe('free');
    expect(wbFree?.quota.creditMultiplier).toBe(0);

    // Channel 4: our-free-model
    const freeThrottled = report.snapshots.find(
      (s) =>
        s.providerId === 'our-free-model' &&
        s.modelId === 'deepseek-v4.1-flash-free',
    );
    expect(freeThrottled?.availability).toBe('throttled');
    expect(freeThrottled?.quota.note).toContain('calls=15/fail=2');
    expect(freeThrottled?.quota.note).toContain('lane=ok');

    const freeAvail = report.snapshots.find(
      (s) =>
        s.providerId === 'our-free-model' &&
        s.modelId === 'mimo-v2.6-flash-free',
    );
    expect(freeAvail?.availability).toBe('ok');
    expect(freeAvail?.displayName).toBe('MiMo V2.6 Flash Free');
    expect(freeAvail?.capabilities.contextWindow).toBe(131072);
  });

  it('enriches live Bridge snapshots with all 4 channels and enforces local budget limits from callback', async () => {
    const dayMs = Date.parse('2026-12-04T14:00:00+08:00');
    const refreshedAt = new Date(dayMs).toISOString();

    const bridgeSnapshots: ModelQuotaSnapshot[] = [
      {
        workerId: 'dsh-desktop',
        providerId: 'deepseek-account',
        modelId: 'deepseek-chat',
        displayName: 'DeepSeek Chat',
        availability: 'ok',
        quota: {
          source: 'agent_native',
          remainingAmount: 47.5,
          unit: 'CNY',
          note: 'DSH native deepseekAccount',
          refreshedAt,
        },
        localBudget: { dailyUsedCost: 0, monthlyUsedCost: 0, currency: 'CNY' },
        capabilities: { tags: ['coding'], costTier: 'low', qualityTier: 4 },
      },
      {
        workerId: 'dsh-desktop',
        providerId: 'deepseek-official',
        modelId: 'deepseek-reasoner',
        displayName: 'DeepSeek Reasoner',
        availability: 'ok',
        quota: {
          source: 'local_budget',
          unit: 'CNY',
          note: 'deepseek-api: awaiting /user/balance probe',
          refreshedAt,
        },
        localBudget: { dailyUsedCost: 0, monthlyUsedCost: 0, currency: 'CNY' },
        capabilities: {
          tags: ['coding', 'reasoning'],
          costTier: 'medium',
          qualityTier: 4,
        },
      },
      {
        workerId: 'dsh-desktop',
        providerId: 'workbuddy',
        modelId: 'glm-5.2',
        displayName: 'GLM-5.2',
        availability: 'ok',
        quota: {
          source: 'agent_native',
          remainingAmount: 950,
          unit: 'credits',
          creditMultiplier: 0.79,
          note: 'workbuddy-cn; pool:2acct',
          refreshedAt,
        },
        localBudget: { dailyUsedCost: 0, monthlyUsedCost: 0, currency: 'CNY' },
        capabilities: { tags: ['coding'], costTier: 'high', qualityTier: 4 },
      },
    ];

    // Mock Bridge HTTP server via fetchFn
    const bridgeFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith('/quotas')) {
        return new Response(
          JSON.stringify({ snapshots: bridgeSnapshots, refreshedAt }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/user/balance')) {
        return new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              {
                currency: 'CNY',
                total_balance: '12.34',
                granted_balance: '0.34',
                topped_up_balance: '12.00',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = new DshWorkerAdapter({
      workerId: 'dsh-desktop',
      mode: 'bridge-only',
      bridge: {
        baseUrl: 'http://127.0.0.1:47899',
        token: 'test-token',
        fetchFn: bridgeFetch,
      },
      quotas: {
        dshHome,
        now: () => dayMs,
        deepSeekApi: {
          apiKey: 'sk-bridge-test-key-1111',
          allowEnvFallback: false,
          fetchFn: bridgeFetch,
        },
        localBudget: {
          // Simulate Core Daemon SQLite budget callback capping deepseek-official
          provider: async ({ providerId }) => {
            if (providerId === 'deepseek-official') {
              return {
                dailyUsedCost: 10,
                dailyLimitCost: 10,
                monthlyUsedCost: 25,
                monthlyLimitCost: 100,
                currency: 'CNY',
              };
            }
            return undefined;
          },
        },
      },
    });

    const report = await adapter.getQuotaReport();
    expect(report.discoverySource).toBe('bridge');
    expect(report.snapshots).toHaveLength(3);

    // Channel 1 preserves authoritative live Bridge balance + supplements .dshw-usage.json daily/monthly spend
    const acct = report.snapshots.find((s) => s.providerId === 'deepseek-account');
    expect(acct?.quota.remainingAmount).toBe(47.5);
    expect(acct?.localBudget.dailyUsedCost).toBe(1.58);
    expect(acct?.localBudget.monthlyUsedCost).toBe(8);

    // Channel 2 gets live /user/balance AND is marked exhausted by Channel 4 local daily limit
    const api = report.snapshots.find((s) => s.providerId === 'deepseek-official');
    expect(api?.quota.source).toBe('provider_api');
    expect(api?.quota.remainingAmount).toBe(12.34);
    expect(api?.availability).toBe('exhausted');
    expect(api?.quota.note).toContain('local-budget-exceeded');

    // Channel 3 preserves Bridge live credits + adds daytime off-peak hint from cordis.patch.yml
    const wb = report.snapshots.find((s) => s.providerId === 'workbuddy');
    expect(wb?.quota.remainingAmount).toBe(950);
    expect(wb?.quota.creditMultiplier).toBe(0.79);
    expect(wb?.quota.note).toContain('off-peak:夜间折扣(x0.5 @ 23:00-7:50)');

    // Built-in in-memory usage tracker accumulates spend cleanly
    adapter.recordLocalUsage('deepseek-account', 'deepseek-chat', 3.25, 'CNY');
    const afterSpend = await adapter.listModelsAndQuotas();
    const acctAfter = afterSpend.find((s) => s.providerId === 'deepseek-account');
    expect(acctAfter?.localBudget.dailyUsedCost).toBe(3.25);

    await adapter.dispose();
  });

  it('marks offline-only WorkBuddy & free models as offline when degraded to ACP discovery', async () => {
    const aggregator = new DshQuotaAggregator({
      workerId: 'dsh-desktop',
      dshHome,
      now: () => Date.parse('2026-12-04T14:00:00+08:00'),
      deepSeekApi: { allowEnvFallback: false },
    });

    const acpDiscovered: ModelQuotaSnapshot[] = [
      {
        workerId: 'dsh-desktop',
        providerId: 'deepseek-account',
        modelId: 'deepseek-flash',
        displayName: 'DeepSeek Flash',
        availability: 'ok',
        quota: {
          source: 'local_budget',
          unit: 'requests',
          refreshedAt: '2026-12-04T06:00:00.000Z',
        },
        localBudget: { dailyUsedCost: 0, monthlyUsedCost: 0, currency: 'CNY' },
        capabilities: { tags: ['coding'], costTier: 'low', qualityTier: 3 },
      },
    ];

    const report = await aggregator.collectDetailed({
      discoverySource: 'acp',
      discoveredSnapshots: acpDiscovered,
    });

    // ACP-runnable model stays 'ok' and receives .dshw-usage.json balance
    const acpModel = report.snapshots.find(
      (s) => s.providerId === 'deepseek-account' && s.modelId === 'deepseek-flash',
    );
    expect(acpModel?.availability).toBe('ok');
    expect(acpModel?.quota.remainingAmount).toBe(38.42);

    // Offline WorkBuddy & free models are still visible for quota reporting, but marked offline for routing safety
    const wbModel = report.snapshots.find(
      (s) => s.providerId === 'workbuddy' && s.modelId === 'glm-5.2',
    );
    expect(wbModel?.availability).toBe('offline');
    expect(wbModel?.quota.note).toContain('bridge offline');
    expect(wbModel?.quota.note).toContain('pool:1/2ok');

    const freeModel = report.snapshots.find(
      (s) =>
        s.providerId === 'our-free-model' &&
        s.modelId === 'mimo-v2.6-flash-free',
    );
    expect(freeModel?.availability).toBe('offline');
    expect(freeModel?.quota.note).toContain('bridge offline');
  });
});
