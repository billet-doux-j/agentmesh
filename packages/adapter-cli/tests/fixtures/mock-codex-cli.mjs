#!/usr/bin/env node
/**
 * Deterministic Mock Codex CLI matching real `codex-cli 0.172.0` interface:
 *   --version
 *   exec --json [--color never] [-C <dir>] [-s <sandbox>] [-m <model>] [--skip-git-repo-check] -
 *   exec resume --json [-m <model>] [--skip-git-repo-check] <SESSION_ID> -
 *
 * Directives in stdin prompt:
 *   [WRITE:<relpath>=<content>]  Writes a real file relative to `-C` or cwd
 *   [SLEEP:<ms>]                 Delays completion (for cancel/timeout tests)
 *   [FAIL:<message>]             Emits `turn.failed` and exits with code 1
 *   [COST:<usd>]                 Optionally includes explicit `cost_usd` on `turn.completed`
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);

if (argv.includes('--version') || argv.includes('-V')) {
  process.stdout.write('codex-cli 0.172.0-mock\n');
  process.exit(0);
}

function getFlag(flags) {
  for (const flag of flags) {
    const idx = argv.indexOf(flag);
    if (idx !== -1 && argv[idx + 1] !== undefined) {
      return argv[idx + 1];
    }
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

function loadAndBumpTurn(threadId) {
  const safeId = threadId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const statePath = path.join(os.tmpdir(), `agentmesh-mock-codex-${safeId}.json`);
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
  const isResume = argv[0] === 'exec' && argv[1] === 'resume';
  const workDir = getFlag(['-C', '--cd']) ?? process.cwd();
  const model = getFlag(['-m', '--model']) ?? 'gpt-5-codex';
  const sandbox = getFlag(['-s', '--sandbox']) ?? 'workspace-write';

  let threadId;
  if (isResume) {
    // In `codex exec resume [OPTIONS] <SESSION_ID> -`, SESSION_ID precedes `-`
    const dashIdx = argv.lastIndexOf('-');
    threadId =
      dashIdx > 2 ? argv[dashIdx - 1] : `codex-thread-${randomUUID().slice(0, 8)}`;
  } else {
    threadId = `codex-thread-${randomUUID().slice(0, 8)}`;
  }

  const prompt = await readStdin();
  const turn = loadAndBumpTurn(threadId);

  emit({ type: 'thread.started', thread_id: threadId });
  emit({ type: 'turn.started' });

  const sleepMatch = /\[SLEEP:(\d+)\]/.exec(prompt);
  if (sleepMatch) {
    const ms = Number.parseInt(sleepMatch[1], 10);
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  const failMatch = /\[FAIL:([^\]]+)\]/.exec(prompt);
  if (failMatch) {
    emit({
      type: 'turn.failed',
      error: { message: failMatch[1].trim() },
    });
    process.exit(1);
  }

  emit({
    type: 'item.completed',
    item: {
      id: `r-${turn}`,
      type: 'reasoning',
      text: `Planning changes with ${model} in sandbox ${sandbox}`,
    },
  });

  emit({
    type: 'item.started',
    item: {
      id: `cmd-${turn}`,
      type: 'command_execution',
      command: 'git status --short',
      status: 'in_progress',
    },
  });
  emit({
    type: 'item.completed',
    item: {
      id: `cmd-${turn}`,
      type: 'command_execution',
      command: 'git status --short',
      aggregated_output: 'clean\n',
      exit_code: 0,
      status: 'completed',
    },
  });

  const writtenFiles = applyWriteDirectives(prompt, workDir);
  if (writtenFiles.length > 0) {
    emit({
      type: 'item.completed',
      item: {
        id: `fc-${turn}`,
        type: 'file_change',
        changes: writtenFiles.map((p) => ({ path: p, kind: 'add' })),
        status: 'completed',
      },
    });
  }

  const summary = `Codex Turn ${turn} complete (model=${model}, sandbox=${sandbox}${isResume ? `, resumed=${threadId}` : ''}${writtenFiles.length > 0 ? `, wrote=${writtenFiles.join(',')}` : ''})`;

  emit({
    type: 'item.completed',
    item: {
      id: `msg-${turn}`,
      type: 'agent_message',
      text: summary,
    },
  });

  const costMatch = /\[COST:([0-9.]+)\]/.exec(prompt);
  emit({
    type: 'turn.completed',
    usage: {
      input_tokens: 1200,
      cached_input_tokens: 200,
      output_tokens: 400,
    },
    ...(costMatch ? { cost_usd: Number.parseFloat(costMatch[1]) } : {}),
  });
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
