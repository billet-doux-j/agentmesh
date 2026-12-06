import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  startDefaultDaemon,
  type DefaultDaemonHandle,
} from '../src/bootstrap.js';

const execFileAsync = promisify(execFile);

const MOCK_CLAUDE_CLI = fileURLToPath(
  new URL('../../adapter-cli/tests/fixtures/mock-claude-cli.mjs', import.meta.url),
);
const MOCK_CODEX_CLI = fileURLToPath(
  new URL('../../adapter-cli/tests/fixtures/mock-codex-cli.mjs', import.meta.url),
);
const MOCK_OPENCODE_CLI = fileURLToPath(
  new URL('../../adapter-cli/tests/fixtures/mock-opencode-cli.mjs', import.meta.url),
);

/**
 * Lightweight Mock DSH ACP server that honors DshAcpClient's `allow-once` permission
 * decision and writes real files inside the task's Git worktree directory.
 */
const MOCK_DSH_ACP_SCRIPT = `
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sessions = new Map();
let nextSid = 1;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const configOptions = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: JSON.stringify(['deepseek-account', 'deepseek-chat']),
    options: [
      {
        group: 'deepseek-account',
        name: 'DeepSeek Account',
        options: [
          { value: JSON.stringify(['deepseek-account', 'deepseek-chat']), name: 'DeepSeek Chat' },
          { value: JSON.stringify(['deepseek-account', 'deepseek-reasoner']), name: 'DeepSeek Reasoner' }
        ]
      }
    ]
  }
];

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (!msg.method) return;

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-dsh-acp', version: '0.2.2-e2e' },
        agentCapabilities: { sessionCapabilities: { close: {}, list: {}, resume: {} } },
        authMethods: []
      }
    });
    return;
  }

  if (msg.method === 'session/new') {
    const sid = 'dsh-acp-' + String(nextSid++);
    sessions.set(sid, { cwd: msg.params.cwd, model: configOptions[0].currentValue, turns: 0 });
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions } });
    return;
  }

  if (msg.method === 'session/resume') {
    const sid = msg.params.sessionId;
    if (!sessions.has(sid)) {
      sessions.set(sid, { cwd: msg.params.cwd, model: configOptions[0].currentValue, turns: 0 });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions } });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    const s = sessions.get(msg.params.sessionId);
    if (s && msg.params.configId === 'model') {
      s.model = msg.params.value;
      configOptions[0].currentValue = msg.params.value;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions } });
    return;
  }

  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const s = sessions.get(sid);
    s.turns += 1;
    const text = (msg.params.prompt || []).map((b) => b.text || '').join('');
    const regex = /\\[WRITE:([^=\\]]+)=([^\\]]*)\\]/g;
    let m;
    const written = [];
    while ((m = regex.exec(text)) !== null) {
      const rel = m[1].trim();
      const target = path.resolve(s.cwd, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, m[2] + '\\n', 'utf8');
      written.push(rel);
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'dsh-m-' + s.turns,
          content: { type: 'text', text: 'DSH Turn ' + s.turns + ' complete (wrote=' + written.join(',') + ')' }
        }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'usage_update', used: 620, size: 128000 }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (msg.method === 'session/close') {
    sessions.delete(msg.params.sessionId);
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
});
`;

const daemons: DefaultDaemonHandle[] = [];
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempGitRepo(repoDir: string): Promise<void> {
  await execFileAsync('git', ['init', '-b', 'main', repoDir]);
  await execFileAsync('git', ['config', 'user.email', 'test@agentmesh.local'], {
    cwd: repoDir,
  });
  await execFileAsync('git', ['config', 'user.name', 'AgentMesh Test'], {
    cwd: repoDir,
  });
  await writeFile(
    path.join(repoDir, 'README.md'),
    '# Multi-Agent DAG Repo\n',
    'utf8',
  );
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    await d.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('P3-2 Multi-Agent DAG orchestration (DSH + Claude Code + Codex CLI + OpenCode)', () => {
  it(
    'dispatches a single DAG plan across DSH and coding CLI workers in parallel isolated Git worktrees, aggregates unified quotas and usage report, supports rework, and merges cleanly',
    async () => {
      const tmp = await makeTempDir('agentmesh-p3-2-multi-agent-');
      const repoDir = path.join(tmp, 'multi-agent-repo');
      await initTempGitRepo(repoDir);

      // Prepare isolated mock DSH home with realistic whale-widget balance
      const dshHome = path.join(tmp, 'dsh-home');
      await mkdir(dshHome, { recursive: true });
      await writeFile(
        path.join(dshHome, '.dshw-usage.json'),
        JSON.stringify({
          lastBalance: 88.5,
          todayUsage: 1.25,
          updatedAt: new Date().toISOString(),
        }),
        'utf8',
      );
      const mockDshAcpPath = path.join(tmp, 'mock-dsh-acp.mjs');
      await writeFile(mockDshAcpPath, MOCK_DSH_ACP_SCRIPT, 'utf8');

      // Declarative workers.json registering Claude Code, Codex CLI, and OpenCode
      const workersCfgPath = path.join(tmp, 'workers.json');
      await writeFile(
        workersCfgPath,
        JSON.stringify(
          {
            version: 1,
            cliWorkers: [
              {
                type: 'claude-code',
                workerId: 'claude-code',
                command: process.execPath,
                baseArgs: [MOCK_CLAUDE_CLI],
                permissionMode: 'acceptEdits',
                currency: 'USD',
                dailyLimitCost: 5.0,
              },
              {
                type: 'codex',
                workerId: 'codex-cli',
                command: process.execPath,
                baseArgs: [MOCK_CODEX_CLI],
                sandboxMode: 'workspace-write',
                currency: 'USD',
                dailyLimitCost: 5.0,
              },
              {
                type: 'opencode',
                workerId: 'opencode-cli',
                transport: 'cli',
                command: process.execPath,
                baseArgs: [MOCK_OPENCODE_CLI],
                currency: 'USD',
                dailyLimitCost: 5.0,
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );

      const daemon = await startDefaultDaemon({
        port: 0,
        runtimeFilePath: null,
        uiDir: null,
        dbPath: path.join(tmp, 'state.sqlite'),
        worktreeBaseDir: path.join(tmp, 'worktrees'),
        registerDshWorker: true,
        dsh: {
          workerId: 'dsh-desktop',
          mode: 'acp-only',
          acpPermissionDecision: 'allow-once',
          cli: {
            customSpawn: {
              command: process.execPath,
              baseArgs: [mockDshAcpPath],
            },
          },
          quotas: {
            dshHome,
            deepSeekApi: { allowEnvFallback: false },
          },
        },
        workersConfigPath: workersCfgPath,
        initialApprovalMode: 'manual',
      });
      daemons.push(daemon);

      const authHeaders = {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      };

      // 1. Register Git workspace
      const wsRes = await fetch(`${daemon.baseUrl}/api/workspaces`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          id: 'ws-multi',
          path: repoDir,
          name: 'Multi-Agent Repo',
        }),
      });
      expect(wsRes.status).toBe(201);

      // 2. Verify unified `/api/workers/quotas` exposes DSH + Claude Code + Codex + OpenCode
      const qRes = await fetch(
        `${daemon.baseUrl}/api/workers/quotas?refresh=true`,
        { headers: authHeaders },
      );
      expect(qRes.status).toBe(200);
      const qData = (await qRes.json()) as {
        workers: Array<{ workerId: string; kind: string; status: string }>;
        models: Array<{
          snapshot: {
            workerId: string;
            providerId: string;
            modelId: string;
            availability: string;
            localBudget: { dailyUsedCost: number; dailyLimitCost?: number };
            quota: { remainingAmount?: number; unit: string };
          };
          allowed: boolean;
        }>;
      };

      const workerIds = qData.workers.map((w) => w.workerId).sort();
      expect(workerIds).toEqual([
        'claude-code',
        'codex-cli',
        'dsh-desktop',
        'opencode-cli',
      ]);
      expect(
        qData.workers.every(
          (w) => w.status === 'online' || w.status === 'degraded',
        ),
      ).toBe(true);

      // Confirm models across all 4 workers are discoverable and routable
      expect(
        qData.models.some(
          (m) =>
            m.snapshot.workerId === 'dsh-desktop' &&
            m.snapshot.modelId === 'deepseek-chat' &&
            m.allowed,
        ),
      ).toBe(true);
      expect(
        qData.models.some(
          (m) =>
            m.snapshot.workerId === 'claude-code' &&
            m.snapshot.modelId === 'claude-sonnet-4-6' &&
            m.allowed,
        ),
      ).toBe(true);
      expect(
        qData.models.some(
          (m) =>
            m.snapshot.workerId === 'codex-cli' &&
            m.snapshot.modelId === 'gpt-5-codex' &&
            m.allowed,
        ),
      ).toBe(true);
      expect(
        qData.models.some(
          (m) =>
            m.snapshot.workerId === 'opencode-cli' &&
            m.snapshot.modelId === 'deepseek-chat' &&
            m.allowed,
        ),
      ).toBe(true);

      // 3. Submit a 4-node DAG across ALL 4 workers (3 parallel upstream -> 1 downstream)
      const submitRes = await fetch(`${daemon.baseUrl}/api/plans`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          title: 'Multi-Agent Parallel Feature Plan',
          nodes: [
            {
              id: 'node-dsh',
              dependsOn: [],
              workspaceId: 'ws-multi',
              workerId: 'dsh-desktop',
              providerId: 'deepseek-account',
              modelId: 'deepseek-chat',
              taskType: 'coding',
              goal: 'Implement DSH module [WRITE:src/dsh-module.ts=export const dsh = 1;]',
              constraints: [],
              verifyCommands: ['node -e "process.exit(0)"'],
            },
            {
              id: 'node-claude',
              dependsOn: [],
              workspaceId: 'ws-multi',
              workerId: 'claude-code',
              providerId: 'anthropic',
              modelId: 'claude-sonnet-4-6',
              taskType: 'coding',
              goal: 'Implement Claude module [WRITE:src/claude-module.ts=export const claude = 1;]',
              constraints: [],
              verifyCommands: ['node -e "process.exit(0)"'],
            },
            {
              id: 'node-codex',
              dependsOn: [],
              workspaceId: 'ws-multi',
              workerId: 'codex-cli',
              providerId: 'openai',
              modelId: 'gpt-5-codex',
              taskType: 'coding',
              goal: 'Implement Codex module [WRITE:src/codex-module.ts=export const codex = 1;]',
              constraints: [],
              verifyCommands: ['node -e "process.exit(0)"'],
            },
            {
              id: 'node-opencode',
              dependsOn: ['node-dsh', 'node-claude', 'node-codex'],
              workspaceId: 'ws-multi',
              workerId: 'opencode-cli',
              providerId: 'deepseek',
              modelId: 'deepseek-chat',
              taskType: 'docs',
              goal: 'Summarize modules [WRITE:docs/summary.md=# Multi-Agent Done]',
              constraints: [],
              verifyCommands: [],
            },
          ],
        }),
      });
      expect(submitRes.status).toBe(202);
      const pending = (await submitRes.json()) as {
        planId: string;
        status: string;
      };
      expect(pending.status).toBe('pending_approval');

      // Approve the multi-agent plan
      const approveRes = await fetch(
        `${daemon.baseUrl}/api/plans/${encodeURIComponent(pending.planId)}/approve`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        },
      );
      expect(approveRes.status).toBe(200);

      const completed = await daemon.core.orchestrator.waitForPlan(
        pending.planId,
        30_000,
      );
      expect(completed.status).toBe('completed');
      expect(completed.nodes).toHaveLength(4);
      expect(completed.nodes.every((n) => n.status === 'completed')).toBe(true);

      const nodeDsh = completed.nodes.find((n) => n.nodeId === 'node-dsh')!;
      const nodeClaude = completed.nodes.find(
        (n) => n.nodeId === 'node-claude',
      )!;
      const nodeCodex = completed.nodes.find((n) => n.nodeId === 'node-codex')!;
      const nodeOpenCode = completed.nodes.find(
        (n) => n.nodeId === 'node-opencode',
      )!;

      // 4. Verify each node produced real isolated Git worktree diffs + rework on Claude Code
      const resClaude = await daemon.core.orchestrator.getTaskResult(
        nodeClaude.taskId,
      );
      expect(resClaude.changedFiles).toContain('src/claude-module.ts');
      expect(resClaude.usage.estimatedCost).toBe(0.0185);

      const rework = await daemon.core.orchestrator.continueTaskSession({
        sessionId: resClaude.sessionId,
        feedback:
          'Bump version [WRITE:src/claude-module.ts=export const claude = 2;]',
      });
      expect(rework.status).toBe('completed');
      expect(rework.summary).toContain('Claude Turn 2 complete');

      const tracePage = await daemon.core.orchestrator.getTaskTrace({
        sessionId: resClaude.sessionId,
        limit: 50,
        onlyErrors: false,
        includeToolCalls: true,
      });
      expect(tracePage.events.length).toBeGreaterThanOrEqual(4);

      // 5. Merge all 4 isolated Git worktrees back into `main` without conflicts
      for (const node of [nodeDsh, nodeClaude, nodeCodex, nodeOpenCode]) {
        const merged = await daemon.core.orchestrator.mergeTaskWorktree({
          taskId: node.taskId,
          mode: 'squash',
          deleteBranchAfterMerge: true,
        });
        expect(merged.merged).toBe(true);
        expect(merged.conflictFiles).toHaveLength(0);
      }

      // Verify final `main` branch contains all 4 agents' outputs (including Claude v2 rework!)
      expect(
        (await readFile(path.join(repoDir, 'src/dsh-module.ts'), 'utf8')).trim(),
      ).toBe('export const dsh = 1;');
      expect(
        (
          await readFile(path.join(repoDir, 'src/claude-module.ts'), 'utf8')
        ).trim(),
      ).toBe('export const claude = 2;');
      expect(
        (
          await readFile(path.join(repoDir, 'src/codex-module.ts'), 'utf8')
        ).trim(),
      ).toBe('export const codex = 1;');
      expect(
        (await readFile(path.join(repoDir, 'docs/summary.md'), 'utf8')).trim(),
      ).toBe('# Multi-Agent Done');

      // 6. Verify unified `/api/usage/report` aggregates consumption across all 4 workers
      const reportRes = await fetch(`${daemon.baseUrl}/api/usage/report`, {
        headers: authHeaders,
      });
      expect(reportRes.status).toBe(200);
      const report = (await reportRes.json()) as {
        today: {
          inputTokens: number;
          outputTokens: number;
          estimatedCost: number;
          entryCount: number;
        };
        byModel: Array<{
          workerId: string;
          providerId: string;
          modelId: string;
          inputTokens: number;
          outputTokens: number;
          estimatedCost: number;
        }>;
      };

      expect(report.today.entryCount).toBeGreaterThanOrEqual(5); // 4 nodes + 1 Claude rework
      expect(report.today.estimatedCost).toBeGreaterThan(0.04); // 2*0.0185 + 0.005275 + 0.0042 = 0.046475
      const reportedWorkers = new Set(report.byModel.map((m) => m.workerId));
      expect(reportedWorkers.has('dsh-desktop')).toBe(true);
      expect(reportedWorkers.has('claude-code')).toBe(true);
      expect(reportedWorkers.has('codex-cli')).toBe(true);
      expect(reportedWorkers.has('opencode-cli')).toBe(true);

      // 7. Verify `/api/workers/quotas?refresh=true` reflects updated SQLite localBudget spend
      const qAfterRes = await fetch(
        `${daemon.baseUrl}/api/workers/quotas?refresh=true`,
        { headers: authHeaders },
      );
      expect(qAfterRes.status).toBe(200);
      const qAfter = (await qAfterRes.json()) as {
        models: Array<{
          snapshot: {
            workerId: string;
            modelId: string;
            localBudget: { dailyUsedCost: number; dailyLimitCost?: number };
            quota: { remainingAmount?: number; unit: string };
          };
        }>;
      };
      const claudeSnap = qAfter.models.find(
        (m) =>
          m.snapshot.workerId === 'claude-code' &&
          m.snapshot.modelId === 'claude-sonnet-4-6',
      )!.snapshot;
      expect(claudeSnap.quota.unit).toBe('USD');
      expect(claudeSnap.localBudget.dailyUsedCost).toBeCloseTo(0.037, 4);
      expect(claudeSnap.quota.remainingAmount).toBeCloseTo(4.963, 4);

      const codexSnap = qAfter.models.find(
        (m) =>
          m.snapshot.workerId === 'codex-cli' &&
          m.snapshot.modelId === 'gpt-5-codex',
      )!.snapshot;
      expect(codexSnap.quota.unit).toBe('USD');
      expect(codexSnap.localBudget.dailyUsedCost).toBeCloseTo(0.005275, 5);
      expect(codexSnap.quota.remainingAmount).toBeCloseTo(4.994725, 5);

      const opencodeSnap = qAfter.models.find(
        (m) =>
          m.snapshot.workerId === 'opencode-cli' &&
          m.snapshot.modelId === 'deepseek-chat',
      )!.snapshot;
      expect(opencodeSnap.quota.unit).toBe('USD');
      expect(opencodeSnap.localBudget.dailyUsedCost).toBeCloseTo(0.0042, 4);
      expect(opencodeSnap.quota.remainingAmount).toBeCloseTo(4.9958, 4);
    },
    45_000,
  );
});
