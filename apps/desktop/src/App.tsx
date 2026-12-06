import { useEffect, useState } from 'react';
import { Loader2, Plug } from 'lucide-react';
import { AppShell } from './components/AppShell';
import { ConnectionModal } from './components/ConnectionModal';
import { EmptyState } from './components/ui';
import { DaemonProvider, useDaemon } from './context/DaemonContext';
import { subscribeDesktopEvents } from './lib/tauri-bridge';
import type { NavTab } from './lib/types';
import { QuotasPage } from './pages/QuotasPage';
import { RulesPage } from './pages/RulesPage';
import { TasksPage } from './pages/TasksPage';
import { WorkspacesPage } from './pages/WorkspacesPage';

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function DashboardWorkspace() {
  const {
    connection,
    bootstrapping,
    authError,
    connect,
    isDesktopApp,
    quotasLoading,
    refreshAll,
  } = useDaemon();
  const [activeTab, setActiveTab] = useState<NavTab>('quotas');
  const [connectionModalOpen, setConnectionModalOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  // Listen to native system tray navigation commands (e.g. "查看待审批计划")
  useEffect(() => {
    if (!isDesktopApp) return;
    let disposed = false;
    let cleanup: (() => void) | null = null;
    void subscribeDesktopEvents({
      onNavigate: (tab) => {
        if (!disposed) {
          setActiveTab(tab);
        }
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
  }, [isDesktopApp]);

  // Global desktop keyboard shortcuts (1-4 switch pages, R refreshes, ? opens help)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditableElement(e.target)) return;
      if (document.querySelector('[role="dialog"]')) return;

      if (e.key === '1') {
        e.preventDefault();
        setActiveTab('quotas');
      } else if (e.key === '2') {
        e.preventDefault();
        setActiveTab('rules');
      } else if (e.key === '3') {
        e.preventDefault();
        setActiveTab('workspaces');
      } else if (e.key === '4') {
        e.preventDefault();
        setActiveTab('tasks');
      } else if ((e.key === 'r' || e.key === 'R') && connection && !quotasLoading) {
        e.preventDefault();
        void refreshAll(true);
      } else if (e.key === '?') {
        e.preventDefault();
        setShortcutsOpen((prev) => !prev);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [connection, quotasLoading, refreshAll]);

  const mustShowConnect = !bootstrapping && (!connection || Boolean(authError));

  if (bootstrapping) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-[var(--color-background)] text-[var(--color-secondary-foreground)]">
        <Loader2
          className="h-6 w-6 animate-spin text-[var(--color-accent)]"
          aria-hidden="true"
        />
        <p className="mt-3 text-xs text-[var(--color-muted-foreground)]">
          正在探测本地 AgentMesh Daemon...
        </p>
      </div>
    );
  }

  return (
    <>
      <AppShell
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        onOpenConnection={() => setConnectionModalOpen(true)}
        shortcutsOpen={shortcutsOpen}
        onToggleShortcuts={setShortcutsOpen}
      >
        {!connection ? (
          <div className="mx-auto mt-16 max-w-lg">
            <EmptyState
              icon={<Plug className="h-4 w-4" aria-hidden="true" />}
              title="尚未连接到本地 AgentMesh Daemon"
              description="请先启动本地 Daemon（agentmesh-daemon），然后粘贴 ~/.agentmesh/daemon.runtime.json 完成回环鉴权连接。"
              action={
                <button
                  type="button"
                  onClick={() => setConnectionModalOpen(true)}
                  className="am-btn am-btn-primary h-8 px-4"
                >
                  配置 Daemon 连接
                </button>
              }
            />
          </div>
        ) : activeTab === 'quotas' ? (
          <QuotasPage onNavigate={setActiveTab} />
        ) : activeTab === 'rules' ? (
          <RulesPage />
        ) : activeTab === 'workspaces' ? (
          <WorkspacesPage />
        ) : (
          <TasksPage />
        )}
      </AppShell>

      <ConnectionModal
        open={mustShowConnect || connectionModalOpen}
        closable={Boolean(connection) && !authError}
        initialBaseUrl={connection?.baseUrl}
        errorMessage={authError}
        onConnect={connect}
        onClose={() => setConnectionModalOpen(false)}
      />
    </>
  );
}

export function App() {
  return (
    <DaemonProvider>
      <DashboardWorkspace />
    </DaemonProvider>
  );
}

export default App;
