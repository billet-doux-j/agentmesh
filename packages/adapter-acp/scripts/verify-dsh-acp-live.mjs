#!/usr/bin/env node
/**
 * Live smoke test verifying generic `AcpWorkerAdapter` directly against the
 * real local DeepSeek Harness (`dsh --profile acp`) ACP server on Windows.
 *
 * Strictly read-only, uses a temporary working directory, and never reads or prints credentials.
 */
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AcpWorkerAdapter } from '../dist/index.js';

function resolveLocalDshAcpSpawn() {
  const dirs = [];
  const pushUnique = (dir) => {
    if (!dir || !String(dir).trim()) return;
    const resolved = path.resolve(String(dir).trim());
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };

  pushUnique(process.env.DSH_INSTALL_DIR);
  for (const segment of (process.env.PATH ?? '').split(path.delimiter)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    if (existsSync(path.join(trimmed, 'dsh.cmd'))) {
      pushUnique(path.resolve(trimmed, '..', '..', '..', '..'));
    }
  }
  if (process.env.LOCALAPPDATA) {
    pushUnique(
      path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness'),
    );
  }
  pushUnique(
    path.join(
      process.env.ProgramFiles || 'C:\\Program Files',
      'DeepSeek Harness',
    ),
  );

  for (const dir of dirs) {
    const exePath = path.join(dir, 'DeepSeek Harness.exe');
    if (!existsSync(exePath)) continue;
    const resourcesDir = path.join(dir, 'resources');
    const relCli = path.join(
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-desktop-host',
      'lib',
      'cli.js',
    );
    const asarPath = path.join(resourcesDir, 'app.asar');
    const entryPath = existsSync(asarPath)
      ? path.join(asarPath, relCli)
      : path.join(resourcesDir, 'app', relCli);

    return {
      command: exePath,
      args: ['--expose-internals', entryPath, '--profile', 'acp'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }
  throw new Error('Local DSH Desktop executable not found');
}

async function main() {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agentmesh-acp-live-'));
  const spawnSpec = resolveLocalDshAcpSpawn();

  const adapter = new AcpWorkerAdapter({
    workerId: 'acp-dsh-live',
    kind: 'acp',
    spawn: spawnSpec,
    permissionPolicy: 'reject-once',
    probeCwd: tmpDir,
    currency: 'CNY',
  });

  try {
    const health = await adapter.healthCheck();
    console.log(
      '[verify-acp-live] health:',
      JSON.stringify({
        workerId: health.workerId,
        kind: health.kind,
        status: health.status,
        transport: health.transport,
        version: health.version,
        latencyMs: health.latencyMs,
      }),
    );
    if (health.status !== 'online') {
      throw new Error(`ACP healthCheck failed: ${health.message}`);
    }

    const models = await adapter.listModelsAndQuotas();
    console.log(`[verify-acp-live] discovered ${models.length} ACP models`);
    if (models.length === 0) {
      throw new Error('Expected at least 1 discovered ACP model');
    }

    // Pick lowest-cost available model (prefer free/low deepseek-chat)
    const chosen =
      models.find((m) => m.modelId === 'deepseek-chat') ??
      models.find((m) => m.capabilities.costTier === 'free') ??
      models.find((m) => m.capabilities.costTier === 'low') ??
      models[0];

    console.log(
      `[verify-acp-live] selected model: ${chosen.providerId}/${chosen.modelId} (${chosen.capabilities.costTier})`,
    );

    const h1 = await adapter.startTask({
      taskId: 'live-acp-task-1',
      planId: 'live-acp-plan',
      nodeId: 'n1',
      workspacePath: tmpDir,
      providerId: chosen.providerId,
      modelId: chosen.modelId,
      goal: 'Reply with exactly the single token ACP_LIVE_OK and nothing else. Do not call any tools.',
      constraints: ['Read-only check; do not invoke tools.'],
      verifyCommands: [],
      budgetCap: { timeoutSeconds: 60 },
    });
    const r1 = await h1.waitForCompletion();
    console.log(
      '[verify-acp-live] turn 1:',
      JSON.stringify({
        status: r1.status,
        sessionId: r1.sessionId,
        summary: r1.summary.slice(0, 120),
        durationMs: r1.usage.durationMs,
      }),
    );
    if (r1.status !== 'needs_review') {
      throw new Error(`Turn 1 failed: ${r1.error ?? r1.status}`);
    }

    const h2 = await adapter.continueSession({
      sessionId: h1.sessionId,
      taskId: 'live-acp-task-1',
      workspacePath: tmpDir,
      feedback:
        'Now reply with exactly ACP_FOLLOWUP_OK and nothing else. Do not call any tools.',
      budgetCap: { timeoutSeconds: 60 },
    });
    const r2 = await h2.waitForCompletion();
    console.log(
      '[verify-acp-live] turn 2:',
      JSON.stringify({
        status: r2.status,
        sessionId: r2.sessionId,
        summary: r2.summary.slice(0, 120),
        durationMs: r2.usage.durationMs,
      }),
    );
    if (r2.status !== 'needs_review') {
      throw new Error(`Turn 2 failed: ${r2.error ?? r2.status}`);
    }

    const trace = await adapter.getTrace(h1.sessionId, { limit: 50 });
    console.log(
      `[verify-acp-live] trace events collected: ${trace.totalCount}`,
    );
    console.log('ACP_LIVE_VERIFICATION_PASSED');
  } finally {
    await adapter.dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[verify-acp-live] FAILED:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
