import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import type { ApprovalMode, NavTab } from './types';

export const TAURI_EVENT_NAVIGATE = 'agentmesh://navigate';
export const TAURI_EVENT_DAEMON_RESTARTED = 'agentmesh://daemon-restarted';
export const TAURI_EVENT_APPROVAL_MODE_CHANGED = 'agentmesh://approval-mode-changed';
export const TAURI_EVENT_AUTOSTART_CHANGED = 'agentmesh://autostart-changed';

export interface TauriDaemonRuntime {
  readonly baseUrl: string;
  readonly wsUrl?: string;
  readonly token: string;
  readonly managed?: boolean;
  readonly pid?: number | null;
  readonly version?: string | null;
  readonly approvalMode?: string | null;
}

export interface DesktopDaemonStatus {
  readonly running: boolean;
  readonly managed: boolean;
  readonly baseUrl: string | null;
  readonly pid: number | null;
  readonly version: string | null;
  readonly approvalMode: string | null;
  readonly daemonScript: string | null;
  readonly lastError: string | null;
}

export interface DesktopShellStatus {
  readonly daemon: DesktopDaemonStatus;
  readonly autostartEnabled: boolean;
  readonly trayActive: boolean;
  readonly platform: string;
}

export interface DaemonRestartedEventPayload {
  readonly ok: boolean;
  readonly baseUrl?: string;
  readonly pid?: number | null;
  readonly managed?: boolean;
  readonly error?: string;
}

interface TauriInternalsLike {
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
}

function getWindowTauriInternals(): TauriInternalsLike | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { __TAURI_INTERNALS__?: TauriInternalsLike })
    .__TAURI_INTERNALS__;
}

/**
 * Returns true when running inside the Tauri v2 desktop webview shell.
 * Safe in standard browsers and Node/Vitest environments.
 */
export function isTauriDesktop(): boolean {
  const internals = getWindowTauriInternals();
  return Boolean(internals && typeof internals.invoke === 'function');
}

async function callDesktopCommand<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (!isTauriDesktop()) {
    throw new Error('Not running inside AgentMesh Tauri desktop shell');
  }
  return tauriInvoke<T>(cmd, args);
}

export async function invokeGetDaemonRuntime(): Promise<TauriDaemonRuntime | null> {
  if (!isTauriDesktop()) return null;
  const result = await callDesktopCommand<TauriDaemonRuntime | null>(
    'get_daemon_runtime',
  );
  return result ?? null;
}

export async function invokeGetDesktopStatus(): Promise<DesktopShellStatus | null> {
  if (!isTauriDesktop()) return null;
  return callDesktopCommand<DesktopShellStatus>('get_desktop_status');
}

export async function invokeRestartDaemon(): Promise<TauriDaemonRuntime | null> {
  if (!isTauriDesktop()) return null;
  return callDesktopCommand<TauriDaemonRuntime>('restart_daemon');
}

export async function invokeSyncTrayState(input: {
  approvalMode?: ApprovalMode;
  pendingApprovals?: number;
}): Promise<void> {
  if (!isTauriDesktop()) return;
  try {
    await callDesktopCommand<void>('sync_tray_state', {
      approvalMode: input.approvalMode ?? null,
      pendingApprovals:
        typeof input.pendingApprovals === 'number'
          ? Math.max(0, Math.floor(input.pendingApprovals))
          : null,
    });
  } catch {
    // Non-fatal UI sync failure
  }
}

export async function invokeSetAutostartEnabled(
  enabled: boolean,
): Promise<boolean> {
  return callDesktopCommand<boolean>('set_autostart_enabled', { enabled });
}

export async function invokeNotifyPendingApproval(input: {
  planId: string;
  title: string;
  nodeCount: number;
  detail?: string;
}): Promise<boolean> {
  if (!isTauriDesktop()) return false;
  try {
    await callDesktopCommand<void>('notify_pending_approval', {
      planId: input.planId,
      title: input.title,
      nodeCount: Math.max(0, Math.floor(input.nodeCount)),
      detail: input.detail ?? null,
    });
    return true;
  } catch {
    return false;
  }
}

export async function invokeShowMainWindow(tab?: NavTab): Promise<void> {
  if (!isTauriDesktop()) return;
  await callDesktopCommand<void>('show_main_window', { tab: tab ?? null });
}

export async function invokeQuitDesktopApp(): Promise<void> {
  if (!isTauriDesktop()) return;
  await callDesktopCommand<void>('quit_desktop_app');
}

export interface DesktopEventHandlers {
  readonly onNavigate?: (tab: NavTab) => void;
  readonly onDaemonRestarted?: (payload: DaemonRestartedEventPayload) => void;
  readonly onApprovalModeChanged?: (mode: ApprovalMode) => void;
  readonly onAutostartChanged?: (enabled: boolean) => void;
}

const VALID_TABS = new Set<NavTab>(['quotas', 'rules', 'workspaces', 'tasks']);

/**
 * Subscribes to native desktop shell events (tray navigation, daemon restart,
 * tray approval-mode toggle, autostart toggle). Returns an async cleanup handle.
 */
export async function subscribeDesktopEvents(
  handlers: DesktopEventHandlers,
): Promise<() => void> {
  if (!isTauriDesktop()) {
    return () => {};
  }

  const unlisteners: Array<() => void> = [];

  try {
    if (handlers.onNavigate) {
      const cb = handlers.onNavigate;
      const unlisten = await tauriListen<{ tab?: string }>(
        TAURI_EVENT_NAVIGATE,
        (event) => {
          const tab = event.payload?.tab as NavTab | undefined;
          if (tab && VALID_TABS.has(tab)) {
            cb(tab);
          }
        },
      );
      unlisteners.push(unlisten);
    }

    if (handlers.onDaemonRestarted) {
      const cb = handlers.onDaemonRestarted;
      const unlisten = await tauriListen<DaemonRestartedEventPayload>(
        TAURI_EVENT_DAEMON_RESTARTED,
        (event) => {
          if (event.payload) {
            cb(event.payload);
          }
        },
      );
      unlisteners.push(unlisten);
    }

    if (handlers.onApprovalModeChanged) {
      const cb = handlers.onApprovalModeChanged;
      const unlisten = await tauriListen<{ mode?: string }>(
        TAURI_EVENT_APPROVAL_MODE_CHANGED,
        (event) => {
          const mode = event.payload?.mode;
          if (mode === 'manual' || mode === 'auto') {
            cb(mode);
          }
        },
      );
      unlisteners.push(unlisten);
    }

    if (handlers.onAutostartChanged) {
      const cb = handlers.onAutostartChanged;
      const unlisten = await tauriListen<{ enabled?: boolean }>(
        TAURI_EVENT_AUTOSTART_CHANGED,
        (event) => {
          if (typeof event.payload?.enabled === 'boolean') {
            cb(event.payload.enabled);
          }
        },
      );
      unlisteners.push(unlisten);
    }
  } catch {
    // Ignore listener setup failure when running outside real Tauri runtime
  }

  return () => {
    for (const fn of unlisteners) {
      try {
        fn();
      } catch {
        // Ignore cleanup errors
      }
    }
  };
}
