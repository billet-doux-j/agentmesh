import { z } from 'zod';
import {
  MergeWorktreeModeSchema,
  SubmitExecutionPlanInputSchema,
  TaskBudgetCapSchema,
} from './plan.js';
import {
  FilteredModelDecisionSchema,
  RoutingRuleSchema,
  TaskTypeSchema,
} from './rules.js';
import { WorkerHealthSchema } from './worker.js';
import { EnsureWorkspaceInputSchema } from './workspace.js';

export const MCP_TOOL_NAMES = [
  'list_workers_and_quotas',
  'list_workspaces',
  'ensure_workspace',
  'submit_execution_plan',
  'get_plan_status',
  'get_task_result',
  'continue_task_session',
  'get_task_trace',
  'merge_task_worktree',
  'cancel_task_or_plan',
] as const;
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export const ListWorkersAndQuotasInputSchema = z.object({
  workerId: z.string().min(1).optional(),
  taskType: TaskTypeSchema.optional(),
  refresh: z.boolean().default(false),
});
export type ListWorkersAndQuotasInput = z.infer<
  typeof ListWorkersAndQuotasInputSchema
>;

export const ListWorkersAndQuotasOutputSchema = z.object({
  workers: z.array(WorkerHealthSchema),
  models: z.array(FilteredModelDecisionSchema),
  activeRules: z.array(RoutingRuleSchema),
  refreshedAt: z.string().datetime({ offset: true }),
});
export type ListWorkersAndQuotasOutput = z.infer<
  typeof ListWorkersAndQuotasOutputSchema
>;

export const ListWorkspacesInputSchema = z.object({
  query: z.string().optional(),
  techStack: z.string().optional(),
  onlyGitRepos: z.boolean().optional(),
  rescan: z.boolean().default(false),
});
export type ListWorkspacesInput = z.infer<typeof ListWorkspacesInputSchema>;

export const EnsureWorkspaceMcpInputSchema = EnsureWorkspaceInputSchema;
export const SubmitExecutionPlanMcpInputSchema = SubmitExecutionPlanInputSchema;

export const GetPlanStatusInputSchema = z.object({
  planId: z.string().min(1),
});
export type GetPlanStatusInput = z.infer<typeof GetPlanStatusInputSchema>;

export const GetTaskResultInputSchema = z.object({
  taskId: z.string().min(1),
  maxDiffLines: z.number().int().min(10).max(500).default(120),
});
export type GetTaskResultInput = z.infer<typeof GetTaskResultInputSchema>;

export const ContinueTaskSessionInputSchema = z.object({
  sessionId: z.string().min(1),
  feedback: z.string().min(1),
  modelId: z.string().min(1).optional(),
  verifyCommands: z.array(z.string().min(1)).optional(),
  budgetCap: TaskBudgetCapSchema.optional(),
});
export type ContinueTaskSessionInput = z.infer<
  typeof ContinueTaskSessionInputSchema
>;

export const GetTaskTraceInputSchema = z.object({
  sessionId: z.string().min(1),
  cursor: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(200).default(50),
  onlyErrors: z.boolean().default(false),
  includeToolCalls: z.boolean().default(true),
});
export type GetTaskTraceInput = z.infer<typeof GetTaskTraceInputSchema>;

export const MergeTaskWorktreeInputSchema = z.object({
  taskId: z.string().min(1),
  mode: MergeWorktreeModeSchema.default('squash'),
  commitMessage: z.string().min(1).max(500).optional(),
  deleteBranchAfterMerge: z.boolean().default(true),
});
export type MergeTaskWorktreeInput = z.infer<
  typeof MergeTaskWorktreeInputSchema
>;

export const CancelTaskOrPlanInputSchema = z.object({
  planId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
  keepBranch: z.boolean().default(false),
  reason: z.string().max(500).optional(),
}).refine((data) => Boolean(data.planId || data.taskId), {
  message: 'Either planId or taskId must be provided',
});
export type CancelTaskOrPlanInput = z.infer<typeof CancelTaskOrPlanInputSchema>;
