import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import {
  isAllowedOriginHeader,
  isLoopbackHostHeader,
  verifyBearerToken,
} from '@agentmesh/core-daemon';
import { AGENTMESH_PROTOCOL_VERSION, DEFAULT_DAEMON_HOST } from '@agentmesh/shared';
import type { DaemonClient } from './daemon-client.js';
import { createAgentMeshMcpServer } from './mcp-server.js';

export const DEFAULT_MCP_HTTP_PORT = 47823 as const;

const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB

export interface McpHttpServerOptions {
  readonly port?: number;
  /** Optional Bearer token required on `/mcp` requests. */
  readonly token?: string;
  /** When true, runs stateless per-request transports instead of session-tracked ones. */
  readonly stateless?: boolean;
}

export interface McpHttpServerHandle {
  readonly host: string;
  readonly port: number;
  readonly mcpUrl: string;
  readonly healthUrl: string;
  close(): Promise<void>;
}

interface HttpSessionEntry {
  readonly server: McpServer;
  readonly transport: StreamableHTTPServerTransport;
}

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

async function readOptionalJsonBody(
  req: http.IncomingMessage,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_MCP_BODY_BYTES) {
      throw new Error(`Request body exceeds ${String(MAX_MCP_BODY_BYTES)} bytes`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return undefined;
  return JSON.parse(raw) as unknown;
}

function listenLoopback(
  server: http.Server,
  host: string,
  port: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address() as AddressInfo | null;
      if (!addr) {
        reject(new Error('Failed to determine MCP HTTP listening address'));
        return;
      }
      resolve(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/**
 * Starts a loopback-only (`127.0.0.1`) MCP Streamable HTTP server exposing
 * `/mcp` (POST/GET/DELETE) and `/health`.
 */
export async function startMcpHttpServer(
  client: DaemonClient,
  options: McpHttpServerOptions = {},
): Promise<McpHttpServerHandle> {
  const host = DEFAULT_DAEMON_HOST;
  const preferredPort = options.port ?? DEFAULT_MCP_HTTP_PORT;
  const expectedToken = options.token?.trim() || undefined;
  const stateless = options.stateless ?? false;
  const sessions = new Map<string, HttpSessionEntry>();

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        if (!isLoopbackHostHeader(req.headers.host)) {
          sendJson(res, 403, {
            error: 'FORBIDDEN_HOST',
            message: 'Host header must be loopback',
          });
          return;
        }
        if (!isAllowedOriginHeader(req.headers.origin)) {
          sendJson(res, 403, {
            error: 'FORBIDDEN_ORIGIN',
            message: 'Origin header must be loopback or Tauri webview',
          });
          return;
        }

        if (
          expectedToken &&
          !verifyBearerToken(req.headers.authorization, expectedToken)
        ) {
          sendJson(res, 401, {
            error: 'UNAUTHORIZED',
            message: 'Missing or invalid bearer token',
          });
          return;
        }

        const method = (req.method ?? 'GET').toUpperCase();
        const url = new URL(req.url ?? '/', `http://${host}`);

        if (method === 'GET' && url.pathname === '/health') {
          sendJson(res, 200, {
            ok: true,
            server: 'agentmesh-mcp',
            version: AGENTMESH_PROTOCOL_VERSION,
            transport: 'streamable-http',
            activeSessions: sessions.size,
          });
          return;
        }

        if (url.pathname !== '/mcp') {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `Unknown route ${method} ${url.pathname}`,
          });
          return;
        }

        if (stateless) {
          const parsedBody =
            method === 'POST' ? await readOptionalJsonBody(req) : undefined;
          const mcpServer = createAgentMeshMcpServer(client);
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });
          await mcpServer.connect(transport);
          res.once('close', () => {
            void transport.close();
            void mcpServer.close();
          });
          await transport.handleRequest(req, res, parsedBody);
          return;
        }

        const sessionHeader = req.headers['mcp-session-id'];
        const sessionId =
          typeof sessionHeader === 'string' && sessionHeader.trim().length > 0
            ? sessionHeader.trim()
            : undefined;

        if (method === 'POST') {
          const parsedBody = await readOptionalJsonBody(req);

          if (sessionId) {
            const entry = sessions.get(sessionId);
            if (!entry) {
              sendJson(res, 404, {
                jsonrpc: '2.0',
                error: { code: -32001, message: 'MCP session not found' },
                id: null,
              });
              return;
            }
            await entry.transport.handleRequest(req, res, parsedBody);
            return;
          }

          if (!isInitializeRequest(parsedBody)) {
            sendJson(res, 400, {
              jsonrpc: '2.0',
              error: {
                code: -32000,
                message: 'Bad Request: missing mcp-session-id for non-initialize request',
              },
              id: null,
            });
            return;
          }

          const mcpServer = createAgentMeshMcpServer(client);
          let assignedSessionId: string | undefined;
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sid) => {
              assignedSessionId = sid;
              sessions.set(sid, { server: mcpServer, transport });
            },
          });
          transport.onclose = () => {
            if (assignedSessionId) {
              sessions.delete(assignedSessionId);
            }
            void mcpServer.close();
          };

          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
          return;
        }

        if (method === 'GET' || method === 'DELETE') {
          if (!sessionId) {
            sendJson(res, 400, {
              jsonrpc: '2.0',
              error: { code: -32000, message: 'Missing mcp-session-id header' },
              id: null,
            });
            return;
          }
          const entry = sessions.get(sessionId);
          if (!entry) {
            sendJson(res, 404, {
              jsonrpc: '2.0',
              error: { code: -32001, message: 'MCP session not found' },
              id: null,
            });
            return;
          }
          await entry.transport.handleRequest(req, res);
          return;
        }

        sendJson(res, 405, {
          error: 'METHOD_NOT_ALLOWED',
          message: `Method ${method} is not supported on /mcp`,
        });
      } catch (err) {
        if (!res.headersSent) {
          const message = err instanceof Error ? err.message : String(err);
          sendJson(res, 500, {
            jsonrpc: '2.0',
            error: { code: -32603, message },
            id: null,
          });
        }
      }
    })();
  });

  const boundPort = await listenLoopback(server, host, preferredPort);
  const mcpUrl = `http://${host}:${String(boundPort)}/mcp`;
  const healthUrl = `http://${host}:${String(boundPort)}/health`;

  let closed = false;
  return {
    host,
    port: boundPort,
    mcpUrl,
    healthUrl,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const entries = [...sessions.values()];
      sessions.clear();
      await Promise.all(
        entries.map(async ({ transport, server: mcpServer }) => {
          try {
            await transport.close();
          } catch {
            // Ignore
          }
          try {
            await mcpServer.close();
          } catch {
            // Ignore
          }
        }),
      );
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
