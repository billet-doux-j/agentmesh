import { z } from 'zod';
import { TaskUsageSchema } from './plan.js';
import { ModelQuotaSnapshotSchema } from './quota.js';
import {
  ContinueSessionInputSchema,
  StartTaskInputSchema,
  TracePageSchema,
} from './worker.js';

export const BridgeHealthResponseSchema = z.object({
  ok: z.boolean(),
  bridgeVersion: z.string().min(1),
  dshVersion: z.string().optional(),
  pid: z.number().int().positive(),
  uptimeMs: z.number().nonnegative(),
  services: z.array(z.string()).default([]),
  checkedAt: z.string().datetime({ offset: true }),
});
export type BridgeHealthResponse = z.infer<typeof BridgeHealthResponseSchema>;

export const BridgeModelEntrySchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  displayName: z.string().min(1),
  available: z.boolean(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  supportsTools: z.boolean().optional(),
  supportsVision: z.boolean().optional(),
  creditMultiplier: z.number().nonnegative().optional(),
  metadata: z.record(z.unknown()).optional(),
});
export type BridgeModelEntry = z.infer<typeof BridgeModelEntrySchema>;

export const BridgeModelsResponseSchema = z.object({
  models: z.array(BridgeModelEntrySchema),
  refreshedAt: z.string().datetime({ offset: true }),
});
export type BridgeModelsResponse = z.infer<typeof BridgeModelsResponseSchema>;

export const BridgeQuotasResponseSchema = z.object({
  snapshots: z.array(ModelQuotaSnapshotSchema),
  refreshedAt: z.string().datetime({ offset: true }),
});
export type BridgeQuotasResponse = z.infer<typeof BridgeQuotasResponseSchema>;

export const BridgeStartTaskRequestSchema = StartTaskInputSchema;
export type BridgeStartTaskRequest = z.infer<typeof BridgeStartTaskRequestSchema>;

export const BridgeContinueTaskRequestSchema = ContinueSessionInputSchema;
export type BridgeContinueTaskRequest = z.infer<
  typeof BridgeContinueTaskRequestSchema
>;

export const BridgeTaskStatusResponseSchema = z.object({
  sessionId: z.string().min(1),
  taskId: z.string().min(1),
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
  summary: z.string().optional(),
  usage: TaskUsageSchema.optional(),
  error: z.string().optional(),
  updatedAt: z.string().datetime({ offset: true }),
});
export type BridgeTaskStatusResponse = z.infer<
  typeof BridgeTaskStatusResponseSchema
>;

export const BridgeTraceResponseSchema = TracePageSchema;
export type BridgeTraceResponse = z.infer<typeof BridgeTraceResponseSchema>;

export const BridgeCancelResponseSchema = z.object({
  sessionId: z.string().min(1),
  cancelled: z.boolean(),
  message: z.string().optional(),
});
export type BridgeCancelResponse = z.infer<typeof BridgeCancelResponseSchema>;
