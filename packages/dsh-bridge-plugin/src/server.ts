import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  BridgeContinueTaskRequest,
  BridgeHealthResponse,
  BridgeStartTaskRequest,
} from '@agentmesh/shared';
import type { DshContext, DshLlmService, DshAgentRegistry, DshSessionsService } from './dsh-types.js';
import { collectModels, collectQuotas, type CollectorOptions } from './quotas.js';
import {
  BRIDGE_VERSION,
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  defaultRuntimeFilePath,
  generateBearerToken,
  isAllowedOriginHeader,
  isLoopbackHostHeader,
  removeRuntimeFileIfOwned,
  verifyBearerToken,
  writeRuntimeFile,
  type BridgeRuntimeInfo,
} from './security.js';
import { BridgeHttpError, BridgeSessionManager } from './sessions.js';

const MAX_BODY_BYTES = 1_048_576; // 1 MiB

export interface BridgeServerOptions extends CollectorOptions {
  readonly host?: string;
  readonly port?: number;
  readonly token?: string;
  readonly runtimeFilePath?: string | null;
}

export interface BridgeServerHandle {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly token: string;
  readonly runtimeFilePath: string | null;
  readonly sessions: BridgeSessionManager;
  close(): Promise<void>;
}

const KNOWN_OPTIONAL_SERVICES = [
  'llm',
  'agents',
  'sessions',
  'sessionQuery',
  'deepseekAccount',
  'webServer',
  'agentPresets',
  'subagents',
  'tokenMeter',
  'sandboxPolicy',
  'approval',
  'permissionPresets',
] as const;

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
  });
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
      throw new BridgeHttpError(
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
    throw new BridgeHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BridgeHttpError(
      400,
      'INVALID_JSON_OBJECT',
      'Request body must be a JSON object',
    );
  }
  return parsed as Record<string, unknown>;
}

function asNonEmptyString(
  obj: Record<string, unknown>,
  field: string,
): string {
  const val = obj[field];
  if (typeof val !== 'string' || val.trim() === '') {
    throw new BridgeHttpError(
      400,
      'INVALID_REQUEST',
      `Field "${field}" must be a non-empty string`,
    );
  }
  return val;
}

function asOptionalString(
  obj: Record<string, unknown>,
  field: string,
): string | undefined {
  const val = obj[field];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'string' || val.trim() === '') {
    throw new BridgeHttpError(
      400,
      'INVALID_REQUEST',
      `Field "${field}" must be a non-empty string when provided`,
    );
  }
  return val;
}

function asStringArray(
  obj: Record<string, unknown>,
  field: string,
): string[] {
  const val = obj[field];
  if (val === undefined || val === null) return [];
  if (!Array.isArray(val) || !val.every((item) => typeof item === 'string')) {
    throw new BridgeHttpError(
      400,
      'INVALID_REQUEST',
      `Field "${field}" must be an array of strings`,
    );
  }
  return val;
}

function parseBudgetCap(
  raw: unknown,
): BridgeStartTaskRequest['budgetCap'] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BridgeHttpError(
      400,
      'INVALID_REQUEST',
      'Field "budgetCap" must be an object',
    );
  }
  const obj = raw as Record<string, unknown>;
  const currency = obj.currency === 'USD' ? 'USD' : 'CNY';
  return {
    currency,
    ...(typeof obj.maxCost === 'number' && obj.maxCost > 0
      ? { maxCost: obj.maxCost }
      : {}),
    ...(typeof obj.maxTurns === 'number' &&
    Number.isInteger(obj.maxTurns) &&
    obj.maxTurns > 0
      ? { maxTurns: obj.maxTurns }
      : {}),
    ...(typeof obj.timeoutSeconds === 'number' &&
    Number.isInteger(obj.timeoutSeconds) &&
    obj.timeoutSeconds > 0
      ? { timeoutSeconds: obj.timeoutSeconds }
      : {}),
  };
}

function parseStartRequest(
  body: Record<string, unknown>,
): BridgeStartTaskRequest {
  const budgetCap = parseBudgetCap(body.budgetCap);
  const metadata =
    body.metadata &&
    typeof body.metadata === 'object' &&
    !Array.isArray(body.metadata)
      ? (body.metadata as Record<string, unknown>)
      : undefined;
  const providerId = asOptionalString(body, 'providerId');

  return {
    taskId: asNonEmptyString(body, 'taskId'),
    planId: asNonEmptyString(body, 'planId'),
    nodeId: asNonEmptyString(body, 'nodeId'),
    workspacePath: asNonEmptyString(body, 'workspacePath'),
    modelId: asNonEmptyString(body, 'modelId'),
    ...(providerId ? { providerId } : {}),
    goal: asNonEmptyString(body, 'goal'),
    constraints: asStringArray(body, 'constraints'),
    verifyCommands: asStringArray(body, 'verifyCommands'),
    ...(budgetCap ? { budgetCap } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function parseContinueRequest(
  body: Record<string, unknown>,
): BridgeContinueTaskRequest {
  const modelId = asOptionalString(body, 'modelId');
  const providerId = asOptionalString(body, 'providerId');
  const verifyCommands =
    body.verifyCommands !== undefined
      ? asStringArray(body, 'verifyCommands')
      : undefined;
  const budgetCap = parseBudgetCap(body.budgetCap);

  return {
    sessionId: asNonEmptyString(body, 'sessionId'),
    taskId: asNonEmptyString(body, 'taskId'),
    workspacePath: asNonEmptyString(body, 'workspacePath'),
    feedback: asNonEmptyString(body, 'feedback'),
    ...(modelId ? { modelId } : {}),
    ...(providerId ? { providerId } : {}),
    ...(verifyCommands ? { verifyCommands } : {}),
    ...(budgetCap ? { budgetCap } : {}),
  };
}

function detectAvailableServices(ctx: DshContext): string[] {
  const present: string[] = [];
  for (const serviceName of KNOWN_OPTIONAL_SERVICES) {
    if (ctx.get(serviceName) !== undefined) {
      present.push(serviceName);
    }
  }
  return present;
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
        reject(new Error('Failed to determine bridge listening address'));
        return;
      }
      resolve(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export async function startBridgeServer(
  ctx: DshContext,
  services: {
    readonly llm: DshLlmService;
    readonly agents: DshAgentRegistry;
    readonly sessions: DshSessionsService;
  },
  options: BridgeServerOptions = {},
): Promise<BridgeServerHandle> {
  const host = DEFAULT_BRIDGE_HOST;
  const preferredPort = options.port ?? DEFAULT_BRIDGE_PORT;
  const token = options.token ?? generateBearerToken();
  const runtimeFilePath =
    options.runtimeFilePath === null
      ? null
      : options.runtimeFilePath ?? defaultRuntimeFilePath();
  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();
  const sessionManager = new BridgeSessionManager(
    ctx,
    services.llm,
    services.agents,
    services.sessions,
  );

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        // 1. Loopback Host & Origin CSRF / DNS-rebinding guard
        if (!isLoopbackHostHeader(req.headers.host)) {
          sendJson(res, 403, { error: 'FORBIDDEN_HOST', message: 'Host header must be loopback' });
          return;
        }
        if (!isAllowedOriginHeader(req.headers.origin)) {
          sendJson(res, 403, { error: 'FORBIDDEN_ORIGIN', message: 'Origin header must be loopback' });
          return;
        }

        // 2. Timing-safe Bearer token authentication on every route
        if (!verifyBearerToken(req.headers.authorization, token)) {
          sendJson(res, 401, { error: 'UNAUTHORIZED', message: 'Missing or invalid bearer token' });
          return;
        }

        const method = (req.method ?? 'GET').toUpperCase();
        const url = new URL(req.url ?? '/', `http://${host}`);
        const pathname = url.pathname;

        // GET /health
        if (method === 'GET' && pathname === '/health') {
          const payload: BridgeHealthResponse = {
            ok: true,
            bridgeVersion: BRIDGE_VERSION,
            ...(options.dshVersion ? { dshVersion: options.dshVersion } : {}),
            pid: process.pid,
            uptimeMs: Math.max(0, Date.now() - startedAtMs),
            services: detectAvailableServices(ctx),
            checkedAt: new Date().toISOString(),
          };
          sendJson(res, 200, payload);
          return;
        }

        // GET /models
        if (method === 'GET' && pathname === '/models') {
          const payload = await collectModels(ctx, services.llm, options);
          sendJson(res, 200, payload);
          return;
        }

        // GET /quotas
        if (method === 'GET' && pathname === '/quotas') {
          const payload = await collectQuotas(ctx, services.llm, options);
          sendJson(res, 200, payload);
          return;
        }

        // POST /tasks/start
        if (method === 'POST' && pathname === '/tasks/start') {
          const body = await readJsonBody(req);
          const parsed = parseStartRequest(body);
          const wait =
            url.searchParams.get('wait') === 'true' ||
            url.searchParams.get('wait') === '1' ||
            parsed.metadata?.waitForCompletion === true;
          const result = await sessionManager.startTask(parsed, wait);
          sendJson(res, wait ? 200 : 202, result);
          return;
        }

        // POST /tasks/continue
        if (method === 'POST' && pathname === '/tasks/continue') {
          const body = await readJsonBody(req);
          const parsed = parseContinueRequest(body);
          const wait =
            url.searchParams.get('wait') === 'true' ||
            url.searchParams.get('wait') === '1';
          const result = await sessionManager.continueTask(parsed, wait);
          sendJson(res, wait ? 200 : 202, result);
          return;
        }

        // /tasks/:sessionId/trace
        const traceMatch = /^\/tasks\/([^/]+)\/trace$/.exec(pathname);
        if (method === 'GET' && traceMatch && traceMatch[1]) {
          const sessionId = decodeURIComponent(traceMatch[1]);
          const cursorParam = url.searchParams.get('cursor');
          const limitParam = url.searchParams.get('limit');
          const onlyErrorsParam = url.searchParams.get('onlyErrors');
          const includeToolCallsParam = url.searchParams.get('includeToolCalls');

          const cursor =
            cursorParam !== null && /^\d+$/.test(cursorParam)
              ? Number(cursorParam)
              : undefined;
          const limit =
            limitParam !== null && /^\d+$/.test(limitParam)
              ? Number(limitParam)
              : undefined;
          const onlyErrors =
            onlyErrorsParam === 'true' || onlyErrorsParam === '1';
          const includeToolCalls =
            includeToolCallsParam === null
              ? true
              : includeToolCallsParam !== 'false' &&
                includeToolCallsParam !== '0';

          const payload = await sessionManager.getTrace(sessionId, {
            ...(cursor !== undefined ? { cursor } : {}),
            ...(limit !== undefined ? { limit } : {}),
            onlyErrors,
            includeToolCalls,
          });
          sendJson(res, 200, payload);
          return;
        }

        // POST /tasks/:sessionId/cancel
        const cancelMatch = /^\/tasks\/([^/]+)\/cancel$/.exec(pathname);
        if (method === 'POST' && cancelMatch && cancelMatch[1]) {
          const sessionId = decodeURIComponent(cancelMatch[1]);
          const payload = await sessionManager.cancelTask(sessionId);
          sendJson(res, 200, payload);
          return;
        }

        // GET /tasks/:sessionId
        const statusMatch = /^\/tasks\/([^/]+)$/.exec(pathname);
        if (method === 'GET' && statusMatch && statusMatch[1]) {
          const sessionId = decodeURIComponent(statusMatch[1]);
          const status = sessionManager.getStatus(sessionId);
          if (!status) {
            sendJson(res, 404, {
              error: 'SESSION_NOT_FOUND',
              message: `Session "${sessionId}" not found`,
            });
            return;
          }
          sendJson(res, 200, status);
          return;
        }

        sendJson(res, 404, { error: 'NOT_FOUND', message: `Unknown route ${method} ${pathname}` });
      } catch (error) {
        if (error instanceof BridgeHttpError) {
          sendJson(res, error.statusCode, {
            error: error.code,
            message: error.message,
          });
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        sendJson(res, 500, {
          error: 'INTERNAL_ERROR',
          message,
        });
      }
    })();
  });

  let boundPort: number;
  try {
    boundPort = await listenOnLoopback(server, host, preferredPort);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EADDRINUSE' && preferredPort !== 0) {
      boundPort = await listenOnLoopback(server, host, 0);
    } else {
      throw error;
    }
  }

  const baseUrl = `http://${host}:${String(boundPort)}`;
  if (runtimeFilePath) {
    const runtimeInfo: BridgeRuntimeInfo = {
      version: BRIDGE_VERSION,
      host,
      port: boundPort,
      baseUrl,
      token,
      pid: process.pid,
      startedAt: startedAtIso,
    };
    await writeRuntimeFile(runtimeFilePath, runtimeInfo);
  }

  let closed = false;
  return {
    host,
    port: boundPort,
    baseUrl,
    token,
    runtimeFilePath,
    sessions: sessionManager,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await sessionManager.disposeAll();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      if (runtimeFilePath) {
        await removeRuntimeFileIfOwned(runtimeFilePath, process.pid);
      }
    },
  };
}
