import { z } from 'zod';
import {
  AcpPermissionPolicySchema,
  type AcpPermissionHandler,
  type AcpPermissionPolicy,
} from '@agentmesh/adapter-acp';
import {
  CostTierSchema,
  ModelCapabilitiesSchema,
  QualityTierSchema,
  type LocalBudget,
  type ModelCapabilities,
  type WorkerAdapter,
} from '@agentmesh/shared';

export interface CliLocalBudgetQuery {
  readonly workerId: string;
  readonly providerId: string;
  readonly modelId: string;
}

export type CliLocalBudgetProvider = (
  query: CliLocalBudgetQuery,
) => LocalBudget | undefined | Promise<LocalBudget | undefined>;

export interface DisposableWorkerAdapter extends WorkerAdapter {
  dispose(): Promise<void>;
}

export const CliModelPricingSchema = z.object({
  inputPerMillion: z.number().nonnegative(),
  outputPerMillion: z.number().nonnegative(),
  cacheReadPerMillion: z.number().nonnegative().optional(),
  cacheWritePerMillion: z.number().nonnegative().optional(),
});
export type CliModelPricing = z.infer<typeof CliModelPricingSchema>;

export const CliModelCatalogEntrySchema = z.object({
  providerId: z.string().min(1).optional(),
  modelId: z.string().min(1),
  displayName: z.string().min(1).optional(),
  cliModelArg: z.string().min(1).optional(),
  capabilities: ModelCapabilitiesSchema.optional(),
  costTier: CostTierSchema.optional(),
  qualityTier: QualityTierSchema.optional(),
  tags: z.array(z.string().min(1)).optional(),
  pricing: CliModelPricingSchema.optional(),
});
export type CliModelCatalogEntry = z.infer<typeof CliModelCatalogEntrySchema>;

export const ClaudeCodePermissionModeSchema = z.enum([
  'default',
  'acceptEdits',
  'bypassPermissions',
  'plan',
  'dontAsk',
]);
export type ClaudeCodePermissionMode = z.infer<
  typeof ClaudeCodePermissionModeSchema
>;

export const CodexSandboxModeSchema = z.enum([
  'read-only',
  'workspace-write',
  'danger-full-access',
]);
export type CodexSandboxMode = z.infer<typeof CodexSandboxModeSchema>;

export const OpenCodeTransportModeSchema = z.enum(['cli', 'acp']);
export type OpenCodeTransportMode = z.infer<typeof OpenCodeTransportModeSchema>;

export const OpenCodePromptModeSchema = z.enum(['stdin', 'arg']);
export type OpenCodePromptMode = z.infer<typeof OpenCodePromptModeSchema>;

export const AntigravityTransportModeSchema = z.enum(['cli', 'acp']);
export type AntigravityTransportMode = z.infer<
  typeof AntigravityTransportModeSchema
>;

export const AntigravityModeSchema = z.enum([
  'default',
  'accept-edits',
  'auto',
  'plan',
]);
export type AntigravityMode = z.infer<typeof AntigravityModeSchema>;

export const AntigravityEffortSchema = z.enum(['low', 'medium', 'high', 'max']);
export type AntigravityEffort = z.infer<typeof AntigravityEffortSchema>;

const BaseCliWorkerConfigSchema = z.object({
  workerId: z.string().min(1),
  enabled: z.boolean().default(true),
  command: z.string().min(1).optional(),
  /** Leading arguments prepended before adapter subcommands (useful for `node mock-cli.mjs` or wrapper scripts). */
  baseArgs: z.array(z.string()).default([]),
  /** Trailing arguments appended to execution invocations. */
  extraArgs: z.array(z.string()).default([]),
  versionArgs: z.array(z.string()).optional(),
  env: z.record(z.string()).optional(),
  shell: z.boolean().optional(),
  defaultProviderId: z.string().min(1).optional(),
  models: z.array(CliModelCatalogEntrySchema).optional(),
  probeTimeoutMs: z.number().int().positive().default(10_000),
  defaultTurnTimeoutSeconds: z.number().int().positive().default(300),
  currency: z.enum(['CNY', 'USD']).default('USD'),
  dailyLimitCost: z.number().nonnegative().optional(),
  monthlyLimitCost: z.number().nonnegative().optional(),
  capabilitiesOverride: z.record(ModelCapabilitiesSchema).optional(),
});

export const ClaudeCodeWorkerConfigSchema = BaseCliWorkerConfigSchema.extend({
  type: z.literal('claude-code'),
  permissionMode: ClaudeCodePermissionModeSchema.default('acceptEdits'),
  allowedTools: z.array(z.string().min(1)).optional(),
  disallowedTools: z.array(z.string().min(1)).optional(),
  appendSystemPrompt: z.string().optional(),
  maxTurns: z.number().int().positive().optional(),
});
export type ClaudeCodeWorkerConfig = z.infer<
  typeof ClaudeCodeWorkerConfigSchema
>;

export const CodexWorkerConfigSchema = BaseCliWorkerConfigSchema.extend({
  type: z.literal('codex'),
  sandboxMode: CodexSandboxModeSchema.default('workspace-write'),
  skipGitRepoCheck: z.boolean().default(true),
  ephemeral: z.boolean().default(false),
  profile: z.string().min(1).optional(),
  configOverrides: z.array(z.string().min(1)).default([]),
  dangerouslyBypassApprovalsAndSandbox: z.boolean().default(false),
});
export type CodexWorkerConfig = z.infer<typeof CodexWorkerConfigSchema>;

export const OpenCodeWorkerConfigSchema = BaseCliWorkerConfigSchema.extend({
  type: z.literal('opencode'),
  transport: OpenCodeTransportModeSchema.default('cli'),
  promptMode: OpenCodePromptModeSchema.default('stdin'),
  agent: z.string().min(1).optional(),
  /** ACP-mode specific options (used only when `transport === 'acp'`). */
  permissionPolicy: AcpPermissionPolicySchema.default('reject-once'),
  discoverModelsViaProbe: z.boolean().default(true),
  probeCwd: z.string().min(1).optional(),
  requestTimeoutMs: z.number().int().positive().default(45_000),
});
export type OpenCodeWorkerConfig = z.infer<typeof OpenCodeWorkerConfigSchema>;

export const AntigravityWorkerConfigSchema = BaseCliWorkerConfigSchema.extend({
  type: z.literal('antigravity'),
  transport: AntigravityTransportModeSchema.default('cli'),
  promptMode: OpenCodePromptModeSchema.default('stdin'),
  mode: AntigravityModeSchema.default('accept-edits'),
  effort: AntigravityEffortSchema.optional(),
  /** ACP-mode specific options (used only when `transport === 'acp'`). */
  acpSubcommand: z.array(z.string()).default([]),
  permissionPolicy: AcpPermissionPolicySchema.default('reject-once'),
  discoverModelsViaProbe: z.boolean().default(true),
  probeCwd: z.string().min(1).optional(),
  requestTimeoutMs: z.number().int().positive().default(45_000),
});
export type AntigravityWorkerConfig = z.infer<
  typeof AntigravityWorkerConfigSchema
>;

export const CliWorkerConfigSchema = z.discriminatedUnion('type', [
  ClaudeCodeWorkerConfigSchema,
  CodexWorkerConfigSchema,
  OpenCodeWorkerConfigSchema,
  AntigravityWorkerConfigSchema,
]);
export type CliWorkerConfig = z.infer<typeof CliWorkerConfigSchema>;
export type CliWorkerConfigInput = z.input<typeof CliWorkerConfigSchema>;

export const CliWorkersFileSchema = z.object({
  version: z.literal(1).default(1),
  cliWorkers: z.array(CliWorkerConfigSchema).default([]),
});
export type CliWorkersFile = z.infer<typeof CliWorkersFileSchema>;

export interface BaseCliWorkerAdapterOptions {
  readonly workerId: string;
  readonly command?: string;
  readonly baseArgs?: readonly string[];
  readonly extraArgs?: readonly string[];
  readonly versionArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly shell?: boolean;
  readonly defaultProviderId?: string;
  readonly models?: readonly CliModelCatalogEntry[];
  readonly probeTimeoutMs?: number;
  readonly defaultTurnTimeoutSeconds?: number;
  readonly currency?: 'CNY' | 'USD';
  readonly dailyLimitCost?: number;
  readonly monthlyLimitCost?: number;
  readonly localBudgetProvider?: CliLocalBudgetProvider;
  readonly capabilitiesOverride?: Readonly<Record<string, ModelCapabilities>>;
}

export interface ClaudeCodeWorkerAdapterOptions
  extends BaseCliWorkerAdapterOptions {
  readonly permissionMode?: ClaudeCodePermissionMode;
  readonly allowedTools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly appendSystemPrompt?: string;
  readonly maxTurns?: number;
}

export interface CodexWorkerAdapterOptions extends BaseCliWorkerAdapterOptions {
  readonly sandboxMode?: CodexSandboxMode;
  readonly skipGitRepoCheck?: boolean;
  readonly ephemeral?: boolean;
  readonly profile?: string;
  readonly configOverrides?: readonly string[];
  readonly dangerouslyBypassApprovalsAndSandbox?: boolean;
}

export interface OpenCodeWorkerAdapterOptions
  extends BaseCliWorkerAdapterOptions {
  readonly transport?: OpenCodeTransportMode;
  readonly promptMode?: OpenCodePromptMode;
  readonly agent?: string;
  readonly permissionPolicy?: AcpPermissionPolicy;
  readonly onPermissionRequest?: AcpPermissionHandler;
  readonly discoverModelsViaProbe?: boolean;
  readonly probeCwd?: string;
  readonly requestTimeoutMs?: number;
}

export interface AntigravityWorkerAdapterOptions
  extends BaseCliWorkerAdapterOptions {
  readonly transport?: AntigravityTransportMode;
  readonly promptMode?: OpenCodePromptMode;
  readonly mode?: AntigravityMode;
  readonly effort?: AntigravityEffort;
  readonly acpSubcommand?: readonly string[];
  readonly permissionPolicy?: AcpPermissionPolicy;
  readonly onPermissionRequest?: AcpPermissionHandler;
  readonly discoverModelsViaProbe?: boolean;
  readonly probeCwd?: string;
  readonly requestTimeoutMs?: number;
}
