import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const BRIDGE_VERSION = '0.1.0' as const;
export const DEFAULT_BRIDGE_HOST = '127.0.0.1' as const;
export const DEFAULT_BRIDGE_PORT = 47822 as const;

const SENSITIVE_DIR_NAMES = new Set([
  '.ssh',
  '.dsh',
  '.gemini',
  '.aws',
  '.gnupg',
  '.kube',
  '.azure',
  '.docker',
  'workbuddy-vault',
]);

const SENSITIVE_WINDOWS_ROOTS = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'system volume information',
  '$recycle.bin',
  'recovery',
]);

export interface BridgeRuntimeInfo {
  readonly version: string;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly token: string;
  readonly pid: number;
  readonly startedAt: string;
}

export function generateBearerToken(): string {
  return randomBytes(32).toString('hex');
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
  const provided = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(provided, expected);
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
    // Non-browser local callers (Node fetch, curl, AgentMesh daemon) omit Origin.
    return true;
  }
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export interface WorkspacePathCheck {
  readonly allowed: boolean;
  readonly resolvedPath?: string;
  readonly reason?: string;
}

export function validateWorkspacePath(rawPath: string): WorkspacePathCheck {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { allowed: false, reason: 'Workspace path must not be empty' };
  }
  if (trimmed.includes('\0')) {
    return { allowed: false, reason: 'Workspace path contains invalid NUL character' };
  }
  if (!path.isAbsolute(trimmed)) {
    return { allowed: false, reason: 'Workspace path must be an absolute path' };
  }

  const normalized = path.resolve(trimmed);
  const slashNorm = normalized.replace(/\\/g, '/');

  // Block drive roots like C:/ or /
  if (/^[a-zA-Z]:\/?$/.test(slashNorm) || slashNorm === '/') {
    return { allowed: false, reason: 'Filesystem root cannot be used as a workspace' };
  }

  // Block Windows system directories
  const driveMatch = /^[a-zA-Z]:\/([^/]+)/.exec(slashNorm);
  if (driveMatch && driveMatch[1]) {
    const firstSegment = driveMatch[1].toLowerCase();
    if (SENSITIVE_WINDOWS_ROOTS.has(firstSegment)) {
      return {
        allowed: false,
        reason: `Windows system directory "${driveMatch[1]}" is blocked`,
      };
    }
  }

  const segments = slashNorm
    .split('/')
    .filter((segment) => segment.length > 0 && !/^[a-zA-Z]:$/.test(segment));

  for (const segment of segments) {
    if (SENSITIVE_DIR_NAMES.has(segment.toLowerCase())) {
      return {
        allowed: false,
        reason: `Sensitive directory "${segment}" is blocked`,
      };
    }
  }

  return { allowed: true, resolvedPath: normalized };
}

export function defaultRuntimeFilePath(): string {
  const runtimeDir =
    process.env.AGENTMESH_RUNTIME_DIR?.trim() ||
    path.join(os.homedir(), '.agentmesh');
  return path.join(runtimeDir, 'dsh-bridge.runtime.json');
}

export async function writeRuntimeFile(
  filePath: string,
  info: BridgeRuntimeInfo,
): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const content = `${JSON.stringify(info, null, 2)}\n`;
  await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 });
  await rename(tempPath, filePath);
}

export async function removeRuntimeFileIfOwned(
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
