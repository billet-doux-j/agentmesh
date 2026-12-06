import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Lock,
  Pause,
  Play,
  Radio,
  Search,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useDaemon } from '../context/DaemonContext';
import { formatClockTime, type SemanticTone } from '../lib/format';
import type { DaemonWsEvent } from '../lib/types';
import { InlineConfirmButton, ToneBadge } from './ui';

interface LiveLogPanelProps {
  readonly filterPlanId?: string | null;
}

type CategoryFilter = 'all' | 'plans' | 'tasks' | 'trace' | 'config';

const CATEGORY_OPTIONS: ReadonlyArray<{
  readonly id: CategoryFilter;
  readonly label: string;
}> = [
  { id: 'all', label: '全部' },
  { id: 'plans', label: '计划' },
  { id: 'tasks', label: '任务' },
  { id: 'trace', label: '轨迹' },
  { id: 'config', label: '配置' },
];

function classifyEvent(type: string): CategoryFilter {
  if (type === 'task.trace') return 'trace';
  if (type.startsWith('task.')) return 'tasks';
  if (type.startsWith('plan.')) return 'plans';
  return 'config';
}

function formatEventSummary(ev: DaemonWsEvent): {
  tone: SemanticTone;
  isError: boolean;
  headline: string;
  detail?: string;
} {
  const p = ev.payload ?? {};
  switch (ev.type) {
    case 'plan.created': {
      const plan = p.plan as { title?: string; status?: string } | undefined;
      return {
        tone: plan?.status === 'pending_approval' ? 'warn' : 'info',
        isError: false,
        headline: `新计划提交: ${plan?.title ?? '—'}`,
        detail: `状态=${plan?.status ?? '—'}`,
      };
    }
    case 'plan.approved':
      return {
        tone: 'success',
        isError: false,
        headline: `计划已批准: ${String(p.planId ?? '')}`,
        detail:
          Array.isArray(p.modifiedNodeIds) && p.modifiedNodeIds.length > 0
            ? `已修改节点: ${p.modifiedNodeIds.join(', ')}`
            : undefined,
      };
    case 'plan.rejected':
    case 'plan.cancelled':
      return {
        tone: 'danger',
        isError: true,
        headline: `${ev.type === 'plan.rejected' ? '计划已拒绝' : '计划已取消'}: ${String(p.planId ?? '')}`,
        detail: typeof p.reason === 'string' ? p.reason : undefined,
      };
    case 'plan.updated': {
      const plan = p.plan as
        | { planId?: string; title?: string; status?: string }
        | undefined;
      return {
        tone:
          plan?.status === 'failed'
            ? 'danger'
            : plan?.status === 'completed'
              ? 'success'
              : 'deps',
        isError: plan?.status === 'failed',
        headline: `计划更新: ${plan?.title ?? plan?.planId ?? '—'} → ${plan?.status ?? '—'}`,
      };
    }
    case 'task.status': {
      const failed = p.status === 'failed';
      return {
        tone: failed
          ? 'danger'
          : p.status === 'completed'
            ? 'success'
            : p.status === 'needs_review'
              ? 'warn'
              : 'info',
        isError: failed,
        headline: `节点 ${String(p.nodeId ?? '')} [${String(p.modelId ?? '')}]: ${String(p.previousStatus ?? 'init')} → ${String(p.status ?? '')}`,
        detail:
          typeof p.error === 'string'
            ? p.error
            : typeof p.worktreeBranch === 'string'
              ? `branch=${p.worktreeBranch}`
              : undefined,
      };
    }
    case 'task.trace': {
      const traceEv = p.event as
        | { kind?: string; summary?: string; toolName?: string; isError?: boolean }
        | undefined;
      const err = Boolean(traceEv?.isError);
      return {
        tone: err ? 'danger' : 'neutral',
        isError: err,
        headline: `[${String(p.nodeId ?? '')}] (${traceEv?.kind ?? 'trace'}${traceEv?.toolName ? `:${traceEv.toolName}` : ''}) ${traceEv?.summary ?? ''}`,
      };
    }
    case 'task.completed': {
      const res = p.result as
        | { summary?: string; changedFiles?: string[] }
        | undefined;
      return {
        tone: 'success',
        isError: false,
        headline: `节点 ${String(p.nodeId ?? '')} 交卷`,
        detail: res?.summary
          ? `${res.summary.slice(0, 120)} (改动 ${res.changedFiles?.length ?? 0} 文件)`
          : undefined,
      };
    }
    case 'task.merged': {
      const merge = p.merge as { mode?: string; message?: string } | undefined;
      return {
        tone: 'success',
        isError: false,
        headline: `节点 ${String(p.nodeId ?? '')} Worktree 已合并 (${merge?.mode ?? ''})`,
        detail: merge?.message,
      };
    }
    case 'approval_mode.changed':
      return {
        tone: 'warn',
        isError: false,
        headline: `审批策略切换为 ${String(p.mode ?? '')}`,
      };
    default:
      return {
        tone: 'neutral',
        isError: false,
        headline: ev.type,
        detail: JSON.stringify(p).slice(0, 140),
      };
  }
}

function toneTextClass(tone: SemanticTone): string {
  switch (tone) {
    case 'success':
      return 'text-[var(--color-success)]';
    case 'info':
      return 'text-[var(--color-info)]';
    case 'warn':
      return 'text-[var(--color-warn)]';
    case 'danger':
      return 'text-[var(--color-danger)]';
    case 'deps':
      return 'text-[var(--color-deps)]';
    default:
      return 'text-[var(--color-secondary-foreground)]';
  }
}

export function LiveLogPanel({ filterPlanId }: LiveLogPanelProps) {
  const { events, wsStatus, streamPaused, toggleStreamPaused, clearEvents } =
    useDaemon();
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [onlySelectedPlan, setOnlySelectedPlan] = useState(false);
  const [search, setSearch] = useState('');
  const [scrollLocked, setScrollLocked] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const prevLenRef = useRef(0);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return events.filter((ev) => {
      if (category !== 'all' && classifyEvent(ev.type) !== category) {
        return false;
      }
      if (onlySelectedPlan && filterPlanId) {
        const planObj = ev.payload?.plan as { planId?: string } | undefined;
        const pid =
          (typeof ev.payload?.planId === 'string' && ev.payload.planId) ||
          planObj?.planId;
        if (pid !== filterPlanId) return false;
      }
      if (q) {
        const formatted = formatEventSummary(ev);
        const hay =
          `${ev.type} ${formatted.headline} ${formatted.detail ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [events, category, onlySelectedPlan, filterPlanId, search]);

  useEffect(() => {
    const delta = filtered.length - prevLenRef.current;
    prevLenRef.current = filtered.length;

    if (scrollLocked) {
      if (delta > 0) {
        setUnreadCount((c) => c + delta);
      }
      return;
    }

    if (!streamPaused && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [filtered.length, scrollLocked, streamPaused]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 36) {
      if (!scrollLocked) setScrollLocked(true);
    } else if (scrollLocked) {
      setScrollLocked(false);
      setUnreadCount(0);
    }
  };

  const jumpToLatest = () => {
    setScrollLocked(false);
    setUnreadCount(0);
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  };

  const isLive = wsStatus === 'connected' && !streamPaused;

  return (
    <section className="am-panel flex h-full flex-col rounded-xl p-4">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Terminal
            className="h-4 w-4 text-[var(--color-info)]"
            aria-hidden="true"
          />
          <h2 className="text-[13px] font-semibold tracking-[-0.01em] text-[var(--color-foreground)]">
            WebSocket 实时执行日志流
          </h2>
          <ToneBadge
            tone={isLive ? 'success' : 'warn'}
            icon={
              <Radio
                className={`h-3 w-3 ${isLive ? 'am-pulse-dot' : ''}`}
                aria-hidden="true"
              />
            }
          >
            {streamPaused
              ? '已暂停'
              : wsStatus === 'connected'
                ? `LIVE · ${filtered.length}`
                : wsStatus}
          </ToneBadge>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {filterPlanId ? (
            <button
              type="button"
              aria-pressed={onlySelectedPlan}
              onClick={() => setOnlySelectedPlan((v) => !v)}
              className={`am-btn h-7 px-2 text-[11px] ${
                onlySelectedPlan
                  ? 'border-[var(--color-info-border)] bg-[var(--color-info-bg)] text-[var(--color-info)]'
                  : 'am-btn-secondary'
              }`}
            >
              仅当前计划
            </button>
          ) : null}

          <button
            type="button"
            aria-pressed={scrollLocked}
            onClick={() => {
              if (scrollLocked) {
                jumpToLatest();
              } else {
                setScrollLocked(true);
              }
            }}
            title={scrollLocked ? '解锁并跟踪最新日志' : '锁定当前滚动位置'}
            className={`am-btn h-7 px-2 text-[11px] ${
              scrollLocked
                ? 'border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] text-[var(--color-warn)]'
                : 'am-btn-secondary'
            }`}
          >
            <Lock className="h-3 w-3" aria-hidden="true" />
            {scrollLocked ? '已锁定' : '跟踪'}
          </button>

          <button
            type="button"
            onClick={toggleStreamPaused}
            className="am-btn am-btn-secondary h-7 px-2 text-[11px]"
          >
            {streamPaused ? (
              <>
                <Play
                  className="h-3 w-3 text-[var(--color-success)]"
                  aria-hidden="true"
                />
                恢复
              </>
            ) : (
              <>
                <Pause
                  className="h-3 w-3 text-[var(--color-warn)]"
                  aria-hidden="true"
                />
                暂停
              </>
            )}
          </button>

          <InlineConfirmButton
            disabled={events.length === 0}
            onConfirm={() => {
              clearEvents();
              setUnreadCount(0);
              setScrollLocked(false);
            }}
            triggerLabel="清空"
            confirmLabel="清空"
            ariaLabel="清空日志缓冲"
            compactIconOnly
            icon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
          />
        </div>
      </div>

      {/* Filter Toolbar */}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <div
          className="am-segmented"
          role="group"
          aria-label="按事件类别筛选"
        >
          {CATEGORY_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={category === opt.id}
              onClick={() => setCategory(opt.id)}
              className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                category === opt.id
                  ? 'bg-[var(--color-card-elevated)] text-[var(--color-foreground)] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                  : 'text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="relative min-w-[170px] flex-1 sm:max-w-[220px]">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--color-muted-foreground)]"
            aria-hidden="true"
          />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="过滤节点 / 事件 / 关键词..."
            aria-label="过滤实时日志"
            className="am-input h-7 py-1 pr-7 pl-7.5 text-[11.5px]"
          />
          {search ? (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label="清除搜索关键词"
              className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      {/* Monospace Column-Aligned Viewport */}
      <div className="relative mt-2.5 flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="am-inset min-h-[280px] flex-1 overflow-y-auto rounded-lg p-2 font-mono text-[11.5px] tabular-nums"
        >
          {filtered.length === 0 ? (
            <div className="flex h-full items-center justify-center text-xs text-[var(--color-muted-foreground)]">
              {events.length === 0
                ? '等待 Daemon WebSocket 事件推送...'
                : '当前筛选条件下无匹配日志'}
            </div>
          ) : (
            <div className="space-y-0.5">
              {filtered.map((ev) => {
                const info = formatEventSummary(ev);
                return (
                  <div
                    key={`${ev.seq}-${ev.timestamp}`}
                    className={`grid grid-cols-[40px_62px_108px_minmax(0,1fr)] items-baseline gap-2 rounded-md px-2 py-1 transition-colors ${
                      info.isError
                        ? 'border-l-2 border-[var(--color-danger)] bg-[var(--color-danger-bg)]'
                        : 'hover:bg-white/[0.03]'
                    }`}
                  >
                    <span className="text-right text-[11px] text-[var(--color-faint-foreground)]">
                      #{ev.seq}
                    </span>
                    <span className="text-[11px] text-[var(--color-muted-foreground)]">
                      {formatClockTime(ev.timestamp)}
                    </span>
                    <span
                      className={`truncate text-[11px] font-medium ${toneTextClass(info.tone)}`}
                      title={ev.type}
                    >
                      {ev.type}
                    </span>
                    <div className="wrap-anywhere min-w-0 leading-relaxed text-[var(--color-foreground)]">
                      <span>{info.headline}</span>
                      {info.detail ? (
                        <span className="ml-2 text-[var(--color-muted-foreground)]">
                          {info.detail}
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Scroll-Locked Jump-to-Latest Floating Pill */}
        {scrollLocked ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-2.5 flex justify-center">
            <button
              type="button"
              onClick={jumpToLatest}
              className="am-panel-elevated pointer-events-auto inline-flex items-center gap-1.5 rounded-full border-[var(--color-info-border)] px-3 py-1 text-[11px] font-medium text-[var(--color-info)] shadow-lg transition-colors hover:bg-[var(--color-control-hover)]"
            >
              <ArrowDown className="h-3 w-3" aria-hidden="true" />
              <span>
                {unreadCount > 0
                  ? `${unreadCount} 条新日志 · 跳至最新`
                  : '滚动已锁定 · 跳至最新'}
              </span>
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
