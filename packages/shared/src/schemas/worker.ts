import { z } from 'zod';
import { TaskBudgetCapSchema, TaskResultPacketSchema } from './plan.js';
import type { ModelQuotaSnapshot } from './quota.js';

export const WorkerKindSchema = z.enum([
  'dsh',
  'acp',
  'claude-code',
  'codex',
  'opencode',
  'antigravity',
  'custom',
]);
export type WorkerKind = z.infer<typeof WorkerKindSchema>;

export const WorkerTransportSchema = z.enum([
  'bridge',
  'headless',
  'acp',
  'cli',
  'http',
]);
export type WorkerTransport = z.infer<typeof WorkerTransportSchema>;

export const WorkerHealthSchema = z.object({
  workerId: z.string().min(1),
  kind: WorkerKindSchema,
  status: z.enum(['online', 'degraded', 'offline']),
  transport: WorkerTransportSchema.optional(),
  version: z.string().optional(),
  latencyMs: z.number().nonnegative().optional(),
  message: z.string().optional(),
  checkedAt: z.string().datetime({ offset: true }),
});
export type WorkerHealth = z.infer<typeof WorkerHealthSchema>;

export const StartTaskInputSchema = z.object({
  taskId: z.string().min(1),
  planId: z.string().min(1),
  nodeId: z.string().min(1),
  workspacePath: z.string().min(1),
  modelId: z.string().min(1),
  providerId: z.string().min(1).optional(),
  goal: z.string().min(1),
  constraints: z.array(z.string()).default([]),
  verifyCommands: z.array(z.string()).default([]),
  budgetCap: TaskBudgetCapSchema.optional(),
  metadata: z.record(z.unknown()).optional(),
});
export type StartTaskInput = z.infer<typeof StartTaskInputSchema>;

export const ContinueSessionInputSchema = z.object({
  sessionId: z.string().min(1),
  taskId: z.string().min(1),
  workspacePath: z.string().min(1),
  feedback: z.string().min(1),
  modelId: z.string().min(1).optional(),
  providerId: z.string().min(1).optional(),
  verifyCommands: z.array(z.string()).optional(),
  budgetCap: TaskBudgetCapSchema.optional(),
});
export type ContinueSessionInput = z.infer<typeof ContinueSessionInputSchema>;

export const TraceEventKindSchema = z.enum([
  'message',
  'thought',
  'tool_call',
  'tool_result',
  'verify',
  'error',
  'system',
]);
export type TraceEventKind = z.infer<typeof TraceEventKindSchema>;

export const TraceEventSchema = z.object({
  seq: z.number().int().nonnegative(),
  timestamp: z.string().datetime({ offset: true }),
  kind: TraceEventKindSchema,
  summary: z.string(),
  detail: z.string().optional(),
  toolName: z.string().optional(),
  isError: z.boolean().optional(),
});
export type TraceEvent = z.infer<typeof TraceEventSchema>;

export const TraceFilterSchema = z.object({
  cursor: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(200).default(50),
  onlyErrors: z.boolean().default(false),
  includeToolCalls: z.boolean().default(true),
});
export type TraceFilter = z.infer<typeof TraceFilterSchema>;

export const TracePageSchema = z.object({
  sessionId: z.string().min(1),
  events: z.array(TraceEventSchema),
  nextCursor: z.number().int().nonnegative().optional(),
  totalCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type TracePage = z.infer<typeof TracePageSchema>;

export const TaskRunStatusSchema = z.enum([
  'running',
  'completed',
  'failed',
  'cancelled',
]);
export type TaskRunStatus = z.infer<typeof TaskRunStatusSchema>;

export const TaskRunHandleMetaSchema = z.object({
  sessionId: z.string().min(1),
  taskId: z.string().min(1),
  workerId: z.string().min(1),
  transport: WorkerTransportSchema.optional(),
  status: TaskRunStatusSchema,
  startedAt: z.string().datetime({ offset: true }),
  result: TaskResultPacketSchema.optional(),
});
export type TaskRunHandleMeta = z.infer<typeof TaskRunHandleMetaSchema>;

export interface TaskRunHandle extends TaskRunHandleMeta {
  /**
   * Resolves when the underlying worker turn reaches a terminal state (needs_review/completed/failed/cancelled).
   */
  waitForCompletion(): Promise<z.infer<typeof TaskResultPacketSchema>>;
  /**
   * Optional streaming listener for real-time trace events pushed to the Daemon WebSocket.
   */
  onEvent?(listener: (event: TraceEvent) => void): () => void;
}

export interface WorkerAdapter {
  readonly workerId: string;
  readonly kind: WorkerKind;
  healthCheck(): Promise<WorkerHealth>;
  listModelsAndQuotas(): Promise<ModelQuotaSnapshot[]>;
  startTask(input: StartTaskInput): Promise<TaskRunHandle>;
  continueSession(input: ContinueSessionInput): Promise<TaskRunHandle>;
  getTrace(sessionId: string, filter?: Partial<TraceFilter>): Promise<TracePage>;
  cancel(sessionId: string): Promise<void>;
}
