import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BridgeCancelResponseSchema,
  BridgeHealthResponseSchema,
  BridgeModelsResponseSchema,
  BridgeQuotasResponseSchema,
  BridgeTaskStatusResponseSchema,
  BridgeTraceResponseSchema,
  type BridgeCancelResponse,
  type BridgeContinueTaskRequest,
  type BridgeHealthResponse,
  type BridgeModelsResponse,
  type BridgeQuotasResponse,
  type BridgeStartTaskRequest,
  type BridgeTaskStatusResponse,
  type BridgeTraceResponse,
  type TraceFilter,
} from '@agentmesh/shared';

export interface BridgeRuntimeDiscovery {
  readonly version: string;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly token: string;
  readonly pid: number;
  readonly startedAt: string;
}

export interface DshBridgeClientOptions {
  readonly runtimeFilePath?: string;
  readonly baseUrl?: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
}

export class BridgeUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'BridgeUnavailableError';
  }
}

export function defaultBridgeRuntimeFilePath(): string {
  const dir =
    process.env.AGENTMESH_RUNTIME_DIR?.trim() ||
    path.join(os.homedir(), '.agentmesh');
  return path.join(dir, 'dsh-bridge.runtime.json');
}

export class DshBridgeClient {
  private readonly runtimeFilePath: string;
  private readonly explicitBaseUrl?: string;
  private readonly explicitToken?: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;

  constructor(options: DshBridgeClientOptions = {}) {
    this.runtimeFilePath =
      options.runtimeFilePath ?? defaultBridgeRuntimeFilePath();
    this.explicitBaseUrl = options.baseUrl;
    this.explicitToken = options.token;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async resolveConnection(): Promise<{
    readonly baseUrl: string;
    readonly token: string;
  }> {
    if (this.explicitBaseUrl && this.explicitToken) {
      return {
        baseUrl: this.explicitBaseUrl.replace(/\/$/, ''),
        token: this.explicitToken,
      };
    }
    try {
      const raw = await readFile(this.runtimeFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<BridgeRuntimeDiscovery>;
      if (
        typeof parsed.baseUrl !== 'string' ||
        !parsed.baseUrl ||
        typeof parsed.token !== 'string' ||
        !parsed.token
      ) {
        throw new BridgeUnavailableError(
          `Invalid bridge runtime file: ${this.runtimeFilePath}`,
        );
      }
      return {
        baseUrl: parsed.baseUrl.replace(/\/$/, ''),
        token: parsed.token,
      };
    } catch (error) {
      if (error instanceof BridgeUnavailableError) throw error;
      throw new BridgeUnavailableError(
        `DSH Bridge runtime file not readable at ${this.runtimeFilePath}`,
        { cause: error },
      );
    }
  }

  private async requestJson(
    method: 'GET' | 'POST',
    pathname: string,
    body?: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    const conn = await this.resolveConnection();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchFn(`${conn.baseUrl}${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${conn.token}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { message: text };
      }
      if (!res.ok) {
        const msg =
          parsed &&
          typeof parsed === 'object' &&
          typeof (parsed as { message?: unknown }).message === 'string'
            ? (parsed as { message: string }).message
            : `HTTP ${String(res.status)}`;
        throw new Error(`DSH Bridge ${method} ${pathname} failed (${String(res.status)}): ${msg}`);
      }
      return parsed;
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === 'AbortError' ||
          error.message.includes('fetch failed') ||
          error.message.includes('ECONNREFUSED') ||
          error.message.includes('ECONNRESET'))
      ) {
        throw new BridgeUnavailableError(
          `DSH Bridge unreachable on ${pathname}: ${error.message}`,
          { cause: error },
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async health(): Promise<BridgeHealthResponse> {
    const data = await this.requestJson('GET', '/health', undefined, 3_000);
    return BridgeHealthResponseSchema.parse(data);
  }

  async listModels(): Promise<BridgeModelsResponse> {
    const data = await this.requestJson('GET', '/models');
    return BridgeModelsResponseSchema.parse(data);
  }

  async listQuotas(): Promise<BridgeQuotasResponse> {
    const data = await this.requestJson('GET', '/quotas', undefined, 15_000);
    return BridgeQuotasResponseSchema.parse(data);
  }

  async startTask(
    input: BridgeStartTaskRequest,
    wait = false,
    timeoutMs?: number,
  ): Promise<BridgeTaskStatusResponse> {
    const suffix = wait ? '?wait=true' : '';
    const data = await this.requestJson(
      'POST',
      `/tasks/start${suffix}`,
      input,
      timeoutMs ?? (wait ? 300_000 : this.timeoutMs),
    );
    return BridgeTaskStatusResponseSchema.parse(data);
  }

  async continueTask(
    input: BridgeContinueTaskRequest,
    wait = false,
    timeoutMs?: number,
  ): Promise<BridgeTaskStatusResponse> {
    const suffix = wait ? '?wait=true' : '';
    const data = await this.requestJson(
      'POST',
      `/tasks/continue${suffix}`,
      input,
      timeoutMs ?? (wait ? 300_000 : this.timeoutMs),
    );
    return BridgeTaskStatusResponseSchema.parse(data);
  }

  async getTaskStatus(sessionId: string): Promise<BridgeTaskStatusResponse> {
    const data = await this.requestJson(
      'GET',
      `/tasks/${encodeURIComponent(sessionId)}`,
    );
    return BridgeTaskStatusResponseSchema.parse(data);
  }

  async getTrace(
    sessionId: string,
    filter: Partial<TraceFilter> = {},
  ): Promise<BridgeTraceResponse> {
    const params = new URLSearchParams();
    if (filter.cursor !== undefined) params.set('cursor', String(filter.cursor));
    if (filter.limit !== undefined) params.set('limit', String(filter.limit));
    if (filter.onlyErrors !== undefined) {
      params.set('onlyErrors', String(filter.onlyErrors));
    }
    if (filter.includeToolCalls !== undefined) {
      params.set('includeToolCalls', String(filter.includeToolCalls));
    }
    const qs = params.toString();
    const data = await this.requestJson(
      'GET',
      `/tasks/${encodeURIComponent(sessionId)}/trace${qs ? `?${qs}` : ''}`,
    );
    return BridgeTraceResponseSchema.parse(data);
  }

  async cancelTask(sessionId: string): Promise<BridgeCancelResponse> {
    const data = await this.requestJson(
      'POST',
      `/tasks/${encodeURIComponent(sessionId)}/cancel`,
    );
    return BridgeCancelResponseSchema.parse(data);
  }
}
