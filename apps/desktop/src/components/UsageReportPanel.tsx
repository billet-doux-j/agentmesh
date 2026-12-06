import { useMemo, useState } from 'react';
import { BarChart3, Coins, Layers } from 'lucide-react';
import { useDaemon } from '../context/DaemonContext';
import { formatCost, formatDuration, formatTokens } from '../lib/format';
import { EmptyState } from './ui';

const CHART_WIDTH = 560;
const CHART_HEIGHT = 152;
const PAD_LEFT = 46;
const PAD_RIGHT = 12;
const PAD_TOP = 14;
const PAD_BOTTOM = 24;
const PLOT_W = CHART_WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_H = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;

export function UsageReportPanel() {
  const { usageReport, usageDays, refreshUsageReport } = useDaemon();
  const [metric, setMetric] = useState<'cost' | 'tokens'>('cost');
  const [activeDay, setActiveDay] = useState<string | null>(null);

  const byDay = usageReport?.byDay ?? [];
  const byModel = usageReport?.byModel ?? [];

  const { maxVal, avgVal, points } = useMemo(() => {
    const vals = byDay.map((d) =>
      metric === 'cost' ? d.estimatedCost : d.inputTokens + d.outputTokens,
    );
    const peak = vals.reduce((acc, v) => (v > acc ? v : acc), 0);
    const sum = vals.reduce((acc, v) => acc + v, 0);
    const maxSafe = peak > 0 ? peak : 1;
    const avg = vals.length > 0 ? sum / vals.length : 0;

    const count = byDay.length;
    const slotW = count > 0 ? PLOT_W / count : PLOT_W;
    const barW = Math.max(4, Math.min(26, slotW * 0.58));

    const pts = byDay.map((d, i) => {
      const val = vals[i] ?? 0;
      const ratio = val > 0 ? val / maxSafe : 0;
      const barH = val > 0 ? Math.max(3, ratio * PLOT_H) : 1.5;
      const cx = PAD_LEFT + i * slotW + slotW / 2;
      const x = cx - barW / 2;
      const y = PAD_TOP + PLOT_H - barH;
      return {
        day: d,
        val,
        x,
        cx,
        y,
        barW,
        barH,
        slotX: PAD_LEFT + i * slotW,
        slotW,
      };
    });

    return { maxVal: peak, avgVal: avg, points: pts };
  }, [byDay, metric]);

  const activeDayItem = useMemo(
    () => byDay.find((d) => d.day === activeDay) ?? null,
    [byDay, activeDay],
  );

  const polylinePoints = useMemo(
    () => points.map((p) => `${p.cx.toFixed(1)},${p.y.toFixed(1)}`).join(' '),
    [points],
  );

  const areaPath = useMemo(() => {
    if (points.length < 2) return '';
    const baseline = PAD_TOP + PLOT_H;
    const first = points[0]!;
    const last = points[points.length - 1]!;
    const lineSegs = points
      .map((p) => `L ${p.cx.toFixed(1)} ${p.y.toFixed(1)}`)
      .join(' ');
    return `M ${first.cx.toFixed(1)} ${baseline} ${lineSegs} L ${last.cx.toFixed(1)} ${baseline} Z`;
  }, [points]);

  const tickStep = byDay.length > 18 ? 5 : byDay.length > 10 ? 2 : 1;
  const formatAxisVal = (v: number) =>
    metric === 'cost' ? formatCost(v) : formatTokens(v);
  const accentColor =
    metric === 'cost' ? 'var(--color-success)' : 'var(--color-info)';
  const accentBarFill =
    metric === 'cost'
      ? 'rgba(16, 185, 129, 0.34)'
      : 'rgba(56, 189, 248, 0.34)';
  const accentBarActiveFill =
    metric === 'cost'
      ? 'rgba(52, 211, 153, 0.78)'
      : 'rgba(56, 189, 248, 0.78)';

  return (
    <section className="am-panel rounded-xl p-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BarChart3
            className="h-4 w-4 text-[var(--color-success)]"
            aria-hidden="true"
          />
          <h2 className="text-[13px] font-semibold tracking-[-0.01em] text-[var(--color-foreground)]">
            日消耗趋势与模型用量报表
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            className="am-segmented"
            role="group"
            aria-label="选择趋势图指标"
          >
            <button
              type="button"
              aria-pressed={metric === 'cost'}
              onClick={() => setMetric('cost')}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                metric === 'cost'
                  ? 'border border-[var(--color-success-border)] bg-[var(--color-success-bg)] text-[var(--color-success)]'
                  : 'border border-transparent text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]'
              }`}
            >
              预估费用
            </button>
            <button
              type="button"
              aria-pressed={metric === 'tokens'}
              onClick={() => setMetric('tokens')}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                metric === 'tokens'
                  ? 'border border-[var(--color-info-border)] bg-[var(--color-info-bg)] text-[var(--color-info)]'
                  : 'border border-transparent text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]'
              }`}
            >
              Token 总量
            </button>
          </div>

          <div
            className="am-segmented"
            role="group"
            aria-label="选择统计周期"
          >
            {[7, 14, 30].map((d) => (
              <button
                key={d}
                type="button"
                aria-pressed={usageDays === d}
                onClick={() => void refreshUsageReport(d)}
                className={`rounded-md px-2 py-1 font-mono text-[11px] transition-colors ${
                  usageDays === d
                    ? 'bg-[var(--color-card-elevated)] font-semibold text-[var(--color-foreground)]'
                    : 'text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]'
                }`}
              >
                {d}d
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Summary Strip */}
      <div className="mt-3 grid grid-cols-3 gap-2.5">
        <div className="am-inset rounded-lg p-2.5">
          <div className="text-[11px] text-[var(--color-muted-foreground)]">
            今日
          </div>
          <div className="mt-1 font-mono text-[15px] font-semibold tracking-[-0.02em] text-[var(--color-success)] tabular-nums">
            {formatCost(usageReport?.today.estimatedCost ?? 0)}
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-[var(--color-muted-foreground)] tabular-nums">
            {formatTokens(
              (usageReport?.today.inputTokens ?? 0) +
                (usageReport?.today.outputTokens ?? 0),
            )}{' '}
            tok
          </div>
        </div>

        <div className="am-inset rounded-lg p-2.5">
          <div className="text-[11px] text-[var(--color-muted-foreground)]">
            本月
          </div>
          <div className="mt-1 font-mono text-[15px] font-semibold tracking-[-0.02em] text-[var(--color-info)] tabular-nums">
            {formatCost(usageReport?.thisMonth.estimatedCost ?? 0)}
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-[var(--color-muted-foreground)] tabular-nums">
            {usageReport?.thisMonth.turns ?? 0} turns
          </div>
        </div>

        <div className="am-inset rounded-lg p-2.5">
          <div className="text-[11px] text-[var(--color-muted-foreground)]">
            历史累计
          </div>
          <div className="mt-1 font-mono text-[15px] font-semibold tracking-[-0.02em] text-[var(--color-foreground)] tabular-nums">
            {formatCost(usageReport?.allTime.estimatedCost ?? 0)}
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-[var(--color-muted-foreground)] tabular-nums">
            {usageReport?.allTime.entryCount ?? 0} 条记录
          </div>
        </div>
      </div>

      {/* Hand-Crafted Lightweight SVG Combo Trend Chart */}
      <div className="am-inset mt-3 rounded-lg p-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="text-[var(--color-secondary-foreground)]">
            近 {usageDays} 天每日{metric === 'cost' ? '费用' : ' Token '}趋势
          </span>
          {activeDayItem ? (
            <span className="font-mono font-medium text-[var(--color-info)] tabular-nums">
              {activeDayItem.day} · {formatCost(activeDayItem.estimatedCost)} ·{' '}
              {formatTokens(
                activeDayItem.inputTokens + activeDayItem.outputTokens,
              )}{' '}
              tok · {activeDayItem.turns} turns
            </span>
          ) : (
            <span className="font-mono text-[var(--color-muted-foreground)] tabular-nums">
              峰值 {formatAxisVal(maxVal)} · 日均 {formatAxisVal(avgVal)}
            </span>
          )}
        </div>

        {byDay.length === 0 ? (
          <EmptyState
            compact
            icon={<BarChart3 className="h-4 w-4" aria-hidden="true" />}
            title="暂无消耗趋势数据"
          />
        ) : (
          <svg
            viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
            className="block h-36 w-full select-none"
            role="img"
            aria-label={`近 ${usageDays} 天每日${metric === 'cost' ? '预估费用' : 'Token 总量'}柱状趋势图，峰值 ${formatAxisVal(maxVal)}，日均 ${formatAxisVal(avgVal)}`}
          >
            <defs>
              <linearGradient
                id={`am-trend-grad-${metric}`}
                x1="0"
                y1="0"
                x2="0"
                y2="1"
              >
                <stop
                  offset="0%"
                  stopColor={metric === 'cost' ? '#10b981' : '#38bdf8'}
                  stopOpacity="0.22"
                />
                <stop
                  offset="100%"
                  stopColor={metric === 'cost' ? '#10b981' : '#38bdf8'}
                  stopOpacity="0"
                />
              </linearGradient>
            </defs>

            {/* Horizontal Y-Axis Gridlines & Reference Labels */}
            {[1, 0.5, 0].map((frac) => {
              const y = PAD_TOP + PLOT_H * (1 - frac);
              const val = maxVal * frac;
              return (
                <g key={frac}>
                  <line
                    x1={PAD_LEFT}
                    y1={y}
                    x2={CHART_WIDTH - PAD_RIGHT}
                    y2={y}
                    stroke="rgba(255,255,255,0.07)"
                    strokeDasharray={frac === 0 ? undefined : '3 3'}
                    strokeWidth={1}
                  />
                  <text
                    x={PAD_LEFT - 6}
                    y={y + 3.5}
                    textAnchor="end"
                    fill="var(--color-muted-foreground)"
                    fontSize={10}
                    fontFamily="var(--font-mono)"
                  >
                    {frac === 0 ? '0' : formatAxisVal(val)}
                  </text>
                </g>
              );
            })}

            {/* Subtle Area & Trend Polyline */}
            {areaPath ? (
              <path d={areaPath} fill={`url(#am-trend-grad-${metric})`} />
            ) : null}

            {/* Bars + Keyboard-Focusable Interactive Slots */}
            {points.map((p, idx) => {
              const isActive = activeDay === p.day.day;
              const showTick =
                idx === 0 ||
                idx === points.length - 1 ||
                (idx % tickStep === 0 &&
                  points.length - 1 - idx >= Math.max(2, tickStep));
              return (
                <g
                  key={p.day.day}
                  role="button"
                  tabIndex={0}
                  aria-label={`${p.day.day}：费用 ${formatCost(p.day.estimatedCost)}，Token ${formatTokens(p.day.inputTokens + p.day.outputTokens)}，${p.day.turns} 轮`}
                  onMouseEnter={() => setActiveDay(p.day.day)}
                  onMouseLeave={() => setActiveDay(null)}
                  onFocus={() => setActiveDay(p.day.day)}
                  onBlur={() => setActiveDay(null)}
                  className="cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--color-ring)]"
                >
                  {/* Transparent full-column hit target */}
                  <rect
                    x={p.slotX}
                    y={PAD_TOP}
                    width={p.slotW}
                    height={PLOT_H}
                    fill={isActive ? 'rgba(255,255,255,0.035)' : 'transparent'}
                  />

                  {/* Bar */}
                  <rect
                    x={p.x}
                    y={p.y}
                    width={p.barW}
                    height={p.barH}
                    rx={3}
                    fill={
                      p.val === 0
                        ? 'rgba(255,255,255,0.08)'
                        : isActive
                          ? accentBarActiveFill
                          : accentBarFill
                    }
                    stroke={isActive ? accentColor : 'none'}
                    strokeWidth={isActive ? 1 : 0}
                  />

                  {/* Active point dot */}
                  {isActive ? (
                    <circle
                      cx={p.cx}
                      cy={p.y}
                      r={3.2}
                      fill={accentColor}
                      stroke="var(--color-background)"
                      strokeWidth={1.5}
                    />
                  ) : null}

                  {/* Auto-thinned X-axis tick */}
                  {showTick ? (
                    <text
                      x={p.cx}
                      y={CHART_HEIGHT - 6}
                      textAnchor="middle"
                      fill={
                        isActive
                          ? 'var(--color-foreground)'
                          : 'var(--color-muted-foreground)'
                      }
                      fontSize={10}
                      fontFamily="var(--font-mono)"
                    >
                      {p.day.day.slice(5)}
                    </text>
                  ) : null}
                </g>
              );
            })}

            {/* Crisp Trend Sparkline on Top */}
            {points.length > 1 ? (
              <polyline
                fill="none"
                stroke={accentColor}
                strokeWidth={1.6}
                strokeLinejoin="round"
                strokeLinecap="round"
                points={polylinePoints}
                opacity={0.85}
                pointerEvents="none"
              />
            ) : null}
          </svg>
        )}
      </div>

      {/* Accessible Per-Model Cost & Token Breakdown Table */}
      <div className="mt-3">
        <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-[var(--color-secondary-foreground)]">
          <Layers
            className="h-3.5 w-3.5 text-[var(--color-info)]"
            aria-hidden="true"
          />
          分模型消耗明细（{byModel.length}）
        </div>
        {byModel.length === 0 ? (
          <EmptyState
            compact
            icon={<Layers className="h-4 w-4" aria-hidden="true" />}
            title="暂无模型消耗明细"
            description="完成首个执行任务后，将在此自动汇总各模型 Token 与费用消耗。"
          />
        ) : (
          <div className="am-inset max-h-48 overflow-auto rounded-lg">
            <table className="w-full border-collapse text-left font-mono text-[11.5px]">
              <thead className="sticky top-0 bg-[var(--color-card)] text-[11px] text-[var(--color-muted-foreground)]">
                <tr className="border-b border-[var(--color-border-subtle)]">
                  <th className="px-3 py-2 font-medium">模型 / 渠道</th>
                  <th className="px-2 py-2 text-right font-medium">
                    Tokens (In/Out)
                  </th>
                  <th className="px-2 py-2 text-right font-medium">
                    轮次 / 耗时
                  </th>
                  <th className="px-3 py-2 text-right font-medium">费用</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-border-subtle)] tabular-nums">
                {byModel.map((m) => (
                  <tr
                    key={`${m.workerId}::${m.providerId}::${m.modelId}::${m.costUnit}`}
                    className="transition-colors hover:bg-white/[0.03]"
                  >
                    <td className="px-3 py-2">
                      <div className="text-[var(--color-foreground)]">
                        {m.modelId}
                      </div>
                      <div className="text-[11px] text-[var(--color-muted-foreground)]">
                        {m.providerId}
                      </div>
                    </td>
                    <td className="px-2 py-2 text-right text-[var(--color-secondary-foreground)]">
                      {formatTokens(m.inputTokens)} /{' '}
                      {formatTokens(m.outputTokens)}
                    </td>
                    <td className="px-2 py-2 text-right text-[var(--color-muted-foreground)]">
                      {m.turns}t · {formatDuration(m.durationMs)}
                    </td>
                    <td className="px-3 py-2 text-right font-semibold text-[var(--color-success)]">
                      <span className="inline-flex items-center gap-1">
                        <Coins
                          className="h-3 w-3 opacity-75"
                          aria-hidden="true"
                        />
                        {formatCost(m.estimatedCost, m.costUnit)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
