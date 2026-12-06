#!/usr/bin/env node
import { ApprovalModeSchema, type ApprovalMode } from '@agentmesh/shared';
import { startDefaultDaemon } from './bootstrap.js';

interface ParsedCliArgs {
  port?: number;
  dbPath?: string;
  runtimeFilePath?: string;
  worktreeBaseDir?: string;
  uiDir?: string | null;
  workersConfigPath?: string;
  approvalMode?: ApprovalMode;
  fallbackToRandomPort?: boolean;
  exitOnStdinClose?: boolean;
}

function parseArgs(argv: readonly string[]): ParsedCliArgs {
  const out: ParsedCliArgs = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--port' && next !== undefined) {
      const parsed = Number.parseInt(next, 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value: "${next}"`);
      }
      out.port = parsed;
      i += 1;
    } else if (arg === '--db' && next) {
      out.dbPath = next;
      i += 1;
    } else if (arg === '--runtime-file' && next) {
      out.runtimeFilePath = next;
      i += 1;
    } else if (arg === '--worktree-dir' && next) {
      out.worktreeBaseDir = next;
      i += 1;
    } else if (arg === '--ui-dir' && next) {
      out.uiDir = next;
      i += 1;
    } else if (arg === '--no-ui') {
      out.uiDir = null;
    } else if (arg === '--workers-config' && next) {
      out.workersConfigPath = next;
      i += 1;
    } else if (arg === '--approval-mode' && next) {
      out.approvalMode = ApprovalModeSchema.parse(next);
      i += 1;
    } else if (arg === '--fallback-port') {
      out.fallbackToRandomPort = true;
    } else if (arg === '--exit-on-stdin-close') {
      out.exitOnStdinClose = true;
    }
  }
  return out;
}

function safeWriteStderr(message: string): void {
  try {
    if (!process.stderr.destroyed && process.stderr.writable) {
      process.stderr.write(message);
    }
  } catch {
    // Ignore EPIPE when parent process (e.g. desktop shell) closes stderr pipe on exit
  }
}

async function main(): Promise<void> {
  // Prevent uncaught EPIPE crashes if a parent manager closes stdout/stderr pipes during shutdown
  process.stderr.on('error', () => {});
  process.stdout.on('error', () => {});

  const args = parseArgs(process.argv.slice(2));
  let shuttingDown = false;
  let handleRef: Awaited<ReturnType<typeof startDefaultDaemon>> | null = null;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    safeWriteStderr(`[agentmesh-daemon] received ${signal}, shutting down...\n`);
    try {
      await handleRef?.close();
    } finally {
      process.exit(0);
    }
  };

  const handle = await startDefaultDaemon({
    ...(args.port !== undefined ? { port: args.port } : {}),
    ...(args.dbPath ? { dbPath: args.dbPath } : {}),
    ...(args.runtimeFilePath ? { runtimeFilePath: args.runtimeFilePath } : {}),
    ...(args.worktreeBaseDir ? { worktreeBaseDir: args.worktreeBaseDir } : {}),
    ...(args.uiDir !== undefined ? { uiDir: args.uiDir } : {}),
    ...(args.workersConfigPath
      ? { workersConfigPath: args.workersConfigPath }
      : {}),
    ...(args.approvalMode ? { initialApprovalMode: args.approvalMode } : {}),
    ...(args.fallbackToRandomPort ? { fallbackToRandomPort: true } : {}),
    serverOptions: {
      onShutdownRequested: () => {
        void shutdown('HTTP_SHUTDOWN');
      },
    },
  });
  handleRef = handle;

  // Never log bearer tokens; print only non-sensitive endpoint metadata.
  safeWriteStderr(
    `[agentmesh-daemon] listening on ${handle.baseUrl} (ws: ${handle.wsUrl}${handle.uiUrl ? `, ui: ${handle.uiUrl}` : ''}, pid: ${String(process.pid)}, runtime: ${handle.runtimeFilePath ?? 'none'})\n`,
  );

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  if (args.exitOnStdinClose) {
    process.stdin.on('error', () => {
      void shutdown('STDIN_ERROR');
    });
    process.stdin.on('end', () => {
      void shutdown('STDIN_EOF');
    });
    process.stdin.on('close', () => {
      void shutdown('STDIN_CLOSE');
    });
    process.stdin.resume();
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  safeWriteStderr(`[agentmesh-daemon] fatal startup error: ${message}\n`);
  process.exit(1);
});
