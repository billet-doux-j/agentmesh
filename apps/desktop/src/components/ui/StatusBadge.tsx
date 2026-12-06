import type { ReactNode } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Circle,
  CircleDashed,
  Clock,
  Eye,
  HelpCircle,
  Loader2,
  ShieldAlert,
  WifiOff,
  XCircle,
} from 'lucide-react';
import {
  getAvailabilityMeta,
  getCostTierLabel,
  getPlanOrTaskStatusMeta,
  getTonePillClass,
  type SemanticTone,
} from '../../lib/format';
import type {
  AvailabilityStatus,
  CostTier,
  PlanStatus,
  TaskStatus,
} from '../../lib/types';

export function ToneBadge({
  tone = 'neutral',
  icon,
  children,
  className = '',
}: {
  readonly tone?: SemanticTone;
  readonly icon?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight ${getTonePillClass(
        tone,
      )} ${className}`}
    >
      {icon}
      <span>{children}</span>
    </span>
  );
}

export function AvailabilityBadge({
  status,
}: {
  readonly status: AvailabilityStatus;
}) {
  const meta = getAvailabilityMeta(status);
  const icon =
    status === 'ok' ? (
      <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
    ) : status === 'throttled' ? (
      <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
    ) : status === 'exhausted' ? (
      <XCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
    ) : status === 'offline' ? (
      <WifiOff className="h-3 w-3 shrink-0" aria-hidden="true" />
    ) : (
      <HelpCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
    );

  return (
    <ToneBadge tone={meta.tone} icon={icon}>
      {meta.label}
    </ToneBadge>
  );
}

export function PlanTaskStatusBadge({
  status,
}: {
  readonly status: PlanStatus | TaskStatus;
}) {
  const meta = getPlanOrTaskStatusMeta(status);
  const icon = (() => {
    switch (status) {
      case 'pending_approval':
        return <ShieldAlert className="h-3 w-3 shrink-0" aria-hidden="true" />;
      case 'queued':
        return <Circle className="h-3 w-3 shrink-0" aria-hidden="true" />;
      case 'waiting_deps':
        return <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />;
      case 'ready':
        return <CircleDashed className="h-3 w-3 shrink-0" aria-hidden="true" />;
      case 'running':
        return (
          <Loader2
            className="h-3 w-3 shrink-0 animate-spin"
            aria-hidden="true"
          />
        );
      case 'needs_review':
        return <Eye className="h-3 w-3 shrink-0" aria-hidden="true" />;
      case 'completed':
        return <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />;
      case 'failed':
        return <XCircle className="h-3 w-3 shrink-0" aria-hidden="true" />;
      case 'cancelled':
        return <Ban className="h-3 w-3 shrink-0" aria-hidden="true" />;
    }
  })();

  return (
    <ToneBadge tone={meta.tone} icon={icon}>
      {meta.label}
    </ToneBadge>
  );
}

export function CostTierBadge({ tier }: { readonly tier: CostTier }) {
  const meta = getCostTierLabel(tier);
  return (
    <span
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-md border px-1.5 py-0.5 font-mono text-[11px] font-semibold leading-none ${meta.className}`}
    >
      {meta.label}
    </span>
  );
}
