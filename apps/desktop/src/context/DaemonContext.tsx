import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AgentMeshApiClient, DaemonApiError } from '../lib/api';
import {
  clearStoredConnection,
  deriveWsUrl,
  fetchTauriDaemonConnection,
  normalizeBaseUrl,
  resolveInitialConnection,
  saveConnection,
  type DaemonConnectionConfig,
} from '../lib/connection';
import {
  invokeGetDesktopStatus,
  invokeNotifyPendingApproval,
  invokeQuitDesktopApp,
  invokeRestartDaemon,
  invokeSetAutostartEnabled,
  invokeSyncTrayState,
  isTauriDesktop,
  subscribeDesktopEvents,
  type DesktopShellStatus,
} from '../lib/tauri-bridge';
import type {
  ApprovalMode,
  AuthorizedRoot,
  BudgetPolicyRecord,
  DaemonHealth,
  DaemonWsEvent,
  ListWorkersAndQuotasOutput,
  ModelCapabilityProfile,
  PlanStatusResponse,
  RoutingRule,
  TaskType,
  UsageReportResult,
  Workspace,
  WorktreeInfo,
} from '../lib/types';

export type WsConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting';

export interface ToastItem {
  readonly id: string;
  readonly kind: 'success' | 'error' | 'info' | 'warn';
  readonly title: string;
  readonly detail?: string;
}

export interface DaemonContextValue {
  readonly connection: DaemonConnectionConfig | null;
  readonly bootstrapping: boolean;
  readonly api: AgentMeshApiClient | null;
  readonly authError: string | null;
  readonly wsStatus: WsConnectionStatus;
  readonly health: DaemonHealth | null;
  readonly approvalMode: ApprovalMode;
  readonly quotasData: ListWorkersAndQuotasOutput | null;
  readonly quotasLoading: boolean;
  readonly profiles: readonly ModelCapabilityProfile[];
  readonly rules: readonly RoutingRule[];
  readonly budgets: readonly BudgetPolicyRecord[];
  readonly usageReport: UsageReportResult | null;
  readonly usageDays: number;
  readonly workspaces: readonly Workspace[];
  readonly authorizedRoots: readonly AuthorizedRoot[];
  readonly worktrees: readonly WorktreeInfo[];
  readonly plans: readonly PlanStatusResponse[];
  readonly events: readonly DaemonWsEvent[];
  readonly streamPaused: boolean;
  readonly toasts: readonly ToastItem[];
  readonly isDesktopApp: boolean;
  readonly desktopStatus: DesktopShellStatus | null;
  readonly restartingDaemon: boolean;
  readonly autostartBusy: boolean;
  connect(config: DaemonConnectionConfig, persist?: boolean): Promise<boolean>;
  disconnect(): void;
  setApprovalMode(mode: ApprovalMode): Promise<void>;
  refreshAll(forceQuotaRefresh?: boolean): Promise<void>;
  refreshQuotas(opts?: { refresh?: boolean; taskType?: TaskType }): Promise<void>;
  refreshRulesAndProfiles(): Promise<void>;
  refreshWorkspaces(rescan?: boolean): Promise<void>;
  refreshPlansAndWorktrees(): Promise<void>;
  refreshUsageReport(days?: number): Promise<void>;
  refreshDesktopStatus(): Promise<void>;
  restartManagedDaemon(): Promise<void>;
  toggleAutostart(enabled: boolean): Promise<void>;
  testApprovalNotification(): Promise<void>;
  quitDesktop(): Promise<void>;
  toggleStreamPaused(): void;
  clearEvents(): void;
  notify(kind: ToastItem['kind'], title: string, detail?: string): void;
  dismissToast(id: string): void;
}

const DaemonContext = createContext<DaemonContextValue | null>(null);

const MAX_EVENTS = 500;

export function DaemonProvider({ children }: { children: ReactNode }) {
  const [connection, setConnection] = useState<DaemonConnectionConfig | null>(
    null,
  );
  const [bootstrapping, setBootstrapping] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>('disconnected');
  const [health, setHealth] = useState<DaemonHealth | null>(null);
  const [approvalMode, setApprovalModeState] = useState<ApprovalMode>('manual');

  const [quotasData, setQuotasData] =
    useState<ListWorkersAndQuotasOutput | null>(null);
  const [quotasLoading, setQuotasLoading] = useState(false);
  const [profiles, setProfiles] = useState<ModelCapabilityProfile[]>([]);
  const [rules, setRules] = useState<RoutingRule[]>([]);
  const [budgets, setBudgets] = useState<BudgetPolicyRecord[]>([]);
  const [usageReport, setUsageReport] = useState<UsageReportResult | null>(null);
  const [usageDays, setUsageDays] = useState(14);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [authorizedRoots, setAuthorizedRoots] = useState<AuthorizedRoot[]>([]);
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const [plans, setPlans] = useState<PlanStatusResponse[]>([]);

  const [events, setEvents] = useState<DaemonWsEvent[]>([]);
  const [streamPaused, setStreamPaused] = useState(false);
  const streamPausedRef = useRef(false);
  const lastSeqRef = useRef<number>(0);

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const isDesktopApp = useMemo(() => isTauriDesktop(), []);
  const [desktopStatus, setDesktopStatus] = useState<DesktopShellStatus | null>(
    null,
  );
  const [restartingDaemon, setRestartingDaemon] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const notifiedPlanIdsRef = useRef<Set<string>>(new Set());

  const pendingApprovalsCount = useMemo(
    () => plans.filter((p) => p.status === 'pending_approval').length,
    [plans],
  );

  const api = useMemo(
    () => (connection ? new AgentMeshApiClient(connection) : null),
    [connection],
  );
  const apiRef = useRef<AgentMeshApiClient | null>(null);
  apiRef.current = api;
  const usageDaysRef = useRef(usageDays);
  usageDaysRef.current = usageDays;

  const notify = useCallback(
    (kind: ToastItem['kind'], title: string, detail?: string) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setToasts((prev) => [...prev.slice(-4), { id, kind, title, detail }]);
      // Persistent errors stay until dismissed (WCAG persistent-errors);
      // non-critical confirmations auto-dismiss after 4.5s.
      if (kind !== 'error') {
        window.setTimeout(() => {
          setToasts((prev) => prev.filter((t) => t.id !== id));
        }, 4500);
      }
    },
    [],
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const handleApiError = useCallback(
    (err: unknown, silent = false) => {
      if (err instanceof DaemonApiError && err.status === 401) {
        setAuthError('令牌已过期或无效，请重新输入最新的 daemon.runtime.json');
        setWsStatus('disconnected');
        return;
      }
      if (!silent) {
        const msg = err instanceof Error ? err.message : String(err);
        notify('error', '请求失败', msg);
      }
    },
    [notify],
  );

  const refreshQuotas = useCallback(
    async (opts: { refresh?: boolean; taskType?: TaskType } = {}) => {
      const client = apiRef.current;
      if (!client) return;
      setQuotasLoading(true);
      try {
        const data = await client.getWorkersAndQuotas(opts);
        setQuotasData(data);
        setAuthError(null);
      } catch (err) {
        handleApiError(err);
      } finally {
        setQuotasLoading(false);
      }
    },
    [handleApiError],
  );

  const refreshRulesAndProfiles = useCallback(async () => {
    const client = apiRef.current;
    if (!client) return;
    try {
      const [r, p, b] = await Promise.all([
        client.getRules(),
        client.getProfiles(),
        client.getBudgets(),
      ]);
      setRules(r);
      setProfiles(p);
      setBudgets(b);
    } catch (err) {
      handleApiError(err, true);
    }
  }, [handleApiError]);

  const refreshWorkspaces = useCallback(
    async (rescan = false) => {
      const client = apiRef.current;
      if (!client) return;
      try {
        const [wsList, roots, wts] = await Promise.all([
          client.getWorkspaces({ rescan }),
          client.getAuthorizedRoots(),
          client.getWorktrees(),
        ]);
        setWorkspaces(wsList);
        setAuthorizedRoots(roots);
        setWorktrees(wts);
      } catch (err) {
        handleApiError(err, !rescan);
      }
    },
    [handleApiError],
  );

  const refreshPlansAndWorktrees = useCallback(async () => {
    const client = apiRef.current;
    if (!client) return;
    try {
      const [planList, wts] = await Promise.all([
        client.getPlans(),
        client.getWorktrees(),
      ]);
      setPlans(planList);
      setWorktrees(wts);
    } catch (err) {
      handleApiError(err, true);
    }
  }, [handleApiError]);

  const refreshUsageReport = useCallback(
    async (days?: number) => {
      const client = apiRef.current;
      if (!client) return;
      const targetDays = days ?? usageDaysRef.current;
      if (days !== undefined) {
        setUsageDays(days);
      }
      try {
        const report = await client.getUsageReport(targetDays, 30);
        setUsageReport(report);
      } catch (err) {
        handleApiError(err, true);
      }
    },
    [handleApiError],
  );

  const refreshAll = useCallback(
    async (forceQuotaRefresh = false) => {
      const client = apiRef.current;
      if (!client) return;
      try {
        const h = await client.getHealth();
        setHealth(h);
        setApprovalModeState(h.approvalMode);
        setAuthError(null);
      } catch (err) {
        handleApiError(err);
        return;
      }

      await Promise.all([
        refreshQuotas({ refresh: forceQuotaRefresh }),
        refreshRulesAndProfiles(),
        refreshWorkspaces(false),
        refreshPlansAndWorktrees(),
        refreshUsageReport(),
      ]);
    },
    [
      handleApiError,
      refreshPlansAndWorktrees,
      refreshQuotas,
      refreshRulesAndProfiles,
      refreshUsageReport,
      refreshWorkspaces,
    ],
  );

  const connect = useCallback(
    async (config: DaemonConnectionConfig, persist = false): Promise<boolean> => {
      const probeClient = new AgentMeshApiClient(config);
      try {
        const h = await probeClient.getHealth();
        saveConnection(config, persist);
        lastSeqRef.current = 0;
        setEvents([]);
        setHealth(h);
        setApprovalModeState(h.approvalMode);
        setAuthError(null);
        setConnection(config);
        notify('success', '已连接到 AgentMesh Daemon', `${config.baseUrl} · v${h.version}`);
        return true;
      } catch (err) {
        const msg =
          err instanceof DaemonApiError && err.status === 401
            ? 'Bearer Token 校验失败（401 Unauthorized）'
            : err instanceof Error
              ? err.message
              : String(err);
        setAuthError(msg);
        return false;
      }
    },
    [notify],
  );

  const disconnect = useCallback(() => {
    clearStoredConnection();
    setConnection(null);
    setHealth(null);
    setWsStatus('disconnected');
    setAuthError(null);
    lastSeqRef.current = 0;
  }, []);

  const setApprovalMode = useCallback(
    async (mode: ApprovalMode) => {
      const client = apiRef.current;
      if (!client) return;
      try {
        const res = await client.setApprovalMode(mode);
        setApprovalModeState(res.mode);
        notify(
          'info',
          res.mode === 'auto' ? '已切换为全自动执行模式' : '已切换为人工审批模式',
          res.mode === 'auto'
            ? '通过硬规则校验的执行计划将自动调度'
            : '所有新提交的执行计划将挂起等待人工审批',
        );
      } catch (err) {
        handleApiError(err);
      }
    },
    [handleApiError, notify],
  );

  const toggleStreamPaused = useCallback(() => {
    setStreamPaused((prev) => {
      const next = !prev;
      streamPausedRef.current = next;
      return next;
    });
  }, []);

  const clearEvents = useCallback(() => {
    setEvents([]);
  }, []);

  const refreshDesktopStatus = useCallback(async () => {
    if (!isDesktopApp) return;
    try {
      const status = await invokeGetDesktopStatus();
      if (status) {
        setDesktopStatus(status);
      }
    } catch {
      // Non-fatal
    }
  }, [isDesktopApp]);

  const restartManagedDaemon = useCallback(async () => {
    if (!isDesktopApp) return;
    setRestartingDaemon(true);
    try {
      const rt = await invokeRestartDaemon();
      if (rt?.baseUrl && rt.token) {
        const baseUrl = normalizeBaseUrl(rt.baseUrl);
        const nextCfg: DaemonConnectionConfig = {
          baseUrl,
          wsUrl: deriveWsUrl(baseUrl),
          token: rt.token,
          source: 'tauri',
        };
        saveConnection(nextCfg, false);
        lastSeqRef.current = 0;
        setEvents([]);
        setAuthError(null);
        setConnection(nextCfg);
        await refreshDesktopStatus();
        notify(
          'success',
          '本地 Daemon 已重启',
          `${baseUrl} · PID ${rt.pid ?? '—'}`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      notify('error', '重启 Daemon 失败', msg);
    } finally {
      setRestartingDaemon(false);
    }
  }, [isDesktopApp, notify, refreshDesktopStatus]);

  const toggleAutostart = useCallback(
    async (enabled: boolean) => {
      if (!isDesktopApp) return;
      setAutostartBusy(true);
      try {
        const confirmed = await invokeSetAutostartEnabled(enabled);
        setDesktopStatus((prev) =>
          prev ? { ...prev, autostartEnabled: confirmed } : prev,
        );
        notify(
          'info',
          confirmed ? '已开启开机自动启动' : '已关闭开机自动启动',
          confirmed ? 'Windows 登录时将自动静默驻留托盘并拉起 Daemon' : undefined,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        notify('error', '切换开机自启失败', msg);
      } finally {
        setAutostartBusy(false);
      }
    },
    [isDesktopApp, notify],
  );

  const testApprovalNotification = useCallback(async () => {
    if (!isDesktopApp) return;
    const sent = await invokeNotifyPendingApproval({
      planId: 'test-notification',
      title: '测试审批通知 · AgentMesh 原生系统通知已就绪',
      nodeCount: Math.max(1, pendingApprovalsCount),
      detail: '当主 Agent 提交待审批执行计划时，将自动弹出此 Windows 通知。',
    });
    if (sent) {
      notify('info', '已发送原生桌面通知', '请查看 Windows 右下角通知中心');
    } else {
      notify('warn', '原生通知未能弹出', '请检查 Windows 系统通知权限设置');
    }
  }, [isDesktopApp, notify, pendingApprovalsCount]);

  const quitDesktop = useCallback(async () => {
    if (!isDesktopApp) return;
    await invokeQuitDesktopApp();
  }, [isDesktopApp]);

  // Cold-start connection discovery
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const initial = await resolveInitialConnection();
        if (!active) return;
        if (initial) {
          const probe = new AgentMeshApiClient(initial);
          try {
            const h = await probe.getHealth();
            if (!active) return;
            setHealth(h);
            setApprovalModeState(h.approvalMode);
            setConnection(initial);
            setAuthError(null);
          } catch (err) {
            if (!active) return;
            if (err instanceof DaemonApiError && err.status === 401) {
              setAuthError('保存的令牌已失效，请重新粘贴 daemon.runtime.json');
            } else {
              setAuthError('无法连接到本地 Daemon，请确认 agentmesh-daemon 已启动');
            }
          }
        }
        if (active && isDesktopApp) {
          const status = await invokeGetDesktopStatus().catch(() => null);
          if (active && status) {
            setDesktopStatus(status);
          }
        }
      } finally {
        if (active) {
          setBootstrapping(false);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [isDesktopApp]);

  // Sync Windows system tray checkmarks, pending approval counter, and tooltip
  useEffect(() => {
    if (!isDesktopApp) return;
    void invokeSyncTrayState({
      approvalMode,
      pendingApprovals: pendingApprovalsCount,
    });
  }, [isDesktopApp, approvalMode, pendingApprovalsCount]);

  // Subscribe to native Tauri tray/shell events (daemon restart, mode toggle, autostart toggle)
  useEffect(() => {
    if (!isDesktopApp) return;
    let disposed = false;
    let cleanup: (() => void) | null = null;

    void subscribeDesktopEvents({
      onApprovalModeChanged: (mode) => {
        if (disposed) return;
        setApprovalModeState(mode);
      },
      onAutostartChanged: (enabled) => {
        if (disposed) return;
        setDesktopStatus((prev) =>
          prev ? { ...prev, autostartEnabled: enabled } : prev,
        );
      },
      onDaemonRestarted: (payload) => {
        if (disposed) return;
        if (!payload.ok) {
          notify('error', '托盘重启 Daemon 失败', payload.error);
          return;
        }
        void (async () => {
          const fresh = await fetchTauriDaemonConnection();
          if (disposed) return;
          if (fresh) {
            lastSeqRef.current = 0;
            setEvents([]);
            setAuthError(null);
            setConnection(fresh);
            await refreshDesktopStatus();
            notify(
              'success',
              '本地 Daemon 已重启并重连',
              `${fresh.baseUrl} · PID ${payload.pid ?? '—'}`,
            );
          }
        })();
      },
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        cleanup = fn;
      }
    });

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [isDesktopApp, notify, refreshDesktopStatus]);

  // Load all slices once connected
  useEffect(() => {
    if (!connection) return;
    void refreshAll(false);
  }, [connection, refreshAll]);

  // Persistent WebSocket telemetry stream with reconnect & sinceSeq replay
  useEffect(() => {
    if (!connection) {
      setWsStatus('disconnected');
      return;
    }

    let disposed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let retryAttempt = 0;

    const pushEvents = (incoming: readonly DaemonWsEvent[]) => {
      if (incoming.length === 0) return;
      for (const e of incoming) {
        if (typeof e.seq === 'number' && e.seq > lastSeqRef.current) {
          lastSeqRef.current = e.seq;
        }
      }
      if (streamPausedRef.current) return;
      setEvents((prev) => {
        const existingSeqs = new Set(prev.map((e) => e.seq));
        const merged = [...prev];
        for (const item of incoming) {
          if (!existingSeqs.has(item.seq)) {
            merged.push(item);
            existingSeqs.add(item.seq);
          }
        }
        return merged.length > MAX_EVENTS
          ? merged.slice(merged.length - MAX_EVENTS)
          : merged;
      });
    };

    const reactToEvent = (ev: DaemonWsEvent) => {
      switch (ev.type) {
        case 'approval_mode.changed': {
          const mode = ev.payload?.mode;
          if (mode === 'manual' || mode === 'auto') {
            setApprovalModeState(mode);
          }
          break;
        }
        case 'plan.created':
        case 'plan.updated': {
          const plan = ev.payload?.plan as PlanStatusResponse | undefined;
          if (plan?.planId) {
            setPlans((prev) => {
              const idx = prev.findIndex((p) => p.planId === plan.planId);
              if (idx === -1) return [plan, ...prev];
              const copy = [...prev];
              copy[idx] = plan;
              return copy;
            });
            if (ev.type === 'plan.created' && plan.status === 'pending_approval') {
              notify('warn', '收到待审批执行计划', plan.title);
              if (isDesktopApp && !notifiedPlanIdsRef.current.has(plan.planId)) {
                notifiedPlanIdsRef.current.add(plan.planId);
                void invokeNotifyPendingApproval({
                  planId: plan.planId,
                  title: plan.title,
                  nodeCount: plan.nodes.length,
                  detail: `计划 ID: ${plan.planId} · 共 ${plan.nodes.length} 个子任务等待审批`,
                });
              }
            }
          } else {
            void refreshPlansAndWorktrees();
          }
          break;
        }
        case 'plan.approved':
        case 'plan.rejected':
        case 'plan.cancelled':
        case 'task.status':
        case 'task.merged':
          void refreshPlansAndWorktrees();
          break;
        case 'task.completed':
          void refreshPlansAndWorktrees();
          void refreshUsageReport();
          break;
        case 'rules.updated':
        case 'profiles.updated':
        case 'budgets.updated':
          void refreshRulesAndProfiles();
          void refreshQuotas({ refresh: false });
          break;
        case 'workspaces.updated':
          void refreshWorkspaces(false);
          break;
        default:
          break;
      }
    };

    const openSocket = () => {
      if (disposed) return;
      setWsStatus(retryAttempt === 0 ? 'connecting' : 'reconnecting');

      const params = new URLSearchParams({ token: connection.token });
      if (lastSeqRef.current > 0) {
        params.set('sinceSeq', String(lastSeqRef.current));
      }
      const url = `${connection.wsUrl}?${params.toString()}`;
      const socket = new WebSocket(url);
      ws = socket;

      // IMPORTANT: attach `message` listener immediately before `open` so the
      // initial `hello` frame from core-daemon is never dropped.
      socket.addEventListener('message', (msg) => {
        try {
          const parsed = JSON.parse(String(msg.data)) as {
            type?: string;
            seq?: number;
            timestamp?: string;
            payload?: Record<string, unknown>;
          };
          if (parsed.type === 'hello') {
            const payload = parsed.payload ?? {};
            const mode = payload.approvalMode;
            if (mode === 'manual' || mode === 'auto') {
              setApprovalModeState(mode);
            }
            const recent = Array.isArray(payload.recentEvents)
              ? (payload.recentEvents as DaemonWsEvent[])
              : [];
            pushEvents(recent);
            return;
          }
          if (parsed.type === 'pong') {
            return;
          }
          if (
            typeof parsed.seq === 'number' &&
            typeof parsed.type === 'string' &&
            typeof parsed.timestamp === 'string'
          ) {
            const daemonEvent: DaemonWsEvent = {
              seq: parsed.seq,
              type: parsed.type,
              timestamp: parsed.timestamp,
              payload: parsed.payload ?? {},
            };
            pushEvents([daemonEvent]);
            reactToEvent(daemonEvent);
          }
        } catch {
          // Ignore malformed WS payloads
        }
      });

      socket.addEventListener('open', () => {
        if (disposed) return;
        retryAttempt = 0;
        setWsStatus('connected');
        if (pingTimer !== null) window.clearInterval(pingTimer);
        pingTimer = window.setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(JSON.stringify({ type: 'ping' }));
            } catch {
              // Ignore
            }
          }
        }, 25_000);
      });

      socket.addEventListener('close', () => {
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (disposed) return;
        setWsStatus('reconnecting');
        retryAttempt += 1;
        const delayMs = Math.min(10_000, 1000 * Math.pow(1.6, retryAttempt - 1));
        reconnectTimer = window.setTimeout(openSocket, delayMs);
      });

      socket.addEventListener('error', () => {
        // Close event handles reconnect cleanly
      });
    };

    openSocket();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (ws) {
        try {
          ws.close();
        } catch {
          // Ignore
        }
      }
    };
  }, [
    connection,
    isDesktopApp,
    notify,
    refreshPlansAndWorktrees,
    refreshQuotas,
    refreshRulesAndProfiles,
    refreshUsageReport,
    refreshWorkspaces,
  ]);

  const value: DaemonContextValue = {
    connection,
    bootstrapping,
    api,
    authError,
    wsStatus,
    health,
    approvalMode,
    quotasData,
    quotasLoading,
    profiles,
    rules,
    budgets,
    usageReport,
    usageDays,
    workspaces,
    authorizedRoots,
    worktrees,
    plans,
    events,
    streamPaused,
    toasts,
    isDesktopApp,
    desktopStatus,
    restartingDaemon,
    autostartBusy,
    connect,
    disconnect,
    setApprovalMode,
    refreshAll,
    refreshQuotas,
    refreshRulesAndProfiles,
    refreshWorkspaces,
    refreshPlansAndWorktrees,
    refreshUsageReport,
    refreshDesktopStatus,
    restartManagedDaemon,
    toggleAutostart,
    testApprovalNotification,
    quitDesktop,
    toggleStreamPaused,
    clearEvents,
    notify,
    dismissToast,
  };

  return (
    <DaemonContext.Provider value={value}>{children}</DaemonContext.Provider>
  );
}

export function useDaemon(): DaemonContextValue {
  const ctx = useContext(DaemonContext);
  if (!ctx) {
    throw new Error('useDaemon must be used within DaemonProvider');
  }
  return ctx;
}
