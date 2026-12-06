import type { DaemonConnectionConfig } from './connection';
import type {
  ApprovalMode,
  ApprovePlanNodeOverride,
  AuthorizedRoot,
  BudgetPolicyInput,
  BudgetPolicyRecord,
  DaemonHealth,
  EnsureWorkspaceInput,
  ListWorkersAndQuotasOutput,
  MergeWorktreeMode,
  MergeWorktreeResult,
  ModelCapabilityProfile,
  NodeViolationSummary,
  PlanDetailResponse,
  PlanStatus,
  PlanStatusResponse,
  RoutingRule,
  SubmitExecutionPlanInput,
  TaskBudgetCap,
  TaskResultPacket,
  TaskType,
  TracePage,
  UsageReportResult,
  Workspace,
  WorktreeInfo,
} from './types';

export class DaemonApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly nodeViolations?: readonly NodeViolationSummary[],
  ) {
    super(message);
    this.name = 'DaemonApiError';
  }
}

export class AgentMeshApiClient {
  constructor(private readonly config: DaemonConnectionConfig) {}

  get baseUrl(): string {
    return this.config.baseUrl;
  }

  get wsUrl(): string {
    return this.config.wsUrl;
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const url = `${this.config.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.token}`,
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });

    const text = await res.text();
    let parsed: Record<string, unknown> | null = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const code =
        typeof parsed?.error === 'string' ? parsed.error : `HTTP_${res.status}`;
      const message =
        typeof parsed?.message === 'string'
          ? parsed.message
          : `Daemon request failed (${res.status})`;
      const nodeViolations = Array.isArray(parsed?.nodeViolations)
        ? (parsed.nodeViolations as NodeViolationSummary[])
        : undefined;
      throw new DaemonApiError(res.status, code, message, nodeViolations);
    }

    return (parsed ?? {}) as T;
  }

  getHealth(): Promise<DaemonHealth> {
    return this.request<DaemonHealth>('GET', '/api/health');
  }

  getApprovalMode(): Promise<{ mode: ApprovalMode }> {
    return this.request<{ mode: ApprovalMode }>(
      'GET',
      '/api/settings/approval-mode',
    );
  }

  setApprovalMode(mode: ApprovalMode): Promise<{ mode: ApprovalMode }> {
    return this.request<{ mode: ApprovalMode }>(
      'PUT',
      '/api/settings/approval-mode',
      { mode },
    );
  }

  getWorkersAndQuotas(
    params: {
      workerId?: string;
      taskType?: TaskType;
      refresh?: boolean;
    } = {},
  ): Promise<ListWorkersAndQuotasOutput> {
    const q = new URLSearchParams();
    if (params.workerId) q.set('workerId', params.workerId);
    if (params.taskType) q.set('taskType', params.taskType);
    if (params.refresh) q.set('refresh', 'true');
    const qs = q.toString();
    return this.request<ListWorkersAndQuotasOutput>(
      'GET',
      `/api/workers/quotas${qs ? `?${qs}` : ''}`,
    );
  }

  async getProfiles(workerId?: string): Promise<ModelCapabilityProfile[]> {
    const qs = workerId ? `?workerId=${encodeURIComponent(workerId)}` : '';
    const data = await this.request<{ profiles: ModelCapabilityProfile[] }>(
      'GET',
      `/api/profiles${qs}`,
    );
    return data.profiles;
  }

  upsertProfile(
    profile: Omit<ModelCapabilityProfile, 'updatedAt'> & { updatedAt?: string },
  ): Promise<ModelCapabilityProfile> {
    return this.request<ModelCapabilityProfile>('PUT', '/api/profiles', {
      ...profile,
      updatedAt: profile.updatedAt ?? new Date().toISOString(),
    });
  }

  deleteProfile(
    workerId: string,
    providerId: string,
    modelId: string,
  ): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(
      'DELETE',
      `/api/profiles/${encodeURIComponent(workerId)}/${encodeURIComponent(providerId)}/${encodeURIComponent(modelId)}`,
    );
  }

  async getRules(enabledOnly = false): Promise<RoutingRule[]> {
    const qs = enabledOnly ? '?enabledOnly=true' : '';
    const data = await this.request<{ rules: RoutingRule[] }>(
      'GET',
      `/api/rules${qs}`,
    );
    return data.rules;
  }

  upsertRule(rule: RoutingRule, sortOrder = 0): Promise<RoutingRule> {
    return this.request<RoutingRule>(
      'PUT',
      `/api/rules/${encodeURIComponent(rule.id)}`,
      { ...rule, sortOrder },
    );
  }

  deleteRule(ruleId: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(
      'DELETE',
      `/api/rules/${encodeURIComponent(ruleId)}`,
    );
  }

  async getBudgets(enabledOnly = false): Promise<BudgetPolicyRecord[]> {
    const qs = enabledOnly ? '?enabledOnly=true' : '';
    const data = await this.request<{ budgets: BudgetPolicyRecord[] }>(
      'GET',
      `/api/budgets${qs}`,
    );
    return data.budgets;
  }

  upsertBudget(
    budgetId: string,
    input: BudgetPolicyInput,
  ): Promise<BudgetPolicyRecord> {
    return this.request<BudgetPolicyRecord>(
      'PUT',
      `/api/budgets/${encodeURIComponent(budgetId)}`,
      input,
    );
  }

  deleteBudget(budgetId: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(
      'DELETE',
      `/api/budgets/${encodeURIComponent(budgetId)}`,
    );
  }

  getUsageReport(days = 14, recentLimit = 25): Promise<UsageReportResult> {
    return this.request<UsageReportResult>(
      'GET',
      `/api/usage/report?days=${days}&recentLimit=${recentLimit}`,
    );
  }

  async getWorkspaces(
    params: {
      query?: string;
      techStack?: string;
      onlyGitRepos?: boolean;
      rescan?: boolean;
    } = {},
  ): Promise<Workspace[]> {
    const q = new URLSearchParams();
    if (params.query) q.set('query', params.query);
    if (params.techStack) q.set('techStack', params.techStack);
    if (params.onlyGitRepos !== undefined) {
      q.set('onlyGitRepos', String(params.onlyGitRepos));
    }
    if (params.rescan) q.set('rescan', 'true');
    const qs = q.toString();
    const data = await this.request<{ workspaces: Workspace[] }>(
      'GET',
      `/api/workspaces${qs ? `?${qs}` : ''}`,
    );
    return data.workspaces;
  }

  registerWorkspace(input: {
    id?: string;
    path: string;
    name?: string;
    description?: string;
  }): Promise<Workspace> {
    return this.request<Workspace>('POST', '/api/workspaces', input);
  }

  ensureWorkspace(input: EnsureWorkspaceInput): Promise<Workspace> {
    return this.request<Workspace>('POST', '/api/workspaces/ensure', input);
  }

  removeWorkspace(workspaceId: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(
      'DELETE',
      `/api/workspaces/${encodeURIComponent(workspaceId)}`,
    );
  }

  async getAuthorizedRoots(): Promise<AuthorizedRoot[]> {
    const data = await this.request<{ roots: AuthorizedRoot[] }>(
      'GET',
      '/api/authorized-roots',
    );
    return data.roots;
  }

  registerAuthorizedRoot(input: {
    id?: string;
    path: string;
    name?: string;
    autoScan?: boolean;
    allowCreateSubdir?: boolean;
    maxDepth?: number;
  }): Promise<AuthorizedRoot> {
    return this.request<AuthorizedRoot>('POST', '/api/authorized-roots', input);
  }

  removeAuthorizedRoot(rootId: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(
      'DELETE',
      `/api/authorized-roots/${encodeURIComponent(rootId)}`,
    );
  }

  async getWorktrees(): Promise<WorktreeInfo[]> {
    const data = await this.request<{ worktrees: WorktreeInfo[] }>(
      'GET',
      '/api/worktrees',
    );
    return data.worktrees;
  }

  async getPlans(status?: PlanStatus): Promise<PlanStatusResponse[]> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    const data = await this.request<{ plans: PlanStatusResponse[] }>(
      'GET',
      `/api/plans${qs}`,
    );
    return data.plans;
  }

  getPlanDetail(planId: string): Promise<PlanDetailResponse> {
    return this.request<PlanDetailResponse>(
      'GET',
      `/api/plans/${encodeURIComponent(planId)}/detail`,
    );
  }

  submitPlan(input: SubmitExecutionPlanInput): Promise<PlanStatusResponse> {
    return this.request<PlanStatusResponse>('POST', '/api/plans', input);
  }

  approvePlan(
    planId: string,
    nodeOverrides?: Record<string, ApprovePlanNodeOverride>,
  ): Promise<PlanStatusResponse> {
    return this.request<PlanStatusResponse>(
      'POST',
      `/api/plans/${encodeURIComponent(planId)}/approve`,
      nodeOverrides && Object.keys(nodeOverrides).length > 0
        ? { nodeOverrides }
        : {},
    );
  }

  rejectPlan(planId: string, reason?: string): Promise<PlanStatusResponse> {
    return this.request<PlanStatusResponse>(
      'POST',
      `/api/plans/${encodeURIComponent(planId)}/reject`,
      reason ? { reason } : {},
    );
  }

  cancelPlan(
    planId: string,
    opts: { reason?: string; keepBranch?: boolean } = {},
  ): Promise<{ cancelledPlanIds: string[]; cancelledTaskIds: string[] }> {
    return this.request('POST', `/api/plans/${encodeURIComponent(planId)}/cancel`, opts);
  }

  getTaskResult(taskId: string, maxDiffLines = 160): Promise<TaskResultPacket> {
    return this.request<TaskResultPacket>(
      'GET',
      `/api/tasks/${encodeURIComponent(taskId)}/result?maxDiffLines=${maxDiffLines}`,
    );
  }

  completeTask(taskId: string): Promise<TaskResultPacket> {
    return this.request<TaskResultPacket>(
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/complete`,
      {},
    );
  }

  mergeTask(
    taskId: string,
    input: {
      mode: MergeWorktreeMode;
      commitMessage?: string;
      deleteBranchAfterMerge?: boolean;
    },
  ): Promise<MergeWorktreeResult> {
    return this.request<MergeWorktreeResult>(
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/merge`,
      input,
    );
  }

  cancelTask(
    taskId: string,
    opts: { reason?: string; keepBranch?: boolean } = {},
  ): Promise<{ cancelledPlanIds: string[]; cancelledTaskIds: string[] }> {
    return this.request('POST', `/api/tasks/${encodeURIComponent(taskId)}/cancel`, opts);
  }

  continueSession(
    sessionId: string,
    input: {
      feedback: string;
      modelId?: string;
      verifyCommands?: string[];
      budgetCap?: TaskBudgetCap;
    },
    wait = false,
  ): Promise<TaskResultPacket> {
    return this.request<TaskResultPacket>(
      'POST',
      `/api/sessions/${encodeURIComponent(sessionId)}/continue?wait=${String(wait)}`,
      input,
    );
  }

  getSessionTrace(
    sessionId: string,
    params: {
      cursor?: number;
      limit?: number;
      onlyErrors?: boolean;
      includeToolCalls?: boolean;
    } = {},
  ): Promise<TracePage> {
    const q = new URLSearchParams();
    if (params.cursor !== undefined) q.set('cursor', String(params.cursor));
    if (params.limit !== undefined) q.set('limit', String(params.limit));
    if (params.onlyErrors !== undefined) {
      q.set('onlyErrors', String(params.onlyErrors));
    }
    if (params.includeToolCalls !== undefined) {
      q.set('includeToolCalls', String(params.includeToolCalls));
    }
    const qs = q.toString();
    return this.request<TracePage>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}/trace${qs ? `?${qs}` : ''}`,
    );
  }
}
