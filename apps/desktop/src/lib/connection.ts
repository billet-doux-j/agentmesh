import { invokeGetDaemonRuntime, isTauriDesktop } from './tauri-bridge';

export type ConnectionSource =
  | 'hash'
  | 'tauri'
  | 'dev_runtime'
  | 'stored'
  | 'manual';

export interface DaemonConnectionConfig {
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly source: ConnectionSource;
}

const STORAGE_KEY = 'agentmesh.daemon.connection.v1';
export const DEFAULT_LOCAL_DAEMON_URL = 'http://127.0.0.1:47821';

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  const parsed = new URL(trimmed);
  if (!isLoopbackUrl(parsed.toString())) {
    throw new Error('仅允许连接本机回环地址（127.0.0.1 / localhost / [::1]）');
  }
  return `${parsed.protocol}//${parsed.host}`;
}

export function deriveWsUrl(baseUrl: string): string {
  const parsed = new URL(normalizeBaseUrl(baseUrl));
  const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProtocol}//${parsed.host}/ws`;
}

/**
 * Parses either a full `~/.agentmesh/daemon.runtime.json` JSON payload or a
 * standalone bearer token string into a validated loopback connection config.
 */
export function parseRuntimeInput(
  rawInput: string,
  fallbackBaseUrl = DEFAULT_LOCAL_DAEMON_URL,
): DaemonConnectionConfig {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('请输入 Bearer Token 或粘贴 daemon.runtime.json 内容');
  }

  if (trimmed.startsWith('{')) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      throw new Error('JSON 解析失败，请检查粘贴的 daemon.runtime.json 格式');
    }
    const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
    if (!token) {
      throw new Error('JSON 中缺少有效的 token 字段');
    }
    const rawBase =
      typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim()
        ? parsed.baseUrl
        : typeof parsed.port === 'number'
          ? `http://127.0.0.1:${String(parsed.port)}`
          : fallbackBaseUrl;
    const baseUrl = normalizeBaseUrl(rawBase);
    return {
      baseUrl,
      wsUrl: deriveWsUrl(baseUrl),
      token,
      source: 'manual',
    };
  }

  const cleanedToken = trimmed.replace(/^Bearer\s+/i, '').trim();
  if (cleanedToken.length < 8 || /\s/.test(cleanedToken)) {
    throw new Error('Token 格式不正确（不能包含空格且长度至少 8 位）');
  }
  const baseUrl = normalizeBaseUrl(fallbackBaseUrl);
  return {
    baseUrl,
    wsUrl: deriveWsUrl(baseUrl),
    token: cleanedToken,
    source: 'manual',
  };
}

/**
 * Extracts `#token=<hex>&baseUrl=<url>` from URL fragment (never transmitted over HTTP)
 * and strips the hash immediately to prevent leaking tokens in browser history.
 */
export function extractConnectionFromHash(
  hash: string,
  currentOrigin?: string,
): DaemonConnectionConfig | null {
  const cleanHash = hash.replace(/^#/, '').trim();
  if (!cleanHash) return null;

  const params = new URLSearchParams(cleanHash);
  const token = params.get('token')?.trim();
  if (!token) return null;

  const explicitBase = params.get('baseUrl')?.trim();
  const fallbackBase =
    explicitBase ||
    (currentOrigin && isLoopbackUrl(currentOrigin)
      ? currentOrigin
      : DEFAULT_LOCAL_DAEMON_URL);

  try {
    const baseUrl = normalizeBaseUrl(fallbackBase);
    return {
      baseUrl,
      wsUrl: deriveWsUrl(baseUrl),
      token,
      source: 'hash',
    };
  } catch {
    return null;
  }
}

export function loadStoredConnection(): DaemonConnectionConfig | null {
  if (typeof window === 'undefined') return null;
  for (const store of [window.sessionStorage, window.localStorage]) {
    try {
      const raw = store.getItem(STORAGE_KEY);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Partial<DaemonConnectionConfig>;
      if (parsed.baseUrl && parsed.token && isLoopbackUrl(parsed.baseUrl)) {
        const baseUrl = normalizeBaseUrl(parsed.baseUrl);
        return {
          baseUrl,
          wsUrl: deriveWsUrl(baseUrl),
          token: parsed.token,
          source: 'stored',
        };
      }
    } catch {
      // Ignore corrupt storage entries
    }
  }
  return null;
}

export function saveConnection(
  config: DaemonConnectionConfig,
  persistAcrossSessions = false,
): void {
  if (typeof window === 'undefined') return;
  const serialized = JSON.stringify({
    baseUrl: config.baseUrl,
    wsUrl: config.wsUrl,
    token: config.token,
  });
  try {
    window.sessionStorage.setItem(STORAGE_KEY, serialized);
    if (persistAcrossSessions) {
      window.localStorage.setItem(STORAGE_KEY, serialized);
    } else {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function clearStoredConnection(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore
  }
}

/**
 * Fetches the active local Daemon connection via Tauri v2 IPC (`get_daemon_runtime`)
 * and validates that the endpoint is strictly loopback before returning.
 */
export async function fetchTauriDaemonConnection(): Promise<DaemonConnectionConfig | null> {
  if (!isTauriDesktop()) return null;
  try {
    const runtime = await invokeGetDaemonRuntime();
    if (runtime?.baseUrl && runtime.token && isLoopbackUrl(runtime.baseUrl)) {
      const baseUrl = normalizeBaseUrl(runtime.baseUrl);
      const cfg: DaemonConnectionConfig = {
        baseUrl,
        wsUrl: deriveWsUrl(baseUrl),
        token: runtime.token,
        source: 'tauri',
      };
      saveConnection(cfg, false);
      return cfg;
    }
  } catch {
    // Caller falls back or reports connection error
  }
  return null;
}

/**
 * Resolves initial Daemon connection in strict priority order:
 * 1. URL hash (`#token=...`) — stripped immediately after read
 * 2. Tauri v2 desktop bridge (when embedded inside Tauri shell)
 * 3. Vite dev-server auto-discovery (`/__agentmesh_dev_runtime` in dev mode only)
 * 4. Saved session/local storage config
 */
export async function resolveInitialConnection(): Promise<DaemonConnectionConfig | null> {
  if (typeof window === 'undefined') return null;

  // 1. URL hash bootstrap
  const hashConfig = extractConnectionFromHash(
    window.location.hash,
    window.location.origin,
  );
  if (hashConfig) {
    saveConnection(hashConfig, false);
    try {
      window.history.replaceState(
        null,
        document.title,
        `${window.location.pathname}${window.location.search}`,
      );
    } catch {
      // Ignore history API restrictions
    }
    return hashConfig;
  }

  // 2. Tauri v2 IPC hook
  const tauriConfig = await fetchTauriDaemonConnection();
  if (tauriConfig) {
    return tauriConfig;
  }

  // 3. Vite dev auto-discovery (only active during `vite dev`)
  if (import.meta.env.DEV) {
    try {
      const res = await fetch('/__agentmesh_dev_runtime', { cache: 'no-store' });
      if (res.ok) {
        const data = (await res.json()) as {
          found?: boolean;
          baseUrl?: string;
          token?: string;
        };
        if (data.found && data.baseUrl && data.token && isLoopbackUrl(data.baseUrl)) {
          const baseUrl = normalizeBaseUrl(data.baseUrl);
          const cfg: DaemonConnectionConfig = {
            baseUrl,
            wsUrl: deriveWsUrl(baseUrl),
            token: data.token,
            source: 'dev_runtime',
          };
          saveConnection(cfg, false);
          return cfg;
        }
      }
    } catch {
      // Dev runtime file unavailable; fall back to stored
    }
  }

  // 4. Saved session/local storage
  return loadStoredConnection();
}
