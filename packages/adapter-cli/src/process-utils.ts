import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export interface ResolvedSpawnCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly shell: boolean;
  readonly windowsVerbatimArguments?: boolean;
}

export interface CliVersionProbeResult {
  readonly available: boolean;
  readonly version?: string;
  readonly latencyMs: number;
  readonly error?: string;
}

export interface JsonlProcessRunOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly shell?: boolean;
  readonly stdinText?: string;
  readonly timeoutMs?: number;
  readonly onJsonLine?: (obj: Record<string, unknown>, rawLine: string) => void;
  readonly onNonJsonLine?: (line: string) => void;
  readonly onStderrLine?: (line: string) => void;
}

export interface JsonlProcessRunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly stderr: string;
  readonly spawnError?: string;
  readonly durationMs: number;
}

export interface JsonlProcessHandle {
  readonly promise: Promise<JsonlProcessRunResult>;
  cancel(): void;
}

const MAX_STDERR_BYTES = 24 * 1024;

function quoteWindowsCmdArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[\s"&|<>^()%]/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/"/g, '""')}"`;
}

function findExecutableOnWindowsPath(
  command: string,
  env: NodeJS.ProcessEnv,
): { readonly path: string; readonly isBatch: boolean } | null {
  const hasSep = command.includes('\\') || command.includes('/');
  const lower = command.toLowerCase();

  if (hasSep) {
    if (existsSync(command)) {
      return {
        path: command,
        isBatch: lower.endsWith('.cmd') || lower.endsWith('.bat'),
      };
    }
    for (const ext of ['.exe', '.cmd', '.bat']) {
      if (existsSync(`${command}${ext}`)) {
        return {
          path: `${command}${ext}`,
          isBatch: ext !== '.exe',
        };
      }
    }
    return null;
  }

  const pathEnv = env.PATH ?? env.Path ?? '';
  const dirs = pathEnv.split(';').filter((d) => d.trim().length > 0);
  const hasExt = /\.(exe|cmd|bat|com)$/i.test(command);
  const exts = hasExt ? [''] : ['.exe', '.cmd', '.bat'];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir.trim().replace(/^"|"$/g, ''), `${command}${ext}`);
      if (existsSync(candidate)) {
        const lowerCand = candidate.toLowerCase();
        return {
          path: candidate,
          isBatch: lowerCand.endsWith('.cmd') || lowerCand.endsWith('.bat'),
        };
      }
    }
  }
  return null;
}

function wrapWindowsCmdInvocation(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ResolvedSpawnCommand {
  const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe';
  const joined = [quoteWindowsCmdArg(command), ...args.map(quoteWindowsCmdArg)].join(' ');
  return {
    command: comspec,
    args: ['/d', '/s', '/c', `"${joined}"`],
    shell: false,
    windowsVerbatimArguments: true,
  };
}

/**
 * Resolves CLI executable and arguments safely across POSIX and Windows.
 * On Windows, spawns `.exe` directly without shell, and safely invokes `.cmd`/`.bat`
 * wrappers via `cmd.exe /d /s /c` with `windowsVerbatimArguments: true` (avoiding Node 24 DEP0190).
 */
export function resolveCliSpawnCommand(
  command: string,
  args: readonly string[],
  options: {
    readonly shell?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): ResolvedSpawnCommand {
  const env = options.env ?? process.env;

  if (options.shell !== undefined) {
    if (options.shell && process.platform === 'win32') {
      return wrapWindowsCmdInvocation(command, args, env);
    }
    return {
      command,
      args,
      shell: options.shell,
    };
  }

  if (process.platform !== 'win32') {
    return { command, args, shell: false };
  }

  const resolved = findExecutableOnWindowsPath(command, env);
  if (resolved) {
    if (!resolved.isBatch) {
      return { command: resolved.path, args, shell: false };
    }
    return wrapWindowsCmdInvocation(resolved.path, args, env);
  }

  const lower = command.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    return wrapWindowsCmdInvocation(command, args, env);
  }

  return { command, args, shell: false };
}

/**
 * Terminates a child process cleanly, including process-tree cleanup on Windows
 * when spawned through a `.cmd` wrapper.
 */
export function killChildProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  if (process.platform === 'win32' && child.pid !== undefined) {
    try {
      const killer = spawn(
        'taskkill',
        ['/pid', String(child.pid), '/T', '/F'],
        {
          stdio: 'ignore',
          windowsHide: true,
        },
      );
      killer.on('error', () => {
        try {
          child.kill();
        } catch {
          // Ignore already exited
        }
      });
    } catch {
      try {
        child.kill();
      } catch {
        // Ignore already exited
      }
    }
    return;
  }

  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }

  const forceTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already exited
      }
    }
  }, 1500);
  forceTimer.unref();
}

export function extractVersionString(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const firstLine = trimmed.split(/\r?\n/)[0]?.trim() ?? '';
  if (!firstLine) return undefined;
  return firstLine.length > 80 ? firstLine.slice(0, 80) : firstLine;
}

/**
 * Probes whether a coding CLI executable is installed and responds to `--version`.
 */
export async function probeCliVersion(
  command: string,
  versionArgs: readonly string[] = ['--version'],
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly shell?: boolean;
    readonly timeoutMs?: number;
  } = {},
): Promise<CliVersionProbeResult> {
  const startedAt = Date.now();
  const mergedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
  };
  const resolved = resolveCliSpawnCommand(command, versionArgs, {
    ...(options.shell !== undefined ? { shell: options.shell } : {}),
    env: mergedEnv,
  });

  const timeoutMs = options.timeoutMs ?? 10_000;

  return new Promise<CliVersionProbeResult>((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';

    const finish = (res: CliVersionProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    let child: ChildProcess;
    try {
      child = spawn(resolved.command, [...resolved.args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: mergedEnv,
        shell: resolved.shell,
        ...(resolved.windowsVerbatimArguments
          ? { windowsVerbatimArguments: true }
          : {}),
        windowsHide: true,
      });
    } catch (error) {
      finish({
        available: false,
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const timer = setTimeout(() => {
      killChildProcessTree(child);
      finish({
        available: false,
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: `CLI version probe timed out after ${String(timeoutMs)}ms`,
      });
    }, timeoutMs);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < 4096) {
        stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 4096) {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
    });

    child.once('error', (error: NodeJS.ErrnoException) => {
      const message =
        error.code === 'ENOENT'
          ? `CLI executable "${command}" not found on PATH`
          : error.message;
      finish({
        available: false,
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: message,
      });
    });

    child.once('close', (code) => {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      if (code === 0) {
        const version =
          extractVersionString(stdout) ?? extractVersionString(stderr);
        finish({
          available: true,
          ...(version ? { version } : {}),
          latencyMs,
        });
      } else {
        const detail =
          extractVersionString(stderr) ??
          extractVersionString(stdout) ??
          `exited with code ${String(code)}`;
        finish({
          available: false,
          latencyMs,
          error: detail,
        });
      }
    });
  });
}

/**
 * Spawns a CLI process that emits NDJSON / JSONL events on stdout, feeds an optional
 * stdin payload with Windows EPIPE safety, and supports timeout + process-tree cancellation.
 */
export function startJsonlProcess(
  options: JsonlProcessRunOptions,
): JsonlProcessHandle {
  const startedAt = Date.now();
  const mergedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
  };
  const resolved = resolveCliSpawnCommand(options.command, options.args, {
    ...(options.shell !== undefined ? { shell: options.shell } : {}),
    env: mergedEnv,
  });

  let cancelled = false;
  let timedOut = false;
  let child: ChildProcess | null = null;
  let settled = false;

  const cancel = (): void => {
    if (cancelled || settled) return;
    cancelled = true;
    if (child) {
      killChildProcessTree(child);
    }
  };

  const promise = new Promise<JsonlProcessRunResult>((resolve) => {
    let stdoutBuffer = '';
    let stderrBuffer = '';
    let stderrCollected = '';
    let timeoutHandle: NodeJS.Timeout | undefined;

    const finish = (result: JsonlProcessRunResult): void => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      resolve(result);
    };

    const flushStdoutLine = (rawLine: string): void => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          options.onJsonLine?.(parsed as Record<string, unknown>, trimmed);
          return;
        }
      } catch {
        // Fall through to non-JSON handler
      }
      options.onNonJsonLine?.(trimmed);
    };

    const flushStderrLine = (rawLine: string): void => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      options.onStderrLine?.(trimmed);
    };

    try {
      child = spawn(resolved.command, [...resolved.args], {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        env: mergedEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: resolved.shell,
        ...(resolved.windowsVerbatimArguments
          ? { windowsVerbatimArguments: true }
          : {}),
        windowsHide: true,
      });
    } catch (error) {
      finish({
        exitCode: null,
        signal: null,
        timedOut: false,
        cancelled,
        stderr: '',
        spawnError: error instanceof Error ? error.message : String(error),
        durationMs: Math.max(0, Date.now() - startedAt),
      });
      return;
    }

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        if (child) {
          killChildProcessTree(child);
        }
      }, options.timeoutMs);
      timeoutHandle.unref();
    }

    // Protect against unhandled EPIPE when child closes stdin early on Windows
    child.stdin?.on('error', () => {});
    if (child.stdin) {
      if (options.stdinText !== undefined) {
        try {
          child.stdin.end(options.stdinText, 'utf8');
        } catch {
          // Ignore EPIPE during write
        }
      } else {
        try {
          child.stdin.end();
        } catch {
          // Ignore
        }
      }
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutBuffer +=
        typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let newlineIdx = stdoutBuffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = stdoutBuffer.slice(0, newlineIdx);
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        flushStdoutLine(line);
        newlineIdx = stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stderrCollected.length < MAX_STDERR_BYTES) {
        stderrCollected += text.slice(
          0,
          MAX_STDERR_BYTES - stderrCollected.length,
        );
      }
      stderrBuffer += text;
      let newlineIdx = stderrBuffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = stderrBuffer.slice(0, newlineIdx);
        stderrBuffer = stderrBuffer.slice(newlineIdx + 1);
        flushStderrLine(line);
        newlineIdx = stderrBuffer.indexOf('\n');
      }
    });

    child.once('error', (error: NodeJS.ErrnoException) => {
      const msg =
        error.code === 'ENOENT'
          ? `CLI executable "${options.command}" not found on PATH`
          : error.message;
      finish({
        exitCode: null,
        signal: null,
        timedOut,
        cancelled,
        stderr: stderrCollected.trim(),
        spawnError: msg,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    });

    child.once('close', (code, signal) => {
      if (stdoutBuffer.trim()) {
        flushStdoutLine(stdoutBuffer);
        stdoutBuffer = '';
      }
      if (stderrBuffer.trim()) {
        flushStderrLine(stderrBuffer);
        stderrBuffer = '';
      }
      finish({
        exitCode: code,
        signal,
        timedOut,
        cancelled,
        stderr: stderrCollected.trim(),
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    });

    if (cancelled && child) {
      killChildProcessTree(child);
    }
  });

  return { promise, cancel };
}
