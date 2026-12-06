import path from 'node:path';
import {
  SENSITIVE_DIR_NAMES,
  SENSITIVE_FILE_NAMES,
  SENSITIVE_WINDOWS_ROOTS,
} from '../constants.js';

export interface PathSafetyCheck {
  readonly safe: boolean;
  readonly normalizedPath: string;
  readonly reason?: string;
}

function normalizeForCompare(inputPath: string): string {
  const normalized = path.win32.normalize(inputPath.trim());
  // Strip trailing slashes except drive roots like "C:\"
  if (normalized.length > 3 && (normalized.endsWith('\\') || normalized.endsWith('/'))) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * Checks whether a path targets a Windows system directory, filesystem root,
 * or sensitive credential directory (such as .ssh, .dsh, .gemini, workbuddy-vault).
 */
export function checkPathSafety(targetPath: string): PathSafetyCheck {
  const trimmed = targetPath.trim();
  if (!trimmed) {
    return {
      safe: false,
      normalizedPath: '',
      reason: 'Path must not be empty',
    };
  }

  if (trimmed.includes('\0')) {
    return {
      safe: false,
      normalizedPath: '',
      reason: 'Path contains null byte',
    };
  }

  // Reject raw UNC paths unless explicitly normalized/allowed later
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return {
      safe: false,
      normalizedPath: trimmed,
      reason: 'Network/UNC paths are blocked by security policy',
    };
  }

  const normalized = normalizeForCompare(trimmed);
  const parsed = path.win32.parse(normalized);

  // Reject bare drive roots like "C:\" or "/"
  if (normalized.toLowerCase() === parsed.root.toLowerCase()) {
    return {
      safe: false,
      normalizedPath: normalized,
      reason: `Filesystem root "${normalized}" is blocked`,
    };
  }

  const withoutRoot = normalized.slice(parsed.root.length);
  const segments = withoutRoot
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());

  if (segments.length === 0) {
    return {
      safe: false,
      normalizedPath: normalized,
      reason: 'Empty path segments are blocked',
    };
  }

  const firstSegment = segments[0];
  if (
    firstSegment &&
    (SENSITIVE_WINDOWS_ROOTS as readonly string[]).includes(firstSegment)
  ) {
    return {
      safe: false,
      normalizedPath: normalized,
      reason: `System directory "${firstSegment}" is blocked`,
    };
  }

  // Block bare C:\Users or C:\Users\<username> (must target a project subdirectory)
  if (firstSegment === 'users' && segments.length <= 2) {
    return {
      safe: false,
      normalizedPath: normalized,
      reason: 'User home root directory cannot be registered as a workspace',
    };
  }

  for (const seg of segments) {
    if ((SENSITIVE_DIR_NAMES as readonly string[]).includes(seg)) {
      return {
        safe: false,
        normalizedPath: normalized,
        reason: `Sensitive directory segment "${seg}" is blocked`,
      };
    }
    if ((SENSITIVE_FILE_NAMES as readonly string[]).includes(seg)) {
      return {
        safe: false,
        normalizedPath: normalized,
        reason: `Sensitive file segment "${seg}" is blocked`,
      };
    }
  }

  return {
    safe: true,
    normalizedPath: normalized,
  };
}

/**
 * Verifies that `childPath` is strictly inside or equal to `rootPath` (case-insensitive on Windows).
 */
export function isPathWithinRoot(childPath: string, rootPath: string): boolean {
  const normChild = normalizeForCompare(childPath);
  const normRoot = normalizeForCompare(rootPath);

  if (!path.win32.isAbsolute(normChild) || !path.win32.isAbsolute(normRoot)) {
    return false;
  }

  const rel = path.win32.relative(normRoot.toLowerCase(), normChild.toLowerCase());
  if (rel === '') {
    return true;
  }
  return !rel.startsWith('..') && !path.win32.isAbsolute(rel);
}
