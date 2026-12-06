import {
  ModelQuotaSnapshotSchema,
  WorkerHealthSchema,
  type ModelQuotaSnapshot,
  type WorkerAdapter,
  type WorkerHealth,
} from '@agentmesh/shared';

export interface WorkerQuotaCacheEntry {
  readonly health: WorkerHealth;
  readonly snapshots: ModelQuotaSnapshot[];
  readonly fetchedAtMs: number;
}

export interface CollectedWorkersAndQuotas {
  readonly workers: WorkerHealth[];
  readonly snapshots: ModelQuotaSnapshot[];
  readonly refreshedAt: string;
}

export interface WorkerRegistryOptions {
  /** Cache TTL in milliseconds for worker health & quota snapshots (default 15s). */
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

/**
 * Registry managing all attached `WorkerAdapter` instances (DSH, ACP, Claude Code,
 * Codex, mock workers in tests, etc.) with fault-isolated parallel polling and
 * short TTL caching.
 */
export class WorkerRegistry {
  private readonly adapters = new Map<string, WorkerAdapter>();
  private readonly cache = new Map<string, WorkerQuotaCacheEntry>();
  private readonly cacheTtlMs: number;
  private readonly now: () => number;

  constructor(options: WorkerRegistryOptions = {}) {
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? 15_000);
    this.now = options.now ?? Date.now;
  }

  register(adapter: WorkerAdapter): void {
    this.adapters.set(adapter.workerId, adapter);
    this.cache.delete(adapter.workerId);
  }

  unregister(workerId: string): boolean {
    this.cache.delete(workerId);
    return this.adapters.delete(workerId);
  }

  get(workerId: string): WorkerAdapter | undefined {
    return this.adapters.get(workerId);
  }

  list(): WorkerAdapter[] {
    return [...this.adapters.values()];
  }

  invalidateCache(workerId?: string): void {
    if (workerId) {
      this.cache.delete(workerId);
    } else {
      this.cache.clear();
    }
  }

  async collectWorkersAndQuotas(options: {
    readonly workerId?: string;
    readonly refresh?: boolean;
  } = {}): Promise<CollectedWorkersAndQuotas> {
    const nowMs = this.now();
    const targets = options.workerId
      ? [this.adapters.get(options.workerId)].filter(
          (a): a is WorkerAdapter => a !== undefined,
        )
      : [...this.adapters.values()];

    const results = await Promise.all(
      targets.map(async (adapter): Promise<WorkerQuotaCacheEntry> => {
        const cached = this.cache.get(adapter.workerId);
        if (
          !options.refresh &&
          cached &&
          this.cacheTtlMs > 0 &&
          nowMs - cached.fetchedAtMs < this.cacheTtlMs
        ) {
          return cached;
        }

        const checkedAt = new Date(this.now()).toISOString();
        let health: WorkerHealth;
        let snapshots: ModelQuotaSnapshot[] = [];

        try {
          const rawHealth = await adapter.healthCheck();
          health = WorkerHealthSchema.parse(rawHealth);
        } catch (err) {
          health = WorkerHealthSchema.parse({
            workerId: adapter.workerId,
            kind: adapter.kind,
            status: 'offline',
            message: err instanceof Error ? err.message : String(err),
            checkedAt,
          });
        }

        try {
          const rawSnapshots = await adapter.listModelsAndQuotas();
          snapshots = rawSnapshots.map((s) => ModelQuotaSnapshotSchema.parse(s));
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (health.status === 'online') {
            health = WorkerHealthSchema.parse({
              ...health,
              status: 'degraded',
              message: health.message
                ? `${health.message}; quota fetch failed: ${errMsg}`
                : `Quota fetch failed: ${errMsg}`,
            });
          }
          // Fall back to stale snapshots if available, marking them unknown/offline
          if (cached && cached.snapshots.length > 0) {
            snapshots = cached.snapshots.map((s) => ({
              ...s,
              availability: health.status === 'offline' ? 'offline' : 'unknown',
            }));
          }
        }

        const entry: WorkerQuotaCacheEntry = {
          health,
          snapshots,
          fetchedAtMs: this.now(),
        };
        this.cache.set(adapter.workerId, entry);
        return entry;
      }),
    );

    const workers = results.map((r) => r.health);
    const snapshots = results.flatMap((r) => r.snapshots);

    return {
      workers,
      snapshots,
      refreshedAt: new Date(this.now()).toISOString(),
    };
  }
}
