import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AcpWorkerAdapter,
  createAcpWorkerFromConfig,
  loadAcpWorkerConfigs,
  type AcpWorkerAdapterOptions,
} from '@agentmesh/adapter-acp';
import {
  createCliWorkerFromConfig,
  loadCliWorkerConfigs,
  type CliWorkerConfigInput,
  type DisposableWorkerAdapter,
} from '@agentmesh/adapter-cli';
import {
  DshWorkerAdapter,
  type DshTransportMode,
  type DshWorkerAdapterOptions,
} from '@agentmesh/adapter-dsh';
import {
  ApprovalModeSchema,
  DEFAULT_DAEMON_PORT,
  type ApprovalMode,
} from '@agentmesh/shared';
import {
  createDaemonCore,
  startDaemonServer,
  type CreateDaemonCoreOptions,
  type DaemonServerHandle,
  type DaemonServerOptions,
} from './server/daemon-server.js';

export interface StartDefaultDaemonOptions {
  readonly dbPath?: string;
  readonly port?: number;
  readonly token?: string;
  readonly runtimeFilePath?: string | null;
  readonly uiDir?: string | null;
  readonly fallbackToRandomPort?: boolean;
  readonly worktreeBaseDir?: string;
  readonly initialApprovalMode?: ApprovalMode;
  readonly registerDshWorker?: boolean;
  readonly dsh?: DshWorkerAdapterOptions;
  /** Optional programmatic generic ACP workers to register into WorkerRegistry. */
  readonly acpWorkers?: readonly AcpWorkerAdapterOptions[];
  /** Optional programmatic coding CLI workers (Claude Code / Codex / OpenCode) to register into WorkerRegistry. */
  readonly cliWorkers?: readonly CliWorkerConfigInput[];
  /** Path to declarative `workers.json` config (pass `null` to skip config file discovery). */
  readonly workersConfigPath?: string | null;
  readonly coreOptions?: CreateDaemonCoreOptions;
  readonly serverOptions?: Omit<
    DaemonServerOptions,
    'port' | 'token' | 'runtimeFilePath' | 'fallbackToRandomPort' | 'staticDir'
  >;
}

export interface DefaultDaemonHandle extends DaemonServerHandle {
  readonly dshAdapter?: DshWorkerAdapter;
  readonly acpAdapters: readonly AcpWorkerAdapter[];
  readonly cliAdapters: readonly DisposableWorkerAdapter[];
}

function resolveDefaultUiDir(explicit?: string | null): string | null {
  if (explicit === null) return null;
  if (explicit && explicit.trim()) {
    return path.resolve(explicit.trim());
  }
  const envDir = process.env.AGENTMESH_UI_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  const bundledCandidate = path.resolve(
    fileURLToPath(new URL('../../../apps/desktop/dist', import.meta.url)),
  );
  if (existsSync(path.join(bundledCandidate, 'index.html'))) {
    return bundledCandidate;
  }
  return null;
}

function parseDshTransportMode(raw: string | undefined): DshTransportMode {
  if (
    raw === 'auto' ||
    raw === 'bridge-only' ||
    raw === 'acp-only' ||
    raw === 'headless-only'
  ) {
    return raw;
  }
  return 'auto';
}

/**
 * Composes and starts the full default AgentMesh Core Daemon:
 * - SQLite persistent state store (`~/.agentmesh/agentmesh.db` by default)
 * - Workspace manager & Git Worktree isolation engine
 * - `DshWorkerAdapter` wired to SQLite's `createLocalBudgetProvider()`
 * - Local-only (`127.0.0.1:47821`) HTTP REST + WebSocket server + runtime file
 */
export async function startDefaultDaemon(
  options: StartDefaultDaemonOptions = {},
): Promise<DefaultDaemonHandle> {
  const core = createDaemonCore({
    ...options.coreOptions,
    storeOptions: {
      ...options.coreOptions?.storeOptions,
      ...(options.dbPath ? { dbPath: options.dbPath } : {}),
    },
    worktreeOptions: {
      ...options.coreOptions?.worktreeOptions,
      ...(options.worktreeBaseDir
        ? { worktreeBaseDir: options.worktreeBaseDir }
        : {}),
    },
  });

  if (options.initialApprovalMode) {
    core.orchestrator.setApprovalMode(
      ApprovalModeSchema.parse(options.initialApprovalMode),
    );
  }

  const localBudgetProvider = core.store.createLocalBudgetProvider();

  let dshAdapter: DshWorkerAdapter | undefined;
  if (options.registerDshWorker !== false) {
    const envMode = parseDshTransportMode(
      process.env.AGENTMESH_DSH_TRANSPORT?.trim(),
    );
    const envPerm = process.env.AGENTMESH_DSH_ACP_PERMISSION?.trim();
    const acpPermissionDecision: 'allow-once' | 'reject-once' =
      options.dsh?.acpPermissionDecision ??
      (envPerm === 'allow-once' ? 'allow-once' : 'reject-once');

    dshAdapter = new DshWorkerAdapter({
      workerId: options.dsh?.workerId ?? 'dsh-desktop',
      mode: options.dsh?.mode ?? envMode,
      acpPermissionDecision,
      ...options.dsh,
      quotas: {
        ...options.dsh?.quotas,
        localBudget: {
          ...options.dsh?.quotas?.localBudget,
          provider:
            options.dsh?.quotas?.localBudget?.provider ?? localBudgetProvider,
        },
      },
    });
    core.workerRegistry.register(dshAdapter);
  }

  const acpAdapters: AcpWorkerAdapter[] = [];
  const cliAdapters: DisposableWorkerAdapter[] = [];

  if (options.workersConfigPath !== null) {
    const [loadedAcp, loadedCli] = await Promise.all([
      loadAcpWorkerConfigs(options.workersConfigPath),
      loadCliWorkerConfigs(options.workersConfigPath),
    ]);
    for (const cfg of loadedAcp.configs) {
      const adapter = createAcpWorkerFromConfig(cfg, {
        localBudgetProvider,
      });
      acpAdapters.push(adapter);
      core.workerRegistry.register(adapter);
    }
    for (const cfg of loadedCli.configs) {
      const adapter = createCliWorkerFromConfig(cfg, {
        localBudgetProvider,
      });
      cliAdapters.push(adapter);
      core.workerRegistry.register(adapter);
    }
  }

  if (options.acpWorkers && options.acpWorkers.length > 0) {
    for (const acpOpts of options.acpWorkers) {
      const adapter = new AcpWorkerAdapter({
        ...acpOpts,
        localBudgetProvider:
          acpOpts.localBudgetProvider ?? localBudgetProvider,
      });
      acpAdapters.push(adapter);
      core.workerRegistry.register(adapter);
    }
  }

  if (options.cliWorkers && options.cliWorkers.length > 0) {
    for (const cliCfg of options.cliWorkers) {
      const adapter = createCliWorkerFromConfig(cliCfg, {
        localBudgetProvider,
      });
      cliAdapters.push(adapter);
      core.workerRegistry.register(adapter);
    }
  }

  const envPort = process.env.AGENTMESH_DAEMON_PORT
    ? Number.parseInt(process.env.AGENTMESH_DAEMON_PORT, 10)
    : undefined;
  const port =
    options.port ??
    (envPort !== undefined && Number.isInteger(envPort) && envPort >= 0
      ? envPort
      : DEFAULT_DAEMON_PORT);

  const staticDir = resolveDefaultUiDir(options.uiDir);

  const server = await startDaemonServer(core, {
    ...options.serverOptions,
    port,
    ...(options.token ? { token: options.token } : {}),
    ...(options.runtimeFilePath !== undefined
      ? { runtimeFilePath: options.runtimeFilePath }
      : {}),
    ...(staticDir !== null ? { staticDir } : {}),
    ...(options.fallbackToRandomPort !== undefined
      ? { fallbackToRandomPort: options.fallbackToRandomPort }
      : {}),
    closeStoreOnShutdown: options.serverOptions?.closeStoreOnShutdown ?? true,
  });

  return {
    ...server,
    ...(dshAdapter ? { dshAdapter } : {}),
    acpAdapters,
    cliAdapters,
    async close(): Promise<void> {
      await server.close();
      await dshAdapter?.dispose();
      await Promise.allSettled([
        ...acpAdapters.map((adapter) => adapter.dispose()),
        ...cliAdapters.map((adapter) => adapter.dispose()),
      ]);
    },
  };
}
