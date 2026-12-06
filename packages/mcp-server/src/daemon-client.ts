import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  defaultDaemonRuntimeFilePath,
  type DaemonRuntimeInfo,
} from '@agentmesh/core-daemon';
import type {
  CancelTaskOrPlanInput,
  ContinueTaskSessionInput,
  EnsureWorkspaceInput,
  GetPlanStatusInput,
  GetTaskResultInput,
  GetTaskTraceInput,
  ListWorkersAndQuotasInput,
  ListWorkersAndQuotasOutput,
  ListWorkspacesInput,
  MergeTaskWorktreeInput,
  MergeWorktreeResult,
  PlanStatusResponse,
  SubmitExecutionPlanInput,
  TaskResultPacket,
  TracePage,
  Workspace,
} from '@agentmesh/shared';

export class DaemonApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'DaemonApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface DaemonClientOptions {
  readonly baseUrl?: string;
  readonly token?: string;
  readonly runtimeFilePath?: string;
  readonly autoStartDaemon?: boolean;
  readonly daemonCliPath?: string;
  readonly startTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
}

interface ConnectionTarget {
  readonly baseUrl: string;
  readonly token: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveDefaultDaemonCliPath(): string | undefined {
  try {
    const req = createRequire(import.meta.url);
    const coreEntry = req.resolve('@agentmesh/core-daemon');
    return path.join(path.dirname(coreEntry), 'cli.js');
  } catch {
    return undefined;
  }
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Authenticated HTTP client for the local AgentMesh Core Daemon (`127.0.0.1`).
 * Discovers runtime URL & Bearer token from `~/.agentmesh/daemon.runtime.json`,
 * retries automatically if the daemon restarts with a rotated token, and can
 * lazily spawn the local daemon when not running.
 */
export class DaemonClient {
  private readonly explicitBaseUrl?: string;
  private readonly explicitToken?: string;
  private readonly runtimeFilePath: string;
  private readonly autoStartDaemon: boolean;
  private readonly daemonCliPath?: string;
  private readonly startTimeoutMs: number;
  private readonly requestTimeoutMs: number;

  private cachedTarget: ConnectionTarget | undefined;
  private startingPromise: Promise<ConnectionTarget> | undefined;

  constructor(options: DaemonClientOptions = {}) {
    const envUrl = process.env.AGENTMESH_DAEMON_URL?.trim();
    const envToken = process.env.AGENTMESH_DAEMON_TOKEN?.trim();
    const envAutoStart = process.env.AGENTMESH_AUTO_START_DAEMON?.trim();

    this.explicitBaseUrl = options.baseUrl?.trim() || envUrl || undefined;
    this.explicitToken = options.token?.trim() || envToken || undefined;
    this.runtimeFilePath =
      options.runtimeFilePath?.trim() || defaultDaemonRuntimeFilePath();
    this.autoStartDaemon =
      options.autoStartDaemon ??
      (envAutoStart === 'false' || envAutoStart === '0' ? false : true);
    this.daemonCliPath =
      options.daemonCliPath?.trim() || resolveDefaultDaemonCliPath();
    this.startTimeoutMs = Math.max(1_000, options.startTimeoutMs ?? 12_000);
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? 120_000);
  }

  private async readRuntimeTarget(): Promise<ConnectionTarget | undefined> {
    if (this.explicitBaseUrl && this.explicitToken) {
      return {
        baseUrl: this.explicitBaseUrl.replace(/\/+$/, ''),
        token: this.explicitToken,
      };
    }

    try {
      const raw = await readFile(this.runtimeFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<DaemonRuntimeInfo>;
      if (
        typeof parsed.baseUrl === 'string' &&
        parsed.baseUrl.length > 0 &&
        typeof parsed.token === 'string' &&
        parsed.token.length > 0
      ) {
        return {
          baseUrl: parsed.baseUrl.replace(/\/+$/, ''),
          token: parsed.token,
        };
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private async isTargetHealthy(target: ConnectionTarget): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2_500);
      try {
        const res = await fetch(`${target.baseUrl}/api/health`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${target.token}`,
          },
          signal: controller.signal,
        });
        return res.ok;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return false;
    }
  }

  private async ensureDaemonRunning(): Promise<ConnectionTarget> {
    if (this.cachedTarget) {
      return this.cachedTarget;
    }

    const existing = await this.readRuntimeTarget();
    if (existing && (await this.isTargetHealthy(existing))) {
      this.cachedTarget = existing;
      return existing;
    }

    // Never auto-spawn if caller pinned an explicit remote/custom URL or disabled auto-start
    if (
      !this.autoStartDaemon ||
      (this.explicitBaseUrl && this.explicitToken)
    ) {
      throw new DaemonApiError(
        503,
        'DAEMON_UNAVAILABLE',
        `AgentMesh Core Daemon is not reachable (checked ${this.explicitBaseUrl ?? this.runtimeFilePath}). Start it with "agentmesh-daemon" or enable auto-start.`,
      );
    }

    if (this.startingPromise) {
      return await this.startingPromise;
    }

    this.startingPromise = this.spawnAndWaitForDaemon().finally(() => {
      this.startingPromise = undefined;
    });
    return await this.startingPromise;
  }

  private async spawnAndWaitForDaemon(): Promise<ConnectionTarget> {
    if (!this.daemonCliPath || !(await fileExists(this.daemonCliPath))) {
      throw new DaemonApiError(
        503,
        'DAEMON_CLI_MISSING',
        `AgentMesh Core Daemon is not running and CLI entrypoint was not found (${this.daemonCliPath ?? 'unresolved'}). Run "bun run build" first.`,
      );
    }

    const args = [this.daemonCliPath, '--runtime-file', this.runtimeFilePath];
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env },
    });
    child.unref();

    const deadline = Date.now() + this.startTimeoutMs;
    while (Date.now() < deadline) {
      await delay(150);
      const target = await this.readRuntimeTarget();
      if (target && (await this.isTargetHealthy(target))) {
        this.cachedTarget = target;
        return target;
      }
    }

    throw new DaemonApiError(
      503,
      'DAEMON_START_TIMEOUT',
      `Timed out waiting ${String(this.startTimeoutMs)}ms for AgentMesh Core Daemon to start`,
    );
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    routePath: string,
    body?: unknown,
    allowRetry = true,
  ): Promise<T> {
    const target = await this.ensureDaemonRunning();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    let res: Response;
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${target.token}`,
      };
      const init: RequestInit = {
        method,
        headers,
        signal: controller.signal,
      };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      res = await fetch(`${target.baseUrl}${routePath}`, init);
    } catch (err) {
      clearTimeout(timer);
      if (allowRetry) {
        // Daemon may have restarted on another port or exited; refresh once
        this.cachedTarget = undefined;
        return await this.requestJson<T>(method, routePath, body, false);
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new DaemonApiError(
        503,
        'DAEMON_CONNECTION_ERROR',
        `Failed to reach AgentMesh Core Daemon: ${message}`,
      );
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 401 && allowRetry && !this.explicitToken) {
      // Daemon likely restarted with a fresh token; reload runtime file once
      this.cachedTarget = undefined;
      return await this.requestJson<T>(method, routePath, body, false);
    }

    const text = await res.text();
    let parsed: unknown = undefined;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text };
      }
    }

    if (!res.ok) {
      const obj =
        parsed && typeof parsed === 'object'
          ? (parsed as Record<string, unknown>)
          : {};
      const code =
        typeof obj.error === 'string' ? obj.error : `HTTP_${String(res.status)}`;
      const message =
        typeof obj.message === 'string'
          ? obj.message
          : `Daemon returned HTTP ${String(res.status)}`;
      const details =
        obj.nodeViolations ?? obj.issues ?? (res.status >= 400 ? obj : undefined);
      throw new DaemonApiError(res.status, code, message, details);
    }

    return parsed as T;
  }

  // --------------------------------------------------------------------------
  // 10 Standard MCP Tool Backends
  // --------------------------------------------------------------------------

  async listWorkersAndQuotas(
    input: ListWorkersAndQuotasInput,
  ): Promise<ListWorkersAndQuotasOutput> {
    const params = new URLSearchParams();
    if (input.workerId) params.set('workerId', input.workerId);
    if (input.taskType) params.set('taskType', input.taskType);
    if (input.refresh) params.set('refresh', 'true');
    const qs = params.toString();
    return await this.requestJson<ListWorkersAndQuotasOutput>(
      'GET',
      `/api/workers/quotas${qs ? `?${qs}` : ''}`,
    );
  }

  async listWorkspaces(
    input: ListWorkspacesInput,
  ): Promise<{ readonly workspaces: Workspace[] }> {
    const params = new URLSearchParams();
    if (input.query) params.set('query', input.query);
    if (input.techStack) params.set('techStack', input.techStack);
    if (input.onlyGitRepos !== undefined) {
      params.set('onlyGitRepos', String(input.onlyGitRepos));
    }
    if (input.rescan) params.set('rescan', 'true');
    const qs = params.toString();
    return await this.requestJson<{ readonly workspaces: Workspace[] }>(
      'GET',
      `/api/workspaces${qs ? `?${qs}` : ''}`,
    );
  }

  async ensureWorkspace(input: EnsureWorkspaceInput): Promise<Workspace> {
    return await this.requestJson<Workspace>(
      'POST',
      '/api/workspaces/ensure',
      input,
    );
  }

  async submitExecutionPlan(
    input: SubmitExecutionPlanInput,
  ): Promise<PlanStatusResponse> {
    return await this.requestJson<PlanStatusResponse>(
      'POST',
      '/api/plans',
      input,
    );
  }

  async getPlanStatus(input: GetPlanStatusInput): Promise<PlanStatusResponse> {
    return await this.requestJson<PlanStatusResponse>(
      'GET',
      `/api/plans/${encodeURIComponent(input.planId)}`,
    );
  }

  async getTaskResult(input: GetTaskResultInput): Promise<TaskResultPacket> {
    const params = new URLSearchParams();
    if (input.maxDiffLines !== undefined) {
      params.set('maxDiffLines', String(input.maxDiffLines));
    }
    const qs = params.toString();
    return await this.requestJson<TaskResultPacket>(
      'GET',
      `/api/tasks/${encodeURIComponent(input.taskId)}/result${qs ? `?${qs}` : ''}`,
    );
  }

  async continueTaskSession(
    input: ContinueTaskSessionInput,
  ): Promise<TaskResultPacket> {
    const { sessionId, ...body } = input;
    return await this.requestJson<TaskResultPacket>(
      'POST',
      `/api/sessions/${encodeURIComponent(sessionId)}/continue?wait=true`,
      body,
    );
  }

  async getTaskTrace(input: GetTaskTraceInput): Promise<TracePage> {
    const params = new URLSearchParams();
    if (input.cursor !== undefined) params.set('cursor', String(input.cursor));
    if (input.limit !== undefined) params.set('limit', String(input.limit));
    if (input.onlyErrors) params.set('onlyErrors', 'true');
    if (input.includeToolCalls === false) {
      params.set('includeToolCalls', 'false');
    }
    const qs = params.toString();
    return await this.requestJson<TracePage>(
      'GET',
      `/api/sessions/${encodeURIComponent(input.sessionId)}/trace${qs ? `?${qs}` : ''}`,
    );
  }

  async mergeTaskWorktree(
    input: MergeTaskWorktreeInput,
  ): Promise<MergeWorktreeResult> {
    const { taskId, ...body } = input;
    return await this.requestJson<MergeWorktreeResult>(
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/merge`,
      body,
    );
  }

  async cancelTaskOrPlan(input: CancelTaskOrPlanInput): Promise<{
    readonly cancelledPlanIds: string[];
    readonly cancelledTaskIds: string[];
  }> {
    const body = {
      keepBranch: input.keepBranch,
      ...(input.reason ? { reason: input.reason } : {}),
    };
    if (input.taskId) {
      return await this.requestJson(
        'POST',
        `/api/tasks/${encodeURIComponent(input.taskId)}/cancel`,
        body,
      );
    }
    if (input.planId) {
      return await this.requestJson(
        'POST',
        `/api/plans/${encodeURIComponent(input.planId)}/cancel`,
        body,
      );
    }
    throw new DaemonApiError(
      400,
      'VALIDATION_ERROR',
      'Either planId or taskId must be provided',
    );
  }
}
