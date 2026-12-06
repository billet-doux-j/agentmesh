/**
 * Structural interfaces matching DSH 0.2.2-rc.5 Cordis services.
 * Kept strictly type-only so @agentmesh/dsh-bridge-plugin has zero runtime
 * dependencies on @deepseek-ai/* packages when linked into a DSH profile.
 */

export interface DshProviderInfo {
  readonly id: string;
  readonly name: string;
}

export interface DshModelBadge {
  readonly label?: string;
  readonly shortLabel?: string;
  readonly color?: string;
}

export interface DshModelInfo {
  readonly id: string;
  readonly name: string;
  readonly description?: string | Record<string, string>;
  readonly inputModalities?: readonly string[];
  readonly badge?: DshModelBadge | string;
}

export interface DshReasoningEffort {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface DshResolvedModelInfo {
  readonly context?: {
    readonly contextWindow?: number;
    readonly maxOutputTokens?: number;
  };
  readonly defaultMaxTokens?: number;
  readonly inputModalities?: readonly string[];
  readonly reasoning?: {
    readonly efforts: readonly DshReasoningEffort[];
    readonly defaultEffort?: string;
  };
}

export interface DshLlmService {
  listProviders(): readonly DshProviderInfo[];
  listModels(provider: string): Promise<readonly DshModelInfo[]>;
  resolveModelInfo?(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<DshResolvedModelInfo>;
}

export interface DshContentBlock {
  readonly type: string;
  readonly text?: string;
}

export interface DshUserMessage {
  readonly id: string;
  readonly role: 'user';
  readonly content: readonly DshContentBlock[];
  readonly source: {
    readonly kind: string;
    readonly form?: string;
    readonly summary?: string;
  };
}

export interface DshUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
}

export interface DshSessionEvent {
  readonly seq?: number;
  readonly time?: number;
  readonly type: string;
  readonly surfaceOp?: string;
  readonly data?: Record<string, unknown>;
}

export interface DshSession {
  readonly id: string;
  readonly seq: number;
  readonly header: {
    readonly id?: string;
    readonly cwd?: string;
    readonly origin?: string;
    readonly agentPreset?: string;
  };
  append(type: string, data: Record<string, unknown>): unknown;
  eventAt?(seq: number): DshSessionEvent | undefined;
  requestHeader?(): {
    readonly config?: {
      readonly provider: string;
      readonly model: string;
      readonly reasoningEffort?: string;
    };
  } | undefined;
}

export interface DshModelSelection {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export type DshCancelCause =
  | { readonly kind: 'user' }
  | { readonly kind: 'parent' }
  | { readonly kind: 'disposed' };

export interface DshAgent {
  readonly id: string;
  readonly status: 'idle' | 'running';
  readonly session: DshSession;
  readonly model: {
    current(): Readonly<DshModelSelection> | undefined;
    select(selection: Readonly<DshModelSelection>): void;
  };
  followup(input: DshUserMessage): void;
  whenIdle(): Promise<void>;
  cancel(cause: DshCancelCause, options?: { readonly keepInbox?: boolean }): void;
}

export interface DshAgentHandle {
  readonly agent: DshAgent;
  dispose(): Promise<void> | void;
}

export interface DshAgentOptions {
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
}

export interface DshCreateAgentOptions {
  readonly sessionId: string;
  readonly meta?: {
    readonly cwd?: string;
    readonly agentPreset?: string;
  };
  readonly agentOptions?: DshAgentOptions;
  readonly setup?: (
    agentCtx: DshContext,
    agent: DshAgent,
  ) => void | Promise<void>;
}

export interface DshResumeAgentOptions {
  readonly resumeSessionId: string;
  readonly agentOptions?: DshAgentOptions;
  readonly setup?: (
    agentCtx: DshContext,
    agent: DshAgent,
  ) => void | Promise<void>;
}

export interface DshAgentRegistry {
  create(options: DshCreateAgentOptions): Promise<DshAgentHandle>;
  resume(options: DshResumeAgentOptions): Promise<DshAgentHandle>;
  get(sessionId: string): DshAgent | undefined;
  list?(): readonly DshAgent[];
}

export interface DshSessionsService {
  get(sessionId: string): DshSession | undefined;
  flush(session: DshSession): Promise<void>;
}

export interface DshSessionObservation {
  readonly header: {
    readonly id: string;
    readonly cwd?: string;
    readonly origin?: string;
    readonly agentPreset?: string;
  };
  readonly events: readonly DshSessionEvent[];
  [Symbol.dispose]?(): void;
  dispose?(): void;
}

export interface DshSessionQueryService {
  observeSession(sessionId: string): Promise<DshSessionObservation>;
}

export interface DshAccountWallet {
  readonly currency: 'CNY' | 'USD' | string;
  readonly balance: string;
}

export type DshAccountBalanceResult =
  | null
  | { readonly status: 'failed' }
  | {
      readonly status: 'ready';
      readonly value: readonly DshAccountWallet[];
      readonly bonusWallets?: readonly DshAccountWallet[];
    };

export interface DshDeepSeekAccountService {
  getState(): Promise<{ readonly status: string }>;
  getBalance(client: {
    readonly version: string;
    readonly locale: string;
    readonly timezoneOffsetSeconds: number;
  }): Promise<DshAccountBalanceResult>;
}

export interface DshWebServerService {
  getOrigin(): string;
  readonly host?: string;
  readonly port?: number;
}

export interface DshAgentPresetsService {
  resolve(presetId: string | undefined): Promise<{ readonly id: string }>;
  mount(agentCtx: DshContext, presetId: string): Promise<void> | void;
  presetForSession?(session: DshSession): string | undefined;
}

export interface DshSubagentsService {
  waitForTreeWork(agent: DshAgent): Promise<boolean>;
}

export interface DshServiceMap {
  llm: DshLlmService;
  agents: DshAgentRegistry;
  sessions: DshSessionsService;
  sessionQuery: DshSessionQueryService;
  deepseekAccount: DshDeepSeekAccountService;
  webServer: DshWebServerService;
  agentPresets: DshAgentPresetsService;
  subagents: DshSubagentsService;
  tokenMeter: Record<string, unknown>;
  sandboxPolicy: Record<string, unknown>;
  approval: Record<string, unknown>;
  permissionPresets: Record<string, unknown>;
  agentDefaultModel: {
    currentSelection(): DshModelSelection;
  };
}

export interface DshContext {
  get<K extends keyof DshServiceMap>(name: K): DshServiceMap[K] | undefined;
  get(name: string): unknown;
  inject(
    deps: readonly string[],
    callback: (ctx: DshContext) => void | Promise<void>,
  ): void;
  on(
    event: string,
    listener: (...args: any[]) => any,
    options?: { readonly prepend?: boolean },
  ): () => void;
  effect(
    callback: () => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>,
    label?: string,
  ): () => void;
  readonly llm?: DshLlmService;
  readonly agents?: DshAgentRegistry;
  readonly sessions?: DshSessionsService;
}
