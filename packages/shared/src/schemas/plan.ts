import { z } from 'zod';
import { validateDagNodes } from '../utils/dag.js';
import { ApprovalModeSchema, TaskTypeSchema } from './rules.js';

export const PlanStatusSchema = z.enum([
  'pending_approval',
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
]);
export type PlanStatus = z.infer<typeof PlanStatusSchema>;

export const TaskStatusSchema = z.enum([
  'pending_approval',
  'queued',
  'waiting_deps',
  'ready',
  'running',
  'needs_review',
  'completed',
  'failed',
  'cancelled',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskBudgetCapSchema = z.object({
  maxCost: z.number().positive().optional(),
  currency: z.enum(['CNY', 'USD']).default('CNY'),
  maxTurns: z.number().int().positive().optional(),
  timeoutSeconds: z.number().int().positive().optional(),
});
export type TaskBudgetCap = z.infer<typeof TaskBudgetCapSchema>;

export const PlanNodeInputSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(160).optional(),
  dependsOn: z.array(z.string().min(1)).default([]),
  workspaceId: z.string().min(1),
  workerId: z.string().min(1),
  modelId: z.string().min(1),
  providerId: z.string().min(1).optional(),
  taskType: TaskTypeSchema.default('coding'),
  goal: z.string().min(1),
  constraints: z.array(z.string().min(1)).default([]),
  verifyCommands: z.array(z.string().min(1)).default([]),
  budgetCap: TaskBudgetCapSchema.optional(),
  routingReason: z.string().max(500).optional(),
});
export type PlanNodeInput = z.infer<typeof PlanNodeInputSchema>;

export const SubmitExecutionPlanInputSchema = z
  .object({
    title: z.string().min(1).max(200),
    description: z.string().max(2000).optional(),
    nodes: z.array(PlanNodeInputSchema).min(1).max(50),
  })
  .superRefine((data, ctx) => {
    const check = validateDagNodes(data.nodes);
    if (!check.valid) {
      for (const err of check.errors) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: err,
          path: ['nodes'],
        });
      }
    }
  });
export type SubmitExecutionPlanInput = z.infer<
  typeof SubmitExecutionPlanInputSchema
>;

export const TaskVerifyResultSchema = z.object({
  command: z.string().min(1),
  exitCode: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
  durationMs: z.number().nonnegative(),
  passed: z.boolean(),
});
export type TaskVerifyResult = z.infer<typeof TaskVerifyResultSchema>;

export const TaskUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  estimatedCost: z.number().nonnegative().optional(),
  costUnit: z.enum(['CNY', 'USD', 'credits']).optional(),
  turns: z.number().int().nonnegative().default(0),
  durationMs: z.number().nonnegative().default(0),
});
export type TaskUsage = z.infer<typeof TaskUsageSchema>;

export const TaskResultPacketSchema = z.object({
  taskId: z.string().min(1),
  planId: z.string().min(1),
  nodeId: z.string().min(1),
  sessionId: z.string().min(1),
  status: TaskStatusSchema,
  summary: z.string(),
  changedFiles: z.array(z.string()).default([]),
  diffStat: z.string().default(''),
  diffPreview: z.string().default(''),
  verifyResults: z.array(TaskVerifyResultSchema).default([]),
  usage: TaskUsageSchema,
  worktreeBranch: z.string().min(1).optional(),
  worktreePath: z.string().min(1).optional(),
  error: z.string().optional(),
  completedAt: z.string().datetime({ offset: true }).optional(),
});
export type TaskResultPacket = z.infer<typeof TaskResultPacketSchema>;

export const PlanNodeSummarySchema = z.object({
  taskId: z.string().min(1),
  nodeId: z.string().min(1),
  title: z.string().optional(),
  dependsOn: z.array(z.string()),
  workspaceId: z.string().min(1),
  workerId: z.string().min(1),
  modelId: z.string().min(1),
  taskType: TaskTypeSchema,
  status: TaskStatusSchema,
  sessionId: z.string().min(1).optional(),
  worktreeBranch: z.string().min(1).optional(),
  usage: TaskUsageSchema.optional(),
  error: z.string().optional(),
});
export type PlanNodeSummary = z.infer<typeof PlanNodeSummarySchema>;

export const PlanStatusResponseSchema = z.object({
  planId: z.string().min(1),
  title: z.string().min(1),
  approvalMode: ApprovalModeSchema,
  status: PlanStatusSchema,
  nodes: z.array(PlanNodeSummarySchema),
  totalUsage: TaskUsageSchema,
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
});
export type PlanStatusResponse = z.infer<typeof PlanStatusResponseSchema>;

export const MergeWorktreeModeSchema = z.enum([
  'squash',
  'merge',
  'keep_branch',
]);
export type MergeWorktreeMode = z.infer<typeof MergeWorktreeModeSchema>;

export const MergeWorktreeResultSchema = z.object({
  merged: z.boolean(),
  mode: MergeWorktreeModeSchema,
  branch: z.string().min(1).optional(),
  targetBranch: z.string().min(1).optional(),
  commitSha: z.string().min(1).optional(),
  conflictFiles: z.array(z.string()).default([]),
  message: z.string(),
});
export type MergeWorktreeResult = z.infer<typeof MergeWorktreeResultSchema>;
