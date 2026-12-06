#!/usr/bin/env node
/**
 * Spec-compliant Mock ACP (Agent Client Protocol) JSON-RPC 2.0 stdio server
 * for deterministic unit & integration testing of @agentmesh/adapter-acp.
 *
 * Flags:
 *   --model-mode config_options | session_models   (default: config_options)
 *   --resume-mode resume | load_only               (default: resume)
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

function getArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  return fallback;
}

const modelMode = getArg('--model-mode', 'config_options');
const resumeMode = getArg('--resume-mode', 'resume');

let sessionSeq = 1;
let clientReqId = 1000;
const sessions = new Map();
const pendingClientRequests = new Map();
const activeCancelFlags = new Map();

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendNotification(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function requestClient(method, params) {
  const id = `srv-${clientReqId++}`;
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

function buildConfigOptions(currentValue) {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue,
      options: [
        {
          group: 'mock-provider',
          name: 'Mock Provider',
          options: [
            {
              value: JSON.stringify(['mock-provider', 'mock-coder-fast']),
              name: 'Mock Coder Fast',
              description: 'Fast low-cost coding model',
            },
            {
              value: JSON.stringify(['mock-provider', 'mock-reasoner-pro']),
              name: 'Mock Reasoner Pro',
              description: 'High-quality reasoning model',
            },
          ],
        },
      ],
    },
  ];
}

function buildModelsState(currentModelId) {
  return {
    currentModelId,
    availableModels: [
      {
        modelId: 'anthropic/claude-sonnet-4',
        name: 'Claude Sonnet 4',
        description: 'Balanced coding model',
      },
      {
        modelId: 'openai/gpt-5-mini',
        name: 'GPT-5 Mini',
        description: 'Fast economical coding model',
      },
    ],
  };
}

function handleSessionNew(id, params) {
  const sessionId = `acp-sess-${sessionSeq++}`;
  const cwd = typeof params?.cwd === 'string' ? params.cwd : process.cwd();
  const defaultModel =
    modelMode === 'session_models'
      ? 'anthropic/claude-sonnet-4'
      : JSON.stringify(['mock-provider', 'mock-coder-fast']);

  const sess = {
    sessionId,
    cwd,
    selectedModel: defaultModel,
    turns: 0,
    history: [],
  };
  sessions.set(sessionId, sess);

  if (modelMode === 'session_models') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        models: buildModelsState(sess.selectedModel),
      },
    });
  } else {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        configOptions: buildConfigOptions(sess.selectedModel),
      },
    });
  }
}

function handleSessionRestore(id, method, params) {
  if (method === 'session/resume' && resumeMode === 'load_only') {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Method not found: session/resume' },
    });
    return;
  }

  const sessionId = String(params?.sessionId ?? '');
  const cwd = typeof params?.cwd === 'string' ? params.cwd : process.cwd();
  let sess = sessions.get(sessionId);
  if (!sess) {
    sess = {
      sessionId,
      cwd,
      selectedModel:
        modelMode === 'session_models'
          ? 'anthropic/claude-sonnet-4'
          : JSON.stringify(['mock-provider', 'mock-coder-fast']),
      turns: 1,
      history: ['restored-session'],
    };
    sessions.set(sessionId, sess);
  }

  if (modelMode === 'session_models') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        models: buildModelsState(sess.selectedModel),
      },
    });
  } else {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        configOptions: buildConfigOptions(sess.selectedModel),
      },
    });
  }
}

async function handlePrompt(id, params) {
  const sessionId = String(params?.sessionId ?? '');
  const sess = sessions.get(sessionId);
  if (!sess) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32004, message: `Unknown session: ${sessionId}` },
    });
    return;
  }

  const promptBlocks = Array.isArray(params?.prompt) ? params.prompt : [];
  const text = promptBlocks
    .map((b) => (typeof b?.text === 'string' ? b.text : ''))
    .join('\n');

  if (text.includes('[CRASH]')) {
    process.stderr.write('Simulated mock ACP fatal crash\n');
    process.exit(1);
  }

  sess.turns += 1;
  sess.history.push(text);
  const cancelFlag = { cancelled: false };
  activeCancelFlags.set(sessionId, cancelFlag);

  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: `Thinking with model ${sess.selectedModel}` },
    },
  });

  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'plan',
      entries: [
        { content: 'Analyze request', status: 'completed' },
        { content: 'Apply workspace changes', status: 'in_progress' },
      ],
    },
  });

  if (text.includes('[SLOW]')) {
    const start = Date.now();
    while (!cancelFlag.cancelled && Date.now() - start < 10_000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    activeCancelFlags.delete(sessionId);
    send({
      jsonrpc: '2.0',
      id,
      result: { stopReason: cancelFlag.cancelled ? 'cancelled' : 'end_turn' },
    });
    return;
  }

  // Optional tool call with `session/request_permission` + real file write
  const writeMatch = /\[WRITE:([^=\]]+)=([^\]]*)\]/.exec(text);
  let toolNote = '';
  if (writeMatch) {
    const relFile = writeMatch[1].trim();
    const content = writeMatch[2];
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: `tc-${sess.turns}`,
        title: `write_file:${relFile}`,
        kind: 'edit',
        rawInput: { path: relFile },
      },
    });

    const permResp = await requestClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: `tc-${sess.turns}`,
        title: `write_file:${relFile}`,
        kind: 'edit',
      },
      options: [
        { optionId: 'opt_allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'opt_reject_once', name: 'Reject once', kind: 'reject_once' },
      ],
    });

    const outcome = permResp?.outcome;
    const allowed =
      outcome?.outcome === 'selected' && outcome?.optionId === 'opt_allow_once';

    if (allowed) {
      const targetPath = path.join(sess.cwd, relFile);
      writeFileSync(targetPath, `${content}\n`, 'utf8');
      sendNotification('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: `tc-${sess.turns}`,
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: `Wrote ${relFile}` } }],
        },
      });
      toolNote = `wrote=${relFile}`;
    } else {
      sendNotification('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: `tc-${sess.turns}`,
          status: 'failed',
          content: [{ type: 'content', content: { type: 'text', text: 'Permission denied by client' } }],
        },
      });
      toolNote = 'permission=denied';
    }
  }

  // Stream two chunks without messageId to verify chunk concatenation
  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: `Turn ${sess.turns} complete (model=${sess.selectedModel}`,
      },
    },
  });
  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: `${toolNote ? `, ${toolNote}` : ''}, history=${sess.history.length}).`,
      },
    },
  });

  sendNotification('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'usage_update',
      inputTokens: 320 * sess.turns,
      outputTokens: 140 * sess.turns,
      cost: { amount: 0.05 * sess.turns, currency: 'USD' },
    },
  });

  activeCancelFlags.delete(sessionId);
  send({
    jsonrpc: '2.0',
    id,
    result: { stopReason: 'end_turn' },
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  // Response to server->client request (e.g. session/request_permission)
  if (msg.id !== undefined && msg.method === undefined) {
    const pending = pendingClientRequests.get(msg.id);
    if (pending) {
      pendingClientRequests.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(String(msg.error.message ?? 'RPC error')));
      } else {
        pending.resolve(msg.result);
      }
    }
    return;
  }

  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: {
          name: 'mock-acp-agent',
          title: 'Mock ACP Agent',
          version: '1.2.3',
        },
        agentCapabilities: {
          loadSession: true,
        },
      },
    });
    return;
  }

  if (method === 'session/new') {
    handleSessionNew(id, params);
    return;
  }

  if (method === 'session/resume' || method === 'session/load') {
    handleSessionRestore(id, method, params);
    return;
  }

  if (method === 'session/set_config_option') {
    const sess = sessions.get(params?.sessionId);
    if (!sess) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32004, message: 'Session not found' },
      });
      return;
    }
    if (params?.configId === 'model' && typeof params?.value === 'string') {
      sess.selectedModel = params.value;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        configOptions: buildConfigOptions(sess.selectedModel),
      },
    });
    return;
  }

  if (method === 'session/set_model') {
    const sess = sessions.get(params?.sessionId);
    if (!sess) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32004, message: 'Session not found' },
      });
      return;
    }
    if (typeof params?.modelId === 'string') {
      sess.selectedModel = params.modelId;
    }
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/prompt') {
    void handlePrompt(id, params);
    return;
  }

  if (method === 'session/cancel') {
    const flag = activeCancelFlags.get(params?.sessionId);
    if (flag) flag.cancelled = true;
    return;
  }

  if (method === 'session/close') {
    sessions.delete(params?.sessionId);
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (id !== undefined) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    });
  }
});
