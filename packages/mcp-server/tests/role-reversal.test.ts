import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  runGit,
  startDefaultDaemon,
  type DefaultDaemonHandle,
} from '@agentmesh/core-daemon';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DaemonClient,
  startMcpHttpServer,
  type McpHttpServerHandle,
} from '../src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MCP_CLI_DIST = path.resolve(__dirname, '..', 'dist', 'cli.js');
const MOCK_AGY_CLI = path.resolve(
  __dirname,
  '..',
  '..',
  'adapter-cli',
  'tests',
  'fixtures',
  'mock-agy-cli.mjs',
);
const MOCK_CODEX_CLI = path.resolve(
  __dirname,
  '..',
  '..',
  'adapter-cli',
  'tests',
  'fixtures',
  'mock-codex-cli.mjs',
);

const daemons: DefaultDaemonHandle[] = [];
const httpServers: McpHttpServerHandle[] = [];
const mcpClients: Client[] = [];
const tempDirs: string[] = [];

function parseToolJson<T>(result: {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}): T {
  const firstText = result.content?.find((c) => c.type === 'text')?.text ?? '';
  return JSON.parse(firstText) as T;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(async () => {
  while (mcpClients.length > 0) {
    const client = mcpClients.pop()!;
    await client.close().catch(() => {});
  }
  while (httpServers.length > 0) {
    const srv = httpServers.pop()!;
    await srv.close().catch(() => {});
  }
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    await d.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('P3-3 Master/Worker Role Reversal via Standard MCP', () => {
  it(
    'allows an external Master Agent (e.g. DSH / Claude Code) over Stdio + Streamable HTTP MCP to orchestrate AntigravityWorkerAdapter and CodexWorkerAdapter in parallel worktrees',
    async () => {
      const tmp = await mkdtemp(path.join(os.tmpdir(), 'agentmesh-p3-3-role-'));
      tempDirs.push(tmp);
      const projectsRoot = path.join(tmp, 'projects');
      await mkdir(projectsRoot, { recursive: true });

      // Declarative workers.json registering Antigravity (as worker!) + Codex CLI
      const workersCfgPath = path.join(tmp, 'workers.json');
      await writeFile(
        workersCfgPath,
        JSON.stringify(
          {
            version: 1,
            cliWorkers: [
              {
                type: 'antigravity',
                workerId: 'antigravity-worker',
                transport: 'cli',
                command: process.execPath,
                baseArgs: [MOCK_AGY_CLI],
                mode: 'accept-edits',
                effort: 'high',
                currency: 'USD',
                dailyLimitCost: 10.0,
              },
              {
                type: 'codex',
                workerId: 'codex-worker',
                command: process.execPath,
                baseArgs: [MOCK_CODEX_CLI],
                sandboxMode: 'workspace-write',
                currency: 'USD',
                dailyLimitCost: 10.0,
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );

      // Start AgentMesh Core Daemon (DSH acts as external Master via MCP, so DSH worker is disabled here)
      const daemon = await startDefaultDaemon({
        port: 0,
        runtimeFilePath: null,
        uiDir: null,
        dbPath: path.join(tmp, 'state.sqlite'),
        worktreeBaseDir: path.join(tmp, 'worktrees'),
        registerDshWorker: false,
        workersConfigPath: workersCfgPath,
        initialApprovalMode: 'manual',
      });
      daemons.push(daemon);

      const authHeaders = {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      };

      // Register an authorized parent root so the external Master Agent can scaffold a workspace via MCP
      const rootRes = await fetch(`${daemon.baseUrl}/api/authorized-roots`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          id: 'root-projects',
          path: projectsRoot,
          autoScan: true,
          allowCreateSubdir: true,
        }),
      });
      expect(rootRes.status).toBe(201);

      // 1. External Master Agent #1 (simulating DSH / Claude Code) connects over REAL Stdio MCP transport
      const stdioTransport = new StdioClientTransport({
        command: process.execPath,
        args: [
          MCP_CLI_DIST,
          '--transport',
          'stdio',
          '--daemon-url',
          daemon.baseUrl,
          '--daemon-token',
          daemon.token,
          '--no-auto-start',
        ],
        stderr: 'pipe',
      });
      const masterClient = new Client({
        name: 'external-dsh-master',
        version: '1.0.0',
      });
      await masterClient.connect(stdioTransport);
      mcpClients.push(masterClient);

      // 2. Discover Antigravity + Codex workers & quotas via MCP
      const quotaCall = await masterClient.callTool({
        name: 'list_workers_and_quotas',
        arguments: { refresh: true },
      });
      expect(quotaCall.isError).toBeFalsy();
      const quotaData = parseToolJson<{
        workers: Array<{ workerId: string; kind: string; status: string }>;
        models: Array<{
          snapshot: { workerId: string; modelId: string };
          allowed: boolean;
        }>;
      }>(quotaCall as { content?: Array<{ type: string; text?: string }> });

      expect(quotaData.workers.map((w) => w.workerId).sort()).toEqual([
        'antigravity-worker',
        'codex-worker',
      ]);
      expect(
        quotaData.workers.find((w) => w.workerId === 'antigravity-worker')
          ?.kind,
      ).toBe('antigravity');
      expect(
        quotaData.models.some(
          (m) =>
            m.snapshot.workerId === 'antigravity-worker' &&
            m.snapshot.modelId === 'gemini-3-pro' &&
            m.allowed,
        ),
      ).toBe(true);

      // 3. Provision a fresh Git repository via `ensure_workspace`
      const ensureCall = await masterClient.callTool({
        name: 'ensure_workspace',
        arguments: {
          parentRootId: 'root-projects',
          dirName: 'reversed-role-app',
          initGit: true,
          description: 'Created by external Master Agent',
        },
      });
      expect(ensureCall.isError).toBeFalsy();
      const workspace = parseToolJson<{
        id: string;
        path: string;
        isGitRepo: boolean;
      }>(ensureCall as { content?: Array<{ type: string; text?: string }> });
      expect(workspace.isGitRepo).toBe(true);
      const repoDir = workspace.path;

      // Seed an initial commit so git worktree add can branch from HEAD
      await writeFile(path.join(repoDir, 'README.md'), '# Reversed Role Repo\n', 'utf8');
      await runGit(['config', 'user.email', 'test@agentmesh.local'], repoDir);
      await runGit(['config', 'user.name', 'AgentMesh Test'], repoDir);
      await runGit(['add', '.'], repoDir);
      await runGit(['commit', '-m', 'init'], repoDir);

      // 4. External Master submits a 2-node parallel DAG delegating to Antigravity + Codex
      const submitCall = await masterClient.callTool({
        name: 'submit_execution_plan',
        arguments: {
          title: 'External Master -> Antigravity + Codex Parallel Plan',
          nodes: [
            {
              id: 'agy-task',
              dependsOn: [],
              workspaceId: workspace.id,
              workerId: 'antigravity-worker',
              providerId: 'google-antigravity',
              modelId: 'gemini-3-pro',
              taskType: 'coding',
              goal: 'Implement core service [WRITE:src/agy-service.ts=export const service = "v1";]',
              constraints: ['Keep pure TypeScript'],
              verifyCommands: ['node -e "process.exit(0)"'],
            },
            {
              id: 'codex-task',
              dependsOn: [],
              workspaceId: workspace.id,
              workerId: 'codex-worker',
              providerId: 'openai',
              modelId: 'gpt-5-codex',
              taskType: 'refactor',
              goal: 'Implement helper [WRITE:src/codex-helper.ts=export const helper = true;]',
              constraints: [],
              verifyCommands: ['node -e "process.exit(0)"'],
            },
          ],
        },
      });
      expect(submitCall.isError).toBeFalsy();
      const submitData = parseToolJson<{ planId: string; status: string }>(
        submitCall as { content?: Array<{ type: string; text?: string }> },
      );
      expect(submitData.status).toBe('pending_approval');

      // Human approves the plan at the Daemon approval gate
      const approveRes = await fetch(
        `${daemon.baseUrl}/api/plans/${encodeURIComponent(submitData.planId)}/approve`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        },
      );
      expect(approveRes.status).toBe(200);

      // External Master polls `get_plan_status` until completed
      let planStatus:
        | {
            status: string;
            nodes: Array<{
              nodeId: string;
              taskId: string;
              status: string;
              sessionId?: string;
            }>;
          }
        | undefined;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const stCall = await masterClient.callTool({
          name: 'get_plan_status',
          arguments: { planId: submitData.planId },
        });
        planStatus = parseToolJson(
          stCall as { content?: Array<{ type: string; text?: string }> },
        );
        if (planStatus?.status === 'completed' || planStatus?.status === 'failed') {
          break;
        }
        await delay(150);
      }
      expect(planStatus?.status).toBe('completed');
      const agyNode = planStatus!.nodes.find((n) => n.nodeId === 'agy-task')!;
      const codexNode = planStatus!.nodes.find(
        (n) => n.nodeId === 'codex-task',
      )!;

      // 5. External Master inspects `get_task_result` & triggers same-conversation rework on Antigravity
      const resAgyCall = await masterClient.callTool({
        name: 'get_task_result',
        arguments: { taskId: agyNode.taskId },
      });
      const resAgy = parseToolJson<{
        sessionId: string;
        changedFiles: string[];
        summary: string;
        usage: { estimatedCost?: number };
      }>(resAgyCall as { content?: Array<{ type: string; text?: string }> });
      expect(resAgy.changedFiles).toContain('src/agy-service.ts');
      expect(resAgy.summary).toContain('Antigravity Turn 1 complete');

      const reworkCall = await masterClient.callTool({
        name: 'continue_task_session',
        arguments: {
          sessionId: resAgy.sessionId,
          feedback:
            'Upgrade service [WRITE:src/agy-service.ts=export const service = "v2-reworked";]',
        },
      });
      expect(reworkCall.isError).toBeFalsy();
      const reworkRes = parseToolJson<{ summary: string; status: string }>(
        reworkCall as { content?: Array<{ type: string; text?: string }> },
      );
      expect(reworkRes.status).toBe('completed');
      expect(reworkRes.summary).toContain('Antigravity Turn 2 complete');

      // Check paginated trace from Antigravity worker
      const traceCall = await masterClient.callTool({
        name: 'get_task_trace',
        arguments: { sessionId: resAgy.sessionId, limit: 20 },
      });
      const traceData = parseToolJson<{ events: Array<{ kind: string }> }>(
        traceCall as { content?: Array<{ type: string; text?: string }> },
      );
      expect(traceData.events.some((e) => e.kind === 'thought')).toBe(true);
      expect(traceData.events.some((e) => e.kind === 'tool_call')).toBe(true);

      // 6. Merge both isolated Git worktrees via MCP
      for (const taskId of [agyNode.taskId, codexNode.taskId]) {
        const mergeCall = await masterClient.callTool({
          name: 'merge_task_worktree',
          arguments: {
            taskId,
            mode: 'squash',
            deleteBranchAfterMerge: true,
          },
        });
        expect(mergeCall.isError).toBeFalsy();
        const mergeData = parseToolJson<{ merged: boolean }>(
          mergeCall as { content?: Array<{ type: string; text?: string }> },
        );
        expect(mergeData.merged).toBe(true);
      }

      expect(
        (
          await readFile(path.join(repoDir, 'src/agy-service.ts'), 'utf8')
        ).trim(),
      ).toBe('export const service = "v2-reworked";');
      expect(
        (
          await readFile(path.join(repoDir, 'src/codex-helper.ts'), 'utf8')
        ).trim(),
      ).toBe('export const helper = true;');

      // 7. Second external Master Agent (simulating Claude Code / Codex) connects over Streamable HTTP MCP
      const daemonClient = new DaemonClient({
        baseUrl: daemon.baseUrl,
        token: daemon.token,
        autoStartDaemon: false,
      });
      const mcpHttpToken = 'role-reversal-http-secret';
      const mcpHttp = await startMcpHttpServer(daemonClient, {
        port: 0,
        token: mcpHttpToken,
        stateless: false,
      });
      httpServers.push(mcpHttp);

      const httpTransport = new StreamableHTTPClientTransport(
        new URL(mcpHttp.mcpUrl),
        {
          requestInit: {
            headers: {
              Authorization: `Bearer ${mcpHttpToken}`,
            },
          },
        },
      );
      const httpMaster = new Client({
        name: 'external-claude-master',
        version: '1.0.0',
      });
      await httpMaster.connect(httpTransport);
      mcpClients.push(httpMaster);

      const httpQuotaCall = await httpMaster.callTool({
        name: 'list_workers_and_quotas',
        arguments: { refresh: true },
      });
      expect(httpQuotaCall.isError).toBeFalsy();
      const httpQuota = parseToolJson<{
        models: Array<{
          snapshot: {
            workerId: string;
            modelId: string;
            localBudget: { dailyUsedCost: number };
            quota: { remainingAmount?: number; unit: string };
          };
        }>;
      }>(httpQuotaCall as { content?: Array<{ type: string; text?: string }> });

      const agySnap = httpQuota.models.find(
        (m) =>
          m.snapshot.workerId === 'antigravity-worker' &&
          m.snapshot.modelId === 'gemini-3-pro',
      )!.snapshot;
      expect(agySnap.quota.unit).toBe('USD');
      // 2 Antigravity turns * $0.0112 = $0.0224
      expect(agySnap.localBudget.dailyUsedCost).toBeCloseTo(0.0224, 4);
      expect(agySnap.quota.remainingAmount).toBeCloseTo(9.9776, 4);
    },
    45_000,
  );
});
