import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Coins,
  Cpu,
  Filter,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Wallet,
  X,
} from 'lucide-react';
import {
  AvailabilityBadge,
  CostTierBadge,
  EmptyState,
  ToneBadge,
} from '../components/ui';
import { useDaemon } from '../context/DaemonContext';
import {
  formatCost,
  formatQuotaAmount,
  formatRelativeTime,
  formatTokens,
  getProviderDisplayName,
  isTimestampStale,
} from '../lib/format';
import {
  UI_TASK_TYPES,
  type FilteredModelDecision,
  type NavTab,
  type TaskType,
} from '../lib/types';

interface QuotasPageProps {
  readonly onNavigate: (tab: NavTab) => void;
}

interface ChannelGroup {
  readonly key: string;
  readonly providerId: string;
  readonly workerId: string;
  readonly displayName: string;
  readonly source: string;
  readonly availability: FilteredModelDecision['snapshot']['availability'];
  readonly remainingAmount?: number;
  readonly unit: FilteredModelDecision['snapshot']['quota']['unit'];
  readonly resetWindow?: string;
  readonly note?: string;
  readonly refreshedAt: string;
  readonly multipliers: number[];
  readonly totalModels: number;
  readonly allowedModels: number;
  readonly blockedModels: number;
}

function getBudgetStatusMeta(pct: number): {
  label: string;
  barClass: string;
  textClass: string;
} {
  if (pct >= 90) {
    return {
      label: '触发红线',
      barClass: 'bg-[var(--color-danger)]',
      textClass: 'text-[var(--color-danger)]',
    };
  }
  if (pct >= 70) {
    return {
      label: '接近上限',
      barClass: 'bg-[var(--color-warn-solid)]',
      textClass: 'text-[var(--color-warn)]',
    };
  }
  return {
    label: '正常',
    barClass: 'bg-[var(--color-accent)]',
    textClass: 'text-[var(--color-success)]',
  };
}

export function QuotasPage({ onNavigate }: QuotasPageProps) {
  const {
    quotasData,
    quotasLoading,
    budgets,
    usageReport,
    refreshQuotas,
  } = useDaemon();

  const [simulatedTaskType, setSimulatedTaskType] = useState<TaskType | ''>('');
  const [providerFilter, setProviderFilter] = useState<string>('all');
  const [availabilityFilter, setAvailabilityFilter] = useState<string>('all');
  const [onlyAllowed, setOnlyAllowed] = useState(false);
  const [search, setSearch] = useState('');
  const [expandedTagRows, setExpandedTagRows] = useState<Record<string, boolean>>(
    {},
  );

  const handleTaskTypeChange = (next: TaskType | '') => {
    setSimulatedTaskType(next);
    void refreshQuotas({
      refresh: false,
      ...(next ? { taskType: next } : {}),
    });
  };

  const handleForceRefresh = () => {
    void refreshQuotas({
      refresh: true,
      ...(simulatedTaskType ? { taskType: simulatedTaskType } : {}),
    });
  };

  const workers = quotasData?.workers ?? [];
  const models = quotasData?.models ?? [];
  const activeRules = quotasData?.activeRules ?? [];
  const refreshedAt = quotasData?.refreshedAt;
  const stale = isTimestampStale(refreshedAt);

  const onlineWorkers = workers.filter((w) => w.status === 'online').length;
  const allowedCount = models.filter((m) => m.allowed).length;
  const blockedCount = models.length - allowedCount;
  const allowedRatio =
    models.length > 0 ? Math.round((allowedCount / models.length) * 100) : 0;

  const channels = useMemo<ChannelGroup[]>(() => {
    const map = new Map<string, ChannelGroup>();
    for (const decision of models) {
      const s = decision.snapshot;
      const key = `${s.workerId}::${s.providerId}`;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          key,
          providerId: s.providerId,
          workerId: s.workerId,
          displayName: getProviderDisplayName(s.providerId),
          source: s.quota.source,
          availability: s.availability,
          remainingAmount: s.quota.remainingAmount,
          unit: s.quota.unit,
          resetWindow: s.quota.resetWindow,
          note: s.quota.note,
          refreshedAt: s.quota.refreshedAt,
          multipliers:
            s.quota.creditMultiplier !== undefined
              ? [s.quota.creditMultiplier]
              : [],
          totalModels: 1,
          allowedModels: decision.allowed ? 1 : 0,
          blockedModels: decision.allowed ? 0 : 1,
        });
      } else {
        const multipliers =
          s.quota.creditMultiplier !== undefined &&
          !existing.multipliers.includes(s.quota.creditMultiplier)
            ? [...existing.multipliers, s.quota.creditMultiplier]
            : existing.multipliers;
        map.set(key, {
          ...existing,
          remainingAmount:
            existing.remainingAmount ?? s.quota.remainingAmount,
          note: existing.note || s.quota.note,
          resetWindow: existing.resetWindow || s.quota.resetWindow,
          multipliers,
          totalModels: existing.totalModels + 1,
          allowedModels: existing.allowedModels + (decision.allowed ? 1 : 0),
          blockedModels: existing.blockedModels + (decision.allowed ? 0 : 1),
        });
      }
    }
    return [...map.values()].sort((a, b) =>
      a.providerId.localeCompare(b.providerId),
    );
  }, [models]);

  const providerOptions = useMemo(
    () => [...new Set(models.map((m) => m.snapshot.providerId))].sort(),
    [models],
  );

  const filteredModels = useMemo(() => {
    const q = search.trim().toLowerCase();
    return models.filter((m) => {
      if (providerFilter !== 'all' && m.snapshot.providerId !== providerFilter) {
        return false;
      }
      if (
        availabilityFilter !== 'all' &&
        m.snapshot.availability !== availabilityFilter
      ) {
        return false;
      }
      if (onlyAllowed && !m.allowed) return false;
      if (q) {
        const hay = [
          m.snapshot.modelId,
          m.snapshot.displayName,
          m.snapshot.providerId,
          m.snapshot.workerId,
          ...m.snapshot.capabilities.tags,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [models, providerFilter, availabilityFilter, onlyAllowed, search]);

  const globalBudget = budgets.find(
    (b) => b.enabled && b.scopeType === 'global',
  );
  const todaySpend = usageReport?.today.estimatedCost ?? 0;
  const monthSpend = usageReport?.thisMonth.estimatedCost ?? 0;
  const todayBudgetPct =
    globalBudget?.dailyLimitCost && globalBudget.dailyLimitCost > 0
      ? Math.min(100, (todaySpend / globalBudget.dailyLimitCost) * 100)
      : null;
  const monthBudgetPct =
    globalBudget?.monthlyLimitCost && globalBudget.monthlyLimitCost > 0
      ? Math.min(100, (monthSpend / globalBudget.monthlyLimitCost) * 100)
      : null;

  return (
    <div className="space-y-4">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--color-foreground)]">
            额度与模型总览
          </h1>
          <p className="mt-0.5 text-xs text-[var(--color-muted-foreground)]">
            实时聚合 DeepSeek 账号、官方 API、WorkBuddy 积分池、免费渠道与本地预算红线
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {refreshedAt ? (
            <ToneBadge
              tone={stale ? 'warn' : 'neutral'}
              icon={<Clock className="h-3 w-3" aria-hidden="true" />}
              className="font-mono"
            >
              {stale ? '缓存偏旧 · ' : '实时快照 · '}
              {formatRelativeTime(refreshedAt)}
            </ToneBadge>
          ) : null}

          <button
            type="button"
            onClick={handleForceRefresh}
            disabled={quotasLoading}
            className="am-btn am-btn-primary h-8 px-3.5"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${quotasLoading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            强制刷新四路额度
          </button>
        </div>
      </div>

      {/* KPI Overview Strip */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {/* KPI 1: Online Workers */}
        <div className="am-panel am-panel-hover rounded-xl p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-[var(--color-secondary-foreground)]">
              在线副 Agent 节点
            </span>
            <Server
              className="h-4 w-4 text-[var(--color-success)]"
              aria-hidden="true"
            />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-mono text-[22px] font-semibold tracking-[-0.03em] text-[var(--color-foreground)] tabular-nums">
              {onlineWorkers}
            </span>
            <span className="font-mono text-xs text-[var(--color-muted-foreground)]">
              / {workers.length} 已注册
            </span>
          </div>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {workers.length === 0 ? (
              <span className="text-[11px] text-[var(--color-muted-foreground)]">
                尚未检测到 Worker
              </span>
            ) : (
              workers.map((w) => (
                <ToneBadge
                  key={w.workerId}
                  tone={
                    w.status === 'online'
                      ? 'success'
                      : w.status === 'degraded'
                        ? 'warn'
                        : 'danger'
                  }
                  className="font-mono text-[10.5px]"
                >
                  {w.workerId}
                  {w.transport ? ` · ${w.transport}` : ''}
                </ToneBadge>
              ))
            )}
          </div>
        </div>

        {/* KPI 2: Allowed Models */}
        <div className="am-panel am-panel-hover rounded-xl p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-[var(--color-secondary-foreground)]">
              规则放行候选模型
            </span>
            <Cpu
              className="h-4 w-4 text-[var(--color-info)]"
              aria-hidden="true"
            />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-mono text-[22px] font-semibold tracking-[-0.03em] text-[var(--color-foreground)] tabular-nums">
              {allowedCount}
            </span>
            <span className="font-mono text-xs text-[var(--color-muted-foreground)]">
              / {models.length} 总模型
            </span>
          </div>
          <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-white/[0.07]">
            <div
              className="h-full rounded-full bg-[var(--color-accent)]"
              style={{ width: `${allowedRatio}%` }}
            />
          </div>
          <p className="mt-1.5 text-[11px] text-[var(--color-muted-foreground)] tabular-nums">
            生效{' '}
            <span className="font-mono text-[var(--color-info)]">
              {activeRules.length}
            </span>{' '}
            条硬规则 · 屏蔽{' '}
            <span className="font-mono text-[var(--color-danger)]">
              {blockedCount}
            </span>{' '}
            个
          </p>
        </div>

        {/* KPI 3: Today Spend */}
        <div className="am-panel am-panel-hover rounded-xl p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-[var(--color-secondary-foreground)]">
              今日累计消耗
            </span>
            <Coins
              className="h-4 w-4 text-[var(--color-warn)]"
              aria-hidden="true"
            />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-mono text-[22px] font-semibold tracking-[-0.03em] text-[var(--color-foreground)] tabular-nums">
              {formatCost(todaySpend, globalBudget?.currency ?? 'CNY')}
            </span>
            {globalBudget?.dailyLimitCost !== undefined ? (
              <span className="font-mono text-xs text-[var(--color-muted-foreground)]">
                / {formatCost(globalBudget.dailyLimitCost, globalBudget.currency)}
              </span>
            ) : null}
          </div>
          {todayBudgetPct !== null ? (
            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-white/[0.07]">
              <div
                className={`h-full rounded-full ${getBudgetStatusMeta(todayBudgetPct).barClass}`}
                style={{ width: `${todayBudgetPct}%` }}
              />
            </div>
          ) : null}
          <p className="mt-1.5 font-mono text-[11px] text-[var(--color-muted-foreground)] tabular-nums">
            {formatTokens(
              (usageReport?.today.inputTokens ?? 0) +
                (usageReport?.today.outputTokens ?? 0),
            )}{' '}
            tokens · {usageReport?.today.turns ?? 0} turns
          </p>
        </div>

        {/* KPI 4: Month Spend */}
        <div className="am-panel am-panel-hover rounded-xl p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-[var(--color-secondary-foreground)]">
              本月累计消耗
            </span>
            <Wallet
              className="h-4 w-4 text-[var(--color-success)]"
              aria-hidden="true"
            />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-mono text-[22px] font-semibold tracking-[-0.03em] text-[var(--color-foreground)] tabular-nums">
              {formatCost(monthSpend, globalBudget?.currency ?? 'CNY')}
            </span>
            {globalBudget?.monthlyLimitCost !== undefined ? (
              <span className="font-mono text-xs text-[var(--color-muted-foreground)]">
                /{' '}
                {formatCost(
                  globalBudget.monthlyLimitCost,
                  globalBudget.currency,
                )}
              </span>
            ) : null}
          </div>
          {monthBudgetPct !== null ? (
            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-white/[0.07]">
              <div
                className={`h-full rounded-full ${getBudgetStatusMeta(monthBudgetPct).barClass}`}
                style={{ width: `${monthBudgetPct}%` }}
              />
            </div>
          ) : null}
          <p className="mt-1.5 font-mono text-[11px] text-[var(--color-muted-foreground)] tabular-nums">
            {usageReport?.thisMonth.entryCount ?? 0} 条计费 ·{' '}
            {formatTokens(
              (usageReport?.thisMonth.inputTokens ?? 0) +
                (usageReport?.thisMonth.outputTokens ?? 0),
            )}{' '}
            tokens
          </p>
        </div>
      </div>

      {/* 4-Channel Real-Time Quota Cards (Anomaly-Differentiated) */}
      <section aria-labelledby="channels-heading">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <h2
            id="channels-heading"
            className="flex items-center gap-2 text-[13px] font-semibold text-[var(--color-foreground)]"
          >
            <Sparkles
              className="h-4 w-4 text-[var(--color-info)]"
              aria-hidden="true"
            />
            四路渠道实时余量与倍率（{channels.length}）
          </h2>
          <button
            type="button"
            onClick={() => onNavigate('rules')}
            className="am-btn am-btn-ghost h-7 px-2 text-xs text-[var(--color-info)]"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
            配置预算与降级规则
          </button>
        </div>

        {channels.length === 0 ? (
          <EmptyState
            icon={<Sparkles className="h-4 w-4" aria-hidden="true" />}
            title="暂未探测到可用模型渠道"
            description="请检查副 Agent（如 DSH Bridge / ACP / CLI Adapter）运行状态后点击「强制刷新四路额度」。"
            action={
              <button
                type="button"
                onClick={handleForceRefresh}
                disabled={quotasLoading}
                className="am-btn am-btn-primary h-8 px-3.5"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                重新探测渠道
              </button>
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
            {channels.map((ch) => {
              const multLabel =
                ch.multipliers.length === 1
                  ? `${ch.multipliers[0]}x 倍率`
                  : ch.multipliers.length > 1
                    ? `${Math.min(...ch.multipliers)}x–${Math.max(...ch.multipliers)}x 倍率`
                    : null;

              const modelRatio =
                ch.totalModels > 0
                  ? Math.round((ch.allowedModels / ch.totalModels) * 100)
                  : 0;
              const chStale = isTimestampStale(ch.refreshedAt);

              const cardAccentClass =
                ch.availability === 'exhausted'
                  ? 'border-l-[3px] border-l-[var(--color-danger)] bg-[linear-gradient(135deg,rgba(239,68,68,0.07),var(--color-card)_50%)]'
                  : ch.availability === 'throttled'
                    ? 'border-l-[3px] border-l-[var(--color-warn-solid)] bg-[linear-gradient(135deg,rgba(245,158,11,0.06),var(--color-card)_50%)]'
                    : ch.availability === 'offline'
                      ? 'border-dashed opacity-75'
                      : '';

              const amountColorClass =
                ch.availability === 'exhausted'
                  ? 'text-[var(--color-danger)]'
                  : ch.availability === 'throttled'
                    ? 'text-[var(--color-warn)]'
                    : ch.availability === 'offline'
                      ? 'text-[var(--color-muted-foreground)]'
                      : 'text-[var(--color-foreground)]';

              const barFillClass =
                ch.availability === 'exhausted'
                  ? 'bg-[var(--color-danger)]'
                  : ch.availability === 'throttled'
                    ? 'bg-[var(--color-warn-solid)]'
                    : ch.availability === 'offline'
                      ? 'bg-[var(--color-faint-foreground)]'
                      : 'bg-[var(--color-accent)]';

              return (
                <div
                  key={ch.key}
                  className={`am-panel am-panel-hover flex flex-col justify-between rounded-xl p-3.5 ${cardAccentClass}`}
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h3 className="truncate text-[13px] font-semibold text-[var(--color-foreground)]">
                          {ch.displayName}
                        </h3>
                        <p className="truncate font-mono text-[11px] text-[var(--color-muted-foreground)]">
                          {ch.workerId} / {ch.providerId}
                        </p>
                      </div>
                      <AvailabilityBadge status={ch.availability} />
                    </div>

                    <div className="mt-3 flex items-baseline justify-between gap-2">
                      <span
                        className={`font-mono text-[21px] font-semibold tracking-[-0.03em] tabular-nums ${amountColorClass}`}
                      >
                        {formatQuotaAmount(ch.remainingAmount, ch.unit)}
                      </span>
                      {multLabel ? (
                        <ToneBadge tone="info" className="font-mono text-[10.5px]">
                          {multLabel}
                        </ToneBadge>
                      ) : null}
                    </div>

                    {ch.note ? (
                      <p
                        className="mt-2 line-clamp-2 text-[11.5px] leading-relaxed text-[var(--color-secondary-foreground)]"
                        title={ch.note}
                      >
                        {ch.note}
                      </p>
                    ) : null}
                  </div>

                  <div className="mt-3 space-y-2 border-t border-[var(--color-border-subtle)] pt-2.5">
                    <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                      <div
                        className={`h-full rounded-full ${barFillClass}`}
                        style={{ width: `${modelRatio}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2 font-mono text-[11px] text-[var(--color-muted-foreground)] tabular-nums">
                      <span>
                        放行 {ch.allowedModels}/{ch.totalModels}
                      </span>
                      <span
                        className={`truncate ${chStale ? 'text-[var(--color-warn)]' : ''}`}
                      >
                        {ch.resetWindow ? ch.resetWindow : ch.source}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Local Daily / Monthly Budget Bullet Progress Bars */}
      <section className="am-panel rounded-xl p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Wallet
              className="h-4 w-4 text-[var(--color-success)]"
              aria-hidden="true"
            />
            <h2 className="text-[13px] font-semibold text-[var(--color-foreground)]">
              本地日 / 月预算红线进度（含 70% 警戒线与 90% 红线刻度）
            </h2>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('rules')}
            className="am-btn am-btn-ghost h-7 px-2 text-xs text-[var(--color-info)]"
          >
            管理预算策略 →
          </button>
        </div>

        {budgets.length === 0 ? (
          <EmptyState
            compact
            icon={<Wallet className="h-4 w-4" aria-hidden="true" />}
            title="尚未设置本地预算红线"
            description="前往「画像与规则」页可为全局、渠道或单模型设定日/月费用上限。"
            action={
              <button
                type="button"
                onClick={() => onNavigate('rules')}
                className="am-btn am-btn-secondary h-7.5 px-3"
              >
                配置预算红线
              </button>
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {budgets.map((b) => {
              const matchingModel = models.find((m) => {
                if (b.scopeType === 'global') return true;
                if (b.scopeType === 'worker') {
                  return m.snapshot.workerId === b.scopeKey;
                }
                if (b.scopeType === 'provider') {
                  return m.snapshot.providerId === b.scopeKey;
                }
                return (
                  m.snapshot.modelId === b.scopeKey ||
                  `${m.snapshot.providerId}/${m.snapshot.modelId}` === b.scopeKey
                );
              });

              const dailyUsed =
                b.scopeType === 'global'
                  ? todaySpend
                  : (matchingModel?.snapshot.localBudget.dailyUsedCost ?? 0);
              const monthlyUsed =
                b.scopeType === 'global'
                  ? monthSpend
                  : (matchingModel?.snapshot.localBudget.monthlyUsedCost ?? 0);

              const dailyPct =
                b.dailyLimitCost && b.dailyLimitCost > 0
                  ? Math.min(100, (dailyUsed / b.dailyLimitCost) * 100)
                  : 0;
              const monthlyPct =
                b.monthlyLimitCost && b.monthlyLimitCost > 0
                  ? Math.min(100, (monthlyUsed / b.monthlyLimitCost) * 100)
                  : 0;

              return (
                <div
                  key={b.id}
                  className={`am-inset rounded-lg p-3.5 ${
                    !b.enabled ? 'opacity-60' : ''
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ToneBadge
                        tone="info"
                        className="font-mono text-[10px] uppercase"
                      >
                        {b.scopeType}
                      </ToneBadge>
                      <span className="font-mono text-xs font-semibold text-[var(--color-foreground)]">
                        {b.scopeKey}
                      </span>
                    </div>
                    <span className="font-mono text-[11px] text-[var(--color-muted-foreground)]">
                      {b.enabled ? b.currency : '已停用'}
                    </span>
                  </div>

                  <div className="mt-3 space-y-3">
                    {b.dailyLimitCost !== undefined ? (
                      <BudgetBulletRow
                        label="日预算"
                        used={dailyUsed}
                        limit={b.dailyLimitCost}
                        currency={b.currency}
                        pct={dailyPct}
                      />
                    ) : null}

                    {b.monthlyLimitCost !== undefined ? (
                      <BudgetBulletRow
                        label="月预算"
                        used={monthlyUsed}
                        limit={b.monthlyLimitCost}
                        currency={b.currency}
                        pct={monthlyPct}
                      />
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Filterable Full Model Matrix */}
      <section className="am-panel rounded-xl p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[13px] font-semibold text-[var(--color-foreground)]">
                模型候选矩阵与规则裁决（{filteredModels.length}）
              </h2>
              {simulatedTaskType ? (
                <button
                  type="button"
                  onClick={() => handleTaskTypeChange('')}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--color-info-border)] bg-[var(--color-info-bg)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-info)] hover:bg-sky-500/20"
                >
                  模拟任务：{simulatedTaskType}
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              ) : null}
            </div>
            <p className="mt-0.5 text-[11.5px] text-[var(--color-muted-foreground)]">
              切换「模拟任务类型」实时预览硬规则引擎对各模型的放行与屏蔽原因
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--color-muted-foreground)]"
                aria-hidden="true"
              />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索模型 / 标签..."
                aria-label="搜索模型或能力标签"
                className="am-input h-8 w-44 py-1 pr-7 pl-8 text-xs"
              />
              {search ? (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  aria-label="清除搜索"
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <select
              value={simulatedTaskType}
              onChange={(e) =>
                handleTaskTypeChange(e.target.value as TaskType | '')
              }
              aria-label="按任务类型预览规则过滤"
              className={`am-input h-8 w-auto px-2.5 text-xs ${
                simulatedTaskType ? 'border-[var(--color-info-border)]' : ''
              }`}
            >
              <option value="">模拟任务：全部</option>
              {UI_TASK_TYPES.map((t) => (
                <option key={t} value={t}>
                  任务类型：{t}
                </option>
              ))}
            </select>

            <select
              value={providerFilter}
              onChange={(e) => setProviderFilter(e.target.value)}
              aria-label="按渠道筛选"
              className="am-input h-8 w-auto px-2.5 text-xs"
            >
              <option value="all">全部渠道</option>
              {providerOptions.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>

            <select
              value={availabilityFilter}
              onChange={(e) => setAvailabilityFilter(e.target.value)}
              aria-label="按状态筛选"
              className="am-input h-8 w-auto px-2.5 text-xs"
            >
              <option value="all">全部状态</option>
              <option value="ok">可用</option>
              <option value="throttled">限流</option>
              <option value="exhausted">已耗尽</option>
              <option value="offline">离线</option>
            </select>

            <button
              type="button"
              aria-pressed={onlyAllowed}
              onClick={() => setOnlyAllowed((v) => !v)}
              className={`am-btn h-8 px-2.5 text-xs ${
                onlyAllowed
                  ? 'border-[var(--color-success-border)] bg-[var(--color-success-bg)] text-[var(--color-success)]'
                  : 'am-btn-secondary'
              }`}
            >
              <Filter className="h-3 w-3" aria-hidden="true" />
              仅看放行
            </button>
          </div>
        </div>

        <div className="am-inset mt-3 overflow-x-auto rounded-lg">
          <table className="w-full min-w-[860px] border-collapse text-left text-xs">
            <thead className="bg-[var(--color-card)]">
              <tr className="border-b border-[var(--color-border-subtle)] text-[11px] font-medium uppercase tracking-wider text-[var(--color-muted-foreground)]">
                <th className="py-2.5 pr-3 pl-3.5">模型 / 渠道</th>
                <th className="px-3 py-2.5">状态</th>
                <th className="px-3 py-2.5">余量与倍率</th>
                <th className="px-3 py-2.5">成本 / 质量</th>
                <th className="px-3 py-2.5">能力标签</th>
                <th className="py-2.5 pr-3.5 pl-3">规则裁决</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-border-subtle)]">
              {filteredModels.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="py-10 text-center text-xs text-[var(--color-muted-foreground)]"
                  >
                    没有符合当前筛选条件的模型
                  </td>
                </tr>
              ) : (
                filteredModels.map((item) => {
                  const s = item.snapshot;
                  const rowKey = `${s.workerId}::${s.providerId}::${s.modelId}`;
                  const tagsExpanded = Boolean(expandedTagRows[rowKey]);
                  const visibleTags = tagsExpanded
                    ? s.capabilities.tags
                    : s.capabilities.tags.slice(0, 4);
                  const hiddenTagCount =
                    s.capabilities.tags.length - visibleTags.length;

                  return (
                    <tr
                      key={rowKey}
                      className={`transition-colors hover:bg-white/[0.025] ${
                        !item.allowed ? 'bg-rose-500/[0.025]' : ''
                      }`}
                    >
                      <td className="py-2.5 pr-3 pl-3.5">
                        <div className="font-mono font-medium text-[var(--color-foreground)]">
                          {s.modelId}
                        </div>
                        <div className="mt-0.5 text-[11px] text-[var(--color-muted-foreground)]">
                          {s.displayName !== s.modelId
                            ? `${s.displayName} · `
                            : ''}
                          <span className="font-mono">{s.providerId}</span>
                        </div>
                      </td>

                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <AvailabilityBadge status={s.availability} />
                      </td>

                      <td className="px-3 py-2.5 font-mono tabular-nums">
                        <div className="text-[var(--color-foreground)]">
                          {formatQuotaAmount(
                            s.quota.remainingAmount,
                            s.quota.unit,
                          )}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--color-muted-foreground)]">
                          {s.quota.creditMultiplier !== undefined ? (
                            <span className="text-[var(--color-info)]">
                              {s.quota.creditMultiplier}x
                            </span>
                          ) : null}
                          {s.quota.note ? (
                            <span
                              className="max-w-[200px] truncate"
                              title={s.quota.note}
                            >
                              {s.quota.note}
                            </span>
                          ) : null}
                        </div>
                      </td>

                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          <CostTierBadge tier={s.capabilities.costTier} />
                          <div
                            className="inline-flex items-center gap-1"
                            title={`质量等级 ${s.capabilities.qualityTier}/5`}
                            aria-label={`质量等级 ${s.capabilities.qualityTier} / 5`}
                          >
                            <span className="flex items-center gap-0.5">
                              {[1, 2, 3, 4, 5].map((lvl) => (
                                <span
                                  key={lvl}
                                  className={`h-2.5 w-1 rounded-[2px] ${
                                    lvl <= s.capabilities.qualityTier
                                      ? 'bg-[var(--color-accent)]'
                                      : 'bg-white/[0.12]'
                                  }`}
                                />
                              ))}
                            </span>
                            <span className="font-mono text-[11px] text-[var(--color-muted-foreground)]">
                              Q{s.capabilities.qualityTier}
                            </span>
                          </div>
                        </div>
                      </td>

                      <td className="px-3 py-2.5">
                        <div className="flex max-w-[250px] flex-wrap items-center gap-1">
                          {visibleTags.map((tag) => (
                            <span
                              key={tag}
                              className="whitespace-nowrap rounded border border-[var(--color-border-subtle)] bg-[var(--color-card)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--color-secondary-foreground)]"
                            >
                              {tag}
                            </span>
                          ))}
                          {hiddenTagCount > 0 ? (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedTagRows((prev) => ({
                                  ...prev,
                                  [rowKey]: true,
                                }))
                              }
                              aria-label={`展开其余 ${hiddenTagCount} 个能力标签`}
                              className="rounded border border-[var(--color-border)] bg-[var(--color-control)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--color-info)] hover:border-[var(--color-info-border)]"
                            >
                              +{hiddenTagCount}
                            </button>
                          ) : tagsExpanded && s.capabilities.tags.length > 4 ? (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedTagRows((prev) => ({
                                  ...prev,
                                  [rowKey]: false,
                                }))
                              }
                              className="rounded px-1 py-0.5 font-mono text-[10.5px] text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
                            >
                              收起
                            </button>
                          ) : null}
                        </div>
                      </td>

                      <td className="py-2.5 pr-3.5 pl-3">
                        {item.allowed ? (
                          <div className="space-y-1">
                            <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--color-success)]">
                              <CheckCircle2
                                className="h-3.5 w-3.5 shrink-0"
                                aria-hidden="true"
                              />
                              允许调度
                            </span>
                            {item.warnings.map((w, i) => (
                              <div
                                key={i}
                                className="flex items-start gap-1 text-[11px] text-[var(--color-warn)]"
                              >
                                <AlertTriangle
                                  className="mt-0.5 h-3 w-3 shrink-0"
                                  aria-hidden="true"
                                />
                                <span className="wrap-anywhere">{w}</span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="space-y-1">
                            <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--color-danger)]">
                              <ShieldAlert
                                className="h-3.5 w-3.5 shrink-0"
                                aria-hidden="true"
                              />
                              已被规则屏蔽
                            </span>
                            {item.blockedByRules.map((v) => (
                              <div
                                key={`${v.ruleId}-${v.reason}`}
                                className="wrap-anywhere max-w-[260px] text-[11px] leading-snug text-[var(--color-secondary-foreground)]"
                              >
                                [{v.ruleName}] {v.reason}
                              </div>
                            ))}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      <div className="flex items-center gap-2 text-[11.5px] text-[var(--color-muted-foreground)]">
        <ShieldCheck
          className="h-3.5 w-3.5 shrink-0 text-[var(--color-success)]"
          aria-hidden="true"
        />
        <span>
          严格凭据隔离：面板仅展示脱敏余量与统计，绝不读取或展示任何 API Key、Cookie 或凭据文件。
        </span>
      </div>
    </div>
  );
}

/* ============================================================================
 * Bullet-Chart Style Budget Progress Row (with 70% / 90% threshold markers)
 * ========================================================================== */

function BudgetBulletRow({
  label,
  used,
  limit,
  currency,
  pct,
}: {
  readonly label: string;
  readonly used: number;
  readonly limit: number;
  readonly currency: 'CNY' | 'USD';
  readonly pct: number;
}) {
  const status = getBudgetStatusMeta(pct);
  return (
    <div>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[11.5px] tabular-nums">
        <div className="flex items-center gap-2">
          <span className="text-[var(--color-secondary-foreground)]">
            {label}
          </span>
          <span className={`text-[11px] font-medium ${status.textClass}`}>
            {status.label}
          </span>
        </div>
        <span className="text-[var(--color-foreground)]">
          {formatCost(used, currency)} / {formatCost(limit, currency)}{' '}
          <span className="text-[var(--color-muted-foreground)]">
            ({pct.toFixed(0)}%)
          </span>
        </span>
      </div>
      <div
        className="relative h-2 overflow-hidden rounded-full bg-white/[0.07]"
        role="progressbar"
        aria-label={`${label}使用率`}
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={`h-full rounded-full ${status.barClass}`}
          style={{ width: `${pct}%` }}
        />
        {/* 70% Warning Threshold Tick */}
        <span
          className="pointer-events-none absolute top-0 bottom-0 left-[70%] w-px bg-[var(--color-warn)]/60"
          title="70% 警戒线"
          aria-hidden="true"
        />
        {/* 90% Redline Threshold Tick */}
        <span
          className="pointer-events-none absolute top-0 bottom-0 left-[90%] w-px bg-[var(--color-danger)]/80"
          title="90% 预算红线"
          aria-hidden="true"
        />
      </div>
    </div>
  );
}
