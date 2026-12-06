import { z } from 'zod';
import {
  CostTierSchema,
  ModelCapabilitiesSchema,
  QualityTierSchema,
  WorkerKindSchema,
  type LocalBudget,
  type ModelCapabilities,
  type TaskUsage,
  type TraceEvent,
} from '@agentmesh/shared';

export const AcpPermissionPolicySchema = z.enum([
  'reject-once',
  'allow-once',
  'allow-always',
  'reject-always',
  'cancel',
]);
export type AcpPermissionPolicy = z.infer<typeof AcpPermissionPolicySchema>;

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: string;
}

export interface AcpPermissionRequest {
  readonly sessionId?: string;
  readonly toolCall?: {
    readonly toolCallId?: string;
    readonly title?: string;
    readonly kind?: string;
    readonly rawInput?: unknown;
  };
  readonly options: readonly AcpPermissionOption[];
}

export type AcpPermissionDecision =
  | { readonly outcome: 'selected'; readonly optionId: string }
  | { readonly outcome: 'cancelled' };

export type AcpPermissionHandler = (
  request: AcpPermissionRequest,
) => AcpPermissionDecision | Promise<AcpPermissionDecision>;

export interface AcpSelectOption {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpSelectOptionGroup {
  readonly group: string;
  readonly name: string;
  readonly options: readonly AcpSelectOption[];
}

export interface AcpConfigOption {
  readonly id: string;
  readonly name: string;
  readonly category?: string;
  readonly type: string;
  readonly currentValue?: string;
  readonly options?: readonly (AcpSelectOption | AcpSelectOptionGroup)[];
}

export interface AcpModelInfo {
  readonly modelId: string;
  readonly name?: string;
  readonly description?: string;
}

export interface AcpSessionModelsState {
  readonly currentModelId?: string;
  readonly availableModels: readonly AcpModelInfo[];
}

export interface AcpAgentInfo {
  readonly name?: string;
  readonly title?: string;
  readonly version?: string;
}

export interface AcpAgentCapabilities {
  readonly loadSession?: boolean;
  readonly promptCapabilities?: Record<string, unknown>;
  readonly mcpCapabilities?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface AcpSpawnSpec {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly shell?: boolean;
}

export interface AcpClientOptions {
  readonly spawn: AcpSpawnSpec;
  readonly clientInfo?: {
    readonly name: string;
    readonly version: string;
  };
  readonly protocolVersion?: number;
  readonly clientCapabilities?: Readonly<Record<string, unknown>>;
  /** Static unattended permission policy when the ACP server invokes `session/request_permission`. */
  readonly permissionPolicy?: AcpPermissionPolicy;
  /** Optional dynamic permission callback (takes precedence over `permissionPolicy`). */
  readonly onPermissionRequest?: AcpPermissionHandler;
  readonly requestTimeoutMs?: number;
  readonly defaultTurnTimeoutSeconds?: number;
}

export interface AcpPromptResult {
  readonly sessionId: string;
  readonly stopReason: string;
  readonly summary: string;
  readonly usage: TaskUsage;
  readonly trace: TraceEvent[];
}

export interface AcpDiscoveredModelChoice {
  readonly value: string;
  readonly providerId?: string;
  readonly modelId: string;
  readonly name: string;
  readonly description?: string;
  readonly source: 'config_option' | 'session_models';
  readonly configId?: string;
}

export interface AcpLocalBudgetQuery {
  readonly workerId: string;
  readonly providerId: string;
  readonly modelId: string;
}

export type AcpLocalBudgetProvider = (
  query: AcpLocalBudgetQuery,
) => LocalBudget | undefined | Promise<LocalBudget | undefined>;

export const AcpModelCatalogEntrySchema = z.object({
  providerId: z.string().min(1).optional(),
  modelId: z.string().min(1),
  displayName: z.string().min(1).optional(),
  acpValue: z.string().min(1).optional(),
  capabilities: ModelCapabilitiesSchema.optional(),
  costTier: CostTierSchema.optional(),
  qualityTier: QualityTierSchema.optional(),
  tags: z.array(z.string().min(1)).optional(),
});
export type AcpModelCatalogEntry = z.infer<typeof AcpModelCatalogEntrySchema>;

export const AcpWorkerConfigSchema = z.object({
  workerId: z.string().min(1),
  kind: WorkerKindSchema.default('acp'),
  enabled: z.boolean().default(true),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).optional(),
  cwd: z.string().min(1).optional(),
  shell: z.boolean().optional(),
  defaultProviderId: z.string().min(1).optional(),
  permissionPolicy: AcpPermissionPolicySchema.default('reject-once'),
  discoverModelsViaProbe: z.boolean().default(true),
  probeCwd: z.string().min(1).optional(),
  models: z.array(AcpModelCatalogEntrySchema).default([]),
  requestTimeoutMs: z.number().int().positive().default(45_000),
  defaultTurnTimeoutSeconds: z.number().int().positive().default(300),
  currency: z.enum(['CNY', 'USD']).default('USD'),
  dailyLimitCost: z.number().nonnegative().optional(),
  monthlyLimitCost: z.number().nonnegative().optional(),
  capabilitiesOverride: z.record(ModelCapabilitiesSchema).optional(),
});
export type AcpWorkerConfig = z.infer<typeof AcpWorkerConfigSchema>;

export const AcpWorkersFileSchema = z.object({
  version: z.literal(1).default(1),
  acpWorkers: z.array(AcpWorkerConfigSchema).default([]),
});
export type AcpWorkersFile = z.infer<typeof AcpWorkersFileSchema>;

export interface AcpWorkerAdapterOptions {
  readonly workerId: string;
  readonly kind?: z.infer<typeof WorkerKindSchema>;
  readonly spawn: AcpSpawnSpec;
  readonly defaultProviderId?: string;
  readonly permissionPolicy?: AcpPermissionPolicy;
  readonly onPermissionRequest?: AcpPermissionHandler;
  readonly discoverModelsViaProbe?: boolean;
  readonly probeCwd?: string;
  readonly models?: readonly AcpModelCatalogEntry[];
  readonly requestTimeoutMs?: number;
  readonly defaultTurnTimeoutSeconds?: number;
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly clientCapabilities?: Readonly<Record<string, unknown>>;
  readonly currency?: 'CNY' | 'USD';
  readonly dailyLimitCost?: number;
  readonly monthlyLimitCost?: number;
  readonly localBudgetProvider?: AcpLocalBudgetProvider;
  readonly capabilitiesOverride?: Readonly<Record<string, ModelCapabilities>>;
}
