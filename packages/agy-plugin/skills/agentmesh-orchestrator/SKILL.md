---
name: agentmesh-orchestrator
description: >-
  Standard operating procedure for delegating coding, refactoring, testing,
  documentation, and review work to local sub-agents (DeepSeek Harness and
  future ACP/CLI workers) through the AgentMesh MCP server. Use when the user
  asks to delegate tasks to DSH/sub-agents, check sub-agent quotas/models,
  orchestrate parallel Git worktree tasks, or review/rework/merge AgentMesh
  execution plans.
---

# AgentMesh Multi-Agent Orchestration SOP

Follow this 6-step workflow whenever orchestrating sub-agents through the `agentmesh` MCP server.

---

## Step 1: Inspect Workers, Quotas, and Hard Rules

Before selecting any model, call **`list_workers_and_quotas`** (pass `taskType` when you know the workload, e.g. `unit-test`, `docs`, `coding`, `refactor`).

- Review each candidate's `allowed` flag, `blockedByRules`, `warnings`, `capabilities` (`tags`, `costTier`, `qualityTier`), `quota` (`remainingAmount`, `unit`, `creditMultiplier`, `note`), and `localBudget`.
- **Never select a model where `allowed === false`.** Core Daemon enforces hard rules authoritatively and will reject rule-violating plans.
- Prefer lower-cost or free models for `unit-test`, `docs`, and `lint`, and reserve higher-quality models for complex `coding`, `refactor`, or `bugfix` tasks.
- Always record a concise `routingReason` per node explaining your model choice.

---

## Step 2: Select or Create an Authorized Workspace

1. Call **`list_workspaces`** to find the target `workspaceId` (check `isGitRepo` and `concurrencyMode`: `git-worktree` supports parallel isolation; `serial-lock` runs tasks serially).
2. To create a new subproject inside an authorized parent root, call **`ensure_workspace`** with `parentRootId`, `dirName`, and `initGit: true`.
3. Never attempt to target unauthorized paths or system/credential directories.

---

## Step 3: Decompose Into an Acyclic Execution Plan (DAG)

Call **`submit_execution_plan`** with clear, verifiable nodes:

- Break independent edits into **parallel nodes** (empty `dependsOn` or shared upstream dependency) so Git-backed repos execute them concurrently in isolated worktrees.
- Keep `goal` concrete, include non-negotiable `constraints`, and provide deterministic **`verifyCommands`** (e.g. `npm test`, `tsc --noEmit`, targeted vitest commands) so Core Daemon independently verifies every worktree.
- Include `budgetCap` when appropriate (Daemon will also automatically apply user-configured `task_budget_cap` ceilings).
- **Approval gate awareness**:
  - If the returned plan has `status: "pending_approval"`, inform the user clearly (plan ID, nodes, chosen models, workspaces) and wait for the user to approve or reject it in the AgentMesh monitor/API. Never try to circumvent manual approval.
  - If `status` is `"queued"` or `"running"` (`auto` mode), proceed to Step 4.

---

## Step 4: Monitor Progress & Inspect Compact Results

1. Poll **`get_plan_status`** with `planId` until nodes finish (`completed`, `needs_review`, or `failed`).
2. For each finished node, call **`get_task_result`** with `taskId` (keep `maxDiffLines` modest, e.g. `120`) to inspect:
   - `summary`, `changedFiles`, `diffStat`, `diffPreview`
   - authoritative `verifyResults` (exit codes and output)
   - `sessionId`, `worktreeBranch`, and `usage`
3. Only call **`get_task_trace`** (with `onlyErrors: true` or small `limit`) when you need to diagnose a failure or inspect specific tool calls—avoid pulling huge traces into main context by default.

---

## Step 5: Same-Session Rework (`continue_task_session`)

When `verifyResults` fail (`status: "needs_review"`) or code review identifies improvements:

- Call **`continue_task_session`** with the node's `sessionId` and concise, actionable `feedback` (quoting the failing command/assertion or requested change).
- This reuses the sub-agent's existing session context and isolated Git worktree, re-runs `verifyCommands`, updates diff/usage, and automatically wakes downstream DAG nodes once verification passes.

---

## Step 6: Merge Verified Worktrees or Clean Up

- Once a task is verified and accepted, call **`merge_task_worktree`** (`mode: "squash"` by default, or `"merge"` / `"keep_branch"` when requested).
  - If `merged === false` and `conflictFiles` is non-empty, inspect the conflict list and either rework via `continue_task_session` or ask the user how to resolve.
- To abort an unwanted task or plan and reclaim worktree resources, call **`cancel_task_or_plan`** (pass `keepBranch: true` only if the user explicitly wants to inspect partial work).
