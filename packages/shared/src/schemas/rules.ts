import { z } from 'zod';
import { TASK_TYPES } from '../constants.js';
import {
  CostTierSchema,
  ModelQuotaSnapshotSchema,
  QuotaUnitSchema,
} from './quota.js';

export const TaskTypeSchema = z.enum(TASK_TYPES);
export type TaskType = z.infer<typeof TaskTypeSchema>;

export const ApprovalModeSchema = z.enum(['manual', 'auto']);
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

const BaseRuleFields = {
  id: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  description: z.string().optional(),
};

export const QuotaFloorRuleSchema = z.object({
  ...BaseRuleFields,
  kind: z.literal('quota_floor'),
  providerId: z.string().min(1).optional(),
  unit: QuotaUnitSchema,
  minRemaining: z.number().nonnegative(),
  action: z.enum(['disable', 'warn_and_fallback']).default('disable'),
  fallbackModelIds: z.array(z.string().min(1)).default([]),
});
export type QuotaFloorRule = z.infer<typeof QuotaFloorRuleSchema>;

export const TaskTypeCostCapRuleSchema = z.object({
  ...BaseRuleFields,
  kind: z.literal('task_type_cost_cap'),
  taskTypes: z.array(TaskTypeSchema).min(1),
  maxCostTier: CostTierSchema,
});
export type TaskTypeCostCapRule = z.infer<typeof TaskTypeCostCapRuleSchema>;

export const TaskBudgetCapRuleSchema = z.object({
  ...BaseRuleFields,
  kind: z.literal('task_budget_cap'),
  maxCostPerTask: z.number().positive(),
  currency: z.enum(['CNY', 'USD']).default('CNY'),
  maxTurns: z.number().int().positive().optional(),
});
export type TaskBudgetCapRule = z.infer<typeof TaskBudgetCapRuleSchema>;

export const ProviderBlocklistRuleSchema = z.object({
  ...BaseRuleFields,
  kind: z.literal('provider_blocklist'),
  providerIds: z.array(z.string().min(1)).default([]),
  modelIds: z.array(z.string().min(1)).default([]),
  reason: z.string().min(1),
});
export type ProviderBlocklistRule = z.infer<typeof ProviderBlocklistRuleSchema>;

export const FallbackChainRuleSchema = z.object({
  ...BaseRuleFields,
  kind: z.literal('fallback_chain'),
  taskTypes: z.array(TaskTypeSchema).optional(),
  orderedModelIds: z.array(z.string().min(1)).min(1),
});
export type FallbackChainRule = z.infer<typeof FallbackChainRuleSchema>;

export const RoutingRuleSchema = z.discriminatedUnion('kind', [
  QuotaFloorRuleSchema,
  TaskTypeCostCapRuleSchema,
  TaskBudgetCapRuleSchema,
  ProviderBlocklistRuleSchema,
  FallbackChainRuleSchema,
]);
export type RoutingRule = z.infer<typeof RoutingRuleSchema>;

export const RuleViolationSchema = z.object({
  ruleId: z.string().min(1),
  ruleName: z.string().min(1),
  reason: z.string().min(1),
});
export type RuleViolation = z.infer<typeof RuleViolationSchema>;

export const FilteredModelDecisionSchema = z.object({
  snapshot: ModelQuotaSnapshotSchema,
  allowed: z.boolean(),
  blockedByRules: z.array(RuleViolationSchema).default([]),
  warnings: z.array(z.string()).default([]),
});
export type FilteredModelDecision = z.infer<typeof FilteredModelDecisionSchema>;
