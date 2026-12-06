import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const runtimeFile =
  process.env.AGENTMESH_RUNTIME_FILE ||
  path.join(
    process.env.AGENTMESH_RUNTIME_DIR || path.join(os.homedir(), '.agentmesh'),
    'dsh-bridge.runtime.json',
  );

async function waitForRuntime(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = await readFile(runtimeFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.baseUrl && parsed.token) {
        return parsed;
      }
    } catch {
      // Wait for DSH Desktop to finish booting plugins.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for bridge runtime file at ${runtimeFile}`);
}

async function apiJson(baseUrl, token, method, pathname, body) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${method} ${pathname}: ${JSON.stringify(json)}`);
  }
  return json;
}

async function main() {
  const runtime = await waitForRuntime(35_000);
  const { baseUrl, token, port, pid } = runtime;
  console.log(`[1/6] Bridge runtime discovered: host=127.0.0.1 port=${port} pid=${pid} (token redacted)`);

  // Verify unauthenticated request is rejected
  const unauthRes = await fetch(`${baseUrl}/health`);
  if (unauthRes.status !== 401) {
    throw new Error(`Expected 401 for unauthenticated /health, got ${unauthRes.status}`);
  }
  console.log('[2/6] Auth guard verified: unauthenticated /health -> 401');

  // /health
  const health = await apiJson(baseUrl, token, 'GET', '/health');
  console.log(
    `[3/6] /health OK: bridgeVersion=${health.bridgeVersion} dshVersion=${health.dshVersion ?? 'unknown'} services=[${health.services.join(', ')}]`,
  );

  // /models
  const modelsResp = await apiJson(baseUrl, token, 'GET', '/models');
  const byProvider = new Map();
  for (const m of modelsResp.models) {
    const list = byProvider.get(m.providerId) ?? [];
    list.push(m);
    byProvider.set(m.providerId, list);
  }
  console.log(`[4/6] /models OK: total=${modelsResp.models.length} across ${byProvider.size} providers:`);
  for (const [providerId, list] of byProvider.entries()) {
    const sample = list
      .slice(0, 4)
      .map((m) =>
        m.creditMultiplier !== undefined
          ? `${m.modelId}(x${m.creditMultiplier})`
          : m.modelId,
      )
      .join(', ');
    console.log(`      - ${providerId}: ${list.length} models [${sample}${list.length > 4 ? ', ...' : ''}]`);
  }

  // /quotas
  const quotasResp = await apiJson(baseUrl, token, 'GET', '/quotas');
  const quotaByProvider = new Map();
  for (const s of quotasResp.snapshots) {
    if (!quotaByProvider.has(s.providerId)) {
      quotaByProvider.set(s.providerId, s);
    }
  }
  console.log(`[5/6] /quotas OK: totalSnapshots=${quotasResp.snapshots.length}`);
  for (const [providerId, sample] of quotaByProvider.entries()) {
    console.log(
      `      - ${providerId}: avail=${sample.availability} remaining=${sample.quota.remainingAmount ?? 'n/a'} ${sample.quota.unit} source=${sample.quota.source} note="${sample.quota.note ?? ''}"`,
    );
  }

  // Pick lowest-cost available model (prefer free WorkBuddy model, then flash, then deepseek-chat)
  const preferredOrder = [
    { providerId: 'workbuddy', modelId: 'hy4flash-free' },
    { providerId: 'workbuddy', modelId: 'deepseek-v4.1-flash' },
    { providerId: 'deepseek-account', modelId: 'deepseek-chat' },
    { providerId: 'deepseek-official', modelId: 'deepseek-chat' },
  ];
  let chosen = null;
  for (const cand of preferredOrder) {
    if (
      modelsResp.models.some(
        (m) => m.providerId === cand.providerId && m.modelId === cand.modelId,
      )
    ) {
      chosen = cand;
      break;
    }
  }
  if (!chosen && modelsResp.models.length > 0) {
    chosen = {
      providerId: modelsResp.models[0].providerId,
      modelId: modelsResp.models[0].modelId,
    };
  }
  if (!chosen) {
    throw new Error('No models available in DSH to run live task verification');
  }

  const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'agentmesh-p03-live-'));
  try {
    await writeFile(
      path.join(tmpWorkspace, 'hello.txt'),
      'AGENTMESH_P03_VERIFIED_42\n',
      'utf8',
    );
    console.log(
      `[6/6] Running live task + same-session follow-up using ${chosen.providerId}/${chosen.modelId} in ${tmpWorkspace}...`,
    );

    const turn1 = await apiJson(baseUrl, token, 'POST', '/tasks/start?wait=true', {
      taskId: 'p03-live-turn1',
      planId: 'p03-live-smoke',
      nodeId: 'n1',
      workspacePath: tmpWorkspace,
      providerId: chosen.providerId,
      modelId: chosen.modelId,
      goal: 'Read hello.txt in the current workspace and reply with ONLY two tokens separated by a space: the exact text from hello.txt and the codeword ORBIT99. Do not modify any files.',
      constraints: ['Read-only check; do not create or modify any files.'],
      budgetCap: { timeoutSeconds: 90, currency: 'CNY' },
      metadata: { sandboxMode: 'read-only' },
    });
    console.log(
      `      Turn 1: status=${turn1.status} sessionId=${turn1.sessionId} turns=${turn1.usage?.turns ?? 0} in=${turn1.usage?.inputTokens ?? 0} out=${turn1.usage?.outputTokens ?? 0}`,
    );
    console.log(`      Turn 1 summary: ${JSON.stringify(turn1.summary ?? turn1.error ?? '')}`);
    if (turn1.status !== 'completed') {
      throw new Error(`Turn 1 failed: ${JSON.stringify(turn1)}`);
    }

    const turn2 = await apiJson(baseUrl, token, 'POST', '/tasks/continue?wait=true', {
      sessionId: turn1.sessionId,
      taskId: 'p03-live-turn2',
      workspacePath: tmpWorkspace,
      feedback: 'What codeword did I ask you to include in your previous reply? Answer with ONLY that single codeword.',
      budgetCap: { timeoutSeconds: 90, currency: 'CNY' },
    });
    console.log(
      `      Turn 2 (same sessionId): status=${turn2.status} turns=${turn2.usage?.turns ?? 0} in=${turn2.usage?.inputTokens ?? 0} out=${turn2.usage?.outputTokens ?? 0}`,
    );
    console.log(`      Turn 2 summary: ${JSON.stringify(turn2.summary ?? turn2.error ?? '')}`);
    if (turn2.status !== 'completed') {
      throw new Error(`Turn 2 failed: ${JSON.stringify(turn2)}`);
    }

    const trace = await apiJson(
      baseUrl,
      token,
      'GET',
      `/tasks/${encodeURIComponent(turn1.sessionId)}/trace?limit=50`,
    );
    console.log(
      `      Trace OK: totalCount=${trace.totalCount} returned=${trace.events.length} hasMore=${trace.hasMore}`,
    );
    if (!String(turn2.summary ?? '').includes('ORBIT99')) {
      throw new Error(`Expected Turn 2 summary to remember codeword ORBIT99, got: ${turn2.summary}`);
    }
    console.log('LIVE BRIDGE VERIFICATION PASSED!');
  } finally {
    await rm(tmpWorkspace, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('LIVE BRIDGE VERIFICATION FAILED:', err.message);
  process.exit(1);
});
