import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  AGENTMESH_PROTOCOL_VERSION,
  CancelTaskOrPlanInputSchema,
  ContinueTaskSessionInputSchema,
  EnsureWorkspaceMcpInputSchema,
  GetPlanStatusInputSchema,
  GetTaskResultInputSchema,
  GetTaskTraceInputSchema,
  ListWorkersAndQuotasInputSchema,
  ListWorkspacesInputSchema,
  MergeTaskWorktreeInputSchema,
  MergeWorktreeModeSchema,
  PlanNodeInputSchema,
  SubmitExecutionPlanMcpInputSchema,
  TaskBudgetCapSchema,
  TaskTypeSchema,
} from '@agentmesh/shared';
import { ZodError, z } from 'zod';
import { DaemonApiError, type DaemonClient } from './daemon-client.js';

function okJsonResult(payload: unknown): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errorToolResult(err: unknown): CallToolResult {
  if (err instanceof DaemonApiError) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              error: err.code,
              statusCode: err.statusCode,
              message: err.message,
              ...(err.details !== undefined ? { details: err.details } : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  }
  if (err instanceof ZodError) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              error: 'VALIDATION_ERROR',
              message: err.issues
                .map((i) => `${i.path.join('.') || 'input'}: ${i.message}`)
                .join('; '),
              issues: err.issues,
            },
            null,
            2,
          ),
        },
      ],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            error: 'INTERNAL_ERROR',
            message,
          },
          null,
          2,
        ),
      },
    ],
  };
}

async function runTool(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const result = await fn();
    return okJsonResult(result);
  } catch (err) {
    return errorToolResult(err);
  }
}

/**
 * Creates a standard AgentMesh `McpServer` exposing all 10 orchestration tools
 * backed by the local `@agentmesh/core-daemon` API.
 */
export function createAgentMeshMcpServer(client: DaemonClient): McpServer {
  const server = new McpServer({
    name: 'agentmesh',
    version: AGENTMESH_PROTOCOL_VERSION,
  });

  // 1. list_workers_and_quotas
  server.registerTool(
    'list_workers_and_quotas',
    {
      title: 'List Workers and Quotas',
      description:
        'Query all attached sub-agent workers, their live models, capability profiles, real-time remaining quotas/credits, local daily/monthly budgets, and active hard routing rules (including why any model is blocked). Call this before choosing models for a plan.',
      inputSchema: {
        workerId: z
          .string()
          .min(1)
          .optional()
          .describe('Optional filter for a specific worker ID (e.g. "dsh-desktop").'),
        taskType: TaskTypeSchema.optional().describe(
          'Optional task type to evaluate task-specific hard rules such as cost tier caps.',
        ),
        refresh: z
          .boolean()
          .optional()
          .describe('Force refresh worker health and quota probes instead of using cache.'),
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      await runTool(async () => {
        const input = ListWorkersAndQuotasInputSchema.parse(args);
        return await client.listWorkersAndQuotas(input);
      }),
  );

  // 2. list_workspaces
  server.registerTool(
    'list_workspaces',
    {
      title: 'List Authorized Workspaces',
      description:
        'List whitelisted projects and auto-discovered projects under authorized parent roots, including path, Git repo status, concurrency mode (git-worktree vs serial-lock), and detected tech stack.',
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe('Substring filter matching workspace name, path, or description.'),
        techStack: z
          .string()
          .optional()
          .describe('Filter by detected tech stack tag (e.g. "typescript", "python", "rust").'),
        onlyGitRepos: z
          .boolean()
          .optional()
          .describe('When true, return only Git repositories supporting parallel worktrees.'),
        rescan: z
          .boolean()
          .optional()
          .describe('Rescan authorized parent roots on disk before listing.'),
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      await runTool(async () => {
        const input = ListWorkspacesInputSchema.parse(args);
        return await client.listWorkspaces(input);
      }),
  );

  // 3. ensure_workspace
  server.registerTool(
    'ensure_workspace',
    {
      title: 'Ensure Project Workspace',
      description:
        'Create or ensure a safe project subdirectory inside a previously authorized parent root (optionally running `git init`). Paths outside authorized roots or targeting sensitive directories are strictly rejected.',
      inputSchema: {
        parentRootId: z
          .string()
          .min(1)
          .describe('ID of an authorized parent root directory.'),
        dirName: z
          .string()
          .min(1)
          .max(120)
          .describe('Single-segment safe directory name to create under the parent root.'),
        initGit: z
          .boolean()
          .optional()
          .describe('Initialize a Git repository if the directory is not already one (default true).'),
        description: z
          .string()
          .max(500)
          .optional()
          .describe('Optional short description for the workspace.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      await runTool(async () => {
        const input = EnsureWorkspaceMcpInputSchema.parse(args);
        return await client.ensureWorkspace(input);
      }),
  );

  // 4. submit_execution_plan
  server.registerTool(
    'submit_execution_plan',
    {
      title: 'Submit Execution Plan (Single Task or DAG)',
      description:
        'Submit a single task or multi-node DAG execution plan to AgentMesh Core Daemon. Every node is strictly validated against workspace boundaries and hard routing rules. In manual approval mode the plan pauses in `pending_approval`; in auto mode ready nodes dispatch immediately in isolated Git worktrees.',
      inputSchema: {
        title: z.string().min(1).max(200).describe('Short human-readable plan title.'),
        description: z
          .string()
          .max(2000)
          .optional()
          .describe('Optional summary of plan objectives and coordination notes.'),
        nodes: z
          .array(PlanNodeInputSchema)
          .min(1)
          .max(50)
          .describe(
            'Acyclic list of DAG nodes with id, dependsOn, workspaceId, workerId, modelId, taskType, goal, constraints, verifyCommands, and optional budgetCap/routingReason.',
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) =>
      await runTool(async () => {
        const input = SubmitExecutionPlanMcpInputSchema.parse(args);
        return await client.submitExecutionPlan(input);
      }),
  );

  // 5. get_plan_status
  server.registerTool(
    'get_plan_status',
    {
      title: 'Get Plan Status',
      description:
        'Query compact topological progress, node statuses, session IDs, worktree branches, and cumulative token/cost usage for an execution plan.',
      inputSchema: {
        planId: z.string().min(1).describe('Execution plan ID returned by submit_execution_plan.'),
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      await runTool(async () => {
        const input = GetPlanStatusInputSchema.parse(args);
        return await client.getPlanStatus(input);
      }),
  );

  // 6. get_task_result
  server.registerTool(
    'get_task_result',
    {
      title: 'Get Structured Task Result',
      description:
        'Retrieve the compact structured handoff packet for a task node: sessionId, summary, changedFiles, diffStat, truncated diffPreview, authoritative verifyResults, usage, and worktreeBranch.',
      inputSchema: {
        taskId: z.string().min(1).describe('Task ID from get_plan_status.'),
        maxDiffLines: z
          .number()
          .int()
          .min(10)
          .max(500)
          .optional()
          .describe('Maximum lines included in diffPreview (default 120).'),
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      await runTool(async () => {
        const input = GetTaskResultInputSchema.parse(args);
        return await client.getTaskResult(input);
      }),
  );

  // 7. continue_task_session
  server.registerTool(
    'continue_task_session',
    {
      title: 'Continue Task Session (Rework)',
      description:
        'Send targeted review feedback to an existing sub-agent session inside its original worktree to fix failed verifications or refine code without starting from scratch. Automatically re-runs verifyCommands and wakes downstream DAG nodes once passing.',
      inputSchema: {
        sessionId: z.string().min(1).describe('Sub-agent sessionId from get_task_result or get_plan_status.'),
        feedback: z
          .string()
          .min(1)
          .describe('Specific actionable rework instructions or test failure details.'),
        modelId: z
          .string()
          .min(1)
          .optional()
          .describe('Optional replacement model ID (still validated by hard routing rules).'),
        verifyCommands: z
          .array(z.string().min(1))
          .optional()
          .describe('Optional updated verification commands to run after rework.'),
        budgetCap: TaskBudgetCapSchema.optional().describe(
          'Optional updated per-task budget cap (must remain within hard rules).',
        ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) =>
      await runTool(async () => {
        const input = ContinueTaskSessionInputSchema.parse(args);
        return await client.continueTaskSession(input);
      }),
  );

  // 8. get_task_trace
  server.registerTool(
    'get_task_trace',
    {
      title: 'Get Task Execution Trace',
      description:
        'Fetch paginated detailed execution trace events (messages, tool calls, verification outputs, errors) for a sub-agent session on demand without bloating context.',
      inputSchema: {
        sessionId: z.string().min(1).describe('Sub-agent session ID.'),
        cursor: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe('Pagination offset cursor (default 0).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Maximum trace events to return per page (default 50).'),
        onlyErrors: z
          .boolean()
          .optional()
          .describe('When true, return only error events and failed verification steps.'),
        includeToolCalls: z
          .boolean()
          .optional()
          .describe('Include tool_call and tool_result events (default true).'),
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      await runTool(async () => {
        const input = GetTaskTraceInputSchema.parse(args);
        return await client.getTaskTrace(input);
      }),
  );

  // 9. merge_task_worktree
  server.registerTool(
    'merge_task_worktree',
    {
      title: 'Merge Task Worktree',
      description:
        'Merge a verified task worktree branch back into the repository target branch (`squash`, `merge`, or `keep_branch`) and clean up the isolated worktree. On merge conflict, safely rolls back target repo state and returns conflictFiles.',
      inputSchema: {
        taskId: z.string().min(1).describe('Task ID whose worktree should be merged.'),
        mode: MergeWorktreeModeSchema.optional().describe(
          'Merge strategy: "squash" (default), "merge", or "keep_branch".',
        ),
        commitMessage: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe('Optional commit message for squash/merge commits.'),
        deleteBranchAfterMerge: z
          .boolean()
          .optional()
          .describe('Delete the temporary agentmesh task branch after a successful merge (default true).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) =>
      await runTool(async () => {
        const input = MergeTaskWorktreeInputSchema.parse(args);
        return await client.mergeTaskWorktree(input);
      }),
  );

  // 10. cancel_task_or_plan
  server.registerTool(
    'cancel_task_or_plan',
    {
      title: 'Cancel Task or Plan',
      description:
        'Abort an active task or an entire execution plan, cascade-cancel unreachable downstream nodes, and clean up isolated worktrees (unless keepBranch is true).',
      inputSchema: {
        planId: z
          .string()
          .min(1)
          .optional()
          .describe('Plan ID to cancel (provide either planId or taskId).'),
        taskId: z
          .string()
          .min(1)
          .optional()
          .describe('Single task ID to cancel (provide either planId or taskId).'),
        keepBranch: z
          .boolean()
          .optional()
          .describe('Preserve the task Git branch when cleaning up worktrees (default false).'),
        reason: z
          .string()
          .max(500)
          .optional()
          .describe('Optional cancellation reason.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      await runTool(async () => {
        const input = CancelTaskOrPlanInputSchema.parse(args);
        return await client.cancelTaskOrPlan(input);
      }),
  );

  return server;
}
