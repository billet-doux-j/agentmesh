import type {
  AvailabilityStatus,
  CostTier,
  PlanStatus,
  QuotaUnit,
  TaskStatus,
} from './types';

export type SemanticTone =
  | 'success'
  | 'info'
  | 'warn'
  | 'danger'
  | 'deps'
  | 'neutral';

export function formatCost(
  amount: number | undefined,
  unit: 'CNY' | 'USD' | 'credits' | string = 'CNY',
): string {
  if (amount === undefined || !Number.isFinite(amount)) return '—';
  if (unit === 'CNY') return `¥${amount.toFixed(amount >= 100 ? 1 : 2)}`;
  if (unit === 'USD') return `$${amount.toFixed(amount >= 100 ? 1 : 2)}`;
  if (unit === 'credits') {
    return `${amount.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} 积分`;
  }
  return `${amount.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ${unit}`;
}

export function formatQuotaAmount(
  amount: number | undefined,
  unit: QuotaUnit,
): string {
  if (amount === undefined || !Number.isFinite(amount)) return '未上报';
  switch (unit) {
    case 'CNY':
      return `¥${amount.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    case 'USD':
      return `$${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    case 'credits':
      return `${amount.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} 积分`;
    case 'tokens':
      return `${formatTokens(amount)} tok`;
    case 'requests':
      return `${amount.toLocaleString('zh-CN')} 次`;
    default:
      return `${String(amount)} ${String(unit)}`;
  }
}

export function formatTokens(count: number | undefined): string {
  if (count === undefined || !Number.isFinite(count)) return '0';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(Math.round(count));
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  if (mins < 60) return `${mins}m ${remSec}s`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return `${hrs}h ${remMin}m`;
}

export function formatRelativeTime(
  iso: string | undefined,
  nowMs = Date.now(),
): string {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const diffSec = Math.max(0, Math.round((nowMs - parsed) / 1000));
  if (diffSec < 5) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay} 天前`;
}

export function formatClockTime(iso: string | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function isTimestampStale(
  iso: string | undefined,
  staleThresholdMs = 5 * 60_000,
  nowMs = Date.now(),
): boolean {
  if (!iso) return true;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return true;
  return nowMs - parsed > staleThresholdMs;
}

export function getProviderDisplayName(providerId: string): string {
  const lower = providerId.toLowerCase();
  if (lower.includes('deepseek-account') || lower === 'deepseek_account') {
    return 'DeepSeek 账号额度';
  }
  if (lower.includes('deepseek-api') || lower === 'deepseek_api') {
    return 'DeepSeek 官方 API';
  }
  if (lower.includes('workbuddy')) {
    return 'WorkBuddy 反代池';
  }
  if (lower.includes('free')) {
    return '免费模型渠道';
  }
  return providerId;
}

export function getTonePillClass(tone: SemanticTone): string {
  switch (tone) {
    case 'success':
      return 'bg-[var(--color-success-bg)] text-[var(--color-success)] border-[var(--color-success-border)]';
    case 'info':
      return 'bg-[var(--color-info-bg)] text-[var(--color-info)] border-[var(--color-info-border)]';
    case 'warn':
      return 'bg-[var(--color-warn-bg)] text-[var(--color-warn)] border-[var(--color-warn-border)]';
    case 'danger':
      return 'bg-[var(--color-danger-bg)] text-[var(--color-danger)] border-[var(--color-danger-border)]';
    case 'deps':
      return 'bg-[var(--color-deps-bg)] text-[var(--color-deps)] border-[var(--color-deps-border)]';
    case 'neutral':
    default:
      return 'bg-white/[0.04] text-[var(--color-secondary-foreground)] border-[var(--color-border)]';
  }
}

export function getCostTierLabel(tier: CostTier): {
  label: string;
  tone: SemanticTone;
  className: string;
} {
  switch (tier) {
    case 'free':
      return {
        label: 'FREE',
        tone: 'success',
        className: getTonePillClass('success'),
      };
    case 'low':
      return {
        label: 'LOW',
        tone: 'info',
        className: getTonePillClass('info'),
      };
    case 'medium':
      return {
        label: 'MEDIUM',
        tone: 'warn',
        className: getTonePillClass('warn'),
      };
    case 'high':
      return {
        label: 'HIGH',
        tone: 'danger',
        className: getTonePillClass('danger'),
      };
  }
}

export function getAvailabilityMeta(status: AvailabilityStatus): {
  label: string;
  tone: SemanticTone;
  dotClass: string;
  pillClass: string;
  symbol: string;
} {
  switch (status) {
    case 'ok':
      return {
        label: '可用',
        tone: 'success',
        dotClass: 'bg-[#34d399]',
        pillClass: getTonePillClass('success'),
        symbol: '●',
      };
    case 'throttled':
      return {
        label: '限流',
        tone: 'warn',
        dotClass: 'bg-[#fbbf24]',
        pillClass: getTonePillClass('warn'),
        symbol: '▲',
      };
    case 'exhausted':
      return {
        label: '已耗尽',
        tone: 'danger',
        dotClass: 'bg-[#f87171]',
        pillClass: getTonePillClass('danger'),
        symbol: '✕',
      };
    case 'offline':
      return {
        label: '离线',
        tone: 'neutral',
        dotClass: 'bg-[#8b8b97]',
        pillClass: getTonePillClass('neutral'),
        symbol: '○',
      };
    case 'unknown':
    default:
      return {
        label: '未知',
        tone: 'neutral',
        dotClass: 'bg-[#a1a1aa]',
        pillClass: getTonePillClass('neutral'),
        symbol: '?',
      };
  }
}

export function getPlanOrTaskStatusMeta(status: PlanStatus | TaskStatus): {
  label: string;
  tone: SemanticTone;
  pillClass: string;
  strokeColor: string;
  dotClass: string;
  symbol: string;
} {
  switch (status) {
    case 'pending_approval':
      return {
        label: '待审批',
        tone: 'warn',
        pillClass: getTonePillClass('warn'),
        strokeColor: '#fbbf24',
        dotClass: 'bg-[#fbbf24]',
        symbol: '▲',
      };
    case 'queued':
      return {
        label: '排队中',
        tone: 'neutral',
        pillClass: getTonePillClass('neutral'),
        strokeColor: '#8b8b97',
        dotClass: 'bg-[#8b8b97]',
        symbol: '○',
      };
    case 'waiting_deps':
      return {
        label: '等待前置',
        tone: 'deps',
        pillClass: getTonePillClass('deps'),
        strokeColor: '#a5b4fc',
        dotClass: 'bg-[#a5b4fc]',
        symbol: '◷',
      };
    case 'ready':
      return {
        label: '已就绪',
        tone: 'info',
        pillClass: getTonePillClass('info'),
        strokeColor: '#38bdf8',
        dotClass: 'bg-[#38bdf8]',
        symbol: '◈',
      };
    case 'running':
      return {
        label: '执行中',
        tone: 'info',
        pillClass: getTonePillClass('info'),
        strokeColor: '#38bdf8',
        dotClass: 'bg-[#38bdf8]',
        symbol: '◉',
      };
    case 'needs_review':
      return {
        label: '待验收',
        tone: 'warn',
        pillClass: getTonePillClass('warn'),
        strokeColor: '#fbbf24',
        dotClass: 'bg-[#fbbf24]',
        symbol: '◆',
      };
    case 'completed':
      return {
        label: '已完成',
        tone: 'success',
        pillClass: getTonePillClass('success'),
        strokeColor: '#34d399',
        dotClass: 'bg-[#34d399]',
        symbol: '✓',
      };
    case 'failed':
      return {
        label: '已失败',
        tone: 'danger',
        pillClass: getTonePillClass('danger'),
        strokeColor: '#f87171',
        dotClass: 'bg-[#f87171]',
        symbol: '✕',
      };
    case 'cancelled':
      return {
        label: '已取消',
        tone: 'neutral',
        pillClass: getTonePillClass('neutral'),
        strokeColor: '#636370',
        dotClass: 'bg-[#636370]',
        symbol: '⊘',
      };
  }
}

export function getRuleKindLabel(kind: string): string {
  switch (kind) {
    case 'quota_floor':
      return '余额下限守卫';
    case 'task_type_cost_cap':
      return '任务类型限价';
    case 'task_budget_cap':
      return '单任务预算封顶';
    case 'provider_blocklist':
      return '渠道 / 模型屏蔽';
    case 'fallback_chain':
      return '默认降级链';
    default:
      return kind;
  }
}
