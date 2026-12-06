export {
  DaemonApiError,
  DaemonClient,
  type DaemonClientOptions,
} from './daemon-client.js';

export { createAgentMeshMcpServer } from './mcp-server.js';

export {
  DEFAULT_MCP_HTTP_PORT,
  startMcpHttpServer,
  type McpHttpServerHandle,
  type McpHttpServerOptions,
} from './http-transport.js';
