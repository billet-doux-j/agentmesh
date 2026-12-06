import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchTauriDaemonConnection } from '../src/lib/connection.js';
import {
  invokeGetDaemonRuntime,
  invokeGetDesktopStatus,
  invokeNotifyPendingApproval,
  invokeQuitDesktopApp,
  invokeRestartDaemon,
  invokeSetAutostartEnabled,
  invokeShowMainWindow,
  invokeSyncTrayState,
  isTauriDesktop,
} from '../src/lib/tauri-bridge.js';

function setMockWindow(
  invokeImpl?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>,
) {
  const storageMap = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
  };
  (globalThis as unknown as { window?: unknown }).window = {
    sessionStorage: mockStorage,
    localStorage: mockStorage,
    ...(invokeImpl
      ? {
          __TAURI_INTERNALS__: {
            invoke: invokeImpl,
          },
        }
      : {}),
  };
}

describe('@agentmesh/desktop Tauri v2 bridge', () => {
  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('degrades gracefully to no-ops outside Tauri desktop runtime', async () => {
    expect(isTauriDesktop()).toBe(false);
    expect(await invokeGetDaemonRuntime()).toBeNull();
    expect(await invokeGetDesktopStatus()).toBeNull();
    expect(await invokeRestartDaemon()).toBeNull();
    expect(await fetchTauriDaemonConnection()).toBeNull();
    expect(
      await invokeNotifyPendingApproval({
        planId: 'plan-1',
        title: 'Test Plan',
        nodeCount: 2,
      }),
    ).toBe(false);
    await expect(
      invokeSyncTrayState({ approvalMode: 'manual', pendingApprovals: 1 }),
    ).resolves.toBeUndefined();
    await expect(invokeShowMainWindow('tasks')).resolves.toBeUndefined();
    await expect(invokeQuitDesktopApp()).resolves.toBeUndefined();
  });

  it('invokes Rust IPC commands with exact camelCase contracts and validates loopback', async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const mockInvoke = vi.fn(
      async (cmd: string, args?: Record<string, unknown>) => {
        calls.push({ cmd, args });
        switch (cmd) {
          case 'get_daemon_runtime':
            return {
              baseUrl: 'http://127.0.0.1:47821',
              wsUrl: 'ws://127.0.0.1:47821/ws',
              token: '0123456789abcdef0123456789abcdef',
              managed: true,
              pid: 4242,
              version: '0.1.0',
              approvalMode: 'manual',
            };
          case 'get_desktop_status':
            return {
              daemon: {
                running: true,
                managed: true,
                baseUrl: 'http://127.0.0.1:47821',
                pid: 4242,
                version: '0.1.0',
                approvalMode: 'manual',
                daemonScript: 'C:\\projects\\agentmesh\\packages\\core-daemon\\dist\\cli.js',
                lastError: null,
              },
              autostartEnabled: false,
              trayActive: true,
              platform: 'windows',
            };
          case 'set_autostart_enabled':
            return Boolean(args?.enabled);
          case 'restart_daemon':
            return {
              baseUrl: 'http://127.0.0.1:47822',
              wsUrl: 'ws://127.0.0.1:47822/ws',
              token: 'fedcba9876543210fedcba9876543210',
              managed: true,
              pid: 5151,
            };
          default:
            return undefined;
        }
      },
    );

    setMockWindow(mockInvoke);
    expect(isTauriDesktop()).toBe(true);

    const conn = await fetchTauriDaemonConnection();
    expect(conn).not.toBeNull();
    expect(conn?.baseUrl).toBe('http://127.0.0.1:47821');
    expect(conn?.wsUrl).toBe('ws://127.0.0.1:47821/ws');
    expect(conn?.source).toBe('tauri');

    const status = await invokeGetDesktopStatus();
    expect(status?.trayActive).toBe(true);
    expect(status?.daemon.managed).toBe(true);

    await invokeSyncTrayState({ approvalMode: 'auto', pendingApprovals: 3 });
    expect(
      calls.find((c) => c.cmd === 'sync_tray_state')?.args,
    ).toEqual({
      approvalMode: 'auto',
      pendingApprovals: 3,
    });

    const autostart = await invokeSetAutostartEnabled(true);
    expect(autostart).toBe(true);

    const notified = await invokeNotifyPendingApproval({
      planId: 'plan-99',
      title: 'Refactor auth module',
      nodeCount: 4,
      detail: 'Requires approval',
    });
    expect(notified).toBe(true);
    expect(
      calls.find((c) => c.cmd === 'notify_pending_approval')?.args,
    ).toEqual({
      planId: 'plan-99',
      title: 'Refactor auth module',
      nodeCount: 4,
      detail: 'Requires approval',
    });

    const restarted = await invokeRestartDaemon();
    expect(restarted?.pid).toBe(5151);

    await invokeShowMainWindow('tasks');
    expect(calls.find((c) => c.cmd === 'show_main_window')?.args).toEqual({
      tab: 'tasks',
    });
  });

  it('rejects non-loopback runtime endpoints even when returned via IPC', async () => {
    setMockWindow(async () => ({
      baseUrl: 'https://remote.evil.example:47821',
      token: 'abcdef0123456789',
    }));
    const conn = await fetchTauriDaemonConnection();
    expect(conn).toBeNull();
  });
});
