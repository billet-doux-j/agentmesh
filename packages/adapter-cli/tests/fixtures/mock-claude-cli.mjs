#!/usr/bin/env node
/**
 * Deterministic Mock Claude Code CLI for testing ClaudeCodeWorkerAdapter.
 * Implements:
 *   --version
 *   -p --output-format stream-json --verbose [--model <m>] [--permission-mode <p>]
 *      [--allowedTools <t>] [--max-turns <n>] [--max-budget-usd <usd>] [--resume <sid>]
 *
 * Directives in stdin prompt:
 *   [WRITE:<relpath>=<content>]  Writes a real file relative to process.cwd()
 *   [SLEEP:<ms>]                 Delays completion (for cancel/timeout tests)
 *   [FAIL:<message>]             Emits an error result and exits with code 1
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);

if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write('2.1.12 (Claude Code)\n');
  process.exit(0);
}

function getFlag(flag) {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && argv[idx + 1] !== undefined) {
    return argv[idx + 1];
  }
  return undefined;
}

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function loadAndBumpTurn(sessionId) {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const statePath = path.join(os.tmpdir(), `agentmesh-mock-claude-${safeId}.json`);
  let turn = 0;
  if (existsSync(statePath)) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
      turn = Number(parsed.turn ?? 0);
    } catch {
      turn = 0;
    }
  }
  turn += 1;
  writeFileSync(statePath, JSON.stringify({ turn }), 'utf8');
  return turn;
}

function applyWriteDirectives(promptText, baseDir) {
  const written = [];
  const regex = /\[WRITE:([^=\]]+)=([^\]]*)\]/g;
  let match;
  while ((match = regex.exec(promptText)) !== null) {
    const relPath = match[1].trim();
    const content = match[2];
    const target = path.resolve(baseDir, relPath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, `${content}\n`, 'utf8');
    written.push(relPath);
  }
  return written;
}

async function main() {
  const prompt = await readStdin();
  const resumeId = getFlag('--resume');
  const sessionId = resumeId ?? `claude-sess-${randomUUID().slice(0, 8)}`;
  const model = getFlag('--model') ?? 'claude-sonnet-4-6';
  const permissionMode = getFlag('--permission-mode') ?? 'default';
  const allowedTools = getFlag('--allowedTools');
  const maxTurns = getFlag('--max-turns');
  const maxBudgetUsd = getFlag('--max-budget-usd');

  const turn = loadAndBumpTurn(sessionId);

  emit({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    model,
    permissionMode,
    tools: allowedTools ? allowedTools.split(',') : ['Read', 'Write', 'Bash'],
  });

  const sleepMatch = /\[SLEEP:(\d+)\]/.exec(prompt);
  if (sleepMatch) {
    const ms = Number.parseInt(sleepMatch[1], 10);
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  const failMatch = /\[FAIL:([^\]]+)\]/.exec(prompt);
  if (failMatch) {
    const errMsg = failMatch[1].trim();
    emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      session_id: sessionId,
      errors: [errMsg],
      total_cost_usd: 0.0021,
      num_turns: 1,
      duration_ms: 42,
      usage: {
        input_tokens: 120,
        output_tokens: 30,
      },
    });
    process.exit(1);
  }

  const writtenFiles = applyWriteDirectives(prompt, process.cwd());

  emit({
    type: 'assistant',
    session_id: sessionId,
    message: {
      role: 'assistant',
      model,
      content: [
        {
          type: 'thinking',
          thinking: `Analyzing task for ${model} (permissionMode=${permissionMode}, turn=${turn})`,
        },
        ...(writtenFiles.length > 0
          ? [
              {
                type: 'tool_use',
                id: `tu-${turn}`,
                name: 'Write',
                input: { files: writtenFiles },
              },
            ]
          : []),
      ],
      usage: {
        input_tokens: 450,
        output_tokens: 180,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 50,
      },
    },
  });

  if (writtenFiles.length > 0) {
    emit({
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: `tu-${turn}`,
            content: `Wrote ${writtenFiles.join(', ')}`,
            is_error: false,
          },
        ],
      },
    });
  }

  const summary = `Claude Turn ${turn} complete (model=${model}, perm=${permissionMode}${resumeId ? `, resumed=${resumeId}` : ''}${maxTurns ? `, maxTurns=${maxTurns}` : ''}${maxBudgetUsd ? `, maxBudgetUsd=${maxBudgetUsd}` : ''}${writtenFiles.length > 0 ? `, wrote=${writtenFiles.join(',')}` : ''})`;

  emit({
    type: 'assistant',
    session_id: sessionId,
    message: {
      role: 'assistant',
      model,
      content: [{ type: 'text', text: summary }],
    },
  });

  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sessionId,
    result: summary,
    total_cost_usd: 0.0185,
    num_turns: 1,
    duration_ms: 85,
    usage: {
      input_tokens: 450,
      output_tokens: 180,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 50,
    },
  });
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
