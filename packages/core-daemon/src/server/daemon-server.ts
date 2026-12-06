import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import {
  ApprovalModeSchema,
  CancelTaskOrPlanInputSchema,
  ContinueTaskSessionInputSchema,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  EnsureWorkspaceInputSchema,
  GetTaskTraceInputSchema,
  MergeTaskWorktreeInputSchema,
  ModelCapabilityProfileSchema,
  PlanStatusSchema,
  RoutingRuleSchema,
  SubmitExecutionPlanInputSchema,
  TaskBudgetCapSchema,
  TaskTypeSchema,
  type PlanStatus,
  type TaskType,
} from '@agentmesh/shared';
import { WebSocket, WebSocketServer } from 'ws';
import { ZodError, z } from 'zod';
import {
  DagOrchestrator,
  OrchestratorError,
  type ApprovePlanOptions,
  type DagOrchestratorOptions,
} from '../orchestrator/dag-orchestrator.js';
import { DaemonEventBus } from '../orchestrator/events.js';
import {
  WorkerRegistry,
  type WorkerRegistryOptions,
} from '../orchestrator/worker-registry.js';
import {
  RoutingRuleEngine,
  RuleViolationError,
} from '../routing/rule-engine.js';
import {
  SqliteStateStore,
  type BudgetPolicyRecord,
  type SqliteStateStoreOptions,
} from '../storage/sqlite-store.js';
import {
  WorkspaceManager,
  WorkspaceNotFoundError,
  WorkspaceSecurityError,
  WorkspaceValidationError,
  type WorkspaceManagerOptions,
} from '../workspace/workspace-manager.js';
import {
  GitWorktreeManager,
  type GitWorktreeManagerOptions,
} from '../workspace/worktree-manager.js';
import {
  DAEMON_VERSION,
  defaultDaemonRuntimeFilePath,
  generateDaemonToken,
  isAllowedOriginHeader,
  isLoopbackHostHeader,
  removeDaemonRuntimeFileIfOwned,
  verifyBearerToken,
  verifyRawToken,
  writeDaemonRuntimeFile,
  type DaemonRuntimeInfo,
} from './security.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

class DaemonHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DaemonHttpError';
  }
}

export interface DaemonCore {
  readonly store: SqliteStateStore;
  readonly workspaceManager: WorkspaceManager;
  readonly worktreeManager: GitWorktreeManager;
  readonly workerRegistry: WorkerRegistry;
  readonly ruleEngine: RoutingRuleEngine;
  readonly orchestrator: DagOrchestrator;
  readonly eventBus: DaemonEventBus;
}

export interface CreateDaemonCoreOptions {
  readonly store?: SqliteStateStore;
  readonly storeOptions?: SqliteStateStoreOptions;
  readonly workspaceOptions?: WorkspaceManagerOptions;
  readonly worktreeOptions?: GitWorktreeManagerOptions;
  readonly workerRegistryOptions?: WorkerRegistryOptions;
  readonly orchestratorOptions?: DagOrchestratorOptions;
}

export function createDaemonCore(
  options: CreateDaemonCoreOptions = {},
): DaemonCore {
  const store = options.store ?? new SqliteStateStore(options.storeOptions);
  const eventBus =
    options.orchestratorOptions?.eventBus ?? new DaemonEventBus();
  const workspaceManager = new WorkspaceManager(
    store,
    options.workspaceOptions,
  );
  const worktreeManager = new GitWorktreeManager(options.worktreeOptions);
  const workerRegistry = new WorkerRegistry(options.workerRegistryOptions);
  const ruleEngine = new RoutingRuleEngine(store);
  const orchestrator = new DagOrchestrator(
    store,
    workspaceManager,
    worktreeManager,
    workerRegistry,
    ruleEngine,
    {
      ...options.orchestratorOptions,
      eventBus,
    },
  );

  return {
    store,
    workspaceManager,
    worktreeManager,
    workerRegistry,
    ruleEngine,
    orchestrator,
    eventBus,
  };
}

export interface DaemonServerOptions {
  readonly port?: number;
  readonly token?: string;
  /** Set to `null` to disable writing `~/.agentmesh/daemon.runtime.json` (useful in tests). */
  readonly runtimeFilePath?: string | null;
  /** Optional directory containing built `apps/desktop/dist` static SPA assets to host on `/`. */
  readonly staticDir?: string | null;
  /** Fall back to an ephemeral port if the preferred port is already in use (default false). */
  readonly fallbackToRandomPort?: boolean;
  /** Whether `close()` should also close the SQLite store (default false). */
  readonly closeStoreOnShutdown?: boolean;
  /** Optional callback triggered by authenticated `POST /api/system/shutdown` (used by CLI & Tauri tray lifecycle). */
  readonly onShutdownRequested?: () => void | Promise<void>;
}

export interface DaemonServerHandle {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly uiUrl?: string;
  readonly token: string;
  readonly runtimeFilePath: string | null;
  readonly core: DaemonCore;
  close(): Promise<void>;
}

const RegisterWorkspaceBodySchema = z.object({
  id: z.string().min(1).optional(),
  path: z.string().min(1),
  name: z.string().min(1).optional(),
  description: z.string().max(500).optional(),
});

const RegisterAuthorizedRootBodySchema = z.object({
  id: z.string().min(1).optional(),
  path: z.string().min(1),
  name: z.string().min(1).optional(),
  autoScan: z.boolean().optional(),
  allowCreateSubdir: z.boolean().optional(),
  maxDepth: z.number().int().min(1).max(4).optional(),
});

const BudgetPolicyInputSchema = z.object({
  id: z.string().min(1).optional(),
  scopeType: z.enum(['global', 'worker', 'provider', 'model']),
  scopeKey: z.string().min(1),
  dailyLimitCost: z.number().nonnegative().optional(),
  monthlyLimitCost: z.number().nonnegative().optional(),
  currency: z.enum(['CNY', 'USD']).default('CNY'),
  enabled: z.boolean().default(true),
});

const ApprovePlanBodySchema = z.object({
  nodeOverrides: z
    .record(
      z.object({
        workspaceId: z.string().min(1).optional(),
        workerId: z.string().min(1).optional(),
        providerId: z.string().min(1).optional(),
        modelId: z.string().min(1).optional(),
        budgetCap: TaskBudgetCapSchema.optional(),
      }),
    )
    .optional(),
});

const RejectOrCancelBodySchema = z.object({
  reason: z.string().max(500).optional(),
  keepBranch: z.boolean().optional(),
});

function applyCorsHeaders(
  req: http.IncomingMessage,
  headers: Record<string, string>,
): void {
  const origin = req.headers.origin;
  if (origin && isAllowedOriginHeader(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
    headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    headers['Access-Control-Allow-Methods'] =
      'GET, POST, PUT, PATCH, DELETE, OPTIONS';
  }
}

function sendJson(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
  };
  applyCorsHeaders(req, headers);
  res.writeHead(statusCode, headers);
  res.end(body);
}

async function readJsonBody(
  req: http.IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new DaemonHttpError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request body exceeds ${String(MAX_BODY_BYTES)} bytes`,
      );
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DaemonHttpError(
      400,
      'INVALID_JSON',
      'Request body must be valid JSON',
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DaemonHttpError(
      400,
      'INVALID_JSON_OBJECT',
      'Request body must be a JSON object',
    );
  }
  return parsed as Record<string, unknown>;
}

function parseBoolParam(val: string | null): boolean | undefined {
  if (val === null) return undefined;
  if (val === 'true' || val === '1') return true;
  if (val === 'false' || val === '0') return false;
  return undefined;
}

function parseIntParam(val: string | null): number | undefined {
  if (val === null || !/^\d+$/.test(val)) return undefined;
  return Number.parseInt(val, 10);
}

function listenOnLoopback(
  server: http.Server,
  host: string,
  port: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException): void => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const addr = server.address() as AddressInfo | null;
      if (!addr) {
        reject(new Error('Failed to determine daemon listening address'));
        return;
      }
      resolve(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function isPathInsideDir(rootDir: string, candidatePath: string): boolean {
  const normalizedRoot = path.resolve(rootDir);
  const normalizedCandidate = path.resolve(candidatePath);
  if (process.platform === 'win32') {
    const r = normalizedRoot.toLowerCase();
    const c = normalizedCandidate.toLowerCase();
    return c === r || c.startsWith(`${r}${path.sep}`);
  }
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}${path.sep}`)
  );
}

async function tryServeStaticFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  pathname: string,
  staticRoot: string,
): Promise<boolean> {
  if (method !== 'GET' && method !== 'HEAD') {
    return false;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return false;
  }

  const relativePath =
    decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const candidatePath = path.resolve(staticRoot, relativePath);
  if (!isPathInsideDir(staticRoot, candidatePath)) {
    sendJson(req, res, 403, {
      error: 'FORBIDDEN_PATH',
      message: 'Static asset path traversal is not allowed',
    });
    return true;
  }

  let targetFile: string | null = null;
  try {
    const info = await stat(candidatePath);
    if (info.isFile()) {
      targetFile = candidatePath;
    }
  } catch {
    targetFile = null;
  }

  // SPA history fallback for extensionless client-side routes
  if (!targetFile && !path.extname(relativePath)) {
    const indexFile = path.resolve(staticRoot, 'index.html');
    try {
      const info = await stat(indexFile);
      if (info.isFile()) {
        targetFile = indexFile;
      }
    } catch {
      targetFile = null;
    }
  }

  if (!targetFile) {
    return false;
  }

  const body = await readFile(targetFile);
  const ext = path.extname(targetFile).toLowerCase();
  const contentType = STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
  const isHashedAsset =
    decodedPath.startsWith('/assets/') && ext !== '.html';
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Content-Length': String(body.length),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': isHashedAsset
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
  };
  applyCorsHeaders(req, headers);
  res.writeHead(200, headers);
  if (method === 'HEAD') {
    res.end();
  } else {
    res.end(body);
  }
  return true;
}

function rejectUpgrade(
  socket: Duplex,
  statusCode: number,
  reason: string,
): void {
  socket.write(
    `HTTP/1.1 ${String(statusCode)} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
  socket.destroy();
}

/**
 * Starts the local-only (`127.0.0.1`) HTTP REST + WebSocket orchestration
 * daemon API shared by both the MCP Server and desktop monitoring panel.
 */
export async function startDaemonServer(
  core: DaemonCore,
  options: DaemonServerOptions = {},
): Promise<DaemonServerHandle> {
  const host = DEFAULT_DAEMON_HOST;
  const preferredPort = options.port ?? DEFAULT_DAEMON_PORT;
  const token = options.token ?? generateDaemonToken();
  const runtimeFilePath =
    options.runtimeFilePath === null
      ? null
      : options.runtimeFilePath ?? defaultDaemonRuntimeFilePath();
  const resolvedStaticDir = options.staticDir
    ? path.resolve(options.staticDir)
    : null;
  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();

  const wss = new WebSocketServer({ noServer: true });
  const wsClients = new Set<WebSocket>();

  const unsubscribeEvents = core.eventBus.subscribe((event) => {
    if (wsClients.size === 0) return;
    const payload = JSON.stringify(event);
    for (const ws of wsClients) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(payload);
        } catch {
          // Ignore write failures on closing sockets
        }
      }
    }
  });

  wss.on('connection', (ws, req) => {
    wsClients.add(ws);
    const url = new URL(req.url ?? '/ws', `http://${host}`);
    const sinceSeq = parseIntParam(url.searchParams.get('sinceSeq'));

    try {
      ws.send(
        JSON.stringify({
          type: 'hello',
          timestamp: new Date().toISOString(),
          payload: {
            version: DAEMON_VERSION,
            approvalMode: core.orchestrator.getApprovalMode(),
            recentEvents: core.eventBus.getRecentEvents(sinceSeq),
          },
        }),
      );
    } catch {
      // Ignore immediate close
    }

    ws.on('message', (data) => {
      try {
        const text =
          typeof data === 'string'
            ? data
            : Buffer.isBuffer(data)
              ? data.toString('utf8')
              : String(data);
        const parsed = JSON.parse(text) as { type?: unknown };
        if (parsed.type === 'ping' && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'pong',
              timestamp: new Date().toISOString(),
            }),
          );
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    ws.on('close', () => {
      wsClients.delete(ws);
    });
    ws.on('error', () => {
      wsClients.delete(ws);
    });
  });

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        // 1. Strict loopback Host & Origin CSRF / DNS-rebinding guards
        if (!isLoopbackHostHeader(req.headers.host)) {
          sendJson(req, res, 403, {
            error: 'FORBIDDEN_HOST',
            message: 'Host header must be loopback',
          });
          return;
        }
        if (!isAllowedOriginHeader(req.headers.origin)) {
          sendJson(req, res, 403, {
            error: 'FORBIDDEN_ORIGIN',
            message: 'Origin header must be loopback or Tauri webview',
          });
          return;
        }

        const method = (req.method ?? 'GET').toUpperCase();

        // CORS preflight for local Vite / Tauri frontend
        if (method === 'OPTIONS') {
          const headers: Record<string, string> = {
            'Content-Length': '0',
          };
          applyCorsHeaders(req, headers);
          res.writeHead(204, headers);
          res.end();
          return;
        }

        const url = new URL(req.url ?? '/', `http://${host}`);
        const pathname = url.pathname;

        // Serve optional bundled dashboard SPA assets on non-API loopback routes
        // (API & WS endpoints still require timing-safe Bearer token auth below).
        if (
          resolvedStaticDir &&
          (method === 'GET' || method === 'HEAD') &&
          pathname !== '/health' &&
          pathname !== '/ws' &&
          pathname !== '/api' &&
          !pathname.startsWith('/api/')
        ) {
          const served = await tryServeStaticFile(
            req,
            res,
            method,
            pathname,
            resolvedStaticDir,
          );
          if (served) {
            return;
          }
        }

        // 2. Timing-safe Bearer token authentication on every API route
        if (!verifyBearerToken(req.headers.authorization, token)) {
          sendJson(req, res, 401, {
            error: 'UNAUTHORIZED',
            message: 'Missing or invalid bearer token',
          });
          return;
        }

        // --------------------------------------------------------------------
        // System & Settings
        // --------------------------------------------------------------------

        if (method === 'GET' && (pathname === '/api/health' || pathname === '/health')) {
          sendJson(req, res, 200, {
            ok: true,
            version: DAEMON_VERSION,
            pid: process.pid,
            uptimeMs: Math.max(0, Date.now() - startedAtMs),
            approvalMode: core.orchestrator.getApprovalMode(),
            workerCount: core.workerRegistry.list().length,
            wsClientCount: wsClients.size,
            checkedAt: new Date().toISOString(),
          });
          return;
        }

        if (method === 'GET' && pathname === '/api/settings/approval-mode') {
          sendJson(req, res, 200, {
            mode: core.orchestrator.getApprovalMode(),
          });
          return;
        }

        if (method === 'PUT' && pathname === '/api/settings/approval-mode') {
          const body = await readJsonBody(req);
          const mode = ApprovalModeSchema.parse(body.mode);
          const saved = core.orchestrator.setApprovalMode(mode);
          sendJson(req, res, 200, { mode: saved });
          return;
        }

        if (method === 'POST' && pathname === '/api/system/shutdown') {
          if (!options.onShutdownRequested) {
            sendJson(req, res, 501, {
              error: 'SHUTDOWN_NOT_SUPPORTED',
              message:
                'Graceful HTTP shutdown is disabled for this daemon instance',
            });
            return;
          }
          sendJson(req, res, 202, {
            ok: true,
            shuttingDown: true,
            pid: process.pid,
          });
          setImmediate(() => {
            void Promise.resolve(options.onShutdownRequested?.()).catch(
              () => {
                // Handled by caller shutdown lifecycle
              },
            );
          });
          return;
        }

        // --------------------------------------------------------------------
        // Workers & Quotas (MCP #1)
        // --------------------------------------------------------------------

        if (method === 'GET' && pathname === '/api/workers/quotas') {
          const workerId = url.searchParams.get('workerId') ?? undefined;
          const rawTaskType = url.searchParams.get('taskType');
          const taskType: TaskType | undefined = rawTaskType
            ? TaskTypeSchema.parse(rawTaskType)
            : undefined;
          const refresh = parseBoolParam(url.searchParams.get('refresh')) ?? false;
          const result = await core.orchestrator.listWorkersAndQuotas({
            ...(workerId ? { workerId } : {}),
            ...(taskType ? { taskType } : {}),
            refresh,
          });
          sendJson(req, res, 200, result);
          return;
        }

        // --------------------------------------------------------------------
        // Model Capability Profiles
        // --------------------------------------------------------------------

        if (method === 'GET' && pathname === '/api/profiles') {
          const workerId = url.searchParams.get('workerId') ?? undefined;
          sendJson(req, res, 200, {
            profiles: core.store.listModelProfiles(workerId),
          });
          return;
        }

        if (method === 'PUT' && pathname === '/api/profiles') {
          const body = await readJsonBody(req);
          const profile = ModelCapabilityProfileSchema.parse({
            ...body,
            updatedAt:
              typeof body.updatedAt === 'string'
                ? body.updatedAt
                : new Date().toISOString(),
          });
          const saved = core.store.upsertModelProfile(profile);
          core.eventBus.emit('profiles.updated', {
            count: core.store.listModelProfiles().length,
          });
          sendJson(req, res, 200, saved);
          return;
        }

        const deleteProfileMatch =
          /^\/api\/profiles\/([^/]+)\/([^/]+)\/(.+)$/.exec(pathname);
        if (
          method === 'DELETE' &&
          deleteProfileMatch &&
          deleteProfileMatch[1] &&
          deleteProfileMatch[2] &&
          deleteProfileMatch[3]
        ) {
          const workerId = decodeURIComponent(deleteProfileMatch[1]);
          const providerId = decodeURIComponent(deleteProfileMatch[2]);
          const modelId = decodeURIComponent(deleteProfileMatch[3]);
          const deleted = core.store.deleteModelProfile(
            workerId,
            providerId,
            modelId,
          );
          core.eventBus.emit('profiles.updated', {
            count: core.store.listModelProfiles().length,
          });
          sendJson(req, res, 200, { deleted });
          return;
        }

        // --------------------------------------------------------------------
        // Routing Rules
        // --------------------------------------------------------------------

        if (method === 'GET' && pathname === '/api/rules') {
          const enabledOnly =
            parseBoolParam(url.searchParams.get('enabledOnly')) ?? false;
          sendJson(req, res, 200, {
            rules: core.store.listRoutingRules(enabledOnly),
          });
          return;
        }

        const ruleMatch = /^\/api\/rules\/([^/]+)$/.exec(pathname);
        if (method === 'PUT' && ruleMatch && ruleMatch[1]) {
          const ruleId = decodeURIComponent(ruleMatch[1]);
          const body = await readJsonBody(req);
          const sortOrder =
            typeof body.sortOrder === 'number' && Number.isInteger(body.sortOrder)
              ? body.sortOrder
              : 0;
          const rule = RoutingRuleSchema.parse({
            ...body,
            id: ruleId,
          });
          const saved = core.store.upsertRoutingRule(rule, sortOrder);
          core.eventBus.emit('rules.updated', {
            count: core.store.listRoutingRules().length,
          });
          sendJson(req, res, 200, saved);
          return;
        }

        if (method === 'DELETE' && ruleMatch && ruleMatch[1]) {
          const ruleId = decodeURIComponent(ruleMatch[1]);
          const deleted = core.store.deleteRoutingRule(ruleId);
          core.eventBus.emit('rules.updated', {
            count: core.store.listRoutingRules().length,
          });
          sendJson(req, res, 200, { deleted });
          return;
        }

        // --------------------------------------------------------------------
        // Budgets & Usage Summary
        // --------------------------------------------------------------------

        if (method === 'GET' && pathname === '/api/budgets') {
          const enabledOnly =
            parseBoolParam(url.searchParams.get('enabledOnly')) ?? false;
          sendJson(req, res, 200, {
            budgets: core.store.listBudgets(enabledOnly),
          });
          return;
        }

        const budgetMatch = /^\/api\/budgets\/([^/]+)$/.exec(pathname);
        if (method === 'PUT' && budgetMatch && budgetMatch[1]) {
          const budgetId = decodeURIComponent(budgetMatch[1]);
          const body = await readJsonBody(req);
          const parsed = BudgetPolicyInputSchema.parse({
            ...body,
            id: budgetId,
          });
          const saved: BudgetPolicyRecord = core.store.upsertBudget({
            id: budgetId,
            scopeType: parsed.scopeType,
            scopeKey: parsed.scopeKey,
            ...(parsed.dailyLimitCost !== undefined
              ? { dailyLimitCost: parsed.dailyLimitCost }
              : {}),
            ...(parsed.monthlyLimitCost !== undefined
              ? { monthlyLimitCost: parsed.monthlyLimitCost }
              : {}),
            currency: parsed.currency,
            enabled: parsed.enabled,
          });
          core.eventBus.emit('budgets.updated', {
            count: core.store.listBudgets().length,
          });
          sendJson(req, res, 200, saved);
          return;
        }

        if (method === 'DELETE' && budgetMatch && budgetMatch[1]) {
          const budgetId = decodeURIComponent(budgetMatch[1]);
          const deleted = core.store.deleteBudget(budgetId);
          core.eventBus.emit('budgets.updated', {
            count: core.store.listBudgets().length,
          });
          sendJson(req, res, 200, { deleted });
          return;
        }

        if (method === 'GET' && pathname === '/api/usage/summary') {
          const workerId = url.searchParams.get('workerId') ?? undefined;
          const providerId = url.searchParams.get('providerId') ?? undefined;
          const modelId = url.searchParams.get('modelId') ?? undefined;
          const planId = url.searchParams.get('planId') ?? undefined;
          const day = url.searchParams.get('day') ?? undefined;
          const month = url.searchParams.get('month') ?? undefined;
          const summary = core.store.queryUsageSummary({
            ...(workerId ? { workerId } : {}),
            ...(providerId ? { providerId } : {}),
            ...(modelId ? { modelId } : {}),
            ...(planId ? { planId } : {}),
            ...(day ? { day } : {}),
            ...(month ? { month } : {}),
          });
          sendJson(req, res, 200, summary);
          return;
        }

        if (method === 'GET' && pathname === '/api/usage/report') {
          const days = parseIntParam(url.searchParams.get('days')) ?? 14;
          const recentLimit =
            parseIntParam(url.searchParams.get('recentLimit')) ?? 25;
          const report = core.store.queryUsageReport({ days, recentLimit });
          sendJson(req, res, 200, report);
          return;
        }

        // --------------------------------------------------------------------
        // Workspaces & Authorized Roots (MCP #2, #3)
        // --------------------------------------------------------------------

        if (method === 'GET' && pathname === '/api/workspaces') {
          const query = url.searchParams.get('query') ?? undefined;
          const techStack = url.searchParams.get('techStack') ?? undefined;
          const onlyGitRepos = parseBoolParam(
            url.searchParams.get('onlyGitRepos'),
          );
          const rescan = parseBoolParam(url.searchParams.get('rescan')) ?? false;
          const workspaces = await core.workspaceManager.listWorkspaces({
            ...(query ? { query } : {}),
            ...(techStack ? { techStack } : {}),
            ...(onlyGitRepos !== undefined ? { onlyGitRepos } : {}),
            rescan,
          });
          sendJson(req, res, 200, { workspaces });
          return;
        }

        if (method === 'POST' && pathname === '/api/workspaces') {
          const body = RegisterWorkspaceBodySchema.parse(await readJsonBody(req));
          const saved = await core.workspaceManager.registerWorkspace({
            ...(body.id ? { id: body.id } : {}),
            path: body.path,
            ...(body.name ? { name: body.name } : {}),
            ...(body.description ? { description: body.description } : {}),
          });
          core.eventBus.emit('workspaces.updated', {
            count: core.store.listWorkspaces().length,
          });
          sendJson(req, res, 201, saved);
          return;
        }

        if (method === 'POST' && pathname === '/api/workspaces/ensure') {
          const body = EnsureWorkspaceInputSchema.parse(await readJsonBody(req));
          const workspace = await core.workspaceManager.ensureWorkspace(body);
          core.eventBus.emit('workspaces.updated', {
            count: core.store.listWorkspaces().length,
          });
          sendJson(req, res, 200, workspace);
          return;
        }

        const workspaceDeleteMatch = /^\/api\/workspaces\/([^/]+)$/.exec(pathname);
        if (method === 'DELETE' && workspaceDeleteMatch && workspaceDeleteMatch[1]) {
          const workspaceId = decodeURIComponent(workspaceDeleteMatch[1]);
          const deleted = core.workspaceManager.removeWorkspace(workspaceId);
          core.eventBus.emit('workspaces.updated', {
            count: core.store.listWorkspaces().length,
          });
          sendJson(req, res, 200, { deleted });
          return;
        }

        if (method === 'GET' && pathname === '/api/authorized-roots') {
          sendJson(req, res, 200, {
            roots: core.workspaceManager.listAuthorizedRoots(),
          });
          return;
        }

        if (method === 'POST' && pathname === '/api/authorized-roots') {
          const body = RegisterAuthorizedRootBodySchema.parse(
            await readJsonBody(req),
          );
          const root = await core.workspaceManager.registerAuthorizedRoot({
            ...(body.id ? { id: body.id } : {}),
            path: body.path,
            ...(body.name ? { name: body.name } : {}),
            ...(body.autoScan !== undefined ? { autoScan: body.autoScan } : {}),
            ...(body.allowCreateSubdir !== undefined
              ? { allowCreateSubdir: body.allowCreateSubdir }
              : {}),
            ...(body.maxDepth !== undefined ? { maxDepth: body.maxDepth } : {}),
          });
          core.eventBus.emit('workspaces.updated', {
            count: core.store.listWorkspaces().length,
          });
          sendJson(req, res, 201, root);
          return;
        }

        const rootDeleteMatch = /^\/api\/authorized-roots\/([^/]+)$/.exec(pathname);
        if (method === 'DELETE' && rootDeleteMatch && rootDeleteMatch[1]) {
          const rootId = decodeURIComponent(rootDeleteMatch[1]);
          const deleted = core.workspaceManager.removeAuthorizedRoot(rootId);
          core.eventBus.emit('workspaces.updated', {
            count: core.store.listWorkspaces().length,
          });
          sendJson(req, res, 200, { deleted });
          return;
        }

        if (method === 'GET' && pathname === '/api/worktrees') {
          const tasks = core.store.listTasksWithWorktree();
          const workspacesById = new Map(
            core.store.listWorkspaces().map((w) => [w.id, w]),
          );
          const plansById = new Map(
            core.store.listPlans().map((p) => [p.id, p]),
          );
          const worktrees = tasks.map((t) => {
            const ws = workspacesById.get(t.workspaceId);
            const plan = plansById.get(t.planId);
            return {
              taskId: t.id,
              planId: t.planId,
              planTitle: plan?.title ?? t.planId,
              nodeId: t.nodeId,
              ...(t.title ? { nodeTitle: t.title } : {}),
              workspaceId: t.workspaceId,
              workspaceName: ws?.name ?? t.workspaceId,
              ...(ws?.path ? { workspacePath: ws.path } : {}),
              ...(t.worktreeBranch ? { branch: t.worktreeBranch } : {}),
              ...(t.worktreePath ? { worktreePath: t.worktreePath } : {}),
              ...(t.baseBranch ? { baseBranch: t.baseBranch } : {}),
              status: t.status,
              active: Boolean(t.worktreePath),
              workerId: t.workerId,
              modelId: t.modelId,
              updatedAt: t.updatedAt,
            };
          });
          sendJson(req, res, 200, { worktrees });
          return;
        }

        // --------------------------------------------------------------------
        // Execution Plans & Approval Gate (MCP #4, #5, #10)
        // --------------------------------------------------------------------

        if (method === 'GET' && pathname === '/api/plans') {
          const rawStatus = url.searchParams.get('status');
          const status: PlanStatus | undefined = rawStatus
            ? PlanStatusSchema.parse(rawStatus)
            : undefined;
          sendJson(req, res, 200, {
            plans: core.orchestrator.listPlans(status),
          });
          return;
        }

        if (method === 'POST' && pathname === '/api/plans') {
          const body = SubmitExecutionPlanInputSchema.parse(
            await readJsonBody(req),
          );
          const plan = await core.orchestrator.submitPlan(body);
          const statusCode = plan.status === 'pending_approval' ? 202 : 201;
          sendJson(req, res, statusCode, plan);
          return;
        }

        const planDetailMatch = /^\/api\/plans\/([^/]+)\/detail$/.exec(pathname);
        if (method === 'GET' && planDetailMatch && planDetailMatch[1]) {
          const planId = decodeURIComponent(planDetailMatch[1]);
          const planStatus = core.orchestrator.getPlanStatus(planId);
          const planRecord = core.store.getPlan(planId);
          const tasks = core.store.listTasksByPlan(planId);
          sendJson(req, res, 200, {
            plan: planStatus,
            ...(planRecord?.description
              ? { description: planRecord.description }
              : {}),
            tasks,
          });
          return;
        }

        const planGetMatch = /^\/api\/plans\/([^/]+)$/.exec(pathname);
        if (method === 'GET' && planGetMatch && planGetMatch[1]) {
          const planId = decodeURIComponent(planGetMatch[1]);
          sendJson(req, res, 200, core.orchestrator.getPlanStatus(planId));
          return;
        }

        const planApproveMatch = /^\/api\/plans\/([^/]+)\/approve$/.exec(pathname);
        if (method === 'POST' && planApproveMatch && planApproveMatch[1]) {
          const planId = decodeURIComponent(planApproveMatch[1]);
          const body = ApprovePlanBodySchema.parse(await readJsonBody(req));
          const approveOpts: ApprovePlanOptions = body.nodeOverrides
            ? {
                nodeOverrides: Object.fromEntries(
                  Object.entries(body.nodeOverrides).map(([k, v]) => [
                    k,
                    {
                      ...(v.workspaceId ? { workspaceId: v.workspaceId } : {}),
                      ...(v.workerId ? { workerId: v.workerId } : {}),
                      ...(v.providerId ? { providerId: v.providerId } : {}),
                      ...(v.modelId ? { modelId: v.modelId } : {}),
                      ...(v.budgetCap ? { budgetCap: v.budgetCap } : {}),
                    },
                  ]),
                ),
              }
            : {};
          const plan = await core.orchestrator.approvePlan(planId, approveOpts);
          sendJson(req, res, 200, plan);
          return;
        }

        const planRejectMatch = /^\/api\/plans\/([^/]+)\/reject$/.exec(pathname);
        if (method === 'POST' && planRejectMatch && planRejectMatch[1]) {
          const planId = decodeURIComponent(planRejectMatch[1]);
          const body = RejectOrCancelBodySchema.parse(await readJsonBody(req));
          const plan = core.orchestrator.rejectPlan(planId, body.reason);
          sendJson(req, res, 200, plan);
          return;
        }

        const planCancelMatch = /^\/api\/plans\/([^/]+)\/cancel$/.exec(pathname);
        if (method === 'POST' && planCancelMatch && planCancelMatch[1]) {
          const planId = decodeURIComponent(planCancelMatch[1]);
          const body = RejectOrCancelBodySchema.parse(await readJsonBody(req));
          const payload = CancelTaskOrPlanInputSchema.parse({
            planId,
            keepBranch: body.keepBranch ?? false,
            ...(body.reason ? { reason: body.reason } : {}),
          });
          const result = await core.orchestrator.cancelTaskOrPlan(payload);
          sendJson(req, res, 200, result);
          return;
        }

        // --------------------------------------------------------------------
        // Single-Task Collaboration (MCP #6, #7, #8, #9, #10)
        // --------------------------------------------------------------------

        const taskResultMatch = /^\/api\/tasks\/([^/]+)\/result$/.exec(pathname);
        if (method === 'GET' && taskResultMatch && taskResultMatch[1]) {
          const taskId = decodeURIComponent(taskResultMatch[1]);
          const maxDiffLines =
            parseIntParam(url.searchParams.get('maxDiffLines')) ?? 120;
          const result = await core.orchestrator.getTaskResult(
            taskId,
            maxDiffLines,
          );
          sendJson(req, res, 200, result);
          return;
        }

        const taskCompleteMatch = /^\/api\/tasks\/([^/]+)\/complete$/.exec(pathname);
        if (method === 'POST' && taskCompleteMatch && taskCompleteMatch[1]) {
          const taskId = decodeURIComponent(taskCompleteMatch[1]);
          const updated = core.orchestrator.completeTaskReview(taskId);
          sendJson(req, res, 200, updated);
          return;
        }

        const taskMergeMatch = /^\/api\/tasks\/([^/]+)\/merge$/.exec(pathname);
        if (method === 'POST' && taskMergeMatch && taskMergeMatch[1]) {
          const taskId = decodeURIComponent(taskMergeMatch[1]);
          const rawBody = await readJsonBody(req);
          const payload = MergeTaskWorktreeInputSchema.parse({
            ...rawBody,
            taskId,
          });
          const result = await core.orchestrator.mergeTaskWorktree(payload);
          sendJson(req, res, 200, result);
          return;
        }

        const taskCancelMatch = /^\/api\/tasks\/([^/]+)\/cancel$/.exec(pathname);
        if (method === 'POST' && taskCancelMatch && taskCancelMatch[1]) {
          const taskId = decodeURIComponent(taskCancelMatch[1]);
          const body = RejectOrCancelBodySchema.parse(await readJsonBody(req));
          const payload = CancelTaskOrPlanInputSchema.parse({
            taskId,
            keepBranch: body.keepBranch ?? false,
            ...(body.reason ? { reason: body.reason } : {}),
          });
          const result = await core.orchestrator.cancelTaskOrPlan(payload);
          sendJson(req, res, 200, result);
          return;
        }

        const sessionContinueMatch =
          /^\/api\/sessions\/([^/]+)\/continue$/.exec(pathname);
        if (
          method === 'POST' &&
          sessionContinueMatch &&
          sessionContinueMatch[1]
        ) {
          const sessionId = decodeURIComponent(sessionContinueMatch[1]);
          const rawBody = await readJsonBody(req);
          const wait = parseBoolParam(url.searchParams.get('wait')) ?? true;
          const payload = ContinueTaskSessionInputSchema.parse({
            ...rawBody,
            sessionId,
          });
          const result = await core.orchestrator.continueTaskSession(payload, {
            wait,
          });
          sendJson(req, res, wait ? 200 : 202, result);
          return;
        }

        const sessionTraceMatch = /^\/api\/sessions\/([^/]+)\/trace$/.exec(
          pathname,
        );
        if (method === 'GET' && sessionTraceMatch && sessionTraceMatch[1]) {
          const sessionId = decodeURIComponent(sessionTraceMatch[1]);
          const cursor = parseIntParam(url.searchParams.get('cursor'));
          const limit = parseIntParam(url.searchParams.get('limit')) ?? 50;
          const onlyErrors =
            parseBoolParam(url.searchParams.get('onlyErrors')) ?? false;
          const includeToolCalls =
            parseBoolParam(url.searchParams.get('includeToolCalls')) ?? true;

          const payload = GetTaskTraceInputSchema.parse({
            sessionId,
            ...(cursor !== undefined ? { cursor } : {}),
            limit,
            onlyErrors,
            includeToolCalls,
          });
          const page = await core.orchestrator.getTaskTrace(payload);
          sendJson(req, res, 200, page);
          return;
        }

        sendJson(req, res, 404, {
          error: 'NOT_FOUND',
          message: `Unknown route ${method} ${pathname}`,
        });
      } catch (error) {
        if (error instanceof DaemonHttpError) {
          sendJson(req, res, error.statusCode, {
            error: error.code,
            message: error.message,
          });
          return;
        }
        if (error instanceof RuleViolationError) {
          sendJson(req, res, 422, {
            error: 'RULE_VIOLATION',
            message: error.message,
            nodeViolations: error.nodeViolations,
          });
          return;
        }
        if (error instanceof OrchestratorError) {
          sendJson(req, res, error.statusCode, {
            error: error.code,
            message: error.message,
          });
          return;
        }
        if (error instanceof WorkspaceSecurityError) {
          sendJson(req, res, 403, {
            error: 'WORKSPACE_SECURITY_ERROR',
            message: error.message,
          });
          return;
        }
        if (error instanceof WorkspaceNotFoundError) {
          sendJson(req, res, 404, {
            error: 'WORKSPACE_NOT_FOUND',
            message: error.message,
          });
          return;
        }
        if (error instanceof WorkspaceValidationError) {
          sendJson(req, res, 400, {
            error: 'WORKSPACE_VALIDATION_ERROR',
            message: error.message,
          });
          return;
        }
        if (error instanceof ZodError) {
          sendJson(req, res, 400, {
            error: 'VALIDATION_ERROR',
            message: error.issues
              .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
              .join('; '),
            issues: error.issues,
          });
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        sendJson(req, res, 500, {
          error: 'INTERNAL_ERROR',
          message,
        });
      }
    })();
  });

  // WebSocket Upgrade handler on `/ws` with identical loopback/origin/token security
  server.on('upgrade', (req, socket, head) => {
    if (!isLoopbackHostHeader(req.headers.host)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    if (!isAllowedOriginHeader(req.headers.origin)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const url = new URL(req.url ?? '/', `http://${host}`);
    if (url.pathname !== '/ws') {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    const headerOk = verifyBearerToken(req.headers.authorization, token);
    const queryOk = verifyRawToken(url.searchParams.get('token'), token);
    if (!headerOk && !queryOk) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  let boundPort: number;
  try {
    boundPort = await listenOnLoopback(server, host, preferredPort);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (
      (code === 'EADDRINUSE' || code === 'EACCES') &&
      preferredPort !== 0 &&
      options.fallbackToRandomPort
    ) {
      boundPort = await listenOnLoopback(server, host, 0);
    } else {
      unsubscribeEvents();
      wss.close();
      throw error;
    }
  }

  const baseUrl = `http://${host}:${String(boundPort)}`;
  const wsUrl = `ws://${host}:${String(boundPort)}/ws`;
  const uiUrl = resolvedStaticDir ? `${baseUrl}/` : undefined;

  if (runtimeFilePath) {
    const runtimeInfo: DaemonRuntimeInfo = {
      version: DAEMON_VERSION,
      host,
      port: boundPort,
      baseUrl,
      wsUrl,
      token,
      pid: process.pid,
      startedAt: startedAtIso,
    };
    await writeDaemonRuntimeFile(runtimeFilePath, runtimeInfo);
  }

  let closed = false;
  return {
    host,
    port: boundPort,
    baseUrl,
    wsUrl,
    ...(uiUrl ? { uiUrl } : {}),
    token,
    runtimeFilePath,
    core,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      unsubscribeEvents();
      if (runtimeFilePath) {
        await removeDaemonRuntimeFileIfOwned(runtimeFilePath, process.pid);
      }
      await core.orchestrator.shutdown();
      for (const ws of wsClients) {
        try {
          ws.close(1001, 'Daemon shutting down');
        } catch {
          // Ignore
        }
      }
      wsClients.clear();
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => {
          server.closeAllConnections?.();
        }, 500);
        forceTimer.unref();
        server.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
        server.closeIdleConnections?.();
      });
      if (options.closeStoreOnShutdown) {
        core.store.close();
      }
    },
  };
}
