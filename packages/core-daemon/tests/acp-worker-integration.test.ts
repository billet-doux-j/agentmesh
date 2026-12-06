import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
const MOCK_ACP_SERVER = fileURLToPath(
  new URL('../../adapter-acp/tests/fixtures/mock-acp-server.mjs', import.meta.url),
);

const daemons: DefaultDaemonHandle[] = [];
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempGitRepo(repoDir: string): Promise<void> {
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@agentmesh.local'], {
    cwd: repoDir,
  });
  await execFileAsync('git', ['config', 'user.name', 'AgentMesh Test'], {
    cwd: repoDir,
  });
  await writeFile(path.join(repoDir, 'README.md'), '# ACP Test Repo\n', 'utf8');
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

describe('Core Daemon + generic AcpWorkerAdapter end-to-end DAG integration', () => {
  it(
    'loads an external ACP worker from workers.json, runs a 2-node DAG in isolated Git worktrees, supports rework, and merges cleanly',
    async () => {
      const tmp = await makeTempDir('agentmesh-p3-1-e2e-');
      const repoDir = path.join(tmp, 'demo-repo');
      await execFileAsync('git', ['init', '-b', 'main', repoDir]);
      await initTempGitRepo(repoDir);

      const workersCfgPath = path.join(tmp, 'workers.json');
      await writeFile(
        workersCfgPath,
        JSON.stringify(
          {
            version: 1,
            acpWorkers: [
              {
                workerId: 'acp-ext',
                kind: 'acp',
                enabled: true,
                command: process.execPath,
                args: [MOCK_ACP_SERVER, '--model-mode', 'config_options'],
                permissionPolicy: 'allow-once',
                probeCwd: repoDir,
                currency: 'USD',
                dailyLimitCost: 10,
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
        registerDshWorker: false,
        workersConfigPath: workersCfgPath,
        initialApprovalMode: 'manual',
      });
      daemons.push(daemon);

      const authHeaders = {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      };

      // 1. Register workspace
      const wsRes = await fetch(`${daemon.baseUrl}/api/workspaces`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ id: 'ws-acp', path: repoDir, name: 'ACP Repo' }),
      });
      expect(wsRes.status).toBe(201);

      // 2. Verify workers & quotas discovery includes our declarative ACP worker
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
          };
          allowed: boolean;
        }>;
      };
      expect(qData.workers).toHaveLength(1);
      expect(qData.workers[0]?.workerId).toBe('acp-ext');
      expect(qData.workers[0]?.kind).toBe('acp');
      expect(qData.workers[0]?.status).toBe('online');
      expect(
        qData.models.some(
          (m) =>
            m.snapshot.workerId === 'acp-ext' &&
            m.snapshot.modelId === 'mock-coder-fast' &&
            m.allowed,
        ),
      ).toBe(true);

      // 3. Submit a 2-node dependent DAG plan (A -> B) and approve it
      const submitRes = await fetch(`${daemon.baseUrl}/api/plans`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          title: 'ACP Multi-Step Feature',
          nodes: [
            {
              id: 'step-a',
              dependsOn: [],
              workspaceId: 'ws-acp',
              workerId: 'acp-ext',
              providerId: 'mock-provider',
              modelId: 'mock-coder-fast',
              taskType: 'coding',
              goal: 'Create module A [WRITE:alpha.txt=v1]',
              constraints: [],
              verifyCommands: ['node -e "process.exit(0)"'],
            },
            {
              id: 'step-b',
              dependsOn: ['step-a'],
              workspaceId: 'ws-acp',
              workerId: 'acp-ext',
              providerId: 'mock-provider',
              modelId: 'mock-reasoner-pro',
              taskType: 'docs',
              goal: 'Create doc B [WRITE:beta.txt=doc-v1]',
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
        20_000,
      );
      expect(completed.status).toBe('completed');
      expect(completed.nodes.every((n) => n.status === 'completed')).toBe(true);

      const nodeA = completed.nodes.find((n) => n.nodeId === 'step-a')!;
      const nodeB = completed.nodes.find((n) => n.nodeId === 'step-b')!;

      // 4. Verify structured result packet + same-session rework on step-a
      const resA = await daemon.core.orchestrator.getTaskResult(nodeA.taskId);
      expect(resA.sessionId).toBeTruthy();
      expect(resA.changedFiles).toContain('alpha.txt');
      expect(resA.usage.inputTokens).toBeGreaterThan(0);

      const reworkRes = await daemon.core.orchestrator.continueTaskSession({
        sessionId: resA.sessionId,
        feedback: 'Refine alpha [WRITE:alpha.txt=v2-reworked]',
      });
      expect(reworkRes.status).toBe('completed');
      expect(reworkRes.summary).toContain('Turn 2 complete');

      // 5. Merge both worktrees back into main and verify final repo files
      const m1 = await daemon.core.orchestrator.mergeTaskWorktree({
        taskId: nodeA.taskId,
        mode: 'squash',
        deleteBranchAfterMerge: true,
      });
      expect(m1.merged).toBe(true);

      const m2 = await daemon.core.orchestrator.mergeTaskWorktree({
        taskId: nodeB.taskId,
        mode: 'squash',
        deleteBranchAfterMerge: true,
      });
      expect(m2.merged).toBe(true);

      expect((await readFile(path.join(repoDir, 'alpha.txt'), 'utf8')).trim()).toBe(
        'v2-reworked',
      );
      expect((await readFile(path.join(repoDir, 'beta.txt'), 'utf8')).trim()).toBe(
        'doc-v1',
      );
    },
    30_000,
  );
});
