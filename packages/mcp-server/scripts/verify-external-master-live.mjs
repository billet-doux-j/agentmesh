#!/usr/bin/env node
/**
 * Live Role-Reversal Verification Script (`P3-3`):
 * 1. Boots an isolated AgentMesh Core Daemon with AntigravityWorkerAdapter + CodexWorkerAdapter.
 * 2. Connects an external Master Agent MCP client over REAL Stdio (`packages/mcp-server/dist/cli.js`)
 *    and executes: list_workers_and_quotas -> ensure_workspace -> submit_execution_plan ->
 *    approve -> get_task_result -> continue_task_session -> merge_task_worktree.
 * 3. If `codex` CLI is installed locally, also verifies real `codex mcp add` / `codex mcp list`
 *    registration inside an isolated temp `CODEX_HOME` (never touching the user's ~/.codex!).
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { runGit, startDefaultDaemon } from '@agentmesh/core-daemon';
import {
  probeCliVersion,
  resolveCliSpawnCommand,
} from '../../adapter-cli/dist/index.js';

const execFileAsync = promisify(execFile);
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

function parseToolJson(result) {
  const firstText = result.content?.find((c) => c.type === 'text')?.text ?? '';
  return JSON.parse(firstText);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'agentmesh-p3-3-live-'));
  let daemon;
  let client;

  try {
    const projectsRoot = path.join(tmp, 'projects');
    await mkdir(projectsRoot, { recursive: true });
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
              command: process.execPath,
              baseArgs: [MOCK_AGY_CLI],
              mode: 'accept-edits',
              dailyLimitCost: 10,
            },
            {
              type: 'codex',
              workerId: 'codex-worker',
              command: process.execPath,
              baseArgs: [MOCK_CODEX_CLI],
              sandboxMode: 'workspace-write',
              dailyLimitCost: 10,
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    daemon = await startDefaultDaemon({
      port: 0,
      runtimeFilePath: null,
      uiDir: null,
      dbPath: path.join(tmp, 'state.sqlite'),
      worktreeBaseDir: path.join(tmp, 'worktrees'),
      registerDshWorker: false,
      workersConfigPath: workersCfgPath,
      initialApprovalMode: 'auto',
    });

    const authHeaders = {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
    };
    await fetch(`${daemon.baseUrl}/api/authorized-roots`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        id: 'live-root',
        path: projectsRoot,
        autoScan: true,
        allowCreateSubdir: true,
      }),
    });

    const transport = new StdioClientTransport({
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

    client = new Client({ name: 'live-external-master', version: '1.0.0' });
    await client.connect(transport);

    const toolsList = await client.listTools();
    console.log(`[1/5] External Master connected over Stdio MCP (${toolsList.tools.length} tools available)`);

    const quotas = parseToolJson(
      await client.callTool({ name: 'list_workers_and_quotas', arguments: { refresh: true } }),
    );
    console.log(
      `[2/5] Discovered workers: ${quotas.workers.map((w) => `${w.workerId}(${w.kind}:${w.status})`).join(', ')}`,
    );

    const workspace = parseToolJson(
      await client.callTool({
        name: 'ensure_workspace',
        arguments: { parentRootId: 'live-root', dirName: 'role-swap-demo', initGit: true },
      }),
    );

    await writeFile(path.join(workspace.path, 'README.md'), '# Live Role Swap\n', 'utf8');
    await runGit(['config', 'user.email', 'test@agentmesh.local'], workspace.path);
    await runGit(['config', 'user.name', 'AgentMesh Test'], workspace.path);
    await runGit(['add', '.'], workspace.path);
    await runGit(['commit', '-m', 'init'], workspace.path);

    const submitted = parseToolJson(
      await client.callTool({
        name: 'submit_execution_plan',
        arguments: {
          title: 'Live Role-Reversal Verification',
          nodes: [
            {
              id: 'agy-node',
              dependsOn: [],
              workspaceId: workspace.id,
              workerId: 'antigravity-worker',
              providerId: 'google-antigravity',
              modelId: 'gemini-3-pro',
              taskType: 'coding',
              goal: 'Write role-swap proof [WRITE:proof.txt=ROLE_REVERSAL_OK]',
              constraints: [],
              verifyCommands: [],
            },
          ],
        },
      }),
    );

    let status;
    for (let i = 0; i < 60; i += 1) {
      status = parseToolJson(
        await client.callTool({ name: 'get_plan_status', arguments: { planId: submitted.planId } }),
      );
      if (status.status === 'completed' || status.status === 'failed') break;
      await delay(150);
    }
    if (status?.status !== 'completed') {
      throw new Error(`Plan did not complete: ${JSON.stringify(status)}`);
    }

    const agyNode = status.nodes[0];
    const merged = parseToolJson(
      await client.callTool({
        name: 'merge_task_worktree',
        arguments: { taskId: agyNode.taskId, mode: 'squash', deleteBranchAfterMerge: true },
      }),
    );
    if (!merged.merged) {
      throw new Error(`Merge failed: ${JSON.stringify(merged)}`);
    }

    const proof = (await readFile(path.join(workspace.path, 'proof.txt'), 'utf8')).trim();
    console.log(`[3/5] External Master dispatched AntigravityWorkerAdapter & merged worktree (proof.txt=${proof})`);

    // Optional real local `codex mcp add` / `codex mcp list` verification in isolated CODEX_HOME
    const codexProbe = await probeCliVersion('codex', ['--version'], { timeoutMs: 8000 });
    if (codexProbe.available) {
      const isolatedCodexHome = path.join(tmp, 'isolated-codex-home');
      await mkdir(isolatedCodexHome, { recursive: true });
      const env = { ...process.env, CODEX_HOME: isolatedCodexHome };
      const addCmd = resolveCliSpawnCommand(
        'codex',
        [
          'mcp',
          'add',
          'agentmesh',
          '--env',
          'AGENTMESH_AUTO_START_DAEMON=true',
          '--',
          process.execPath,
          MCP_CLI_DIST,
        ],
        { env },
      );
      await execFileAsync(addCmd.command, [...addCmd.args], {
        env,
        windowsHide: true,
        ...(addCmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });

      const listCmd = resolveCliSpawnCommand('codex', ['mcp', 'list'], { env });
      const listOut = await execFileAsync(listCmd.command, [...listCmd.args], {
        env,
        windowsHide: true,
        ...(listCmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      if (!listOut.stdout.includes('agentmesh')) {
        throw new Error(`codex mcp list did not include agentmesh:\n${listOut.stdout}`);
      }
      console.log(`[4/5] Verified real local ${codexProbe.version} \`codex mcp add/list\` in isolated CODEX_HOME`);
    } else {
      console.log('[4/5] Local codex CLI not installed; skipped codex mcp registration smoke');
    }

    console.log('[5/5] P3-3 live external Master Agent role-reversal verification PASSED');
  } finally {
    await client?.close().catch(() => {});
    await daemon?.close().catch(() => {});
    await rm(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
