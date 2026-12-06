import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FileDiff,
  GitBranch,
  GitMerge,
  ListChecks,
  Loader2,
  MessageSquarePlus,
  Plus,
  RotateCcw,
  ScrollText,
  Send,
  ShieldAlert,
  Square,
  XCircle,
} from 'lucide-react';
import { DagGraph } from '../components/DagGraph';
import { LiveLogPanel } from '../components/LiveLogPanel';
import { UsageReportPanel } from '../components/UsageReportPanel';
import {
  ConfirmDialog,
  Dialog,
  EmptyState,
  PlanTaskStatusBadge,
  ToneBadge,
} from '../components/ui';
import { useDaemon } from '../context/DaemonContext';
import { DaemonApiError } from '../lib/api';
import {
  formatCost,
  formatDuration,
  formatRelativeTime,
  formatTokens,
} from '../lib/format';
import {
  UI_TASK_TYPES,
  type ApprovePlanNodeOverride,
  type FilteredModelDecision,
  type MergeWorktreeMode,
  type NodeViolationSummary,
  type PlanDetailResponse,
  type PlanNodeSummary,
  type PlanStatus,
  type PlanStatusResponse,
  type TaskRecord,
  type TaskResultPacket,
  type TaskType,
  type TracePage,
  type Workspace,
} from '../lib/types';

export function TasksPage() {
  const {
    api,
    plans,
    quotasData,
    workspaces,
    approvalMode,
    refreshPlansAndWorktrees,
    refreshUsageReport,
    notify,
  } = useDaemon();

  const [statusFilter, setStatusFilter] = useState<PlanStatus | 'all'>('all');
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(null);
  const [planDetail, setPlanDetail] = useState<PlanDetailResponse | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [taskResult, setTaskResult] = useState<TaskResultPacket | null>(null);
  const [loadingResult, setLoadingResult] = useState(false);

  // Rework form state
  const [reworkFeedback, setReworkFeedback] = useState('');
  const [reworkModelId, setReworkModelId] = useState('');
  const [reworking, setReworking] = useState(false);

  // Trace drawer state
  const [traceOpen, setTraceOpen] = useState(false);
  const [traceOnlyErrors, setTraceOnlyErrors] = useState(false);
  const [tracePage, setTracePage] = useState<TracePage | null>(null);
  const [loadingTrace, setLoadingTrace] = useState(false);

  // Modals & Confirmation
  const [newPlanOpen, setNewPlanOpen] = useState(false);
  const [cancelConfirmPlan, setCancelConfirmPlan] =
    useState<PlanStatusResponse | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const pendingPlans = useMemo(
    () => plans.filter((p) => p.status === 'pending_approval'),
    [plans],
  );

  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = { all: plans.length };
    for (const p of plans) {
      counts[p.status] = (counts[p.status] ?? 0) + 1;
    }
    return counts;
  }, [plans]);

  const filteredPlans = useMemo(() => {
    if (statusFilter === 'all') return plans;
    return plans.filter((p) => p.status === statusFilter);
  }, [plans, statusFilter]);

  useEffect(() => {
    if (plans.length === 0) {
      setSelectedPlanId(null);
      setPlanDetail(null);
      return;
    }
    if (!selectedPlanId || !plans.some((p) => p.planId === selectedPlanId)) {
      setSelectedPlanId(plans[0]!.planId);
    }
  }, [plans, selectedPlanId]);

  const selectedPlanSummary = useMemo(
    () => plans.find((p) => p.planId === selectedPlanId) ?? null,
    [plans, selectedPlanId],
  );

  const fetchSelectedDetail = useCallback(async () => {
    if (!api || !selectedPlanId) return;
    try {
      const detail = await api.getPlanDetail(selectedPlanId);
      setPlanDetail(detail);
      setSelectedNodeId((prev) =>
        prev && detail.plan.nodes.some((n) => n.nodeId === prev)
          ? prev
          : detail.plan.nodes[0]?.nodeId ?? null,
      );
    } catch {
      // Ignore transient fetch errors
    }
  }, [api, selectedPlanId]);

  useEffect(() => {
    void fetchSelectedDetail();
  }, [fetchSelectedDetail, selectedPlanSummary?.updatedAt]);

  const selectedNodeSummary = useMemo(
    () =>
      planDetail?.plan.nodes.find((n) => n.nodeId === selectedNodeId) ??
      selectedPlanSummary?.nodes.find((n) => n.nodeId === selectedNodeId) ??
      null,
    [planDetail, selectedPlanSummary, selectedNodeId],
  );

  const selectedTaskRecord = useMemo<TaskRecord | null>(
    () =>
      planDetail?.tasks.find((t) => t.nodeId === selectedNodeId) ?? null,
    [planDetail, selectedNodeId],
  );

  useEffect(() => {
    if (!api || !selectedNodeSummary) {
      setTaskResult(null);
      return;
    }
    if (
      selectedNodeSummary.status === 'pending_approval' ||
      selectedNodeSummary.status === 'queued' ||
      selectedNodeSummary.status === 'waiting_deps' ||
      selectedNodeSummary.status === 'ready'
    ) {
      setTaskResult(null);
      return;
    }
    let active = true;
    setLoadingResult(true);
    void api
      .getTaskResult(selectedNodeSummary.taskId, 160)
      .then((res) => {
        if (active) setTaskResult(res);
      })
      .catch(() => {
        if (active) setTaskResult(selectedTaskRecord?.resultPacket ?? null);
      })
      .finally(() => {
        if (active) setLoadingResult(false);
      });
    return () => {
      active = false;
    };
  }, [
    api,
    selectedNodeSummary?.taskId,
    selectedNodeSummary?.status,
    selectedTaskRecord?.updatedAt,
    selectedTaskRecord?.resultPacket,
  ]);

  const loadTrace = useCallback(
    async (sessionId: string, onlyErrors: boolean, cursor?: number) => {
      if (!api) return;
      setLoadingTrace(true);
      try {
        const page = await api.getSessionTrace(sessionId, {
          cursor,
          limit: 50,
          onlyErrors,
          includeToolCalls: true,
        });
        setTracePage((prev) =>
          cursor !== undefined && prev && prev.sessionId === sessionId
            ? {
                ...page,
                events: [...prev.events, ...page.events],
              }
            : page,
        );
      } catch (err) {
        notify(
          'error',
          '获取轨迹失败',
          err instanceof Error ? err.message : String(err),
        );
      } finally {
        setLoadingTrace(false);
      }
    },
    [api, notify],
  );

  const handleCompleteTask = async (taskId: string) => {
    if (!api) return;
    setActionBusy(true);
    try {
      await api.completeTask(taskId);
      await Promise.all([refreshPlansAndWorktrees(), fetchSelectedDetail()]);
      notify('success', '已标记节点验收通过');
    } catch (err) {
      notify(
        'error',
        '操作失败',
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleMergeTask = async (taskId: string, mode: MergeWorktreeMode) => {
    if (!api) return;
    setActionBusy(true);
    try {
      const res = await api.mergeTask(taskId, {
        mode,
        deleteBranchAfterMerge: mode !== 'keep_branch',
      });
      await Promise.all([
        refreshPlansAndWorktrees(),
        fetchSelectedDetail(),
        refreshUsageReport(),
      ]);
      if (res.merged) {
        notify('success', `Worktree 合并成功 (${mode})`, res.message);
      } else {
        notify(
          'warn',
          '合并存在冲突',
          res.conflictFiles.length
            ? `冲突文件: ${res.conflictFiles.join(', ')}`
            : res.message,
        );
      }
    } catch (err) {
      notify(
        'error',
        '合并失败',
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleCancelPlan = async (planId: string) => {
    if (!api) return;
    setActionBusy(true);
    try {
      await api.cancelPlan(planId, {
        keepBranch: false,
        reason: 'Cancelled from AgentMesh Dashboard',
      });
      setCancelConfirmPlan(null);
      await Promise.all([refreshPlansAndWorktrees(), fetchSelectedDetail()]);
      notify('info', '已中止计划并回收资源');
    } catch (err) {
      notify(
        'error',
        '取消计划失败',
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleReworkSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const sessionId = selectedNodeSummary?.sessionId;
    if (!api || !sessionId || !reworkFeedback.trim()) return;
    setReworking(true);
    try {
      await api.continueSession(
        sessionId,
        {
          feedback: reworkFeedback.trim(),
          ...(reworkModelId ? { modelId: reworkModelId } : {}),
        },
        false,
      );
      setReworkFeedback('');
      await Promise.all([refreshPlansAndWorktrees(), fetchSelectedDetail()]);
      notify(
        'success',
        '已派发同会话返工',
        `session: ${sessionId.slice(0, 12)}`,
      );
    } catch (err) {
      notify(
        'error',
        '派发返工失败',
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setReworking(false);
    }
  };

  const models = quotasData?.models ?? [];

  return (
    <div className="space-y-4">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--color-foreground)]">
            任务中心、计划审批与实时日志
          </h1>
          <p className="mt-0.5 text-xs text-[var(--color-muted-foreground)]">
            当前审批策略：
            <span
              className={`ml-1 font-semibold ${
                approvalMode === 'manual'
                  ? 'text-[var(--color-warn)]'
                  : 'text-[var(--color-success)]'
              }`}
            >
              {approvalMode === 'manual'
                ? '人工审批（Manual）'
                : '全自动执行（Auto）'}
            </span>
            ，可在顶栏随时切换
          </p>
        </div>

        <button
          type="button"
          onClick={() => setNewPlanOpen(true)}
          className="am-btn am-btn-primary h-8 px-3.5"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          新建 DAG 执行计划
        </button>
      </div>

      {/* TIER 1: PENDING APPROVAL SPOTLIGHT */}
      {pendingPlans.length > 0 ? (
        <section
          aria-labelledby="pending-approvals-title"
          className="space-y-2.5"
        >
          <div className="flex items-center gap-2">
            <ShieldAlert
              className="h-4 w-4 text-[var(--color-warn)]"
              aria-hidden="true"
            />
            <h2
              id="pending-approvals-title"
              className="text-[13px] font-semibold text-[var(--color-warn)]"
            >
              待审批执行计划（{pendingPlans.length}）— 核对节点模型、工作区与预算后放行
            </h2>
          </div>

          <div className="space-y-3">
            {pendingPlans.map((plan) => (
              <PendingApprovalCard
                key={plan.planId}
                plan={plan}
                models={models}
                workspaces={workspaces}
                onDone={async () => {
                  await Promise.all([
                    refreshPlansAndWorktrees(),
                    fetchSelectedDetail(),
                  ]);
                }}
              />
            ))}
          </div>
        </section>
      ) : null}

      {/* TIER 2: PLAN LIST + DAG & NODE INSPECTOR */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Left: Execution Plans List */}
        <section className="am-panel flex flex-col rounded-xl p-4 xl:col-span-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-[13px] font-semibold text-[var(--color-foreground)]">
              <ListChecks
                className="h-4 w-4 text-[var(--color-info)]"
                aria-hidden="true"
              />
              执行计划（{filteredPlans.length}）
            </h2>
          </div>

          <div
            className="mt-2.5 flex flex-wrap gap-1"
            role="group"
            aria-label="按计划状态筛选"
          >
            {(
              [
                ['all', '全部'],
                ['pending_approval', '待审'],
                ['running', '运行中'],
                ['completed', '已完成'],
                ['failed', '失败'],
                ['cancelled', '已取消'],
              ] as const
            ).map(([st, label]) => {
              const count = statusCounts[st] ?? 0;
              const active = statusFilter === st;
              return (
                <button
                  key={st}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setStatusFilter(st)}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                    active
                      ? 'border-[var(--color-info-border)] bg-[var(--color-info-bg)] text-[var(--color-info)]'
                      : 'border-[var(--color-border-subtle)] bg-[var(--color-control)] text-[var(--color-muted-foreground)] hover:border-[var(--color-border)] hover:text-[var(--color-foreground)]'
                  }`}
                >
                  <span>{label}</span>
                  {count > 0 ? (
                    <span className="font-mono text-[10px] opacity-80 tabular-nums">
                      {count}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>

          <div className="mt-3 max-h-[540px] space-y-2 overflow-y-auto pr-1">
            {filteredPlans.length === 0 ? (
              <EmptyState
                compact
                icon={<ListChecks className="h-4 w-4" aria-hidden="true" />}
                title="暂无符合条件的执行计划"
              />
            ) : (
              filteredPlans.map((p) => {
                const selected = p.planId === selectedPlanId;
                const doneCount = p.nodes.filter(
                  (n) => n.status === 'completed',
                ).length;
                const progressPct =
                  p.nodes.length > 0
                    ? Math.round((doneCount / p.nodes.length) * 100)
                    : 0;
                const totTok =
                  p.totalUsage.inputTokens + p.totalUsage.outputTokens;

                return (
                  <button
                    key={p.planId}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setSelectedPlanId(p.planId)}
                    className={`w-full rounded-lg border p-3 text-left transition-colors ${
                      selected
                        ? 'border-[var(--color-info-border)] bg-[var(--color-card-elevated)] shadow-[inset_2px_0_0_var(--color-info)]'
                        : 'border-[var(--color-border-subtle)] bg-[var(--color-inset)] hover:border-[var(--color-border)] hover:bg-[var(--color-control)]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="line-clamp-1 text-xs font-semibold text-[var(--color-foreground)]">
                        {p.title}
                      </span>
                      <PlanTaskStatusBadge status={p.status} />
                    </div>

                    {/* Mini progress track */}
                    <div className="mt-2 h-1 overflow-hidden rounded-full bg-white/[0.06]">
                      <div
                        className={`h-full rounded-full ${
                          p.status === 'failed'
                            ? 'bg-[var(--color-danger)]'
                            : p.status === 'completed'
                              ? 'bg-[var(--color-success)]'
                              : 'bg-[var(--color-info)]'
                        }`}
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>

                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-[var(--color-secondary-foreground)] tabular-nums">
                      <span>
                        {doneCount}/{p.nodes.length} 节点 · {p.approvalMode}
                      </span>
                      <span>
                        {totTok > 0 ? `${formatTokens(totTok)} tok` : ''}
                        {totTok > 0 && p.totalUsage.estimatedCost !== undefined
                          ? ' · '
                          : ''}
                        {p.totalUsage.estimatedCost !== undefined
                          ? formatCost(
                              p.totalUsage.estimatedCost,
                              p.totalUsage.costUnit,
                            )
                          : ''}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[11px] text-[var(--color-muted-foreground)]">
                      <span className="min-w-0 truncate">{p.planId}</span>
                      <span className="shrink-0">
                        {formatRelativeTime(p.updatedAt)}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Right: Selected Plan DAG + Node Inspector */}
        <section className="am-panel rounded-xl p-4 xl:col-span-8">
          {!selectedPlanSummary ? (
            <div className="flex h-full min-h-[360px] items-center justify-center">
              <EmptyState
                icon={<GitBranch className="h-4 w-4" aria-hidden="true" />}
                title="尚未选择执行计划"
                description="选择左侧计划以检视 DAG 依赖拓扑、节点交接包与 Diff，或直接新建 DAG 执行计划。"
                action={
                  <button
                    type="button"
                    onClick={() => setNewPlanOpen(true)}
                    className="am-btn am-btn-primary h-8 px-3.5"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    新建 DAG 执行计划
                  </button>
                }
              />
            </div>
          ) : (
            <div className="space-y-4">
              {/* Plan Header */}
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--color-foreground)]">
                      {selectedPlanSummary.title}
                    </h2>
                    <PlanTaskStatusBadge status={selectedPlanSummary.status} />
                    <ToneBadge tone="neutral" className="font-mono">
                      {selectedPlanSummary.approvalMode}
                    </ToneBadge>
                  </div>
                  {planDetail?.description ? (
                    <p className="mt-1 text-xs text-[var(--color-secondary-foreground)]">
                      {planDetail.description}
                    </p>
                  ) : null}
                  <div className="mt-1.5 flex flex-wrap items-center gap-3 font-mono text-[11.5px] text-[var(--color-muted-foreground)] tabular-nums">
                    <span>ID: {selectedPlanSummary.planId}</span>
                    <span>
                      Tokens:{' '}
                      {formatTokens(
                        selectedPlanSummary.totalUsage.inputTokens +
                          selectedPlanSummary.totalUsage.outputTokens,
                      )}
                    </span>
                    {selectedPlanSummary.totalUsage.estimatedCost !==
                    undefined ? (
                      <span className="text-[var(--color-success)]">
                        费用:{' '}
                        {formatCost(
                          selectedPlanSummary.totalUsage.estimatedCost,
                          selectedPlanSummary.totalUsage.costUnit,
                        )}
                      </span>
                    ) : null}
                    <span>
                      耗时:{' '}
                      {formatDuration(selectedPlanSummary.totalUsage.durationMs)}
                    </span>
                  </div>
                </div>

                {selectedPlanSummary.status === 'running' ||
                selectedPlanSummary.status === 'queued' ? (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => setCancelConfirmPlan(selectedPlanSummary)}
                    className="am-btn am-btn-danger-soft h-8 px-3"
                  >
                    <Square className="h-3 w-3" aria-hidden="true" />
                    中止整个计划
                  </button>
                ) : null}
              </div>

              {/* Precision DAG Canvas */}
              <DagGraph
                nodes={planDetail?.plan.nodes ?? selectedPlanSummary.nodes}
                selectedNodeId={selectedNodeId}
                onSelectNode={(n) => {
                  setSelectedNodeId(n.nodeId);
                  setTraceOpen(false);
                  setTracePage(null);
                }}
              />

              {/* Selected Node Inspector */}
              {selectedNodeSummary ? (
                <div className="am-inset rounded-xl p-4 text-xs">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[13.5px] font-semibold text-[var(--color-foreground)]">
                          {selectedNodeSummary.nodeId}
                        </span>
                        {selectedNodeSummary.title ? (
                          <span className="text-[var(--color-secondary-foreground)]">
                            — {selectedNodeSummary.title}
                          </span>
                        ) : null}
                        <PlanTaskStatusBadge status={selectedNodeSummary.status} />
                      </div>
                      <div className="mt-1.5 flex flex-wrap gap-3 font-mono text-[11.5px] text-[var(--color-muted-foreground)]">
                        <span>
                          Worker: {selectedNodeSummary.workerId} /{' '}
                          <span className="text-[var(--color-info)]">
                            {selectedNodeSummary.modelId}
                          </span>
                        </span>
                        <span>Workspace: {selectedNodeSummary.workspaceId}</span>
                        {selectedNodeSummary.worktreeBranch ? (
                          <span className="text-[var(--color-success)]">
                            Branch: {selectedNodeSummary.worktreeBranch}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {/* Node Action Buttons */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      {selectedNodeSummary.status === 'needs_review' ? (
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() =>
                            void handleCompleteTask(selectedNodeSummary.taskId)
                          }
                          className="am-btn am-btn-primary h-7.5 px-2.5 text-[11.5px]"
                        >
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          标记验收通过
                        </button>
                      ) : null}

                      {selectedTaskRecord?.worktreePath &&
                      selectedNodeSummary.status !== 'running' &&
                      selectedNodeSummary.status !== 'pending_approval' ? (
                        <>
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() =>
                              void handleMergeTask(
                                selectedNodeSummary.taskId,
                                'squash',
                              )
                            }
                            className="am-btn h-7.5 border-[var(--color-success-border)] bg-[var(--color-success-bg)] px-2.5 text-[11.5px] text-[var(--color-success)] hover:bg-emerald-500/20"
                          >
                            <GitMerge className="h-3 w-3" aria-hidden="true" />
                            Squash 合并
                          </button>
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() =>
                              void handleMergeTask(
                                selectedNodeSummary.taskId,
                                'merge',
                              )
                            }
                            className="am-btn am-btn-secondary h-7.5 px-2.5 text-[11.5px]"
                          >
                            Merge
                          </button>
                        </>
                      ) : null}

                      {selectedNodeSummary.sessionId ? (
                        <button
                          type="button"
                          aria-expanded={traceOpen}
                          onClick={() => {
                            const next = !traceOpen;
                            setTraceOpen(next);
                            if (next && selectedNodeSummary.sessionId) {
                              void loadTrace(
                                selectedNodeSummary.sessionId,
                                traceOnlyErrors,
                              );
                            }
                          }}
                          className="am-btn am-btn-secondary h-7.5 px-2.5 text-[11.5px] text-[var(--color-info)]"
                        >
                          <ScrollText className="h-3 w-3" aria-hidden="true" />
                          {traceOpen ? '收起轨迹' : '查看轨迹'}
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {/* Goal & Constraints */}
                  {selectedTaskRecord ? (
                    <div className="mt-3 space-y-2 rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-card)] p-3">
                      <div>
                        <span className="text-[11px] font-medium uppercase tracking-wider text-[var(--color-muted-foreground)]">
                          任务目标
                        </span>
                        <p className="mt-1 whitespace-pre-wrap leading-relaxed text-[var(--color-foreground)]">
                          {selectedTaskRecord.goal}
                        </p>
                      </div>
                      {selectedTaskRecord.routingReason ? (
                        <p className="text-[11.5px] text-[var(--color-info)]">
                          选型理由：{selectedTaskRecord.routingReason}
                        </p>
                      ) : null}
                      {selectedTaskRecord.verifyCommands.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          <span className="text-[11px] text-[var(--color-muted-foreground)]">
                            验收命令：
                          </span>
                          {selectedTaskRecord.verifyCommands.map((cmd, idx) => (
                            <code
                              key={idx}
                              className="rounded border border-[var(--color-border-subtle)] bg-[var(--color-inset)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-secondary-foreground)]"
                            >
                              {cmd}
                            </code>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {selectedNodeSummary.error ? (
                    <div
                      role="alert"
                      className="mt-2.5 flex items-start gap-2 rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] p-2.5 text-[var(--color-danger)]"
                    >
                      <AlertCircle
                        className="mt-0.5 h-4 w-4 shrink-0"
                        aria-hidden="true"
                      />
                      <span className="wrap-anywhere">
                        {selectedNodeSummary.error}
                      </span>
                    </div>
                  ) : null}

                  {/* Structured Task Result Packet */}
                  {loadingResult ? (
                    <div className="mt-3 flex items-center gap-2 text-[var(--color-muted-foreground)]">
                      <Loader2
                        className="h-3.5 w-3.5 animate-spin"
                        aria-hidden="true"
                      />
                      加载交接包...
                    </div>
                  ) : taskResult ? (
                    <div className="mt-3 space-y-3 border-t border-[var(--color-border-subtle)] pt-3">
                      <div>
                        <div className="text-[11.5px] font-medium text-[var(--color-secondary-foreground)]">
                          副 Agent 交接摘要
                        </div>
                        <p className="mt-1 whitespace-pre-wrap rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-card)] p-2.5 leading-relaxed text-[var(--color-foreground)]">
                          {taskResult.summary || '（无文字摘要）'}
                        </p>
                      </div>

                      {taskResult.changedFiles.length > 0 ? (
                        <div>
                          <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--color-secondary-foreground)]">
                            <FileDiff
                              className="h-3.5 w-3.5 text-[var(--color-success)]"
                              aria-hidden="true"
                            />
                            改动文件（{taskResult.changedFiles.length}）
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {taskResult.changedFiles.map((f) => (
                              <span
                                key={f}
                                className="rounded-md border border-[var(--color-border)] bg-[var(--color-card)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-success)]"
                              >
                                {f}
                              </span>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      {taskResult.diffPreview ? (
                        <div>
                          <div className="mb-1.5 text-[11.5px] font-medium text-[var(--color-secondary-foreground)]">
                            Diff 预览
                          </div>
                          <pre className="max-h-56 overflow-auto rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] p-2.5 font-mono text-[11px] leading-relaxed">
                            {taskResult.diffPreview.split('\n').map((line, i) => (
                              <div
                                key={i}
                                className={`px-1 ${
                                  line.startsWith('+') && !line.startsWith('+++')
                                    ? 'bg-emerald-500/[0.08] text-[var(--color-success)]'
                                    : line.startsWith('-') &&
                                        !line.startsWith('---')
                                      ? 'bg-rose-500/[0.08] text-[var(--color-danger)]'
                                      : line.startsWith('@@')
                                        ? 'text-[var(--color-info)]'
                                        : 'text-[var(--color-muted-foreground)]'
                                }`}
                              >
                                {line || ' '}
                              </div>
                            ))}
                          </pre>
                        </div>
                      ) : null}

                      {taskResult.verifyResults.length > 0 ? (
                        <div className="space-y-1.5">
                          <div className="text-[11.5px] font-medium text-[var(--color-secondary-foreground)]">
                            验收命令结果
                          </div>
                          {taskResult.verifyResults.map((vr, idx) => (
                            <div
                              key={idx}
                              className={`rounded-lg border p-2.5 font-mono text-[11px] ${
                                vr.passed
                                  ? 'border-[var(--color-success-border)] bg-[var(--color-success-bg)] text-[var(--color-success)]'
                                  : 'border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] text-[var(--color-danger)]'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="flex items-center gap-1.5">
                                  {vr.passed ? (
                                    <CheckCircle2
                                      className="h-3.5 w-3.5 shrink-0"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <XCircle
                                      className="h-3.5 w-3.5 shrink-0"
                                      aria-hidden="true"
                                    />
                                  )}
                                  {vr.command}
                                </span>
                                <span className="shrink-0 tabular-nums">
                                  exit {vr.exitCode} ·{' '}
                                  {formatDuration(vr.durationMs)}
                                </span>
                              </div>
                              {!vr.passed && (vr.stderr || vr.stdout) ? (
                                <pre className="mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap text-[var(--color-foreground)]/85">
                                  {vr.stderr || vr.stdout}
                                </pre>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Same-Session Rework Form */}
                  {selectedNodeSummary.sessionId &&
                  (selectedNodeSummary.status === 'needs_review' ||
                    selectedNodeSummary.status === 'completed' ||
                    selectedNodeSummary.status === 'failed') ? (
                    <form
                      onSubmit={handleReworkSubmit}
                      className="mt-3 space-y-2 border-t border-[var(--color-border-subtle)] pt-3"
                    >
                      <label
                        htmlFor="rework-feedback-input"
                        className="flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--color-secondary-foreground)]"
                      >
                        <MessageSquarePlus
                          className="h-3.5 w-3.5 text-[var(--color-info)]"
                          aria-hidden="true"
                        />
                        同会话追问 / 返工（复用原 Session 与 Worktree）
                      </label>
                      <div className="flex flex-wrap gap-2">
                        <input
                          id="rework-feedback-input"
                          type="text"
                          value={reworkFeedback}
                          onChange={(e) => setReworkFeedback(e.target.value)}
                          placeholder="输入具体修改意见或补充验收要求..."
                          className="am-input min-w-[220px] flex-1 px-3 py-1.5 text-xs"
                        />
                        <select
                          value={reworkModelId}
                          onChange={(e) => setReworkModelId(e.target.value)}
                          aria-label="返工可选切换模型"
                          className="am-input w-auto px-2.5 py-1.5 font-mono text-[11.5px]"
                        >
                          <option value="">沿用原模型</option>
                          {models
                            .filter((m) => m.allowed)
                            .map((m) => (
                              <option
                                key={`${m.snapshot.workerId}-${m.snapshot.providerId}-${m.snapshot.modelId}`}
                                value={m.snapshot.modelId}
                              >
                                {m.snapshot.modelId} ({m.snapshot.providerId})
                              </option>
                            ))}
                        </select>
                        <button
                          type="submit"
                          disabled={reworking || !reworkFeedback.trim()}
                          className="am-btn h-8 bg-[var(--color-info)] px-3 text-xs font-semibold text-[#09090b] hover:opacity-90"
                        >
                          <Send className="h-3 w-3" aria-hidden="true" />
                          {reworking ? '派发中...' : '发送返工'}
                        </button>
                      </div>
                    </form>
                  ) : null}

                  {/* On-demand Session Trace Drawer */}
                  {traceOpen && selectedNodeSummary.sessionId ? (
                    <div className="mt-3 space-y-2 border-t border-[var(--color-border-subtle)] pt-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[11.5px] text-[var(--color-secondary-foreground)] tabular-nums">
                          执行轨迹（{tracePage?.events.length ?? 0}/
                          {tracePage?.totalCount ?? 0}）
                        </span>
                        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-[var(--color-secondary-foreground)]">
                          <input
                            type="checkbox"
                            checked={traceOnlyErrors}
                            onChange={(e) => {
                              const next = e.target.checked;
                              setTraceOnlyErrors(next);
                              if (selectedNodeSummary.sessionId) {
                                void loadTrace(
                                  selectedNodeSummary.sessionId,
                                  next,
                                );
                              }
                            }}
                            className="accent-rose-400"
                          />
                          仅看错误事件
                        </label>
                      </div>
                      <div className="max-h-52 space-y-1 overflow-y-auto rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] p-2 font-mono text-[11px] tabular-nums">
                        {loadingTrace && !tracePage ? (
                          <div className="p-3 text-center text-[var(--color-muted-foreground)]">
                            加载轨迹中...
                          </div>
                        ) : !tracePage || tracePage.events.length === 0 ? (
                          <div className="p-3 text-center text-[var(--color-muted-foreground)]">
                            暂无轨迹记录
                          </div>
                        ) : (
                          tracePage.events.map((ev) => (
                            <div
                              key={`${ev.seq}-${ev.timestamp}`}
                              className={`rounded px-2 py-1 ${
                                ev.isError
                                  ? 'border-l-2 border-[var(--color-danger)] bg-[var(--color-danger-bg)] text-[var(--color-danger)]'
                                  : 'text-[var(--color-secondary-foreground)]'
                              }`}
                            >
                              <span className="mr-2 text-[var(--color-faint-foreground)]">
                                #{ev.seq}
                              </span>
                              <span className="mr-2 text-[var(--color-info)]">
                                [{ev.kind}
                                {ev.toolName ? `:${ev.toolName}` : ''}]
                              </span>
                              <span className="wrap-anywhere">{ev.summary}</span>
                            </div>
                          ))
                        )}
                      </div>
                      {tracePage?.hasMore &&
                      tracePage.nextCursor !== undefined ? (
                        <button
                          type="button"
                          disabled={loadingTrace}
                          onClick={() =>
                            selectedNodeSummary.sessionId &&
                            void loadTrace(
                              selectedNodeSummary.sessionId,
                              traceOnlyErrors,
                              tracePage.nextCursor,
                            )
                          }
                          className="am-btn am-btn-secondary h-7 px-3 text-[11px]"
                        >
                          加载更多轨迹
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </section>
      </div>

      {/* TIER 3: LIVE WS LOG STREAM + DAILY USAGE REPORT */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <LiveLogPanel filterPlanId={selectedPlanId} />
        <UsageReportPanel />
      </div>

      {/* NEW PLAN MODAL */}
      <NewPlanModal
        open={newPlanOpen}
        models={models}
        workspaces={workspaces}
        onClose={() => setNewPlanOpen(false)}
        onSubmitted={async (created) => {
          await refreshPlansAndWorktrees();
          setSelectedPlanId(created.planId);
          setNewPlanOpen(false);
          notify(
            created.status === 'pending_approval' ? 'warn' : 'success',
            created.status === 'pending_approval'
              ? '计划已提交，等待审批'
              : '计划已提交并开始调度',
            created.title,
          );
        }}
      />

      {/* CANCEL PLAN CONFIRMATION DIALOG */}
      <ConfirmDialog
        open={Boolean(cancelConfirmPlan)}
        title={`中止执行计划「${cancelConfirmPlan?.title ?? ''}」？`}
        description="中止后将立刻终止正在运行的副 Agent 子进程并清理关联的临时 Git Worktree，此操作不可撤销。"
        confirmLabel="确认中止计划"
        cancelLabel="继续运行"
        busy={actionBusy}
        onCancel={() => setCancelConfirmPlan(null)}
        onConfirm={() => {
          if (cancelConfirmPlan) {
            void handleCancelPlan(cancelConfirmPlan.planId);
          }
        }}
      />
    </div>
  );
}

/* ============================================================================
 * Pending Approval Spotlight Card
 * ========================================================================== */

function PendingApprovalCard({
  plan,
  models,
  workspaces,
  onDone,
}: {
  readonly plan: PlanStatusResponse;
  readonly models: readonly FilteredModelDecision[];
  readonly workspaces: readonly Workspace[];
  readonly onDone: () => Promise<void>;
}) {
  const { api, notify } = useDaemon();
  const [expanded, setExpanded] = useState(true);
  const [detail, setDetail] = useState<PlanDetailResponse | null>(null);
  const [overrides, setOverrides] = useState<
    Record<string, ApprovePlanNodeOverride>
  >({});
  const [rejectDrawerOpen, setRejectDrawerOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [violations, setViolations] = useState<readonly NodeViolationSummary[]>(
    [],
  );

  useEffect(() => {
    if (!api) return;
    let active = true;
    void api
      .getPlanDetail(plan.planId)
      .then((d) => {
        if (active) setDetail(d);
      })
      .catch(() => {
        // Fallback to summary nodes
      });
    return () => {
      active = false;
    };
  }, [api, plan.planId]);

  const tasksByNodeId = useMemo(
    () => new Map((detail?.tasks ?? []).map((t) => [t.nodeId, t])),
    [detail],
  );

  const dirtySummary = useMemo(() => {
    let fields = 0;
    const nodeFlags: Record<
      string,
      { model: boolean; workspace: boolean; budget: boolean }
    > = {};
    for (const node of plan.nodes) {
      const ov = overrides[node.nodeId];
      const task = tasksByNodeId.get(node.nodeId);
      const modelChanged = Boolean(ov?.modelId && ov.modelId !== node.modelId);
      const wsChanged = Boolean(
        ov?.workspaceId && ov.workspaceId !== node.workspaceId,
      );
      const origCost = task?.budgetCap?.maxCost;
      const nextCost = ov && 'budgetCap' in ov ? ov.budgetCap?.maxCost : origCost;
      const budgetChanged = nextCost !== origCost;
      if (modelChanged) fields += 1;
      if (wsChanged) fields += 1;
      if (budgetChanged) fields += 1;
      nodeFlags[node.nodeId] = {
        model: modelChanged,
        workspace: wsChanged,
        budget: budgetChanged,
      };
    }
    return { fields, nodeFlags };
  }, [overrides, plan.nodes, tasksByNodeId]);

  const updateNodeOverride = (
    nodeId: string,
    patch: Partial<ApprovePlanNodeOverride>,
  ) => {
    setOverrides((prev) => ({
      ...prev,
      [nodeId]: {
        ...(prev[nodeId] ?? {}),
        ...patch,
      },
    }));
  };

  const handleApprove = async () => {
    if (!api) return;
    setErrorMsg(null);
    setViolations([]);
    setSubmitting(true);
    try {
      await api.approvePlan(plan.planId, overrides);
      notify('success', '执行计划已批准并进入调度', plan.title);
      await onDone();
    } catch (err) {
      if (err instanceof DaemonApiError) {
        setErrorMsg(err.message);
        if (err.nodeViolations) {
          setViolations(err.nodeViolations);
        }
      } else {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleReject = async () => {
    if (!api) return;
    setErrorMsg(null);
    setSubmitting(true);
    try {
      await api.rejectPlan(
        plan.planId,
        rejectReason.trim() || 'Rejected by user in dashboard',
      );
      notify('info', '已拒绝该执行计划', plan.title);
      await onDone();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="am-approval-spotlight rounded-xl p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 items-center gap-2 text-left"
        >
          {expanded ? (
            <ChevronDown
              className="h-4 w-4 shrink-0 text-[var(--color-warn)]"
              aria-hidden="true"
            />
          ) : (
            <ChevronRight
              className="h-4 w-4 shrink-0 text-[var(--color-warn)]"
              aria-hidden="true"
            />
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <ToneBadge tone="warn" className="font-mono">
                ▲ {plan.nodes.length} 节点待审
              </ToneBadge>
              <span className="text-[14px] font-semibold text-[var(--color-foreground)]">
                {plan.title}
              </span>
              {dirtySummary.fields > 0 ? (
                <ToneBadge tone="info" className="font-mono">
                  已覆写 {dirtySummary.fields} 项
                </ToneBadge>
              ) : null}
            </div>
            <p className="mt-1 flex items-center gap-1.5 font-mono text-[11px] text-[var(--color-muted-foreground)]">
              <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
              提交于 {formatRelativeTime(plan.createdAt)} · {plan.planId}
            </p>
          </div>
        </button>

        {/* Spatially Separated Actions (Zero-Misclick Reject Flow) */}
        <div className="flex flex-wrap items-center gap-2">
          {dirtySummary.fields > 0 ? (
            <button
              type="button"
              disabled={submitting}
              onClick={() => setOverrides({})}
              className="am-btn am-btn-ghost h-8 px-2.5 text-[11.5px]"
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />
              重置覆写
            </button>
          ) : null}

          <button
            type="button"
            disabled={submitting}
            aria-expanded={rejectDrawerOpen}
            onClick={() => setRejectDrawerOpen((v) => !v)}
            className="am-btn am-btn-danger-soft h-8 px-3"
          >
            拒绝计划
          </button>

          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleApprove()}
            className="am-btn am-btn-primary h-8 px-4"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {dirtySummary.fields > 0
              ? `批准并执行（含 ${dirtySummary.fields} 处覆写）`
              : '批准并执行'}
          </button>
        </div>
      </div>

      {/* Inline Rejection Confirmation Drawer */}
      {rejectDrawerOpen ? (
        <div className="mt-3 flex flex-wrap items-end gap-2.5 rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] p-3">
          <div className="min-w-[220px] flex-1">
            <label
              htmlFor={`reject-reason-${plan.planId}`}
              className="mb-1 block text-[11.5px] font-medium text-[var(--color-danger)]"
            >
              拒绝原因（可选，将反馈给主 Agent）
            </label>
            <input
              id={`reject-reason-${plan.planId}`}
              type="text"
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setRejectDrawerOpen(false);
              }}
              placeholder="如：请改用低价模型并拆分为更小改动..."
              className="am-input h-8 px-2.5 text-xs"
            />
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={submitting}
              onClick={() => setRejectDrawerOpen(false)}
              className="am-btn am-btn-secondary h-8 px-3"
            >
              取消
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleReject()}
              className="am-btn am-btn-danger-solid h-8 px-3.5"
            >
              确认拒绝计划
            </button>
          </div>
        </div>
      ) : null}

      {expanded ? (
        <div className="mt-3.5 space-y-2.5">
          {plan.nodes.map((node: PlanNodeSummary) => {
            const task = tasksByNodeId.get(node.nodeId);
            const ov = overrides[node.nodeId];
            const flags = dirtySummary.nodeFlags[node.nodeId] ?? {
              model: false,
              workspace: false,
              budget: false,
            };
            const currentModelId = ov?.modelId ?? node.modelId;
            const currentWorkspaceId = ov?.workspaceId ?? node.workspaceId;
            const fieldBase = `appr-${plan.planId}-${node.nodeId}`;

            return (
              <div
                key={node.taskId}
                className="am-inset rounded-lg p-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded border border-[var(--color-info-border)] bg-[var(--color-info-bg)] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--color-info)]">
                      {node.nodeId}
                    </span>
                    <span className="font-medium text-[var(--color-foreground)]">
                      {node.title || task?.goal.slice(0, 60) || node.nodeId}
                    </span>
                    <ToneBadge tone="neutral" className="font-mono">
                      {node.taskType}
                    </ToneBadge>
                    {node.dependsOn.length > 0 ? (
                      <span className="font-mono text-[11px] text-[var(--color-muted-foreground)]">
                        依赖: {node.dependsOn.join(', ')}
                      </span>
                    ) : null}
                  </div>
                </div>

                {task?.goal ? (
                  <p className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--color-secondary-foreground)]">
                    目标：{task.goal}
                  </p>
                ) : null}

                <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div>
                    <label
                      htmlFor={`${fieldBase}-model`}
                      className="mb-1 flex items-center justify-between text-[11px] text-[var(--color-muted-foreground)]"
                    >
                      <span>执行模型</span>
                      {flags.model ? (
                        <span className="font-mono text-[10px] text-[var(--color-info)]">
                          已覆写
                        </span>
                      ) : null}
                    </label>
                    <select
                      id={`${fieldBase}-model`}
                      value={currentModelId}
                      onChange={(e) => {
                        const chosenId = e.target.value;
                        const matched = models.find(
                          (m) => m.snapshot.modelId === chosenId,
                        );
                        updateNodeOverride(node.nodeId, {
                          modelId: chosenId,
                          ...(matched
                            ? {
                                workerId: matched.snapshot.workerId,
                                providerId: matched.snapshot.providerId,
                              }
                            : {}),
                        });
                      }}
                      className={`am-input h-8 px-2.5 font-mono text-[11.5px] ${
                        flags.model ? 'border-[var(--color-info-border)]' : ''
                      }`}
                    >
                      {!models.some(
                        (m) => m.snapshot.modelId === currentModelId,
                      ) ? (
                        <option value={currentModelId}>{currentModelId}</option>
                      ) : null}
                      {models.map((m) => (
                        <option
                          key={`${m.snapshot.workerId}::${m.snapshot.providerId}::${m.snapshot.modelId}`}
                          value={m.snapshot.modelId}
                        >
                          {m.snapshot.modelId} ({m.snapshot.capabilities.costTier}
                          {m.allowed ? '' : ' · 规则受限'})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor={`${fieldBase}-ws`}
                      className="mb-1 flex items-center justify-between text-[11px] text-[var(--color-muted-foreground)]"
                    >
                      <span>工作区</span>
                      {flags.workspace ? (
                        <span className="font-mono text-[10px] text-[var(--color-info)]">
                          已覆写
                        </span>
                      ) : null}
                    </label>
                    <select
                      id={`${fieldBase}-ws`}
                      value={currentWorkspaceId}
                      onChange={(e) =>
                        updateNodeOverride(node.nodeId, {
                          workspaceId: e.target.value,
                        })
                      }
                      className={`am-input h-8 px-2.5 font-mono text-[11.5px] ${
                        flags.workspace
                          ? 'border-[var(--color-info-border)]'
                          : ''
                      }`}
                    >
                      {!workspaces.some((w) => w.id === currentWorkspaceId) ? (
                        <option value={currentWorkspaceId}>
                          {currentWorkspaceId}
                        </option>
                      ) : null}
                      {workspaces.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.name} ({w.id})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor={`${fieldBase}-cap`}
                      className="mb-1 flex items-center justify-between text-[11px] text-[var(--color-muted-foreground)]"
                    >
                      <span>单节点费用上限 (CNY)</span>
                      {flags.budget ? (
                        <span className="font-mono text-[10px] text-[var(--color-info)]">
                          已覆写
                        </span>
                      ) : null}
                    </label>
                    <input
                      id={`${fieldBase}-cap`}
                      type="number"
                      step="0.5"
                      min="0.1"
                      value={
                        ov && 'budgetCap' in ov
                          ? ov.budgetCap?.maxCost !== undefined
                            ? String(ov.budgetCap.maxCost)
                            : ''
                          : task?.budgetCap?.maxCost !== undefined
                            ? String(task.budgetCap.maxCost)
                            : ''
                      }
                      onChange={(e) => {
                        const raw = e.target.value.trim();
                        if (!raw) {
                          updateNodeOverride(node.nodeId, {
                            budgetCap: undefined,
                          });
                          return;
                        }
                        const num = Number(raw);
                        if (Number.isFinite(num) && num > 0) {
                          updateNodeOverride(node.nodeId, {
                            budgetCap: {
                              ...(task?.budgetCap ?? { currency: 'CNY' }),
                              maxCost: num,
                              currency: task?.budgetCap?.currency ?? 'CNY',
                            },
                          });
                        }
                      }}
                      placeholder="沿用规则默认"
                      className={`am-input h-8 px-2.5 font-mono text-[11.5px] ${
                        flags.budget ? 'border-[var(--color-info-border)]' : ''
                      }`}
                    />
                  </div>
                </div>
              </div>
            );
          })}

          {errorMsg ? (
            <div
              role="alert"
              className="rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] p-3 text-xs text-[var(--color-danger)]"
            >
              <div className="font-semibold">{errorMsg}</div>
              {violations.length > 0 ? (
                <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[11.5px] text-[var(--color-foreground)]/90">
                  {violations.map((nv) => (
                    <li key={`${nv.nodeId}-${nv.modelId}`}>
                      节点 <code className="font-mono">{nv.nodeId}</code>（模型{' '}
                      <code className="font-mono">{nv.modelId}</code>）：
                      {nv.violations
                        .map((v) => `[${v.ruleName}] ${v.reason}`)
                        .join('；')}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* ============================================================================
 * New Execution Plan Modal (Accessible Dialog)
 * ========================================================================== */

interface DraftNode {
  key: string;
  id: string;
  title: string;
  dependsOnText: string;
  workspaceId: string;
  workerId: string;
  modelId: string;
  taskType: TaskType;
  goal: string;
  verifyCmd: string;
}

function NewPlanModal({
  open,
  models,
  workspaces,
  onClose,
  onSubmitted,
}: {
  readonly open: boolean;
  readonly models: readonly FilteredModelDecision[];
  readonly workspaces: readonly Workspace[];
  readonly onClose: () => void;
  readonly onSubmitted: (plan: PlanStatusResponse) => Promise<void>;
}) {
  const { api } = useDaemon();
  const defaultWs = workspaces[0]?.id ?? '';
  const defaultModel =
    models.find((m) => m.allowed)?.snapshot ?? models[0]?.snapshot;

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [nodes, setNodes] = useState<DraftNode[]>([
    {
      key: 'draft-1',
      id: 'step-1',
      title: '任务节点 1',
      dependsOnText: '',
      workspaceId: defaultWs,
      workerId: defaultModel?.workerId ?? 'dsh-desktop',
      modelId: defaultModel?.modelId ?? 'deepseek-chat',
      taskType: 'coding',
      goal: '',
      verifyCmd: '',
    },
  ]);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setError(null);
      setNodes((prev) =>
        prev.map((n) => ({
          ...n,
          workspaceId: n.workspaceId || defaultWs,
        })),
      );
    }
  }, [open, defaultWs]);

  const addNode = () => {
    const nextIdx = nodes.length + 1;
    const prevId = nodes[nodes.length - 1]?.id ?? '';
    setNodes((prev) => [
      ...prev,
      {
        key: `draft-${Date.now()}-${nextIdx}`,
        id: `step-${nextIdx}`,
        title: `任务节点 ${nextIdx}`,
        dependsOnText: prevId,
        workspaceId: defaultWs,
        workerId: defaultModel?.workerId ?? 'dsh-desktop',
        modelId: defaultModel?.modelId ?? 'deepseek-chat',
        taskType: 'unit-test',
        goal: '',
        verifyCmd: '',
      },
    ]);
  };

  const updateNode = (key: string, patch: Partial<DraftNode>) => {
    setNodes((prev) =>
      prev.map((n) => (n.key === key ? { ...n, ...patch } : n)),
    );
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!api) return;
    setError(null);
    if (!title.trim()) {
      setError('请输入计划标题');
      return;
    }
    for (const n of nodes) {
      if (
        !n.id.trim() ||
        !n.workspaceId.trim() ||
        !n.modelId.trim() ||
        !n.goal.trim()
      ) {
        setError(`节点「${n.id || '?'}」缺少必填项（ID / 工作区 / 模型 / 目标）`);
        return;
      }
    }

    setSubmitting(true);
    try {
      const created = await api.submitPlan({
        title: title.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        nodes: nodes.map((n) => ({
          id: n.id.trim(),
          ...(n.title.trim() ? { title: n.title.trim() } : {}),
          dependsOn: n.dependsOnText
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          workspaceId: n.workspaceId.trim(),
          workerId: n.workerId.trim(),
          modelId: n.modelId.trim(),
          taskType: n.taskType,
          goal: n.goal.trim(),
          constraints: [],
          verifyCommands: n.verifyCmd.trim() ? [n.verifyCmd.trim()] : [],
        })),
      });
      await onSubmitted(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={submitting ? undefined : onClose}
      closable={!submitting}
      title="新建 DAG 执行计划"
      subtitle="按节点配置依赖关系、执行模型与 Git Worktree 隔离工作区"
      maxWidthClass="max-w-2xl"
    >
      <form onSubmit={handleSubmit} className="space-y-3.5 text-xs" noValidate>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="new-plan-title"
              className="mb-1 block text-[11.5px] font-medium text-[var(--color-secondary-foreground)]"
            >
              计划标题 *
            </label>
            <input
              id="new-plan-title"
              type="text"
              data-autofocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="如：重构路由模块并补充单测"
              className="am-input h-8.5 px-3 text-xs"
            />
          </div>
          <div>
            <label
              htmlFor="new-plan-desc"
              className="mb-1 block text-[11.5px] font-medium text-[var(--color-secondary-foreground)]"
            >
              计划说明（可选）
            </label>
            <input
              id="new-plan-desc"
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="补充本次执行背景..."
              className="am-input h-8.5 px-3 text-xs"
            />
          </div>
        </div>

        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="font-medium text-[var(--color-secondary-foreground)]">
              DAG 任务节点（{nodes.length}）
            </span>
            <button
              type="button"
              onClick={addNode}
              className="am-btn am-btn-secondary h-7 px-2.5 text-[11px] text-[var(--color-info)]"
            >
              <Plus className="h-3 w-3" aria-hidden="true" />
              追加节点
            </button>
          </div>

          {nodes.map((n, idx) => (
            <div
              key={n.key}
              className="am-inset space-y-2.5 rounded-lg p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[11.5px] font-semibold text-[var(--color-info)]">
                  节点 #{idx + 1}
                </span>
                {nodes.length > 1 ? (
                  <button
                    type="button"
                    onClick={() =>
                      setNodes((prev) => prev.filter((item) => item.key !== n.key))
                    }
                    className="am-btn am-btn-ghost h-6 px-2 text-[11px] text-[var(--color-danger)]"
                  >
                    移除
                  </button>
                ) : null}
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div>
                  <label
                    htmlFor={`${n.key}-id`}
                    className="mb-1 block text-[11px] text-[var(--color-muted-foreground)]"
                  >
                    节点 ID *
                  </label>
                  <input
                    id={`${n.key}-id`}
                    type="text"
                    value={n.id}
                    onChange={(e) => updateNode(n.key, { id: e.target.value })}
                    className="am-input h-8 px-2.5 font-mono text-[11.5px]"
                  />
                </div>
                <div>
                  <label
                    htmlFor={`${n.key}-title`}
                    className="mb-1 block text-[11px] text-[var(--color-muted-foreground)]"
                  >
                    节点标题
                  </label>
                  <input
                    id={`${n.key}-title`}
                    type="text"
                    value={n.title}
                    onChange={(e) => updateNode(n.key, { title: e.target.value })}
                    className="am-input h-8 px-2.5 text-[11.5px]"
                  />
                </div>
                <div>
                  <label
                    htmlFor={`${n.key}-deps`}
                    className="mb-1 block text-[11px] text-[var(--color-muted-foreground)]"
                  >
                    前置依赖（逗号分隔）
                  </label>
                  <input
                    id={`${n.key}-deps`}
                    type="text"
                    value={n.dependsOnText}
                    onChange={(e) =>
                      updateNode(n.key, { dependsOnText: e.target.value })
                    }
                    placeholder="step-1"
                    className="am-input h-8 px-2.5 font-mono text-[11.5px]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div>
                  <label
                    htmlFor={`${n.key}-ws`}
                    className="mb-1 block text-[11px] text-[var(--color-muted-foreground)]"
                  >
                    工作区 *
                  </label>
                  <select
                    id={`${n.key}-ws`}
                    value={n.workspaceId}
                    onChange={(e) =>
                      updateNode(n.key, { workspaceId: e.target.value })
                    }
                    className="am-input h-8 px-2 font-mono text-[11.5px]"
                  >
                    <option value="">选择工作区...</option>
                    {workspaces.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name} ({w.id})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label
                    htmlFor={`${n.key}-model`}
                    className="mb-1 block text-[11px] text-[var(--color-muted-foreground)]"
                  >
                    执行模型 *
                  </label>
                  <select
                    id={`${n.key}-model`}
                    value={n.modelId}
                    onChange={(e) => {
                      const mid = e.target.value;
                      const match = models.find(
                        (m) => m.snapshot.modelId === mid,
                      );
                      updateNode(n.key, {
                        modelId: mid,
                        ...(match
                          ? { workerId: match.snapshot.workerId }
                          : {}),
                      });
                    }}
                    className="am-input h-8 px-2 font-mono text-[11.5px]"
                  >
                    {models.map((m) => (
                      <option
                        key={`${m.snapshot.workerId}::${m.snapshot.providerId}::${m.snapshot.modelId}`}
                        value={m.snapshot.modelId}
                      >
                        {m.snapshot.modelId} ({m.snapshot.capabilities.costTier})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label
                    htmlFor={`${n.key}-type`}
                    className="mb-1 block text-[11px] text-[var(--color-muted-foreground)]"
                  >
                    任务类型
                  </label>
                  <select
                    id={`${n.key}-type`}
                    value={n.taskType}
                    onChange={(e) =>
                      updateNode(n.key, {
                        taskType: e.target.value as TaskType,
                      })
                    }
                    className="am-input h-8 px-2 font-mono text-[11.5px]"
                  >
                    {UI_TASK_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label
                  htmlFor={`${n.key}-goal`}
                  className="mb-1 block text-[11px] text-[var(--color-muted-foreground)]"
                >
                  任务目标与期望产出 *
                </label>
                <textarea
                  id={`${n.key}-goal`}
                  rows={2}
                  value={n.goal}
                  onChange={(e) => updateNode(n.key, { goal: e.target.value })}
                  placeholder="描述该节点需完成的代码改动与验收标准..."
                  className="am-input px-2.5 py-1.5 text-xs"
                />
              </div>

              <div>
                <label
                  htmlFor={`${n.key}-verify`}
                  className="mb-1 block text-[11px] text-[var(--color-muted-foreground)]"
                >
                  验收命令（可选）
                </label>
                <input
                  id={`${n.key}-verify`}
                  type="text"
                  value={n.verifyCmd}
                  onChange={(e) =>
                    updateNode(n.key, { verifyCmd: e.target.value })
                  }
                  placeholder="例如 bun run test"
                  className="am-input h-8 px-2.5 font-mono text-[11.5px]"
                />
              </div>
            </div>
          ))}
        </div>

        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] px-3 py-2 text-xs text-[var(--color-danger)]"
          >
            {error}
          </div>
        ) : null}

        <div className="flex justify-end gap-2 border-t border-[var(--color-border-subtle)] pt-3.5">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="am-btn am-btn-secondary h-8 px-3.5"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="am-btn am-btn-primary h-8 px-4"
          >
            {submitting ? '提交中...' : '提交执行计划'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
