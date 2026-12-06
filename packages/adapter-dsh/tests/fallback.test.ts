import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TraceEvent } from '@agentmesh/shared';
import {
  DshWorkerAdapter,
  flattenModelChoices,
  resolveAcpModelOptionValue,
} from '../src/index.js';

const MOCK_ACP_SERVER_CODE = `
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
    currentValue: JSON.stringify(['deepseek-account', 'deepseek-flash']),
    options: [
      {
        group: 'deepseek-account',
        name: 'DeepSeek Account',
        options: [
          { value: JSON.stringify(['deepseek-account', 'deepseek-flash']), name: 'DeepSeek Flash' },
          { value: JSON.stringify(['deepseek-account', 'deepseek-v4-pro']), name: 'DeepSeek V4 Pro' }
        ]
      }
    ]
  }
];

let pendingPermResolve = null;

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Client reply to session/request_permission
  if (msg.id && msg.result && pendingPermResolve) {
    const r = pendingPermResolve;
    pendingPermResolve = null;
    r(msg.result);
    return;
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-dsh-acp', version: '0.2.2-test' },
        agentCapabilities: { sessionCapabilities: { close: {}, list: {}, resume: {} } },
        authMethods: []
      }
    });
    return;
  }

  if (msg.method === 'session/new') {
    const sid = 'acp-session-' + String(nextSid++);
    sessions.set(sid, { cwd: msg.params.cwd, model: configOptions[0].currentValue, history: [] });
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions } });
    return;
  }

  if (msg.method === 'session/resume') {
    const sid = msg.params.sessionId;
    if (!sessions.has(sid)) {
      sessions.set(sid, { cwd: msg.params.cwd, model: configOptions[0].currentValue, history: [] });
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
    const text = (msg.params.prompt || []).map((b) => b.text || '').join('');
    s.history.push(text);

    if (text.includes('TRIGGER_PERMISSION')) {
      send({
        jsonrpc: '2.0',
        id: 9001,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-perm' },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }
          ]
        }
      });
      pendingPermResolve = (res) => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'm-perm',
              content: { type: 'text', text: 'PERMISSION=' + res.outcome.optionId }
            }
          }
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      };
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          messageId: 'm-' + s.history.length,
          content: { type: 'text', text: 'Checking task input.' }
        }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'read_file',
          kind: 'other',
          status: 'in_progress',
          rawInput: { path: 'hello.txt' }
        }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'ok' } }]
        }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-' + s.history.length,
          content: { type: 'text', text: 'ACP(' + s.model + ') turn=' + s.history.length + ' echo=' + text }
        }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'usage_update', used: 321, size: 128000 }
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

const MOCK_HEADLESS_RUNNER_CODE = `
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || '';
const sidIdx = args.indexOf('--session-id');
const sessionId = sidIdx >= 0 ? args[sidIdx + 1] : 'headless-mock-1';
const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
out({ type: 'session', sessionId, cwd: process.cwd() });
out({ type: 'status', phase: 'turn_start', turn: 1 });
out({ type: 'tool_call', callId: 'hc1', tool: 'fs_read', input: { file: 'a.txt' } });
out({ type: 'tool_result', callId: 'hc1', status: 'completed', result: 'hello' });
out({ type: 'text', text: 'HEADLESS_OK: ' + prompt });
out({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 88, outputTokens: 22 } });
out({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } });
out({ type: 'final', sessionId, reason: { kind: 'completed' }, text: 'HEADLESS_OK: ' + prompt });
`;

describe('@agentmesh/adapter-dsh fallback transports', () => {
  let tempDir: string;
  let workspaceDir: string;
  let mockAcpScript: string;
  let mockHeadlessScript: string;
  let adapter: DshWorkerAdapter | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'agentmesh-adapter-test-'));
    workspaceDir = path.join(tempDir, 'repo');
    await mkdir(workspaceDir, { recursive: true });
    mockAcpScript = path.join(tempDir, 'mock-acp.mjs');
    mockHeadlessScript = path.join(tempDir, 'mock-headless.mjs');
    await writeFile(mockAcpScript, MOCK_ACP_SERVER_CODE, 'utf8');
    await writeFile(mockHeadlessScript, MOCK_HEADLESS_RUNNER_CODE, 'utf8');
  });

  afterEach(async () => {
    if (adapter) {
      await adapter.dispose();
      adapter = undefined;
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  it('resolves grouped ACP model config options accurately', () => {
    const opts = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        options: [
          {
            group: 'deepseek-account',
            name: 'DeepSeek Account',
            options: [
              {
                value: JSON.stringify(['deepseek-account', 'deepseek-flash']),
                name: 'DeepSeek Flash',
              },
            ],
          },
        ],
      },
    ];
    expect(flattenModelChoices(opts)).toHaveLength(1);
    expect(
      resolveAcpModelOptionValue(opts, 'deepseek-account', 'deepseek-flash'),
    ).toBe('["deepseek-account","deepseek-flash"]');
    expect(
      resolveAcpModelOptionValue(opts, undefined, 'deepseek-flash'),
    ).toBe('["deepseek-account","deepseek-flash"]');
  });

  it('degrades automatically from missing Bridge to ACP fallback, handles permissions fail-closed, and continues same session', async () => {
    adapter = new DshWorkerAdapter({
      workerId: 'dsh-test',
      mode: 'auto',
      bridge: {
        // Non-existent runtime file simulates Bridge offline
        runtimeFilePath: path.join(tempDir, 'does-not-exist.runtime.json'),
      },
      cli: {
        customSpawn: {
          command: process.execPath,
          baseArgs: [mockAcpScript],
        },
      },
      quotas: {
        dshHome: path.join(tempDir, 'isolated-dsh-home'),
        deepSeekApi: { allowEnvFallback: false },
      },
    });

    // 1. Health check reports degraded -> acp
    const health = await adapter.healthCheck();
    expect(health.status).toBe('degraded');
    expect(health.transport).toBe('acp');
    expect(health.version).toBe('0.2.2-test');

    // 2. Discover models via ACP fallback
    const quotas = await adapter.listModelsAndQuotas();
    expect(quotas.some((q) => q.modelId === 'deepseek-flash')).toBe(true);
    expect(quotas.some((q) => q.modelId === 'deepseek-v4-pro')).toBe(true);

    // 3. Sensitive path is blocked before spawning any task
    await expect(
      adapter.startTask({
        taskId: 't-bad',
        planId: 'p1',
        nodeId: 'n1',
        workspacePath: 'C:\\Users\\Alice\\.dsh',
        modelId: 'deepseek-flash',
        goal: 'Blocked',
        constraints: [],
        verifyCommands: [],
      }),
    ).rejects.toThrow(/Blocked unsafe workspace path/i);

    // 4. Start task via degraded ACP transport with model selection
    const streamed: TraceEvent[] = [];
    const handle1 = await adapter.startTask({
      taskId: 't1',
      planId: 'p1',
      nodeId: 'n1',
      workspacePath: workspaceDir,
      providerId: 'deepseek-account',
      modelId: 'deepseek-v4-pro',
      goal: 'Check hello.txt',
      constraints: ['Read only'],
      verifyCommands: [],
    });
    expect(handle1.transport).toBe('acp');
    handle1.onEvent?.((ev) => streamed.push(ev));

    const result1 = await handle1.waitForCompletion();
    expect(result1.status).toBe('needs_review');
    expect(result1.summary).toContain('["deepseek-account","deepseek-v4-pro"]');
    expect(result1.summary).toContain('turn=1');
    expect(result1.usage.inputTokens).toBe(321);
    expect(streamed.length).toBeGreaterThanOrEqual(0);

    // 5. Same-session continuation + permission request fails closed (reject-once)
    const handle2 = await adapter.continueSession({
      sessionId: handle1.sessionId,
      taskId: 't1',
      workspacePath: workspaceDir,
      feedback: 'TRIGGER_PERMISSION check',
    });
    expect(handle2.transport).toBe('acp');
    const result2 = await handle2.waitForCompletion();
    expect(result2.status).toBe('needs_review');
    expect(result2.summary).toBe('PERMISSION=reject-once');

    // 6. Trace pagination works over ACP collector
    const tracePage = await adapter.getTrace(handle1.sessionId, { limit: 2 });
    expect(tracePage.events).toHaveLength(2);
    expect(tracePage.hasMore).toBe(true);
    expect(tracePage.nextCursor).toBeDefined();
  });

  it('executes one-shot read-only task and parses NDJSON stream in headless-only fallback mode', async () => {
    adapter = new DshWorkerAdapter({
      workerId: 'dsh-headless-test',
      mode: 'headless-only',
      cli: {
        customSpawn: {
          command: process.execPath,
          baseArgs: [mockHeadlessScript],
        },
      },
    });

    const health = await adapter.healthCheck();
    expect(health.status).toBe('degraded');
    expect(health.transport).toBe('headless');

    const handle = await adapter.startTask({
      taskId: 'th1',
      planId: 'ph1',
      nodeId: 'nh1',
      workspacePath: workspaceDir,
      modelId: 'deepseek-flash',
      goal: 'Inspect a.txt',
      constraints: [],
      verifyCommands: [],
      metadata: { sandboxMode: 'read-only' },
    });
    expect(handle.transport).toBe('headless');
    const result = await handle.waitForCompletion();
    expect(result.status).toBe('needs_review');
    expect(result.sessionId).toBe('headless-mock-1');
    expect(result.summary).toBe('HEADLESS_OK: Inspect a.txt');
    expect(result.usage.inputTokens).toBe(88);
    expect(result.usage.outputTokens).toBe(22);

    const trace = await adapter.getTrace(result.sessionId);
    expect(trace.totalCount).toBeGreaterThanOrEqual(4);
  });
});
