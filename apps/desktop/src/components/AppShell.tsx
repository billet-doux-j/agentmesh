import { useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FolderGit2,
  Gauge,
  GitBranch,
  Info,
  Keyboard,
  Monitor,
  Plug,
  Power,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  SlidersHorizontal,
  Wifi,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import { useDaemon } from '../context/DaemonContext';
import type { NavTab } from '../lib/types';
import { Dialog, InlineConfirmButton } from './ui';

interface AppShellProps {
  readonly activeTab: NavTab;
  readonly onSelectTab: (tab: NavTab) => void;
  readonly onOpenConnection: () => void;
  readonly shortcutsOpen: boolean;
  readonly onToggleShortcuts: (open: boolean) => void;
  readonly children: ReactNode;
}

const SHORTCUT_ITEMS: ReadonlyArray<{
  readonly keys: readonly string[];
  readonly desc: string;
}> = [
  { keys: ['1'], desc: '切换至「额度与模型总览」' },
  { keys: ['2'], desc: '切换至「能力画像与规则」' },
  { keys: ['3'], desc: '切换至「工作区与隔离」' },
  { keys: ['4'], desc: '切换至「任务中心与审批」' },
  { keys: ['R'], desc: '强制刷新四路额度与计划状态' },
  { keys: ['Esc'], desc: '关闭当前弹窗或取消危险操作确认' },
  { keys: ['?'], desc: '打开 / 关闭快捷键面板' },
];

export function AppShell({
  activeTab,
  onSelectTab,
  onOpenConnection,
  shortcutsOpen,
  onToggleShortcuts,
  children,
}: AppShellProps) {
  const {
    connection,
    wsStatus,
    health,
    approvalMode,
    setApprovalMode,
    worktrees,
    plans,
    quotasLoading,
    refreshAll,
    toasts,
    dismissToast,
    isDesktopApp,
    desktopStatus,
    restartingDaemon,
    autostartBusy,
    restartManagedDaemon,
    toggleAutostart,
    testApprovalNotification,
    quitDesktop,
  } = useDaemon();

  const [trayOpen, setTrayOpen] = useState(false);

  const pendingApprovals = plans.filter(
    (p) => p.status === 'pending_approval',
  ).length;
  const activeWorktrees = worktrees.filter((w) => w.active).length;

  const navItems: ReadonlyArray<{
    readonly id: NavTab;
    readonly label: string;
    readonly shortcut: string;
    readonly icon: typeof Gauge;
    readonly alertCount?: number;
    readonly subtleCount?: string;
  }> = [
    {
      id: 'quotas',
      label: '额度与模型',
      shortcut: '1',
      icon: Gauge,
    },
    {
      id: 'rules',
      label: '画像与规则',
      shortcut: '2',
      icon: SlidersHorizontal,
    },
    {
      id: 'workspaces',
      label: '工作区与隔离',
      shortcut: '3',
      icon: FolderGit2,
      subtleCount: activeWorktrees > 0 ? String(activeWorktrees) : undefined,
    },
    {
      id: 'tasks',
      label: '任务与审批',
      shortcut: '4',
      icon: GitBranch,
      alertCount: pendingApprovals > 0 ? pendingApprovals : undefined,
    },
  ];

  const activeNav = navItems.find((i) => i.id === activeTab);

  const wsMeta =
    wsStatus === 'connected'
      ? {
          label: '实时流在线',
          dot: 'bg-[var(--color-success)]',
          text: 'text-[var(--color-success)]',
        }
      : wsStatus === 'reconnecting' || wsStatus === 'connecting'
        ? {
            label: wsStatus === 'reconnecting' ? '正在重连' : '连接中',
            dot: 'bg-[var(--color-warn)] am-pulse-dot',
            text: 'text-[var(--color-warn)]',
          }
        : {
            label: '未连接',
            dot: 'bg-[var(--color-faint-foreground)]',
            text: 'text-[var(--color-muted-foreground)]',
          };

  return (
    <div className="flex min-h-screen bg-[var(--color-background)] text-[var(--color-foreground)]">
      {/* Skip Link for Keyboard Users */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[70] focus:rounded-md focus:bg-[var(--color-accent)] focus:px-3 focus:py-1.5 focus:text-xs focus:font-semibold focus:text-[var(--color-on-accent)]"
      >
        跳至主内容区
      </a>

      {/* Left Precision Sidebar (244px) */}
      <aside className="sticky top-0 hidden h-screen w-[var(--shell-sidebar-width)] shrink-0 flex-col border-r border-[var(--color-border-subtle)] bg-[var(--color-sidebar)] lg:flex">
        {/* Brand Header */}
        <div className="flex h-12 items-center justify-between gap-2 border-b border-[var(--color-border-subtle)] px-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--color-border)] bg-[var(--color-card-elevated)] shadow-[var(--shadow-panel)]">
              <svg
                viewBox="0 0 24 24"
                className="h-4 w-4"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M5 18L12 5L19 18"
                  stroke="#38BDF8"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d="M7.5 14H16.5"
                  stroke="#10B981"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                />
                <circle cx="12" cy="5" r="2" fill="#34D399" />
              </svg>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-[13px] font-semibold tracking-[-0.015em] text-[var(--color-foreground)]">
                  AgentMesh
                </span>
                <span className="rounded border border-[var(--color-border-subtle)] bg-[var(--color-inset)] px-1.5 py-0.5 font-mono text-[10px] leading-none text-[var(--color-muted-foreground)]">
                  v{health?.version ?? '0.1.0'}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Primary Navigation */}
        <nav className="flex-1 space-y-0.5 p-2.5" aria-label="主导航">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => onSelectTab(item.id)}
                className={`group relative flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left transition-colors duration-[var(--duration-fast)] ${
                  active
                    ? 'bg-white/[0.06] text-[var(--color-foreground)] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                    : 'text-[var(--color-secondary-foreground)] hover:bg-white/[0.03] hover:text-[var(--color-foreground)]'
                }`}
              >
                {active ? (
                  <span
                    className="absolute top-2 bottom-2 left-0 w-[2.5px] rounded-r-full bg-[var(--color-accent)]"
                    aria-hidden="true"
                  />
                ) : null}
                <Icon
                  className={`h-4 w-4 shrink-0 transition-colors ${
                    active
                      ? 'text-[var(--color-accent)]'
                      : 'text-[var(--color-muted-foreground)] group-hover:text-[var(--color-secondary-foreground)]'
                  }`}
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">
                  {item.label}
                </span>

                {item.alertCount ? (
                  <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none text-[var(--color-warn)] tabular-nums">
                    {item.alertCount} 待审
                  </span>
                ) : item.subtleCount ? (
                  <span className="shrink-0 font-mono text-[11px] text-[var(--color-muted-foreground)] tabular-nums">
                    {item.subtleCount}
                  </span>
                ) : null}

                <kbd
                  className="am-kbd shrink-0 opacity-50 transition-opacity group-hover:opacity-100"
                  aria-hidden="true"
                >
                  {item.shortcut}
                </kbd>
              </button>
            );
          })}
        </nav>

        {/* Bottom System Status & Native Tauri Tray Controls */}
        <div className="space-y-2 border-t border-[var(--color-border-subtle)] p-2.5">
          {isDesktopApp ? (
            <div className="rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-card)]">
              <button
                type="button"
                aria-expanded={trayOpen}
                onClick={() => setTrayOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-[11.5px] text-[var(--color-secondary-foreground)] transition-colors hover:text-[var(--color-foreground)]"
              >
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <Monitor
                    className="h-3.5 w-3.5 text-[var(--color-success)]"
                    aria-hidden="true"
                  />
                  <span>
                    {desktopStatus?.daemon.managed ? '托盘托管 Daemon' : '外部 Daemon'}
                  </span>
                </span>
                {trayOpen ? (
                  <ChevronUp className="h-3.5 w-3.5 text-[var(--color-muted-foreground)]" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 text-[var(--color-muted-foreground)]" aria-hidden="true" />
                )}
              </button>

              {trayOpen ? (
                <div className="space-y-2 border-t border-[var(--color-border-subtle)] px-2.5 py-2.5">
                  <label className="flex cursor-pointer items-center justify-between gap-2 rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-inset)] px-2.5 py-1.5 text-[11px] text-[var(--color-secondary-foreground)]">
                    <span>开机自动启动</span>
                    <input
                      type="checkbox"
                      checked={Boolean(desktopStatus?.autostartEnabled)}
                      disabled={autostartBusy}
                      onChange={(e) => void toggleAutostart(e.target.checked)}
                      className="h-3.5 w-3.5 accent-emerald-500"
                    />
                  </label>

                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => void restartManagedDaemon()}
                      disabled={restartingDaemon}
                      title="优雅重启本地 Daemon"
                      className="am-btn am-btn-secondary h-7 px-2 text-[11px]"
                    >
                      <RotateCw
                        className={`h-3 w-3 ${
                          restartingDaemon
                            ? 'animate-spin text-[var(--color-info)]'
                            : ''
                        }`}
                        aria-hidden="true"
                      />
                      重启服务
                    </button>
                    <button
                      type="button"
                      onClick={() => void testApprovalNotification()}
                      title="发送测试 Windows 原生审批通知"
                      className="am-btn am-btn-secondary h-7 px-2 text-[11px]"
                    >
                      <Bell
                        className="h-3 w-3 text-[var(--color-warn)]"
                        aria-hidden="true"
                      />
                      测试通知
                    </button>
                  </div>

                  <div className="flex items-center justify-between pt-0.5 text-[11px] text-[var(--color-muted-foreground)]">
                    <span>关闭窗口最小化至托盘</span>
                    <InlineConfirmButton
                      onConfirm={quitDesktop}
                      triggerLabel="退出"
                      confirmLabel="确认退出"
                      ariaLabel="彻底退出桌面端并关闭托管 Daemon"
                      icon={<Power className="h-3 w-3" aria-hidden="true" />}
                      triggerClassName="am-btn am-btn-ghost h-6 px-1.5 text-[11px] text-[var(--color-muted-foreground)] hover:text-[var(--color-danger)]"
                    />
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Unified Daemon Connection Card */}
          <button
            type="button"
            onClick={onOpenConnection}
            className="group w-full rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-card)] p-2.5 text-left transition-colors hover:border-[var(--color-border-strong)] hover:bg-[var(--color-card-elevated)]"
          >
            <div className="flex items-center justify-between gap-2">
              <span
                className={`inline-flex items-center gap-1.5 text-[11.5px] font-medium ${wsMeta.text}`}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${wsMeta.dot}`}
                  aria-hidden="true"
                />
                {wsMeta.label}
              </span>
              <span className="font-mono text-[11px] text-[var(--color-muted-foreground)] tabular-nums">
                PID {health?.pid ?? '—'}
              </span>
            </div>
            <div className="mt-1 flex items-center justify-between gap-2">
              <span className="min-w-0 truncate font-mono text-[11px] text-[var(--color-muted-foreground)]">
                {connection?.baseUrl.replace(/^https?:\/\//, '') ?? '127.0.0.1:47821'}
              </span>
              <Plug
                className="h-3 w-3 shrink-0 text-[var(--color-muted-foreground)] transition-colors group-hover:text-[var(--color-foreground)]"
                aria-hidden="true"
              />
            </div>
          </button>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Crisp 48px Single-Row Command Bar */}
        <header className="sticky top-0 z-30 flex h-12 items-center justify-between gap-3 border-b border-[var(--color-border-subtle)] bg-[var(--color-background)]/92 px-4 backdrop-blur-sm lg:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            {/* Compact Responsive Nav (< lg) */}
            <nav className="flex items-center gap-1 lg:hidden" aria-label="紧凑导航">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectTab(item.id)}
                    title={item.label}
                    aria-label={item.label}
                    aria-current={active ? 'page' : undefined}
                    className={`relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
                      active
                        ? 'bg-white/[0.08] text-[var(--color-accent)]'
                        : 'text-[var(--color-muted-foreground)] hover:bg-white/[0.04] hover:text-[var(--color-foreground)]'
                    }`}
                  >
                    <Icon className="h-4 w-4" aria-hidden="true" />
                    {item.alertCount ? (
                      <span
                        className="absolute top-1 right-1 h-2 w-2 rounded-full bg-[var(--color-warn)]"
                        aria-hidden="true"
                      />
                    ) : null}
                  </button>
                );
              })}
            </nav>

            <div className="hidden min-w-0 items-center gap-2 sm:flex">
              <span className="truncate text-[13px] font-semibold tracking-[-0.01em] text-[var(--color-foreground)]">
                {activeNav?.label}
              </span>
            </div>

            {/* Show pending approval jump button ONLY when user is on another tab */}
            {pendingApprovals > 0 && activeTab !== 'tasks' ? (
              <button
                type="button"
                onClick={() => onSelectTab('tasks')}
                className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--color-warn)] transition-colors hover:bg-amber-500/20"
              >
                <span
                  className="am-pulse-dot h-1.5 w-1.5 rounded-full bg-[var(--color-warn)]"
                  aria-hidden="true"
                />
                {pendingApprovals} 个计划待审批
              </button>
            ) : null}
          </div>

          {/* Right Command Controls */}
          <div className="flex shrink-0 items-center gap-2">
            {/* Compact WS indicator on narrow screens */}
            <button
              type="button"
              onClick={onOpenConnection}
              title={`连接设置（${wsMeta.label}）`}
              aria-label={`连接设置，当前状态：${wsMeta.label}`}
              className="am-btn am-btn-secondary h-8 w-8 p-0 lg:hidden"
            >
              {wsStatus === 'connected' ? (
                <Wifi
                  className="h-3.5 w-3.5 text-[var(--color-success)]"
                  aria-hidden="true"
                />
              ) : (
                <WifiOff
                  className="h-3.5 w-3.5 text-[var(--color-warn)]"
                  aria-hidden="true"
                />
              )}
            </button>

            {/* Approval Strategy Segmented Control */}
            <div
              className="am-segmented"
              role="group"
              aria-label="全局审批策略切换"
            >
              <button
                type="button"
                aria-pressed={approvalMode === 'manual'}
                onClick={() => void setApprovalMode('manual')}
                disabled={!connection}
                className={`inline-flex h-6.5 items-center gap-1.5 rounded-md border px-2.5 text-[11.5px] font-medium transition-colors ${
                  approvalMode === 'manual'
                    ? 'border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] text-[var(--color-warn)]'
                    : 'border-transparent text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]'
                }`}
              >
                <ShieldAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>人工审批</span>
              </button>
              <button
                type="button"
                aria-pressed={approvalMode === 'auto'}
                onClick={() => void setApprovalMode('auto')}
                disabled={!connection}
                className={`inline-flex h-6.5 items-center gap-1.5 rounded-md border px-2.5 text-[11.5px] font-medium transition-colors ${
                  approvalMode === 'auto'
                    ? 'border-[var(--color-success-border)] bg-[var(--color-success-bg)] text-[var(--color-success)]'
                    : 'border-transparent text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]'
                }`}
              >
                <Zap className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>全自动</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => void refreshAll(true)}
              disabled={!connection || quotasLoading}
              title="强制刷新全部额度与状态 (快捷键 R)"
              className="am-btn am-btn-secondary h-8 px-2.5"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${
                  quotasLoading
                    ? 'animate-spin text-[var(--color-info)]'
                    : 'text-[var(--color-secondary-foreground)]'
                }`}
                aria-hidden="true"
              />
              <span className="hidden sm:inline">刷新</span>
              <kbd className="am-kbd hidden md:inline-flex" aria-hidden="true">
                R
              </kbd>
            </button>

            <button
              type="button"
              onClick={() => onToggleShortcuts(true)}
              title="键盘快捷键 (?)"
              aria-label="打开键盘快捷键说明"
              className="am-btn am-btn-ghost hidden h-8 w-8 p-0 sm:inline-flex"
            >
              <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* Active Page Canvas */}
        <main
          id="main-content"
          tabIndex={-1}
          className="mx-auto w-full max-w-[1520px] flex-1 p-4 focus:outline-none lg:p-5"
        >
          {children}
        </main>
      </div>

      {/* Live Toast Notifications (Errors stay persistent until closed) */}
      {toasts.length > 0 ? (
        <div
          className="pointer-events-none fixed right-4 bottom-4 z-[60] flex w-[340px] max-w-[calc(100vw-2rem)] flex-col gap-2"
          aria-live="polite"
          aria-relevant="additions text"
        >
          {toasts.map((t) => {
            const rail =
              t.kind === 'success'
                ? 'border-l-[var(--color-success)]'
                : t.kind === 'error'
                  ? 'border-l-[var(--color-danger)]'
                  : t.kind === 'warn'
                    ? 'border-l-[var(--color-warn)]'
                    : 'border-l-[var(--color-info)]';
            const iconColor =
              t.kind === 'success'
                ? 'text-[var(--color-success)]'
                : t.kind === 'error'
                  ? 'text-[var(--color-danger)]'
                  : t.kind === 'warn'
                    ? 'text-[var(--color-warn)]'
                    : 'text-[var(--color-info)]';
            const Icon =
              t.kind === 'success'
                ? CheckCircle2
                : t.kind === 'error'
                  ? ShieldAlert
                  : t.kind === 'warn'
                    ? AlertTriangle
                    : Info;
            return (
              <div
                key={t.id}
                role={t.kind === 'error' ? 'alert' : 'status'}
                className={`am-panel-elevated pointer-events-auto flex items-start gap-2.5 rounded-lg border-l-[3px] p-3 ${rail}`}
              >
                <Icon
                  className={`mt-0.5 h-4 w-4 shrink-0 ${iconColor}`}
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold text-[var(--color-foreground)]">
                    {t.title}
                  </p>
                  {t.detail ? (
                    <p className="wrap-anywhere mt-0.5 text-[11.5px] leading-snug text-[var(--color-secondary-foreground)]">
                      {t.detail}
                    </p>
                  ) : null}
                </div>
                <button
                  type="button"
                  onClick={() => dismissToast(t.id)}
                  aria-label="关闭通知"
                  className="am-btn am-btn-ghost h-6 w-6 shrink-0 p-0 text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Keyboard Shortcuts Help Dialog */}
      <Dialog
        open={shortcutsOpen}
        onClose={() => onToggleShortcuts(false)}
        title="键盘快捷键"
        subtitle="在非文本输入焦点下随时可用，兼容中文 IME 输入"
        maxWidthClass="max-w-md"
        icon={
          <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--color-border)] bg-[var(--color-control)] text-[var(--color-info)]">
            <Keyboard className="h-4 w-4" aria-hidden="true" />
          </div>
        }
      >
        <div className="divide-y divide-[var(--color-border-subtle)]">
          {SHORTCUT_ITEMS.map((item) => (
            <div
              key={item.desc}
              className="flex items-center justify-between gap-4 py-2.5 text-xs"
            >
              <span className="text-[var(--color-secondary-foreground)]">
                {item.desc}
              </span>
              <div className="flex items-center gap-1">
                {item.keys.map((k) => (
                  <kbd key={k} className="am-kbd px-1.5">
                    {k}
                  </kbd>
                ))}
              </div>
            </div>
          ))}
        </div>
      </Dialog>

      {/* Screen-reader live status region */}
      <span className="sr-only" role="status" aria-atomic="true">
        Daemon 状态：{wsMeta.label}，当前审批策略：
        {approvalMode === 'manual' ? '人工审批' : '全自动'}
        {pendingApprovals > 0 ? `，共有 ${pendingApprovals} 个待审批计划` : ''}
      </span>
    </div>
  );
}
