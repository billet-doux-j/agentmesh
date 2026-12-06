import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  createDaemonCore,
  runGit,
  startDaemonServer,
  type DaemonCore,
  type DaemonServerHandle,
} from '@agentmesh/core-daemon';
import {
  MCP_TOOL_NAMES,
  type ContinueSessionInput,
  type ModelQuotaSnapshot,
  type StartTaskInput,
  type TaskResultPacket,
  type TaskRunHandle,
  type TraceEvent,
  type TraceFilter,
  type TracePage,
  type WorkerAdapter,
  type WorkerHealth,
} from '@agentmesh/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DaemonClient,
  startMcpHttpServer,
  type McpHttpServerHandle,
} from '../src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MCP_CLI_DIST = path.resolve(__dirname, '..', 'dist', 'cli.js');
const NOW_ISO = '2026-12-05T09:00:00.000Z';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseToolJson<T>(result: {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}): T {
  const firstText = result.content?.find((c) => c.type === 'text')?.text ?? '';
  return JSON.parse(firstText) as T;
}

class MockMcpWorker implements WorkerAdapter {
  readonly workerId = 'mock-dsh';
  readonly kind = 'dsh' as const;
  private seq = 0;
  private readonly traces = new Map<string, TraceEvent[]>();

  async healthCheck(): Promise<WorkerHealth> {
    return {
      workerId: this.workerId,
      kind: this.kind,
      status: 'online',
      transport: 'bridge',
      version: 'mock-mcp-1.0',
      latencyMs: 1,
      checkedAt: new Date().toISOString(),
    };
  }

  async listModelsAndQuotas(): Promise<ModelQuotaSnapshot[]> {
    return [
      {
        workerId: this.workerId,
        providerId: 'deepseek-account',
        modelId: 'deepseek-chat',
        displayName: 'DeepSeek Chat',
        availability: 'ok',
        quota: {
          source: 'agent_native',
          remainingAmount: 95,
          unit: 'CNY',
          refreshedAt: NOW_ISO,
        },
        localBudget: {
          dailyUsedCost: 0,
          dailyLimitCost: 50,
          monthlyUsedCost: 0,
          monthlyLimitCost: 500,
          currency: 'CNY',
        },
        capabilities: {
          tags: ['coding', 'test', 'fast'],
          costTier: 'low',
          qualityTier: 4,
        },
      },
      {
        workerId: this.workerId,
        providerId: 'workbuddy-cn',
        modelId: 'claude-opus-4',
        displayName: 'Claude Opus',
        availability: 'ok',
        quota: {
          source: 'agent_native',
          remainingAmount: 400,
          unit: 'credits',
          refreshedAt: NOW_ISO,
        },
        localBudget: {
          dailyUsedCost: 0,
          monthlyUsedCost: 0,
          currency: 'CNY',
        },
        capabilities: {
          tags: ['coding', 'reasoning'],
          costTier: 'high',
          qualityTier: 5,
        },
      },
    ];
  }

  async startTask(input: StartTaskInput): Promise<TaskRunHandle> {
    this.seq += 1;
    const sessionId = `mcp-sess-${String(this.seq)}`;
    const events: TraceEvent[] = [];
    this.traces.set(sessionId, events);

    const record = (ev: Omit<TraceEvent, 'seq' | 'timestamp'>) => {
      events.push({
        seq: events.length,
        timestamp: new Date().toISOString(),
        ...ev,
      });
    };

    const completion = (async (): Promise<TaskResultPacket> => {
      record({ kind: 'system', summary: `Starting ${input.nodeId}` });
      record({
        kind: 'tool_call',
        toolName: 'write_file',
        summary: `Write output for ${input.nodeId}`,
      });

      if (input.nodeId === 'node-a') {
        // First turn intentionally omits ready.flag so verify fails -> needs_review
        await writeFile(
          path.join(input.workspacePath, 'a.txt'),
          'draft-a\n',
          'utf8',
        );
      } else {
        await writeFile(
          path.join(input.workspacePath, `${input.nodeId}.txt`),
          `done-${input.nodeId}\n`,
          'utf8',
        );
      }

      return {
        taskId: input.taskId,
        planId: input.planId,
        nodeId: input.nodeId,
        sessionId,
        status: 'completed',
        summary: `Executed ${input.nodeId}`,
        changedFiles: [],
        diffStat: '',
        diffPreview: '',
        verifyResults: [],
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          estimatedCost: 0.1,
          costUnit: 'CNY',
          turns: 1,
          durationMs: 15,
        },
      };
    })();

    return {
      sessionId,
      taskId: input.taskId,
      workerId: this.workerId,
      transport: 'bridge',
      status: 'running',
      startedAt: new Date().toISOString(),
      waitForCompletion: () => completion,
    };
  }

  async continueSession(input: ContinueSessionInput): Promise<TaskRunHandle> {
    const events = this.traces.get(input.sessionId) ?? [];
    events.push({
      seq: events.length,
      timestamp: new Date().toISOString(),
      kind: 'message',
      summary: `Rework applied: ${input.feedback}`,
    });
    this.traces.set(input.sessionId, events);

    const completion = (async (): Promise<TaskResultPacket> => {
      await writeFile(
        path.join(input.workspacePath, 'ready.flag'),
        'ok\n',
        'utf8',
      );
      return {
        taskId: input.taskId,
        planId: 'rework',
        nodeId: 'node-a',
        sessionId: input.sessionId,
        status: 'completed',
        summary: 'Reworked and added ready.flag',
        changedFiles: ['ready.flag'],
        diffStat: '',
        diffPreview: '',
        verifyResults: [],
        usage: {
          inputTokens: 60,
          outputTokens: 30,
          estimatedCost: 0.05,
          costUnit: 'CNY',
          turns: 1,
          durationMs: 10,
        },
      };
    })();

    return {
      sessionId: input.sessionId,
      taskId: input.taskId,
      workerId: this.workerId,
      transport: 'bridge',
      status: 'running',
      startedAt: new Date().toISOString(),
      waitForCompletion: () => completion,
    };
  }

  async getTrace(
    sessionId: string,
    filter?: Partial<TraceFilter>,
  ): Promise<TracePage> {
    const all = this.traces.get(sessionId) ?? [];
    const cursor = filter?.cursor ?? 0;
    const limit = filter?.limit ?? 50;
    const events = all.slice(cursor, cursor + limit);
    return {
      sessionId,
      events,
      ...(cursor + events.length < all.length
        ? { nextCursor: cursor + events.length }
        : {}),
      totalCount: all.length,
      hasMore: cursor + events.length < all.length,
    };
  }

  async cancel(): Promise<void> {
    // No-op for fast mock
  }
}

describe('@agentmesh/mcp-server (10 standard tools over Streamable HTTP & Stdio)', () => {
  const tempDirs: string[] = [];
  const daemonServers: DaemonServerHandle[] = [];
  const httpServers: McpHttpServerHandle[] = [];
  const clients: Client[] = [];
  const cores: DaemonCore[] = [];

  async function makeTmpDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'agentmesh-mcp-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (clients.length > 0) {
      try {
        await clients.pop()?.close();
      } catch {
        // Ignore close errors
      }
    }
    while (httpServers.length > 0) {
      await httpServers.pop()?.close();
    }
    while (daemonServers.length > 0) {
      await daemonServers.pop()?.close();
    }
    while (cores.length > 0) {
      const core = cores.pop();
      if (core) {
        await core.orchestrator.shutdown();
        core.store.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    }
  });

  it(
    'exercises all 10 standard MCP tools end-to-end over Streamable HTTP transport',
    async () => {
      const tmp = await makeTmpDir();
      const projectsRoot = path.join(tmp, 'projects');
      const runtimeFilePath = path.join(tmp, 'daemon.runtime.json');
      await runGit(['--version'], tmp);

      const core = createDaemonCore({
        storeOptions: { dbPath: ':memory:' },
        worktreeOptions: { worktreeBaseDir: path.join(tmp, 'worktrees') },
      });
      cores.push(core);
      core.workerRegistry.register(new MockMcpWorker());
      core.orchestrator.setApprovalMode('auto');

      // Seed a hard rule capping docs tasks to low cost
      core.store.upsertRoutingRule({
        id: 'docs-low-only',
        name: 'Docs low cost cap',
        enabled: true,
        kind: 'task_type_cost_cap',
        taskTypes: ['docs'],
        maxCostTier: 'low',
      });

      // Create and authorize parent root directory
      await writeFile(path.join(tmp, 'placeholder.txt'), 'ok', 'utf8');
      await runGit(['init', '-b', 'main', projectsRoot], tmp);
      await rm(path.join(projectsRoot, '.git'), { recursive: true, force: true });
      const authRoot = await core.workspaceManager.registerAuthorizedRoot({
        id: 'root-dev',
        path: projectsRoot,
        autoScan: true,
        allowCreateSubdir: true,
      });

      const daemon = await startDaemonServer(core, {
        port: 0,
        runtimeFilePath,
      });
      daemonServers.push(daemon);

      const mcpToken = 'mcp-test-secret-token';
      const daemonClient = new DaemonClient({
        runtimeFilePath,
        autoStartDaemon: false,
      });
      const mcpHttp = await startMcpHttpServer(daemonClient, {
        port: 0,
        token: mcpToken,
      });
      httpServers.push(mcpHttp);

      // Security checks: unauthenticated & cross-origin must be rejected
      const noAuthRes = await fetch(mcpHttp.mcpUrl, { method: 'POST' });
      expect(noAuthRes.status).toBe(401);
      const badOriginRes = await fetch(mcpHttp.mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${mcpToken}`,
          Origin: 'https://evil.attacker.example',
        },
      });
      expect(badOriginRes.status).toBe(403);

      const client = new Client({
        name: 'agentmesh-test-client',
        version: '0.1.0',
      });
      clients.push(client);
      const transport = new StreamableHTTPClientTransport(
        new URL(mcpHttp.mcpUrl),
        {
          requestInit: {
            headers: {
              Authorization: `Bearer ${mcpToken}`,
            },
          },
        },
      );
      await client.connect(transport);

      // Verify exact 10 standard MCP tools registered
      const listed = await client.listTools();
      const toolNames = listed.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([...MCP_TOOL_NAMES].sort());

      // Tool #1: list_workers_and_quotas
      const quotasRes = await client.callTool({
        name: 'list_workers_and_quotas',
        arguments: { taskType: 'docs', refresh: true },
      });
      expect(quotasRes.isError).not.toBe(true);
      const quotasData = parseToolJson<{
        workers: Array<{ workerId: string }>;
        models: Array<{ snapshot: { modelId: string }; allowed: boolean }>;
      }>(quotasRes as never);
      expect(quotasData.workers[0]?.workerId).toBe('mock-dsh');
      expect(
        quotasData.models.find((m) => m.snapshot.modelId === 'claude-opus-4')
          ?.allowed,
      ).toBe(false);

      // Tool #3: ensure_workspace (valid + path-escape security check)
      const escapeRes = await client.callTool({
        name: 'ensure_workspace',
        arguments: { parentRootId: authRoot.id, dirName: '../escape' },
      });
      expect(escapeRes.isError).toBe(true);

      const ensureRes = await client.callTool({
        name: 'ensure_workspace',
        arguments: {
          parentRootId: authRoot.id,
          dirName: 'demo-app',
          initGit: true,
          description: 'Demo MCP repo',
        },
      });
      expect(ensureRes.isError).not.toBe(true);
      const workspace = parseToolJson<{ id: string; path: string; isGitRepo: boolean }>(
        ensureRes as never,
      );
      expect(workspace.isGitRepo).toBe(true);

      // Seed an initial commit so git worktree add works
      await writeFile(path.join(workspace.path, 'README.md'), '# Demo App\n', 'utf8');
      await runGit(['add', '-A'], workspace.path);
      await runGit(
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@agentmesh.local',
          'commit',
          '-m',
          'init',
        ],
        workspace.path,
      );

      // Tool #2: list_workspaces
      const wsListRes = await client.callTool({
        name: 'list_workspaces',
        arguments: { query: 'demo-app', onlyGitRepos: true },
      });
      expect(wsListRes.isError).not.toBe(true);
      const wsList = parseToolJson<{ workspaces: Array<{ id: string }> }>(
        wsListRes as never,
      );
      expect(wsList.workspaces.some((w) => w.id === workspace.id)).toBe(true);

      // Tool #4: submit_execution_plan (2-node DAG A -> B where A fails verify first)
      const submitRes = await client.callTool({
        name: 'submit_execution_plan',
        arguments: {
          title: 'MCP 10-Tool E2E Plan',
          nodes: [
            {
              id: 'node-a',
              dependsOn: [],
              workspaceId: workspace.id,
              workerId: 'mock-dsh',
              modelId: 'deepseek-chat',
              taskType: 'coding',
              goal: 'Create a.txt and ready.flag',
              verifyCommands: [
                `node -e "if(!require('fs').existsSync('ready.flag')) process.exit(1)"`,
              ],
            },
            {
              id: 'node-b',
              dependsOn: ['node-a'],
              workspaceId: workspace.id,
              workerId: 'mock-dsh',
              modelId: 'deepseek-chat',
              taskType: 'docs',
              goal: 'Create node-b.txt after node-a succeeds',
            },
          ],
        },
      });
      expect(submitRes.isError).not.toBe(true);
      const createdPlan = parseToolJson<{
        planId: string;
        nodes: Array<{ taskId: string; nodeId: string }>;
      }>(submitRes as never);
      const taskAId = createdPlan.nodes.find((n) => n.nodeId === 'node-a')!.taskId;
      const taskBId = createdPlan.nodes.find((n) => n.nodeId === 'node-b')!.taskId;

      // Tool #5: get_plan_status (poll until node-a pauses in needs_review)
      let planStatus = parseToolJson<{
        status: string;
        nodes: Array<{ nodeId: string; status: string; sessionId?: string }>;
      }>(
        (await client.callTool({
          name: 'get_plan_status',
          arguments: { planId: createdPlan.planId },
        })) as never,
      );
      const deadline = Date.now() + 8_000;
      while (
        planStatus.nodes.find((n) => n.nodeId === 'node-a')?.status !==
          'needs_review' &&
        Date.now() < deadline
      ) {
        await delay(40);
        planStatus = parseToolJson(
          (await client.callTool({
            name: 'get_plan_status',
            arguments: { planId: createdPlan.planId },
          })) as never,
        );
      }
      expect(
        planStatus.nodes.find((n) => n.nodeId === 'node-a')?.status,
      ).toBe('needs_review');
      expect(
        planStatus.nodes.find((n) => n.nodeId === 'node-b')?.status,
      ).toBe('waiting_deps');

      // Tool #6: get_task_result
      const resA1 = parseToolJson<TaskResultPacket>(
        (await client.callTool({
          name: 'get_task_result',
          arguments: { taskId: taskAId, maxDiffLines: 50 },
        })) as never,
      );
      expect(resA1.verifyResults[0]?.passed).toBe(false);
      expect(resA1.sessionId).toBeTruthy();

      // Tool #7: continue_task_session (rework fixes verify & wakes node-b)
      const reworkRes = await client.callTool({
        name: 'continue_task_session',
        arguments: {
          sessionId: resA1.sessionId,
          feedback: 'Please create ready.flag so verification passes',
        },
      });
      expect(reworkRes.isError).not.toBe(true);
      const reworkedPacket = parseToolJson<TaskResultPacket>(reworkRes as never);
      expect(reworkedPacket.status).toBe('completed');
      expect(reworkedPacket.verifyResults[0]?.passed).toBe(true);

      await core.orchestrator.waitForPlan(createdPlan.planId, 10_000);

      // Tool #8: get_task_trace
      const traceRes = await client.callTool({
        name: 'get_task_trace',
        arguments: {
          sessionId: resA1.sessionId,
          limit: 50,
          onlyErrors: false,
          includeToolCalls: true,
        },
      });
      expect(traceRes.isError).not.toBe(true);
      const tracePage = parseToolJson<TracePage>(traceRes as never);
      expect(tracePage.events.some((e) => e.kind === 'verify')).toBe(true);
      expect(tracePage.events.some((e) => e.kind === 'tool_call')).toBe(true);

      // Tool #9: merge_task_worktree (merge both tasks into main)
      for (const tid of [taskAId, taskBId]) {
        const mergeRes = await client.callTool({
          name: 'merge_task_worktree',
          arguments: { taskId: tid, mode: 'squash' },
        });
        expect(mergeRes.isError).not.toBe(true);
        expect(parseToolJson<{ merged: boolean }>(mergeRes as never).merged).toBe(
          true,
        );
      }
      expect(
        (await readFile(path.join(workspace.path, 'ready.flag'), 'utf8')).trim(),
      ).toBe('ok');
      expect(
        (await readFile(path.join(workspace.path, 'node-b.txt'), 'utf8')).trim(),
      ).toBe('done-node-b');

      // Tool #10: cancel_task_or_plan (submit a manual-mode plan and cancel it)
      core.orchestrator.setApprovalMode('manual');
      const pendingPlan = parseToolJson<{ planId: string; status: string }>(
        (await client.callTool({
          name: 'submit_execution_plan',
          arguments: {
            title: 'Plan to Cancel',
            nodes: [
              {
                id: 'c1',
                dependsOn: [],
                workspaceId: workspace.id,
                workerId: 'mock-dsh',
                modelId: 'deepseek-chat',
                taskType: 'coding',
                goal: 'Cancel me',
              },
            ],
          },
        })) as never,
      );
      expect(pendingPlan.status).toBe('pending_approval');

      const cancelRes = await client.callTool({
        name: 'cancel_task_or_plan',
        arguments: { planId: pendingPlan.planId, reason: 'No longer needed' },
      });
      expect(cancelRes.isError).not.toBe(true);
      const cancelData = parseToolJson<{ cancelledPlanIds: string[] }>(
        cancelRes as never,
      );
      expect(cancelData.cancelledPlanIds).toContain(pendingPlan.planId);
    },
    30_000,
  );

  it(
    'serves all 10 standard MCP tools over real Stdio subprocess transport',
    async () => {
      // Ensure built CLI artifact exists
      await access(MCP_CLI_DIST);

      const tmp = await makeTmpDir();
      const runtimeFilePath = path.join(tmp, 'daemon.runtime.json');
      const core = createDaemonCore({
        storeOptions: { dbPath: ':memory:' },
        worktreeOptions: { worktreeBaseDir: path.join(tmp, 'worktrees') },
      });
      cores.push(core);
      core.workerRegistry.register(new MockMcpWorker());

      const daemon = await startDaemonServer(core, {
        port: 0,
        runtimeFilePath,
      });
      daemonServers.push(daemon);

      const client = new Client({
        name: 'agentmesh-stdio-test',
        version: '0.1.0',
      });
      clients.push(client);

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [MCP_CLI_DIST, '--runtime-file', runtimeFilePath, '--no-auto-start'],
        stderr: 'pipe',
      });

      await client.connect(transport);

      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual(
        [...MCP_TOOL_NAMES].sort(),
      );

      const quotasRes = await client.callTool({
        name: 'list_workers_and_quotas',
        arguments: { refresh: true },
      });
      expect(quotasRes.isError).not.toBe(true);
      const quotas = parseToolJson<{
        workers: Array<{ workerId: string }>;
        models: Array<{ allowed: boolean }>;
      }>(quotasRes as never);
      expect(quotas.workers[0]?.workerId).toBe('mock-dsh');
      expect(quotas.models.length).toBeGreaterThanOrEqual(2);
    },
    20_000,
  );
});
