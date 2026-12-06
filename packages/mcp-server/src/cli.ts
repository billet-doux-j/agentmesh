#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DaemonClient } from './daemon-client.js';
import {
  DEFAULT_MCP_HTTP_PORT,
  startMcpHttpServer,
} from './http-transport.js';
import { createAgentMeshMcpServer } from './mcp-server.js';

interface ParsedArgs {
  transport: 'stdio' | 'http';
  port: number;
  httpToken?: string;
  stateless: boolean;
  daemonUrl?: string;
  daemonToken?: string;
  runtimeFilePath?: string;
  autoStartDaemon?: boolean;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const out: ParsedArgs = {
    transport:
      process.env.AGENTMESH_MCP_TRANSPORT?.trim() === 'http' ? 'http' : 'stdio',
    port: process.env.AGENTMESH_MCP_PORT
      ? Number.parseInt(process.env.AGENTMESH_MCP_PORT, 10)
      : DEFAULT_MCP_HTTP_PORT,
    stateless: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--transport' && (next === 'stdio' || next === 'http')) {
      out.transport = next;
      i += 1;
    } else if (arg === '--port' && next !== undefined) {
      const parsed = Number.parseInt(next, 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value: "${next}"`);
      }
      out.port = parsed;
      i += 1;
    } else if (arg === '--token' && next) {
      out.httpToken = next;
      i += 1;
    } else if (arg === '--stateless') {
      out.stateless = true;
    } else if (arg === '--daemon-url' && next) {
      out.daemonUrl = next;
      i += 1;
    } else if (arg === '--daemon-token' && next) {
      out.daemonToken = next;
      i += 1;
    } else if (arg === '--runtime-file' && next) {
      out.runtimeFilePath = next;
      i += 1;
    } else if (arg === '--no-auto-start') {
      out.autoStartDaemon = false;
    }
  }

  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const client = new DaemonClient({
    ...(args.daemonUrl ? { baseUrl: args.daemonUrl } : {}),
    ...(args.daemonToken ? { token: args.daemonToken } : {}),
    ...(args.runtimeFilePath ? { runtimeFilePath: args.runtimeFilePath } : {}),
    ...(args.autoStartDaemon !== undefined
      ? { autoStartDaemon: args.autoStartDaemon }
      : {}),
  });

  if (args.transport === 'http') {
    const httpServer = await startMcpHttpServer(client, {
      port: args.port,
      ...(args.httpToken ? { token: args.httpToken } : {}),
      stateless: args.stateless,
    });
    process.stderr.write(
      `[agentmesh-mcp] Streamable HTTP listening on ${httpServer.mcpUrl}\n`,
    );

    const shutdown = async () => {
      await httpServer.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }

  // Stdio transport: stdout is strictly reserved for JSON-RPC frames!
  const mcpServer = createAgentMeshMcpServer(client);
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  process.stderr.write('[agentmesh-mcp] Stdio server ready\n');

  const shutdown = async () => {
    await mcpServer.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[agentmesh-mcp] fatal error: ${message}\n`);
  process.exit(1);
});
