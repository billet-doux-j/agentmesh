#!/usr/bin/env node
/**
 * Deterministic Mock Antigravity CLI (`agy`) for testing AntigravityWorkerAdapter.
 * Implements official flags from antigravity.google/docs/cli/reference.md:
 *   --version
 *   -p --output-format stream-json [--model <m>] [--mode <mode>] [--effort <level>]
 *      [--print-timeout <dur>] [--conversation <id>] [prompt]
 *
 * Directives in prompt:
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
  process.stdout.write('agy 2.4.0-mock\n');
  process.exit(0);
}

function getFlag(flag) {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && argv[idx + 1] !== undefined) {
    return argv[idx + 1];
  }
  return undefined;
}

function getPositionalPrompt() {
  const valueFlags = new Set([
    '--output-format',
    '--model',
    '--mode',
    '--effort',
    '--print-timeout',
    '--conversation',
  ]);
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (valueFlags.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    positionals.push(a);
  }
  return positionals.join(' ').trim();
}

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function loadAndBumpTurn(convId) {
  const safeId = convId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const statePath = path.join(os.tmpdir(), `agentmesh-mock-agy-${safeId}.json`);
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
  const positionalPrompt = getPositionalPrompt();
  const stdinPrompt = positionalPrompt ? '' : await readStdin();
  const prompt = (positionalPrompt || stdinPrompt).trim();

  const resumedConvId = getFlag('--conversation');
  const conversationId =
    resumedConvId ?? `agy-conv-${randomUUID().slice(0, 8)}`;
  const model = getFlag('--model') ?? 'gemini-3-pro';
  const mode = getFlag('--mode') ?? 'default';
  const effort = getFlag('--effort');
  const printTimeout = getFlag('--print-timeout');

  const turn = loadAndBumpTurn(conversationId);

  emit({
    type: 'init',
    conversation_id: conversationId,
    model,
    mode,
  });

  const sleepMatch = /\[SLEEP:(\d+)\]/.exec(prompt);
  if (sleepMatch) {
    const ms = Number.parseInt(sleepMatch[1], 10);
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  const failMatch = /\[FAIL:([^\]]+)\]/.exec(prompt);
  if (failMatch) {
    emit({
      type: 'result',
      subtype: 'error',
      is_error: true,
      conversation_id: conversationId,
      error: { message: failMatch[1].trim() },
      usage: { input_tokens: 90, output_tokens: 20 },
    });
    process.exit(1);
  }

  emit({
    type: 'thought',
    conversation_id: conversationId,
    text: `Antigravity planning turn ${turn} with ${model} (mode=${mode})`,
  });

  const writtenFiles = applyWriteDirectives(prompt, process.cwd());
  if (writtenFiles.length > 0) {
    emit({
      type: 'tool_call',
      conversation_id: conversationId,
      tool_name: 'write_file',
      args: { files: writtenFiles },
    });
    emit({
      type: 'tool_result',
      conversation_id: conversationId,
      tool_name: 'write_file',
      output: `Wrote ${writtenFiles.join(', ')}`,
      is_error: false,
    });
  }

  const summary = `Antigravity Turn ${turn} complete (model=${model}, mode=${mode}${effort ? `, effort=${effort}` : ''}${printTimeout ? `, timeout=${printTimeout}` : ''}${resumedConvId ? `, resumed=${resumedConvId}` : ''}${writtenFiles.length > 0 ? `, wrote=${writtenFiles.join(',')}` : ''})`;

  emit({
    type: 'message',
    conversation_id: conversationId,
    text: summary,
  });

  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    conversation_id: conversationId,
    result: summary,
    total_cost_usd: 0.0112,
    num_turns: 1,
    duration_ms: 92,
    usage: {
      input_tokens: 540,
      output_tokens: 210,
      cached_tokens: 80,
    },
  });
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
