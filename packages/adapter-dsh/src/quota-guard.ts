import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { SENSITIVE_FILE_NAMES } from '@agentmesh/shared';

const FORBIDDEN_SEGMENTS = new Set<string>([
  ...SENSITIVE_FILE_NAMES.map((s) => s.toLowerCase()),
  'workbuddy-vault',
  '.credentials.yaml',
  '.credentials.yml',
  'credentials.yaml',
  'credentials.yml',
]);

export class QuotaPrivacyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaPrivacyError';
  }
}

/**
 * Ensures a file path targeted by DSH quota probes NEVER touches sensitive
 * credential vaults (`.credentials.yaml`, `workbuddy-vault`, `.env`, SSH keys)
 * and never escapes `dshHome` via path traversal.
 */
export function assertSafeDshDataPath(
  targetPath: string,
  dshHome?: string,
): string {
  if (!targetPath || targetPath.trim().length === 0) {
    throw new QuotaPrivacyError('Empty DSH data path is not allowed');
  }

  const resolvedTarget = path.resolve(targetPath);

  if (dshHome) {
    const resolvedHome = path.resolve(dshHome);
    const rel = path.relative(resolvedHome, resolvedTarget);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new QuotaPrivacyError(
        `Refused to read path outside DSH home: ${targetPath}`,
      );
    }
  }

  const normalized = resolvedTarget.replace(/\\/g, '/');
  const segments = normalized
    .split('/')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);

  for (const seg of segments) {
    if (
      FORBIDDEN_SEGMENTS.has(seg) ||
      seg.startsWith('.env.') ||
      seg.includes('workbuddy-vault') ||
      seg.includes('.credentials')
    ) {
      throw new QuotaPrivacyError(
        `Blocked read of forbidden sensitive DSH file/directory: "${seg}"`,
      );
    }
  }

  return resolvedTarget;
}

/**
 * Safely reads a UTF-8 file strictly inside `dshHome`.
 * Throws `QuotaPrivacyError` immediately if the target path is forbidden or
 * attempts traversal; returns `undefined` only for benign missing/unreadable files.
 */
export async function safeReadDshTextFile(
  dshHome: string,
  relativePath: string,
): Promise<string | undefined> {
  const candidate = path.resolve(dshHome, relativePath);
  const safePath = assertSafeDshDataPath(candidate, dshHome);
  try {
    return await readFile(safePath, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Safely reads and parses a JSON file strictly inside `dshHome`.
 * Always propagates `QuotaPrivacyError`; returns `undefined` if missing or invalid JSON.
 */
export async function safeReadDshJsonFile(
  dshHome: string,
  relativePath: string,
): Promise<unknown | undefined> {
  const raw = await safeReadDshTextFile(dshHome, relativePath);
  if (raw === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Redacts explicit API keys and common credential patterns from error messages
 * or notes so secrets can never leak into snapshots or logs.
 */
export function redactSecret(text: string, secret?: string): string {
  let out = text;
  if (secret && secret.trim().length >= 4) {
    out = out.split(secret.trim()).join('[REDACTED]');
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  return out;
}
