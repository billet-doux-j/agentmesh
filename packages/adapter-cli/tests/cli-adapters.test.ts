import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAcpWorkerConfigs } from '@agentmesh/adapter-acp';
import type { TraceEvent } from '@agentmesh/shared';
import {
  AntigravityWorkerAdapter,
  ClaudeCodeWorkerAdapter,
  CodexWorkerAdapter,
  OpenCodeWorkerAdapter,
  createCliWorkerFromConfig,
  loadCliWorkerConfigs,
  probeCliVersion,
  type DisposableWorkerAdapter,
} from '../src/index.js';

const MOCK_CLAUDE_CLI = fileURLToPath(
  new URL('./fixtures/mock-claude-cli.mjs', import.meta.url),
);
const MOCK_CODEX_CLI = fileURLToPath(
  new URL('./fixtures/mock-codex-cli.mjs', import.meta.url),
);
const MOCK_OPENCODE_CLI = fileURLToPath(
  new URL('./fixtures/mock-opencode-cli.mjs', import.meta.url),
);
const MOCK_AGY_CLI = fileURLToPath(
  new URL('./fixtures/mock-agy-cli.mjs', import.meta.url),
);
const MOCK_ACP_SERVER = fileURLToPath(
  new URL('../../adapter-acp/tests/fixtures/mock-acp-server.mjs', import.meta.url),
);

const adaptersToDispose: DisposableWorkerAdapter[] = [];
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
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

describe('ClaudeCodeWorkerAdapter', () => {
  it('supports healthCheck, local budget quotas, streaming execution, same-session resume, trace pagination, and cancel', async () => {
    const workDir = await makeTempDir('agentmesh-claude-test-');
    let dailyUsed = 0.5;

    const adapter = new ClaudeCodeWorkerAdapter({
      workerId: 'claude-code-test',
      command: process.execPath,
      baseArgs: [MOCK_CLAUDE_CLI],
      permissionMode: 'acceptEdits',
      allowedTools: ['Read', 'Write'],
      dailyLimitCost: 2.0,
      currency: 'USD',
      localBudgetProvider: () => ({
        dailyUsedCost: dailyUsed,
        dailyLimitCost: 2.0,
        monthlyUsedCost: dailyUsed,
        monthlyLimitCost: 20.0,
        currency: 'USD',
      }),
    });
    adaptersToDispose.push(adapter);

    // 1. Health check
    const health = await adapter.healthCheck();
    expect(health.status).toBe('online');
    expect(health.kind).toBe('claude-code');
    expect(health.transport).toBe('cli');
    expect(health.version).toContain('2.1.12');

    // 2. Models & quotas with local budget remaining calculation
    const quotas = await adapter.listModelsAndQuotas();
    expect(quotas.length).toBeGreaterThanOrEqual(3);
    const sonnet = quotas.find((q) => q.modelId === 'claude-sonnet-4-6')!;
    expect(sonnet).toBeDefined();
    expect(sonnet.availability).toBe('ok');
    expect(sonnet.quota.unit).toBe('USD');
    expect(sonnet.quota.remainingAmount).toBe(1.5);

    // Exhausted when daily spend reaches limit
    dailyUsed = 2.0;
    const exhaustedQuotas = await adapter.listModelsAndQuotas();
    expect(
      exhaustedQuotas.find((q) => q.modelId === 'claude-sonnet-4-6')
        ?.availability,
    ).toBe('exhausted');
    dailyUsed = 0.5;

    // 3. Start task with file write + streaming events
    const streamedEvents: TraceEvent[] = [];
    const handle = await adapter.startTask({
      taskId: 'task-c1',
      planId: 'plan-c1',
      nodeId: 'node-c1',
      workspacePath: workDir,
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      goal: 'Implement feature [WRITE:hello.txt=from-claude-v1]',
      constraints: ['Keep it concise'],
      verifyCommands: [],
      budgetCap: { maxTurns: 5, maxCost: 1.5, currency: 'USD' },
    });
    const unsub = handle.onEvent?.((ev) => streamedEvents.push(ev));
    const res1 = await handle.waitForCompletion();
    unsub?.();

    expect(res1.status).toBe('needs_review');
    expect(res1.summary).toContain('Claude Turn 1 complete');
    expect(res1.summary).toContain('model=claude-sonnet-4-6');
    expect(res1.summary).toContain('perm=acceptEdits');
    expect(res1.summary).toContain('maxTurns=5');
    expect(res1.summary).toContain('maxBudgetUsd=1.5');
    expect(res1.usage.inputTokens).toBe(450);
    expect(res1.usage.outputTokens).toBe(180);
    expect(res1.usage.cacheReadTokens).toBe(100);
    expect(res1.usage.cacheWriteTokens).toBe(50);
    expect(res1.usage.estimatedCost).toBe(0.0185);
    expect(res1.usage.costUnit).toBe('USD');
    expect(
      (await readFile(path.join(workDir, 'hello.txt'), 'utf8')).trim(),
    ).toBe('from-claude-v1');

    const nativeId = adapter.getNativeSessionId(handle.sessionId);
    expect(nativeId).toMatch(/^claude-sess-/);
    expect(streamedEvents.some((e) => e.kind === 'thought')).toBe(true);
    expect(streamedEvents.some((e) => e.kind === 'tool_call')).toBe(true);
    expect(streamedEvents.some((e) => e.kind === 'tool_result')).toBe(true);
    expect(streamedEvents.some((e) => e.kind === 'message')).toBe(true);

    // 4. Same-session rework via --resume
    const handle2 = await adapter.continueSession({
      sessionId: handle.sessionId,
      taskId: 'task-c1',
      workspacePath: workDir,
      feedback: 'Refine file [WRITE:hello.txt=from-claude-v2]',
    });
    const res2 = await handle2.waitForCompletion();
    expect(res2.status).toBe('needs_review');
    expect(res2.summary).toContain('Claude Turn 2 complete');
    expect(res2.summary).toContain(`resumed=${nativeId}`);
    expect(
      (await readFile(path.join(workDir, 'hello.txt'), 'utf8')).trim(),
    ).toBe('from-claude-v2');

    // Trace pagination across both turns
    const page1 = await adapter.getTrace(handle.sessionId, {
      cursor: 0,
      limit: 3,
    });
    expect(page1.events).toHaveLength(3);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe(3);

    const noTools = await adapter.getTrace(handle.sessionId, {
      includeToolCalls: false,
    });
    expect(
      noTools.events.every(
        (e) => e.kind !== 'tool_call' && e.kind !== 'tool_result',
      ),
    ).toBe(true);

    // 5. Error reporting
    const failHandle = await adapter.startTask({
      taskId: 'task-c-fail',
      planId: 'plan-c1',
      nodeId: 'node-fail',
      workspacePath: workDir,
      modelId: 'claude-haiku-4-5',
      goal: 'Trigger error [FAIL:simulated claude boom]',
      constraints: [],
      verifyCommands: [],
    });
    const failRes = await failHandle.waitForCompletion();
    expect(failRes.status).toBe('failed');
    expect(failRes.error).toContain('simulated claude boom');

    const errorTrace = await adapter.getTrace(failHandle.sessionId, {
      onlyErrors: true,
    });
    expect(errorTrace.events.length).toBeGreaterThanOrEqual(1);

    // 6. Cancel running process cleanly
    const slowHandle = await adapter.startTask({
      taskId: 'task-c-cancel',
      planId: 'plan-c1',
      nodeId: 'node-cancel',
      workspacePath: workDir,
      modelId: 'claude-haiku-4-5',
      goal: 'Wait long [SLEEP:15000]',
      constraints: [],
      verifyCommands: [],
    });
    setTimeout(() => {
      void adapter.cancel(slowHandle.sessionId);
    }, 150);
    const cancelRes = await slowHandle.waitForCompletion();
    expect(cancelRes.status).toBe('cancelled');
    expect(slowHandle.status).toBe('cancelled');

    // 7. Blocks sensitive paths
    await expect(
      adapter.startTask({
        taskId: 'task-unsafe',
        planId: 'plan-c1',
        nodeId: 'node-unsafe',
        workspacePath: path.join(os.homedir(), '.ssh'),
        modelId: 'claude-haiku-4-5',
        goal: 'Should be rejected',
        constraints: [],
        verifyCommands: [],
      }),
    ).rejects.toThrow(/Blocked unsafe workspace path/i);
  });

  it('reports offline health and offline models when CLI binary is missing', async () => {
    const adapter = new ClaudeCodeWorkerAdapter({
      workerId: 'claude-missing',
      command: 'nonexistent-claude-cli-binary-xyz-999',
    });
    adaptersToDispose.push(adapter);

    const health = await adapter.healthCheck();
    expect(health.status).toBe('offline');
    const quotas = await adapter.listModelsAndQuotas();
    expect(quotas.every((q) => q.availability === 'offline')).toBe(true);
  });
});

describe('CodexWorkerAdapter', () => {
  it('supports codex exec --json, codex exec resume, pricing-based cost estimation, and explicit cost_usd', async () => {
    const workDir = await makeTempDir('agentmesh-codex-test-');
    const adapter = new CodexWorkerAdapter({
      workerId: 'codex-test',
      command: process.execPath,
      baseArgs: [MOCK_CODEX_CLI],
      sandboxMode: 'workspace-write',
      dailyLimitCost: 5.0,
    });
    adaptersToDispose.push(adapter);

    const health = await adapter.healthCheck();
    expect(health.status).toBe('online');
    expect(health.kind).toBe('codex');
    expect(health.version).toContain('0.172.0-mock');

    const streamed: TraceEvent[] = [];
    const handle = await adapter.startTask({
      taskId: 'task-x1',
      planId: 'plan-x1',
      nodeId: 'node-x1',
      workspacePath: workDir,
      providerId: 'openai',
      modelId: 'gpt-5-codex',
      goal: 'Create module [WRITE:src/codex.txt=codex-v1]',
      constraints: [],
      verifyCommands: [],
    });
    handle.onEvent?.((ev) => streamed.push(ev));
    const res1 = await handle.waitForCompletion();

    expect(res1.status).toBe('needs_review');
    expect(res1.summary).toContain('Codex Turn 1 complete');
    expect(res1.summary).toContain('model=gpt-5-codex');
    expect(res1.summary).toContain('sandbox=workspace-write');
    expect(res1.usage.inputTokens).toBe(1200);
    expect(res1.usage.cacheReadTokens).toBe(200);
    expect(res1.usage.outputTokens).toBe(400);
    // Pricing fallback: (1000/1e6)*1.25 + (400/1e6)*10 + (200/1e6)*0.125 = 0.005275
    expect(res1.usage.estimatedCost).toBeCloseTo(0.005275, 5);
    expect(res1.usage.costUnit).toBe('USD');
    expect(
      (await readFile(path.join(workDir, 'src/codex.txt'), 'utf8')).trim(),
    ).toBe('codex-v1');
    expect(streamed.some((e) => e.kind === 'thought')).toBe(true);
    expect(
      streamed.some((e) => e.kind === 'tool_call' && e.toolName === 'shell'),
    ).toBe(true);
    expect(
      streamed.some(
        (e) => e.kind === 'tool_result' && e.toolName === 'file_change',
      ),
    ).toBe(true);

    const threadId = adapter.getNativeSessionId(handle.sessionId);
    expect(threadId).toMatch(/^codex-thread-/);

    // Resume via `codex exec resume --json <threadId> -` with explicit cost override
    const handle2 = await adapter.continueSession({
      sessionId: handle.sessionId,
      taskId: 'task-x1',
      workspacePath: workDir,
      feedback: 'Update file [WRITE:src/codex.txt=codex-v2] [COST:0.042]',
    });
    const res2 = await handle2.waitForCompletion();
    expect(res2.status).toBe('needs_review');
    expect(res2.summary).toContain('Codex Turn 2 complete');
    expect(res2.summary).toContain(`resumed=${threadId}`);
    expect(res2.usage.estimatedCost).toBe(0.042);
    expect(
      (await readFile(path.join(workDir, 'src/codex.txt'), 'utf8')).trim(),
    ).toBe('codex-v2');
  });

  it('read-only probes real local codex CLI if installed on PATH', async () => {
    const probe = await probeCliVersion('codex', ['--version'], {
      timeoutMs: 8000,
    });
    if (!probe.available) {
      return;
    }

    const adapter = new CodexWorkerAdapter({
      workerId: 'codex-local-live',
    });
    adaptersToDispose.push(adapter);

    const health = await adapter.healthCheck();
    expect(health.status).toBe('online');
    expect(health.kind).toBe('codex');
    expect(health.version).toBeTruthy();
  });
});

describe('OpenCodeWorkerAdapter (CLI + ACP dual transport)', () => {
  it('runs in CLI mode (`opencode run --format json --session <id>`) with stdin and arg prompt modes', async () => {
    const workDir = await makeTempDir('agentmesh-opencode-cli-');
    const adapter = new OpenCodeWorkerAdapter({
      workerId: 'opencode-cli-test',
      transport: 'cli',
      command: process.execPath,
      baseArgs: [MOCK_OPENCODE_CLI],
      agent: 'build',
    });
    adaptersToDispose.push(adapter);

    const health = await adapter.healthCheck();
    expect(health.status).toBe('online');
    expect(health.kind).toBe('opencode');
    expect(health.transport).toBe('cli');
    expect(health.version).toContain('0.15.4-mock');

    const h1 = await adapter.startTask({
      taskId: 'task-o1',
      planId: 'plan-o1',
      nodeId: 'node-o1',
      workspacePath: workDir,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      goal: 'Write doc [WRITE:docs/oc.txt=opencode-v1]',
      constraints: [],
      verifyCommands: [],
    });
    const r1 = await h1.waitForCompletion();
    expect(r1.status).toBe('needs_review');
    expect(r1.summary).toContain('OpenCode Turn 1 complete');
    expect(r1.summary).toContain('model=deepseek/deepseek-chat');
    expect(r1.summary).toContain('agent=build');
    expect(r1.usage.inputTokens).toBe(320);
    expect(r1.usage.outputTokens).toBe(170); // 140 output + 30 reasoning
    expect(r1.usage.cacheReadTokens).toBe(40);
    expect(r1.usage.cacheWriteTokens).toBe(10);
    expect(r1.usage.estimatedCost).toBe(0.0042);

    const h2 = await adapter.continueSession({
      sessionId: h1.sessionId,
      taskId: 'task-o1',
      workspacePath: workDir,
      feedback: 'Update doc [WRITE:docs/oc.txt=opencode-v2]',
    });
    const r2 = await h2.waitForCompletion();
    expect(r2.status).toBe('needs_review');
    expect(r2.summary).toContain('OpenCode Turn 2 complete');
    expect(r2.summary).toContain('resumed=oc-sess-');
    expect(
      (await readFile(path.join(workDir, 'docs/oc.txt'), 'utf8')).trim(),
    ).toBe('opencode-v2');

    // Verify positional `promptMode: 'arg'` as well
    const argAdapter = new OpenCodeWorkerAdapter({
      workerId: 'opencode-arg-test',
      transport: 'cli',
      promptMode: 'arg',
      command: process.execPath,
      baseArgs: [MOCK_OPENCODE_CLI],
    });
    adaptersToDispose.push(argAdapter);
    const hArg = await argAdapter.startTask({
      taskId: 'task-o-arg',
      planId: 'plan-o1',
      nodeId: 'node-o-arg',
      workspacePath: workDir,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      goal: 'Arg mode [WRITE:arg.txt=from-arg]',
      constraints: [],
      verifyCommands: [],
    });
    const rArg = await hArg.waitForCompletion();
    expect(rArg.status).toBe('needs_review');
    expect(
      (await readFile(path.join(workDir, 'arg.txt'), 'utf8')).trim(),
    ).toBe('from-arg');
  });

  it('runs in ACP mode (`opencode acp`) by delegating cleanly to @agentmesh/adapter-acp', async () => {
    const workDir = await makeTempDir('agentmesh-opencode-acp-');
    const adapter = new OpenCodeWorkerAdapter({
      workerId: 'opencode-acp-test',
      transport: 'acp',
      command: process.execPath,
      baseArgs: [MOCK_ACP_SERVER, '--model-mode', 'session_models'],
      permissionPolicy: 'allow-once',
      probeCwd: workDir,
    });
    adaptersToDispose.push(adapter);

    const health = await adapter.healthCheck();
    expect(health.status).toBe('online');
    expect(health.kind).toBe('opencode');
    expect(health.transport).toBe('acp');

    const quotas = await adapter.listModelsAndQuotas();
    expect(quotas.length).toBeGreaterThanOrEqual(2);
    expect(quotas.every((q) => q.workerId === 'opencode-acp-test')).toBe(true);

    const h1 = await adapter.startTask({
      taskId: 'task-oa1',
      planId: 'plan-oa1',
      nodeId: 'node-oa1',
      workspacePath: workDir,
      modelId: 'std-model-alpha',
      goal: 'ACP write [WRITE:acp-oc.txt=via-acp]',
      constraints: [],
      verifyCommands: [],
    });
    const r1 = await h1.waitForCompletion();
    expect(r1.status).toBe('needs_review');
    expect(
      (await readFile(path.join(workDir, 'acp-oc.txt'), 'utf8')).trim(),
    ).toBe('via-acp');
  });
});

describe('Declarative workers.json coexistence (acpWorkers + cliWorkers)', () => {
  it('loads both acpWorkers and cliWorkers from a single workers.json and filters disabled entries', async () => {
    const workDir = await makeTempDir('agentmesh-workers-json-');
    const cfgPath = path.join(workDir, 'workers.json');

    await writeFile(
      cfgPath,
      JSON.stringify(
        {
          version: 1,
          acpWorkers: [
            {
              workerId: 'acp-one',
              kind: 'acp',
              command: process.execPath,
              args: [MOCK_ACP_SERVER],
              probeCwd: workDir,
            },
          ],
          cliWorkers: [
            {
              type: 'claude-code',
              workerId: 'claude-cfg',
              command: process.execPath,
              baseArgs: [MOCK_CLAUDE_CLI],
              permissionMode: 'acceptEdits',
            },
            {
              type: 'codex',
              workerId: 'codex-cfg',
              command: process.execPath,
              baseArgs: [MOCK_CODEX_CLI],
              sandboxMode: 'workspace-write',
            },
            {
              type: 'opencode',
              workerId: 'opencode-cfg',
              transport: 'cli',
              command: process.execPath,
              baseArgs: [MOCK_OPENCODE_CLI],
            },
            {
              type: 'antigravity',
              workerId: 'agy-cfg',
              transport: 'cli',
              command: process.execPath,
              baseArgs: [MOCK_AGY_CLI],
              mode: 'accept-edits',
              effort: 'high',
            },
            {
              type: 'codex',
              workerId: 'disabled-codex',
              enabled: false,
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const acpLoaded = await loadAcpWorkerConfigs(cfgPath);
    const cliLoaded = await loadCliWorkerConfigs(cfgPath);

    expect(acpLoaded.found).toBe(true);
    expect(acpLoaded.configs).toHaveLength(1);
    expect(acpLoaded.configs[0]?.workerId).toBe('acp-one');

    expect(cliLoaded.found).toBe(true);
    expect(cliLoaded.configs).toHaveLength(4);
    expect(cliLoaded.configs.map((c) => c.workerId)).toEqual([
      'claude-cfg',
      'codex-cfg',
      'opencode-cfg',
      'agy-cfg',
    ]);

    const adapters = cliLoaded.configs.map((cfg) =>
      createCliWorkerFromConfig(cfg),
    );
    adaptersToDispose.push(...adapters);

    const healths = await Promise.all(adapters.map((a) => a.healthCheck()));
    expect(healths.every((h) => h.status === 'online')).toBe(true);
    expect(healths.map((h) => h.kind)).toEqual([
      'claude-code',
      'codex',
      'opencode',
      'antigravity',
    ]);
  });
});

describe('AntigravityWorkerAdapter (CLI + ACP role-reversal worker)', () => {
  it('runs `agy -p --output-format stream-json`, resumes with `--conversation`, streams traces, and cancels cleanly', async () => {
    const workDir = await makeTempDir('agentmesh-agy-cli-');
    const adapter = new AntigravityWorkerAdapter({
      workerId: 'antigravity-worker',
      transport: 'cli',
      command: process.execPath,
      baseArgs: [MOCK_AGY_CLI],
      mode: 'accept-edits',
      effort: 'high',
      dailyLimitCost: 10.0,
    });
    adaptersToDispose.push(adapter);

    const health = await adapter.healthCheck();
    expect(health.status).toBe('online');
    expect(health.kind).toBe('antigravity');
    expect(health.transport).toBe('cli');
    expect(health.version).toContain('2.4.0-mock');

    const quotas = await adapter.listModelsAndQuotas();
    expect(quotas.some((q) => q.modelId === 'gemini-3-pro')).toBe(true);
    expect(quotas.some((q) => q.modelId === 'gemini-3-flash')).toBe(true);

    const streamed: TraceEvent[] = [];
    const h1 = await adapter.startTask({
      taskId: 'task-agy-1',
      planId: 'plan-agy-1',
      nodeId: 'node-agy-1',
      workspacePath: workDir,
      providerId: 'google-antigravity',
      modelId: 'gemini-3-pro',
      goal: 'Create service [WRITE:src/agy.ts=export const agy = 1;]',
      constraints: [],
      verifyCommands: [],
      budgetCap: { timeoutSeconds: 120, currency: 'USD' },
    });
    h1.onEvent?.((ev) => streamed.push(ev));
    const r1 = await h1.waitForCompletion();

    expect(r1.status).toBe('needs_review');
    expect(r1.summary).toContain('Antigravity Turn 1 complete');
    expect(r1.summary).toContain('model=gemini-3-pro');
    expect(r1.summary).toContain('mode=accept-edits');
    expect(r1.summary).toContain('effort=high');
    expect(r1.summary).toContain('timeout=120s');
    expect(r1.usage.inputTokens).toBe(540);
    expect(r1.usage.outputTokens).toBe(210);
    expect(r1.usage.cacheReadTokens).toBe(80);
    expect(r1.usage.estimatedCost).toBe(0.0112);
    expect(
      (await readFile(path.join(workDir, 'src/agy.ts'), 'utf8')).trim(),
    ).toBe('export const agy = 1;');

    const convId = adapter.getNativeSessionId(h1.sessionId);
    expect(convId).toMatch(/^agy-conv-/);
    expect(streamed.some((e) => e.kind === 'thought')).toBe(true);
    expect(streamed.some((e) => e.kind === 'tool_call')).toBe(true);
    expect(streamed.some((e) => e.kind === 'tool_result')).toBe(true);

    const h2 = await adapter.continueSession({
      sessionId: h1.sessionId,
      taskId: 'task-agy-1',
      workspacePath: workDir,
      feedback: 'Refine service [WRITE:src/agy.ts=export const agy = 2;]',
    });
    const r2 = await h2.waitForCompletion();
    expect(r2.status).toBe('needs_review');
    expect(r2.summary).toContain('Antigravity Turn 2 complete');
    expect(r2.summary).toContain(`resumed=${convId}`);
    expect(
      (await readFile(path.join(workDir, 'src/agy.ts'), 'utf8')).trim(),
    ).toBe('export const agy = 2;');

    // Cancel check
    const slow = await adapter.startTask({
      taskId: 'task-agy-cancel',
      planId: 'plan-agy-1',
      nodeId: 'node-agy-cancel',
      workspacePath: workDir,
      modelId: 'gemini-3-flash',
      goal: 'Sleep [SLEEP:15000]',
      constraints: [],
      verifyCommands: [],
    });
    setTimeout(() => {
      void adapter.cancel(slow.sessionId);
    }, 150);
    const cancelRes = await slow.waitForCompletion();
    expect(cancelRes.status).toBe('cancelled');
  });

  it('supports ACP transport mode for custom Antigravity SDK/ACP bridges', async () => {
    const workDir = await makeTempDir('agentmesh-agy-acp-');
    const adapter = new AntigravityWorkerAdapter({
      workerId: 'antigravity-acp',
      transport: 'acp',
      command: process.execPath,
      baseArgs: [MOCK_ACP_SERVER, '--model-mode', 'session_models'],
      permissionPolicy: 'allow-once',
      probeCwd: workDir,
    });
    adaptersToDispose.push(adapter);

    const health = await adapter.healthCheck();
    expect(health.status).toBe('online');
    expect(health.kind).toBe('antigravity');
    expect(health.transport).toBe('acp');

    const h1 = await adapter.startTask({
      taskId: 'task-agy-acp',
      planId: 'plan-agy-acp',
      nodeId: 'node-agy-acp',
      workspacePath: workDir,
      modelId: 'std-model-alpha',
      goal: 'Write [WRITE:agy-acp.txt=acp-bridge-ok]',
      constraints: [],
      verifyCommands: [],
    });
    const r1 = await h1.waitForCompletion();
    expect(r1.status).toBe('needs_review');
    expect(
      (await readFile(path.join(workDir, 'agy-acp.txt'), 'utf8')).trim(),
    ).toBe('acp-bridge-ok');
  });
});
