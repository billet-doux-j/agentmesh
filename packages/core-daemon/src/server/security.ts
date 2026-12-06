import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AGENTMESH_PROTOCOL_VERSION } from '@agentmesh/shared';

export const DAEMON_VERSION = AGENTMESH_PROTOCOL_VERSION;

export interface DaemonRuntimeInfo {
  readonly version: string;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly pid: number;
  readonly startedAt: string;
}

export function generateDaemonToken(): string {
  return randomBytes(32).toString('hex');
}

export function verifyRawToken(
  providedToken: string | null | undefined,
  expectedToken: string,
): boolean {
  if (!providedToken || !expectedToken) {
    return false;
  }
  const provided = Buffer.from(providedToken, 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(provided, expected);
}

export function verifyBearerToken(
  authorizationHeader: string | undefined,
  expectedToken: string,
): boolean {
  if (!authorizationHeader || !expectedToken) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  if (!match || !match[1]) {
    return false;
  }
  return verifyRawToken(match[1], expectedToken);
}

export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) {
    return false;
  }
  const normalized = hostHeader.trim().toLowerCase();
  if (/^127\.0\.0\.1(?::\d{1,5})?$/.test(normalized)) {
    return true;
  }
  if (/^localhost(?::\d{1,5})?$/.test(normalized)) {
    return true;
  }
  if (/^\[::1\](?::\d{1,5})?$/.test(normalized)) {
    return true;
  }
  return false;
}

export function isAllowedOriginHeader(
  originHeader: string | undefined,
): boolean {
  if (!originHeader) {
    // Local non-browser clients (MCP Server, Node fetch, curl) omit Origin.
    return true;
  }
  try {
    const parsed = new URL(originHeader);
    const host = parsed.hostname.toLowerCase();
    // Allow Tauri v2 desktop webview origins on Windows & macOS
    if (
      (parsed.protocol === 'tauri:' && host === 'localhost') ||
      ((parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        host === 'tauri.localhost')
    ) {
      return true;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return (
      host === '127.0.0.1' ||
      host === 'localhost' ||
      host === '::1' ||
      host === '[::1]'
    );
  } catch {
    return false;
  }
}

export function defaultDaemonRuntimeFilePath(): string {
  const runtimeDir =
    process.env.AGENTMESH_RUNTIME_DIR?.trim() ||
    path.join(os.homedir(), '.agentmesh');
  return path.join(runtimeDir, 'daemon.runtime.json');
}

export async function writeDaemonRuntimeFile(
  filePath: string,
  info: DaemonRuntimeInfo,
): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = `${filePath}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`;
  const content = `${JSON.stringify(info, null, 2)}\n`;
  await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 });
  await rename(tempPath, filePath);
}

export async function removeDaemonRuntimeFileIfOwned(
  filePath: string,
  pid: number,
): Promise<void> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as { pid?: unknown };
    if (parsed.pid !== pid) {
      return;
    }
    await unlink(filePath);
  } catch {
    // Ignore missing or already-replaced runtime files.
  }
}
