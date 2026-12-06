import type {
  ApprovalMode,
  MergeWorktreeResult,
  PlanStatusResponse,
  TaskResultPacket,
  TaskStatus,
  TraceEvent,
} from '@agentmesh/shared';

export interface DaemonEventPayloads {
  readonly 'approval_mode.changed': {
    readonly mode: ApprovalMode;
  };
  readonly 'plan.created': {
    readonly plan: PlanStatusResponse;
  };
  readonly 'plan.updated': {
    readonly plan: PlanStatusResponse;
  };
  readonly 'plan.approved': {
    readonly planId: string;
    readonly modifiedNodeIds: readonly string[];
  };
  readonly 'plan.rejected': {
    readonly planId: string;
    readonly reason?: string;
  };
  readonly 'plan.cancelled': {
    readonly planId: string;
    readonly reason?: string;
  };
  readonly 'task.status': {
    readonly planId: string;
    readonly taskId: string;
    readonly nodeId: string;
    readonly status: TaskStatus;
    readonly previousStatus?: TaskStatus;
    readonly workerId: string;
    readonly providerId?: string;
    readonly modelId: string;
    readonly sessionId?: string;
    readonly worktreeBranch?: string;
    readonly retryCount: number;
    readonly error?: string;
  };
  readonly 'task.trace': {
    readonly planId: string;
    readonly taskId: string;
    readonly nodeId: string;
    readonly sessionId: string;
    readonly event: TraceEvent;
  };
  readonly 'task.completed': {
    readonly planId: string;
    readonly taskId: string;
    readonly nodeId: string;
    readonly result: TaskResultPacket;
  };
  readonly 'task.merged': {
    readonly planId: string;
    readonly taskId: string;
    readonly nodeId: string;
    readonly merge: MergeWorktreeResult;
  };
  readonly 'quotas.updated': {
    readonly refreshedAt: string;
    readonly workerCount: number;
    readonly modelCount: number;
  };
  readonly 'rules.updated': {
    readonly count: number;
  };
  readonly 'profiles.updated': {
    readonly count: number;
  };
  readonly 'budgets.updated': {
    readonly count: number;
  };
  readonly 'workspaces.updated': {
    readonly count: number;
  };
}

export type DaemonEventType = keyof DaemonEventPayloads;

export type SpecificDaemonEvent<K extends DaemonEventType> = {
  readonly seq: number;
  readonly type: K;
  readonly timestamp: string;
  readonly payload: DaemonEventPayloads[K];
};

export type DaemonEvent = {
  [T in DaemonEventType]: SpecificDaemonEvent<T>;
}[DaemonEventType];

export type DaemonEventListener = (event: DaemonEvent) => void;

export interface DaemonEventBusOptions {
  readonly maxHistory?: number;
  readonly now?: () => number;
}

/**
 * In-process typed pub/sub event bus with bounded replay buffer for WebSocket
 * clients and tests.
 */
export class DaemonEventBus {
  private seq = 0;
  private readonly history: DaemonEvent[] = [];
  private readonly listeners = new Set<DaemonEventListener>();
  private readonly maxHistory: number;
  private readonly now: () => number;

  constructor(options: DaemonEventBusOptions = {}) {
    this.maxHistory = Math.max(10, options.maxHistory ?? 200);
    this.now = options.now ?? Date.now;
  }

  emit<K extends DaemonEventType>(
    type: K,
    payload: DaemonEventPayloads[K],
  ): SpecificDaemonEvent<K> {
    this.seq += 1;
    const event: SpecificDaemonEvent<K> = {
      seq: this.seq,
      type,
      timestamp: new Date(this.now()).toISOString(),
      payload,
    };
    const unionEvent = event as unknown as DaemonEvent;

    this.history.push(unionEvent);
    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory);
    }

    for (const listener of [...this.listeners]) {
      try {
        listener(unionEvent);
      } catch {
        // Isolate subscriber failures so one bad WS client never breaks scheduling
      }
    }
    return event;
  }

  subscribe(listener: DaemonEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getRecentEvents(sinceSeq?: number): DaemonEvent[] {
    if (sinceSeq === undefined) {
      return [...this.history];
    }
    return this.history.filter((e) => e.seq > sinceSeq);
  }
}
