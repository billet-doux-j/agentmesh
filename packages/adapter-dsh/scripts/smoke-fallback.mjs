import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DshWorkerAdapter } from '../dist/index.js';

async function main() {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agentmesh-p04-fallback-'));
  const missingBridgeRuntime = path.join(tmpDir, 'bridge-offline.runtime.json');

  // Force Bridge unavailable while keeping mode='auto' to prove real automatic degradation to ACP
  const adapter = new DshWorkerAdapter({
    workerId: 'dsh-desktop',
    mode: 'auto',
    bridge: {
      runtimeFilePath: missingBridgeRuntime,
    },
  });

  try {
    await writeFile(
      path.join(tmpDir, 'check.txt'),
      'AGENTMESH_P04_FALLBACK_OK_88\n',
      'utf8',
    );

    console.log('[1/4] Checking health with Bridge simulated offline...');
    const health = await adapter.healthCheck();
    console.log(
      `      health: status=${health.status} transport=${health.transport} version=${health.version ?? 'n/a'} message="${health.message ?? ''}"`,
    );
    if (health.transport !== 'acp' || health.status !== 'degraded') {
      throw new Error(`Expected degraded/acp fallback, got ${JSON.stringify(health)}`);
    }

    console.log('[2/4] Discovering models via DSH ACP fallback...');
    const models = await adapter.listModelsAndQuotas();
    console.log(
      `      models (${models.length}): ${models.map((m) => `${m.providerId}/${m.modelId}`).join(', ')}`,
    );

    const chosen =
      models.find((m) => m.modelId === 'deepseek-flash') ??
      models[0] ?? {
        providerId: 'deepseek-account',
        modelId: 'deepseek-flash',
      };

    console.log(
      `[3/4] Running read-only fallback task via ACP (${chosen.providerId}/${chosen.modelId}) in ${tmpDir}...`,
    );
    const handle1 = await adapter.startTask({
      taskId: 'p04-smoke-1',
      planId: 'p04-plan',
      nodeId: 'n1',
      workspacePath: tmpDir,
      providerId: chosen.providerId,
      modelId: chosen.modelId,
      goal: 'Read check.txt in this directory and reply with ONLY two tokens separated by a space: the exact file contents and the codeword NOVA42. Do not modify any files.',
      constraints: ['Read-only inspection; do not edit or create any files.'],
      verifyCommands: [],
      budgetCap: { timeoutSeconds: 90, currency: 'CNY' },
      metadata: { sandboxMode: 'read-only' },
    });

    const result1 = await handle1.waitForCompletion();
    console.log(
      `      Turn 1: transport=${handle1.transport} status=${result1.status} sessionId=${result1.sessionId} durationMs=${result1.usage.durationMs}`,
    );
    console.log(`      Turn 1 summary: ${JSON.stringify(result1.summary)}`);
    if (result1.status !== 'needs_review') {
      throw new Error(`Turn 1 failed: ${JSON.stringify(result1)}`);
    }
    if (!result1.summary.includes('AGENTMESH_P04_FALLBACK_OK_88')) {
      throw new Error(`Turn 1 did not read check.txt accurately: ${result1.summary}`);
    }

    console.log('[4/4] Running same-session follow-up over ACP fallback...');
    const handle2 = await adapter.continueSession({
      sessionId: handle1.sessionId,
      taskId: 'p04-smoke-2',
      workspacePath: tmpDir,
      feedback: 'What codeword did I ask you to output in your previous reply? Reply with ONLY that codeword.',
      budgetCap: { timeoutSeconds: 90, currency: 'CNY' },
    });
    const result2 = await handle2.waitForCompletion();
    console.log(
      `      Turn 2: transport=${handle2.transport} status=${result2.status} summary=${JSON.stringify(result2.summary)}`,
    );
    if (result2.status !== 'needs_review' || !result2.summary.includes('NOVA42')) {
      throw new Error(`Turn 2 did not preserve session context: ${JSON.stringify(result2)}`);
    }

    const trace = await adapter.getTrace(handle1.sessionId, { limit: 50 });
    console.log(`      Trace OK: totalCount=${trace.totalCount} returned=${trace.events.length}`);
    console.log('LIVE P0-4 FALLBACK SMOKE TEST PASSED!');
  } finally {
    await adapter.dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('LIVE P0-4 FALLBACK SMOKE TEST FAILED:', err.message);
  process.exit(1);
});
