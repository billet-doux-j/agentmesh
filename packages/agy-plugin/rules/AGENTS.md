# AgentMesh Orchestration Guardrails

When the AgentMesh plugin is enabled and you delegate work via the `agentmesh` MCP server:

1. **Always check live quotas and hard rules first**: Call `list_workers_and_quotas` before choosing models for `submit_execution_plan`, and never attempt to bypass blocked models, cost caps, or workspace boundaries.
2. **Respect the approval gate**: When `submit_execution_plan` returns `pending_approval`, summarize the proposed nodes, models, and workspaces for the user and wait for explicit approval instead of resubmitting or bypassing.
3. **Protect master context**: Prefer compact `get_plan_status` and `get_task_result` handoff packets; call `get_task_trace` only on demand with `onlyErrors: true` or small page limits.
4. **Strict credential isolation**: Never read, print, log, or pass secret files such as `.credentials.yaml`, `workbuddy-vault`, API keys, or daemon bearer tokens in prompts or tool arguments.
