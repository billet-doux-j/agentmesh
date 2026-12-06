import { DshWorkerAdapter } from '../dist/index.js';

async function main() {
  const mode = process.env.AGENTMESH_DSH_MODE || 'auto';
  const adapter = new DshWorkerAdapter({
    workerId: 'dsh-desktop',
    mode,
    quotas: {
      // Never pull real user keys from env unless explicitly opted in
      deepSeekApi: {
        allowEnvFallback: Boolean(process.env.AGENTMESH_DEEPSEEK_BALANCE_API_KEY),
        envVarNames: ['AGENTMESH_DEEPSEEK_BALANCE_API_KEY'],
      },
    },
  });

  try {
    const health = await adapter.healthCheck();
    console.log(
      `[Health] status=${health.status} transport=${health.transport ?? 'none'} version=${health.version ?? 'unknown'} msg="${health.message ?? ''}"`,
    );

    const report = await adapter.getQuotaReport({ forceRefresh: true });
    console.log(
      `[QuotaReport] discoverySource=${report.discoverySource} totalSnapshots=${report.snapshots.length} refreshedAt=${report.refreshedAt}`,
    );
    console.log('[Channels]', JSON.stringify({
      dshAccount: {
        found: report.channels.dshAccount.found,
        available: report.channels.dshAccount.available,
        currency: report.channels.dshAccount.currency,
        hasBalance: report.channels.dshAccount.remainingAmount !== undefined,
        date: report.channels.dshAccount.date,
        stale: report.channels.dshAccount.stale,
      },
      deepSeekApi: {
        status: report.channels.deepSeekApi.status,
        currency: report.channels.deepSeekApi.currency,
        hasBalance: report.channels.deepSeekApi.remainingAmount !== undefined,
      },
      workBuddy: report.channels.workBuddy,
      freeModels: report.channels.freeModels,
    }));

    const byProvider = new Map();
    for (const snap of report.snapshots) {
      const arr = byProvider.get(snap.providerId) ?? [];
      arr.push(snap);
      byProvider.set(snap.providerId, arr);
    }

    for (const [providerId, list] of byProvider.entries()) {
      const sample = list.slice(0, 3).map((s) => ({
        modelId: s.modelId,
        avail: s.availability,
        source: s.quota.source,
        unit: s.quota.unit,
        hasRemain: s.quota.remainingAmount !== undefined,
        mult: s.quota.creditMultiplier,
        costTier: s.capabilities.costTier,
        note: s.quota.note,
      }));
      console.log(`  - ${providerId} (${list.length}):`, JSON.stringify(sample));
    }
  } finally {
    await adapter.dispose();
  }
}

main().catch((err) => {
  console.error('LIVE QUOTA CHECK FAILED:', err);
  process.exit(1);
});
