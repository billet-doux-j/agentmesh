#!/usr/bin/env node
/**
 * Live sanitized end-to-end verification of the Phase 1 AgentMesh loop:
 *   MCP Client (Stdio) -> @agentmesh/mcp-server -> @agentmesh/core-daemon
 *   -> @agentmesh/adapter-dsh (Bridge primary / ACP fallback) -> local DSH
 *
 * Uses an isolated temporary SQLite DB, temporary runtime file, and temporary
 * Git repository so it never pollutes user databases or live workspaces.
 * Never reads or prints credentials, API keys, or bearer tokens.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  runGit,
  startDefaultDaemon,
} from '../../core-daemon/dist/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MCP_CLI_DIST = path.resolve(__dirname, '..', 'dist', 'cli.js');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseToolJson(result, toolName) {
  const text = result.content?.find((c) => c.type === 'text')?.text ?? '';
  if (result.isError) {
    throw new Error(`MCP tool "${toolName}" failed: ${text}`);
  }
  return JSON.parse(text);
}

function pickPreferredModel(decisions) {
  const allowed = decisions.filter((d) => d.allowed);
  if (allowed.length === 0) {
    throw new Error('No allowed DSH models discovered');
  }
  // Prefer low-cost DeepSeek Chat / free coding models to keep live verification cheap & fast
  const preferredOrder = [
    (d) => d.snapshot.providerId === 'deepseek-account' && d.snapshot.modelId.includes('deepseek-chat'),
    (d) => d.snapshot.providerId === 'our-free-model' && d.snapshot.availability === 'ok',
    (d) => d.snapshot.capabilities.costTier === 'free',
    (d) => d.snapshot.capabilities.costTier === 'low',
    () => true,
  ];
  for (const predicate of preferredOrder) {
    const match = allowed.find(predicate);
    if (match) return match.snapshot;
  }
  return allowed[0].snapshot;
}

async function main() {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agentmesh-e2e-live-'));
  const projectsRoot = path.join(tmpDir, 'projects');
  const worktreesDir = path.join(tmpDir, 'worktrees');
  const dbPath = path.join(tmpDir, 'e2e.db');
  const runtimeFilePath = path.join(tmpDir, 'daemon.runtime.json');

  let daemon;
  let mcpClient;

  try {
    console.log('[E2E 1/6] Starting isolated AgentMesh Core Daemon with live DSH adapter...');
    daemon = await startDefaultDaemon({
      dbPath,
      port: 0,
      runtimeFilePath,
      worktreeBaseDir: worktreesDir,
      initialApprovalMode: 'auto',
      dsh: {
        acpPermissionDecision: 'allow-once',
      },
    });

    // Authorize isolated temp parent directory for ensure_workspace
    await runGit(['init', '-b', 'main', projectsRoot], tmpDir);
    await rm(path.join(projectsRoot, '.git'), { recursive: true, force: true });
    const authRoot = await daemon.core.workspaceManager.registerAuthorizedRoot({
      id: 'e2e-root',
      path: projectsRoot,
      autoScan: true,
      allowCreateSubdir: true,
    });

    console.log('[E2E 2/6] Connecting MCP Client over Stdio to @agentmesh/mcp-server...');
    mcpClient = new Client({
      name: 'agentmesh-e2e-verifier',
      version: '0.1.0',
    });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MCP_CLI_DIST, '--runtime-file', runtimeFilePath, '--no-auto-start'],
      stderr: 'pipe',
    });
    await mcpClient.connect(transport);

    const { tools } = await mcpClient.listTools();
    console.log(`  -> Discovered ${tools.length} MCP tools: ${tools.map((t) => t.name).join(', ')}`);

    console.log('[E2E 3/6] Querying live DSH workers, models, and quotas (sanitized)...');
    const quotas = parseToolJson(
      await mcpClient.callTool({
        name: 'list_workers_and_quotas',
        arguments: { refresh: true },
      }),
      'list_workers_and_quotas',
    );
    const workerSummary = quotas.workers.map((w) => ({
      workerId: w.workerId,
      status: w.status,
      transport: w.transport,
    }));
    const selected = pickPreferredModel(quotas.models);
    console.log(
      `  -> Workers: ${JSON.stringify(workerSummary)}; Models: ${quotas.models.length}; Selected: ${selected.workerId} :: ${selected.providerId}/${selected.modelId} (${selected.capabilities.costTier})`,
    );

    console.log('[E2E 4/6] Creating temporary Git workspace via ensure_workspace & dispatching 2 parallel sub-tasks...');
    const workspace = parseToolJson(
      await mcpClient.callTool({
        name: 'ensure_workspace',
        arguments: {
          parentRootId: authRoot.id,
          dirName: 'live-e2e-repo',
          initGit: true,
          description: 'Live E2E verification repository',
        },
      }),
      'ensure_workspace',
    );

    // Seed initial commit required for git worktree add
    await writeFile(path.join(workspace.path, 'README.md'), '# Live E2E Repo\n', 'utf8');
    await runGit(['add', '-A'], workspace.path);
    await runGit(
      [
        '-c',
        'user.name=AgentMesh E2E',
        '-c',
        'user.email=e2e@agentmesh.local',
        'commit',
        '-m',
        'initial commit',
      ],
      workspace.path,
    );

    const listedWs = parseToolJson(
      await mcpClient.callTool({
        name: 'list_workspaces',
        arguments: { query: 'live-e2e-repo', onlyGitRepos: true },
      }),
      'list_workspaces',
    );
    if (!listedWs.workspaces.some((w) => w.id === workspace.id)) {
      throw new Error('Created workspace not returned by list_workspaces');
    }

    const plan = parseToolJson(
      await mcpClient.callTool({
        name: 'submit_execution_plan',
        arguments: {
          title: 'Phase 1 Live E2E Parallel Test',
          nodes: [
            {
              id: 'task-hello',
              dependsOn: [],
              workspaceId: workspace.id,
              workerId: selected.workerId,
              providerId: selected.providerId,
              modelId: selected.modelId,
              taskType: 'coding',
              goal: 'Create a file named hello.txt in the workspace root containing the exact line AGENTMESH_OK. Do not modify any other files.',
              constraints: ['Only create hello.txt', 'Keep response concise'],
              verifyCommands: [
                `node -e "const s=require('fs').readFileSync('hello.txt','utf8'); if(!s.includes('AGENTMESH_OK')) process.exit(1)"`,
              ],
              budgetCap: { currency: 'CNY', timeoutSeconds: 180 },
              routingReason: 'Live E2E verification task 1',
            },
            {
              id: 'task-notes',
              dependsOn: [],
              workspaceId: workspace.id,
              workerId: selected.workerId,
              providerId: selected.providerId,
              modelId: selected.modelId,
              taskType: 'docs',
              goal: 'Create a file named notes.md in the workspace root containing the exact text PARALLEL_WORKTREE_OK. Do not modify any other files.',
              constraints: ['Only create notes.md', 'Keep response concise'],
              verifyCommands: [
                `node -e "const s=require('fs').readFileSync('notes.md','utf8'); if(!s.includes('PARALLEL_WORKTREE_OK')) process.exit(1)"`,
              ],
              budgetCap: { currency: 'CNY', timeoutSeconds: 180 },
              routingReason: 'Live E2E verification task 2',
            },
          ],
        },
      }),
      'submit_execution_plan',
    );

    console.log(`  -> Submitted plan ${plan.planId}; polling get_plan_status...`);
    const deadline = Date.now() + 240_000;
    let status = plan;
    while (
      !['completed', 'failed', 'cancelled'].includes(status.status) &&
      Date.now() < deadline
    ) {
      await delay(2_000);
      status = parseToolJson(
        await mcpClient.callTool({
          name: 'get_plan_status',
          arguments: { planId: plan.planId },
        }),
        'get_plan_status',
      );
      const summary = status.nodes.map((n) => `${n.nodeId}:${n.status}`).join(', ');
      console.log(`     status=${status.status} [${summary}]`);
      if (status.nodes.every((n) => n.status === 'completed' || n.status === 'needs_review' || n.status === 'failed')) {
        break;
      }
    }

    const helloNode = status.nodes.find((n) => n.nodeId === 'task-hello');
    const notesNode = status.nodes.find((n) => n.nodeId === 'task-notes');
    if (!helloNode || !notesNode) {
      throw new Error('Missing expected DAG nodes');
    }

    const helloResult = parseToolJson(
      await mcpClient.callTool({
        name: 'get_task_result',
        arguments: { taskId: helloNode.taskId, maxDiffLines: 40 },
      }),
      'get_task_result',
    );
    const notesResult = parseToolJson(
      await mcpClient.callTool({
        name: 'get_task_result',
        arguments: { taskId: notesNode.taskId, maxDiffLines: 40 },
      }),
      'get_task_result',
    );

    console.log(
      `  -> Task results: hello=${helloResult.status} (files: ${helloResult.changedFiles.join(',')}), notes=${notesResult.status} (files: ${notesResult.changedFiles.join(',')})`,
    );
    if (helloResult.status === 'failed' || notesResult.status === 'failed') {
      throw new Error(
        `Initial task failed: hello=${helloResult.error ?? 'ok'}, notes=${notesResult.error ?? 'ok'}`,
      );
    }

    console.log('[E2E 5/6] Running same-session rework via continue_task_session & inspecting get_task_trace...');
    const reworkResult = parseToolJson(
      await mcpClient.callTool({
        name: 'continue_task_session',
        arguments: {
          sessionId: helloResult.sessionId,
          feedback:
            'Update hello.txt so it keeps AGENTMESH_OK on the first line and adds a second line containing REWORK_VERIFIED.',
          verifyCommands: [
            `node -e "const s=require('fs').readFileSync('hello.txt','utf8'); if(!s.includes('AGENTMESH_OK') || !s.includes('REWORK_VERIFIED')) process.exit(1)"`,
          ],
        },
      }),
      'continue_task_session',
    );
    console.log(
      `  -> Rework status=${reworkResult.status}, verifyPassed=${String(reworkResult.verifyResults.every((v) => v.passed))}, totalTurns=${String(reworkResult.usage.turns)}`,
    );

    const tracePage = parseToolJson(
      await mcpClient.callTool({
        name: 'get_task_trace',
        arguments: { sessionId: helloResult.sessionId, limit: 20 },
      }),
      'get_task_trace',
    );
    console.log(`  -> Trace fetched: ${tracePage.events.length}/${tracePage.totalCount} events`);

    console.log('[E2E 6/6] Merging both isolated worktrees into main via merge_task_worktree...');
    for (const node of [helloNode, notesNode]) {
      const merged = parseToolJson(
        await mcpClient.callTool({
          name: 'merge_task_worktree',
          arguments: { taskId: node.taskId, mode: 'squash' },
        }),
        'merge_task_worktree',
      );
      console.log(`  -> Merged ${node.nodeId}: merged=${String(merged.merged)}, commit=${merged.commitSha ?? 'n/a'}`);
      if (!merged.merged) {
        throw new Error(`Merge failed for ${node.nodeId}: ${merged.message}`);
      }
    }

    const finalHello = (await readFile(path.join(workspace.path, 'hello.txt'), 'utf8')).trim();
    const finalNotes = (await readFile(path.join(workspace.path, 'notes.md'), 'utf8')).trim();
    console.log(`  -> Verified main branch files:\n     hello.txt = ${JSON.stringify(finalHello)}\n     notes.md  = ${JSON.stringify(finalNotes)}`);

    if (!finalHello.includes('AGENTMESH_OK') || !finalHello.includes('REWORK_VERIFIED')) {
      throw new Error(`hello.txt content mismatch: ${finalHello}`);
    }
    if (!finalNotes.includes('PARALLEL_WORKTREE_OK')) {
      throw new Error(`notes.md content mismatch: ${finalNotes}`);
    }

    console.log('\n[E2E PASS] Full AgentMesh Phase 1 end-to-end loop verified cleanly!');
  } finally {
    if (mcpClient) {
      try {
        await mcpClient.close();
      } catch {
        // Ignore
      }
    }
    if (daemon) {
      try {
        await daemon.close();
      } catch {
        // Ignore
      }
    }
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((err) => {
  console.error(`\n[E2E FAIL] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
