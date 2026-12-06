import { z } from 'zod';
import { CAPABILITY_TAGS, COST_TIERS } from '../constants.js';

export const AvailabilityStatusSchema = z.enum([
  'ok',
  'throttled',
  'exhausted',
  'offline',
  'unknown',
]);
export type AvailabilityStatus = z.infer<typeof AvailabilityStatusSchema>;

export const QuotaSourceSchema = z.enum([
  'provider_api',
  'agent_native',
  'local_budget',
]);
export type QuotaSource = z.infer<typeof QuotaSourceSchema>;

export const QuotaUnitSchema = z.enum([
  'CNY',
  'USD',
  'credits',
  'tokens',
  'requests',
]);
export type QuotaUnit = z.infer<typeof QuotaUnitSchema>;

export const CostTierSchema = z.enum(COST_TIERS);
export type CostTier = z.infer<typeof CostTierSchema>;

export const QualityTierSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
]);
export type QualityTier = z.infer<typeof QualityTierSchema>;

export const CapabilityTagSchema = z.union([
  z.enum(CAPABILITY_TAGS),
  z.string().min(1),
]);
export type CapabilityTag = z.infer<typeof CapabilityTagSchema>;

export const ModelCapabilitiesSchema = z.object({
  tags: z.array(CapabilityTagSchema),
  costTier: CostTierSchema,
  qualityTier: QualityTierSchema,
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  supportsTools: z.boolean().optional(),
  supportsVision: z.boolean().optional(),
});
export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;

export const QuotaInfoSchema = z.object({
  source: QuotaSourceSchema,
  remainingAmount: z.number().nonnegative().optional(),
  unit: QuotaUnitSchema,
  resetWindow: z.string().min(1).optional(),
  creditMultiplier: z.number().nonnegative().optional(),
  note: z.string().optional(),
  refreshedAt: z.string().datetime({ offset: true }),
});
export type QuotaInfo = z.infer<typeof QuotaInfoSchema>;

export const LocalBudgetSchema = z.object({
  dailyUsedCost: z.number().nonnegative(),
  dailyLimitCost: z.number().nonnegative().optional(),
  monthlyUsedCost: z.number().nonnegative(),
  monthlyLimitCost: z.number().nonnegative().optional(),
  currency: z.enum(['CNY', 'USD']).default('CNY'),
});
export type LocalBudget = z.infer<typeof LocalBudgetSchema>;

export const ModelQuotaSnapshotSchema = z.object({
  workerId: z.string().min(1),
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  displayName: z.string().min(1),
  availability: AvailabilityStatusSchema,
  quota: QuotaInfoSchema,
  localBudget: LocalBudgetSchema,
  capabilities: ModelCapabilitiesSchema,
});
export type ModelQuotaSnapshot = z.infer<typeof ModelQuotaSnapshotSchema>;

export const ModelCapabilityProfileSchema = z.object({
  workerId: z.string().min(1),
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  displayName: z.string().min(1).optional(),
  capabilities: ModelCapabilitiesSchema,
  enabled: z.boolean().default(true),
  priority: z.number().int().default(0),
  notes: z.string().optional(),
  updatedAt: z.string().datetime({ offset: true }),
});
export type ModelCapabilityProfile = z.infer<typeof ModelCapabilityProfileSchema>;
