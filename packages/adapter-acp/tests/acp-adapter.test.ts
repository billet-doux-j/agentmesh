import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { TraceEvent } from '@agentmesh/shared';
import {
  AcpWorkerAdapter,
  createAcpWorkerFromConfig,
  extractAcpModelChoices,
  loadAcpWorkerConfigs,
  matchAcpModelChoice,
  selectPermissionOutcome,
} from '../src/index.js';

const MOCK_SERVER = fileURLToPath(
  new URL('./fixtures/mock-acp-server.mjs', import.meta.url),
);

const adaptersToDispose: AcpWorkerAdapter[] = [];
const tempDirs: string[] = [];

async function makeTempDir(prefix = 'agentmesh-acp-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (adaptersToDispose.length > 0) {
    const adapter = adaptersToDispose.pop()!;
    await adapter.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('@agentmesh/adapter-acp protocol helpers', () => {
  it('matches permission options across both hyphenated and snake_case ACP kinds', () => {
    const opts = [
      { optionId: 'opt_allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'opt_reject_once', name: 'Reject', kind: 'reject_once' },
    ];
    expect(selectPermissionOutcome('allow-once', opts)).toEqual({
      outcome: 'selected',
      optionId: 'opt_allow_once',
    });
    expect(selectPermissionOutcome('reject-once', opts)).toEqual({
      outcome: 'selected',
      optionId: 'opt_reject_once',
    });
    expect(selectPermissionOutcome('allow-always', opts)).toEqual({
      outcome: 'selected',
      optionId: 'opt_allow_once',
    });
    expect(selectPermissionOutcome('cancel', opts)).toEqual({
      outcome: 'cancelled',
    });
  });

  it('extracts and matches models from both configOptions and session models', () => {
    const choices = extractAcpModelChoices({
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          options: [
            {
              group: 'deepseek',
              name: 'DeepSeek',
              options: [
                {
                  value: JSON.stringify(['deepseek', 'deepseek-chat']),
                  name: 'DeepSeek Chat',
                },
              ],
            },
          ],
        },
      ],
      models: {
        currentModelId: 'anthropic/claude-sonnet-4',
        availableModels: [
          { modelId: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
        ],
      },
    });

    expect(choices).toHaveLength(2);
    expect(matchAcpModelChoice(choices, 'deepseek', 'deepseek-chat')?.source).toBe(
      'config_option',
    );
    expect(
      matchAcpModelChoice(choices, 'anthropic', 'claude-sonnet-4')?.source,
    ).toBe('session_models');
    expect(
      matchAcpModelChoice(choices, undefined, 'claude-sonnet-4')?.value,
    ).toBe('anthropic/claude-sonnet-4');
  });
});

describe('@agentmesh/adapter-acp AcpWorkerAdapter (config_options mode)', () => {
  it('discovers models, applies local budgets, streams trace events, honors permissions, and continues sessions', async () => {
    const workDir = await makeTempDir();
    let usedCost = 0;

    const adapter = new AcpWorkerAdapter({
      workerId: 'acp-mock',
      spawn: {
        command: process.execPath,
        args: [MOCK_SERVER, '--model-mode', 'config_options'],
      },
      permissionPolicy: 'allow-once',
      probeCwd: workDir,
      dailyLimitCost: 1.0,
      currency: 'USD',
      localBudgetProvider: ({ modelId }) => ({
        dailyUsedCost: modelId === 'mock-reasoner-pro' ? 1.5 : usedCost,
        dailyLimitCost: 1.0,
        monthlyUsedCost: modelId === 'mock-reasoner-pro' ? 1.5 : usedCost,
        monthlyLimitCost: 20.0,
        currency: 'USD',
      }),
    });
    adaptersToDispose.push(adapter);

    const health = await adapter.healthCheck();
    expect(health.status).toBe('online');
    expect(health.transport).toBe('acp');
    expect(health.version).toBe('1.2.3');

    const snapshots = await adapter.listModelsAndQuotas();
    expect(snapshots).toHaveLength(2);
    const fast = snapshots.find((s) => s.modelId === 'mock-coder-fast')!;
    const pro = snapshots.find((s) => s.modelId === 'mock-reasoner-pro')!;
    expect(fast.providerId).toBe('mock-provider');
    expect(fast.availability).toBe('ok');
    expect(pro.availability).toBe('exhausted');

    // Start task with real tool write + permission approval + streaming trace listener
    const streamed: TraceEvent[] = [];
    const handle = await adapter.startTask({
      taskId: 'task-1',
      planId: 'plan-1',
      nodeId: 'node-a',
      workspacePath: workDir,
      providerId: 'mock-provider',
      modelId: 'mock-reasoner-pro',
      goal: 'Create hello file [WRITE:hello.txt=from-acp]',
      constraints: ['Keep it short'],
      verifyCommands: [],
    });
    const unsub = handle.onEvent?.((ev) => streamed.push(ev));
    const result1 = await handle.waitForCompletion();
    unsub?.();

    expect(result1.status).toBe('needs_review');
    expect(result1.summary).toContain('Turn 1 complete');
    expect(result1.summary).toContain('mock-reasoner-pro');
    expect(result1.summary).toContain('wrote=hello.txt');
    expect(result1.usage.inputTokens).toBe(320);
    expect(result1.usage.outputTokens).toBe(140);
    expect(result1.usage.estimatedCost).toBeCloseTo(0.05, 5);
    expect(streamed.some((e) => e.kind === 'tool_call')).toBe(true);
    expect(streamed.some((e) => e.kind === 'tool_result')).toBe(true);

    const written = await readFile(path.join(workDir, 'hello.txt'), 'utf8');
    expect(written.trim()).toBe('from-acp');

    // Same-session rework switching model back to mock-coder-fast
    usedCost = 0.05;
    const reworkHandle = await adapter.continueSession({
      sessionId: handle.sessionId,
      taskId: 'task-1',
      workspacePath: workDir,
      providerId: 'mock-provider',
      modelId: 'mock-coder-fast',
      feedback: 'Update file [WRITE:hello.txt=reworked-acp]',
    });
    const result2 = await reworkHandle.waitForCompletion();
    expect(result2.status).toBe('needs_review');
    expect(result2.summary).toContain('Turn 2 complete');
    expect(result2.summary).toContain('mock-coder-fast');
    expect(result2.summary).toContain('history=2');

    const reworked = await readFile(path.join(workDir, 'hello.txt'), 'utf8');
    expect(reworked.trim()).toBe('reworked-acp');

    // Paginated trace query
    const page1 = await adapter.getTrace(handle.sessionId, {
      cursor: 0,
      limit: 3,
      includeToolCalls: true,
    });
    expect(page1.events).toHaveLength(3);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();

    const noTools = await adapter.getTrace(handle.sessionId, {
      includeToolCalls: false,
      limit: 100,
    });
    expect(
      noTools.events.every(
        (e) => e.kind !== 'tool_call' && e.kind !== 'tool_result',
      ),
    ).toBe(true);
  });

  it('rejects tool writes under reject-once policy, cancels slow tasks, recovers from crashes, and blocks sensitive paths', async () => {
    const workDir = await makeTempDir();
    const adapter = new AcpWorkerAdapter({
      workerId: 'acp-guarded',
      spawn: {
        command: process.execPath,
        args: [MOCK_SERVER, '--model-mode', 'config_options'],
      },
      permissionPolicy: 'reject-once',
      probeCwd: workDir,
    });
    adaptersToDispose.push(adapter);

    // 1. Sensitive path guard
    await expect(
      adapter.startTask({
        taskId: 'task-bad',
        planId: 'plan-bad',
        nodeId: 'n1',
        workspacePath: path.join(os.homedir(), '.dsh'),
        modelId: 'mock-coder-fast',
        goal: 'Should be blocked',
        constraints: [],
        verifyCommands: [],
      }),
    ).rejects.toThrow(/Blocked unsafe workspace path/);

    // 2. Permission rejection prevents file write and records error tool result
    const rejectHandle = await adapter.startTask({
      taskId: 'task-rej',
      planId: 'plan-rej',
      nodeId: 'n1',
      workspacePath: workDir,
      modelId: 'mock-coder-fast',
      goal: 'Attempt write [WRITE:blocked.txt=nope]',
      constraints: [],
      verifyCommands: [],
    });
    const rejResult = await rejectHandle.waitForCompletion();
    expect(rejResult.summary).toContain('permission=denied');
    const errTrace = await adapter.getTrace(rejectHandle.sessionId, {
      onlyErrors: true,
    });
    expect(errTrace.events.some((e) => e.isError === true)).toBe(true);

    // 3. Cancellation of slow task
    const slowHandle = await adapter.startTask({
      taskId: 'task-slow',
      planId: 'plan-slow',
      nodeId: 'n1',
      workspacePath: workDir,
      modelId: 'mock-coder-fast',
      goal: 'Run long [SLOW]',
      constraints: [],
      verifyCommands: [],
    });
    setTimeout(() => {
      void adapter.cancel(slowHandle.sessionId);
    }, 120);
    const cancelRes = await slowHandle.waitForCompletion();
    expect(cancelRes.status).toBe('cancelled');

    // 4. Crash recovery: process exits abnormally, then next task auto-respawns cleanly
    const crashHandle = await adapter.startTask({
      taskId: 'task-crash',
      planId: 'plan-crash',
      nodeId: 'n1',
      workspacePath: workDir,
      modelId: 'mock-coder-fast',
      goal: 'Trigger [CRASH]',
      constraints: [],
      verifyCommands: [],
    });
    const crashRes = await crashHandle.waitForCompletion();
    expect(crashRes.status).toBe('failed');
    expect(crashRes.error).toContain('Simulated mock ACP fatal crash');

    const recoveredHandle = await adapter.startTask({
      taskId: 'task-recover',
      planId: 'plan-recover',
      nodeId: 'n1',
      workspacePath: workDir,
      modelId: 'mock-coder-fast',
      goal: 'Hello after restart',
      constraints: [],
      verifyCommands: [],
    });
    const recoveredRes = await recoveredHandle.waitForCompletion();
    expect(recoveredRes.status).toBe('needs_review');
    expect(recoveredRes.summary).toContain('Turn 1 complete');
  });
});

describe('@agentmesh/adapter-acp session_models mode, session/load fallback & config loader', () => {
  it('supports ACP models/set_model, falls back from session/resume to session/load, and loads workers.json', async () => {
    const workDir = await makeTempDir();
    const cfgPath = path.join(workDir, 'workers.json');
    await writeFile(
      cfgPath,
      JSON.stringify(
        {
          version: 1,
          acpWorkers: [
            {
              workerId: 'acp-spec-agent',
              kind: 'acp',
              enabled: true,
              command: process.execPath,
              args: [
                MOCK_SERVER,
                '--model-mode',
                'session_models',
                '--resume-mode',
                'load_only',
              ],
              probeCwd: workDir,
              permissionPolicy: 'allow-once',
              currency: 'USD',
              dailyLimitCost: 5,
            },
            {
              workerId: 'disabled-agent',
              enabled: false,
              command: process.execPath,
              args: [],
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const loaded = await loadAcpWorkerConfigs(cfgPath);
    expect(loaded.found).toBe(true);
    expect(loaded.configs).toHaveLength(1);
    expect(loaded.configs[0]!.workerId).toBe('acp-spec-agent');

    const adapter = createAcpWorkerFromConfig(loaded.configs[0]!);
    adaptersToDispose.push(adapter);

    const models = await adapter.listModelsAndQuotas();
    expect(models.map((m) => `${m.providerId}/${m.modelId}`)).toEqual([
      'anthropic/claude-sonnet-4',
      'openai/gpt-5-mini',
    ]);

    const h1 = await adapter.startTask({
      taskId: 'task-spec-1',
      planId: 'plan-spec',
      nodeId: 'n1',
      workspacePath: workDir,
      providerId: 'openai',
      modelId: 'gpt-5-mini',
      goal: 'First turn via session/set_model',
      constraints: [],
      verifyCommands: [],
    });
    const r1 = await h1.waitForCompletion();
    expect(r1.status).toBe('needs_review');
    expect(r1.summary).toContain('openai/gpt-5-mini');

    // Dispose client to force a fresh ACP process, then continueSession -> resume returns -32601 -> auto fallback to session/load!
    await adapter.dispose();

    const h2 = await adapter.continueSession({
      sessionId: h1.sessionId,
      taskId: 'task-spec-1',
      workspacePath: workDir,
      feedback: 'Resume via session/load fallback',
    });
    const r2 = await h2.waitForCompletion();
    expect(r2.status).toBe('needs_review');
    expect(r2.summary).toContain('Turn 2 complete');
  });
});
