#!/usr/bin/env node
/**
 * Deterministic Mock OpenCode CLI implementing `opencode run --format json`:
 *   --version
 *   run --format json [--session <id>] [--model <provider/model>] [--agent <name>] [prompt]
 *
 * Reads prompt from positional arg (if present) or stdin.
 * Supports `[WRITE:<relpath>=<content>]`, `[SLEEP:<ms>]`, `[FAIL:<message>]`.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);

if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write('opencode 0.15.4-mock\n');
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
  const valueFlags = new Set(['--format', '--session', '--model', '--agent']);
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (i === 0 && a === 'run') continue;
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

function loadAndBumpTurn(sessionId) {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const statePath = path.join(os.tmpdir(), `agentmesh-mock-opencode-${safeId}.json`);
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

  const resumedId = getFlag('--session');
  const sessionID = resumedId ?? `oc-sess-${randomUUID().slice(0, 8)}`;
  const model = getFlag('--model') ?? 'deepseek/deepseek-chat';
  const agent = getFlag('--agent');
  const turn = loadAndBumpTurn(sessionID);

  emit({
    type: 'step_start',
    timestamp: Date.now(),
    sessionID,
    part: { type: 'step-start' },
  });

  const sleepMatch = /\[SLEEP:(\d+)\]/.exec(prompt);
  if (sleepMatch) {
    const ms = Number.parseInt(sleepMatch[1], 10);
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  const failMatch = /\[FAIL:([^\]]+)\]/.exec(prompt);
  if (failMatch) {
    emit({
      type: 'error',
      timestamp: Date.now(),
      sessionID,
      error: {
        name: 'ExecutionError',
        data: { message: failMatch[1].trim() },
      },
    });
    process.exit(1);
  }

  emit({
    type: 'reasoning',
    timestamp: Date.now(),
    sessionID,
    part: {
      type: 'reasoning',
      text: `OpenCode reasoning with ${model}`,
    },
  });

  const writtenFiles = applyWriteDirectives(prompt, process.cwd());
  if (writtenFiles.length > 0) {
    emit({
      type: 'tool_use',
      timestamp: Date.now(),
      sessionID,
      part: {
        type: 'tool',
        tool: 'write',
        state: {
          status: 'running',
          title: `Writing ${writtenFiles.join(', ')}`,
          input: { files: writtenFiles },
        },
      },
    });
    emit({
      type: 'tool_use',
      timestamp: Date.now(),
      sessionID,
      part: {
        type: 'tool',
        tool: 'write',
        state: {
          status: 'completed',
          title: `Wrote ${writtenFiles.join(', ')}`,
          output: 'ok',
        },
      },
    });
  }

  const summary = `OpenCode Turn ${turn} complete (model=${model}${agent ? `, agent=${agent}` : ''}${resumedId ? `, resumed=${resumedId}` : ''}${writtenFiles.length > 0 ? `, wrote=${writtenFiles.join(',')}` : ''})`;

  emit({
    type: 'text',
    timestamp: Date.now(),
    sessionID,
    part: { type: 'text', text: summary },
  });

  emit({
    type: 'step_finish',
    timestamp: Date.now(),
    sessionID,
    part: {
      type: 'step-finish',
      reason: 'stop',
      cost: 0.0042,
      tokens: {
        input: 320,
        output: 140,
        reasoning: 30,
        cache: { read: 40, write: 10 },
      },
    },
  });
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
