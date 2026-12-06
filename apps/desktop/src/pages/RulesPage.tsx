import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Cpu,
  Edit3,
  Plus,
  Search,
  Shield,
  Sparkles,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import {
  CostTierBadge,
  Dialog,
  EmptyState,
  InlineConfirmButton,
  ToneBadge,
} from '../components/ui';
import { useDaemon } from '../context/DaemonContext';
import { formatCost, getRuleKindLabel } from '../lib/format';
import {
  UI_CAPABILITY_TAGS,
  UI_COST_TIERS,
  UI_QUOTA_UNITS,
  UI_TASK_TYPES,
  type BudgetPolicyRecord,
  type BudgetScopeType,
  type CostTier,
  type ModelCapabilityProfile,
  type QualityTier,
  type QuotaUnit,
  type RoutingRule,
  type TaskType,
} from '../lib/types';

type SubTab = 'rules' | 'profiles' | 'budgets';

function summarizeRule(rule: RoutingRule): string {
  switch (rule.kind) {
    case 'quota_floor':
      return `${rule.providerId ? `渠道 ${rule.providerId}` : '所有渠道'} 余量 < ${rule.minRemaining} ${rule.unit} → ${rule.action === 'disable' ? '禁用模型' : '告警并降级'}${rule.fallbackModelIds.length ? ` (降级: ${rule.fallbackModelIds.join(' → ')})` : ''}`;
    case 'task_type_cost_cap':
      return `任务 [${rule.taskTypes.join(', ')}] 最高允许成本等级: ${rule.maxCostTier.toUpperCase()}`;
    case 'task_budget_cap':
      return `单任务费用上限 ${formatCost(rule.maxCostPerTask, rule.currency)}${rule.maxTurns ? ` · 最多 ${rule.maxTurns} 轮` : ''}`;
    case 'provider_blocklist':
      return `屏蔽渠道 [${rule.providerIds.join(', ') || '无'}] / 模型 [${rule.modelIds.join(', ') || '无'}] · 原因: ${rule.reason}`;
    case 'fallback_chain':
      return `${rule.taskTypes?.length ? `[${rule.taskTypes.join(', ')}] ` : '全局 '}降级顺序: ${rule.orderedModelIds.join(' → ')}`;
  }
}

export function RulesPage() {
  const {
    api,
    rules,
    profiles,
    budgets,
    quotasData,
    refreshRulesAndProfiles,
    refreshQuotas,
    notify,
  } = useDaemon();

  const [subTab, setSubTab] = useState<SubTab>('rules');
  const [presetsOpen, setPresetsOpen] = useState(true);
  const [discoveredOpen, setDiscoveredOpen] = useState(true);
  const [discoveredQuery, setDiscoveredQuery] = useState('');

  // Editor modals
  const [editingRule, setEditingRule] = useState<RoutingRule | null>(null);
  const [ruleModalOpen, setRuleModalOpen] = useState(false);

  const [editingProfile, setEditingProfile] =
    useState<ModelCapabilityProfile | null>(null);
  const [profileModalOpen, setProfileModalOpen] = useState(false);

  const [editingBudget, setEditingBudget] =
    useState<BudgetPolicyRecord | null>(null);
  const [budgetModalOpen, setBudgetModalOpen] = useState(false);

  const discoveredModels = useMemo(
    () => quotasData?.models.map((m) => m.snapshot) ?? [],
    [quotasData],
  );

  const filteredDiscovered = useMemo(() => {
    const q = discoveredQuery.trim().toLowerCase();
    if (!q) return discoveredModels.slice(0, 18);
    return discoveredModels
      .filter((m) =>
        `${m.modelId} ${m.providerId} ${m.workerId}`.toLowerCase().includes(q),
      )
      .slice(0, 24);
  }, [discoveredModels, discoveredQuery]);

  const allModelIds = useMemo(
    () => [...new Set(discoveredModels.map((m) => m.modelId))].sort(),
    [discoveredModels],
  );

  const allProviderIds = useMemo(
    () => [...new Set(discoveredModels.map((m) => m.providerId))].sort(),
    [discoveredModels],
  );

  const handleToggleRule = async (rule: RoutingRule) => {
    if (!api) return;
    try {
      await api.upsertRule({ ...rule, enabled: !rule.enabled });
      await Promise.all([refreshRulesAndProfiles(), refreshQuotas()]);
      notify(
        'success',
        rule.enabled ? '规则已暂停' : '规则已启用',
        rule.name,
      );
    } catch (err) {
      notify(
        'error',
        '更新规则失败',
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  const handleDeleteRule = async (rule: RoutingRule) => {
    if (!api) return;
    try {
      await api.deleteRule(rule.id);
      await Promise.all([refreshRulesAndProfiles(), refreshQuotas()]);
      notify('info', '已删除规则', rule.name);
    } catch (err) {
      notify(
        'error',
        '删除规则失败',
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  const handleApplyPreset = async (preset: RoutingRule) => {
    if (!api) return;
    try {
      await api.upsertRule(preset);
      await Promise.all([refreshRulesAndProfiles(), refreshQuotas()]);
      notify('success', '已添加推荐硬规则', preset.name);
    } catch (err) {
      notify(
        'error',
        '添加预设失败',
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  const handleDeleteProfile = async (p: ModelCapabilityProfile) => {
    if (!api) return;
    try {
      await api.deleteProfile(p.workerId, p.providerId, p.modelId);
      await Promise.all([refreshRulesAndProfiles(), refreshQuotas()]);
      notify('info', '已还原默认画像', `${p.providerId}/${p.modelId}`);
    } catch (err) {
      notify(
        'error',
        '删除画像失败',
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  const handleToggleBudget = async (b: BudgetPolicyRecord) => {
    if (!api) return;
    try {
      await api.upsertBudget(b.id, {
        scopeType: b.scopeType,
        scopeKey: b.scopeKey,
        ...(b.dailyLimitCost !== undefined
          ? { dailyLimitCost: b.dailyLimitCost }
          : {}),
        ...(b.monthlyLimitCost !== undefined
          ? { monthlyLimitCost: b.monthlyLimitCost }
          : {}),
        currency: b.currency,
        enabled: !b.enabled,
      });
      await Promise.all([refreshRulesAndProfiles(), refreshQuotas()]);
      notify(
        'success',
        b.enabled ? '预算红线已停用' : '预算红线已启用',
        b.scopeKey,
      );
    } catch (err) {
      notify(
        'error',
        '更新预算失败',
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  const handleDeleteBudget = async (b: BudgetPolicyRecord) => {
    if (!api) return;
    try {
      await api.deleteBudget(b.id);
      await Promise.all([refreshRulesAndProfiles(), refreshQuotas()]);
      notify('info', '已删除预算策略', b.scopeKey);
    } catch (err) {
      notify(
        'error',
        '删除预算失败',
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  return (
    <div className="space-y-4">
      {/* Header & Subtab Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--color-foreground)]">
            能力画像、路由硬规则与预算
          </h1>
          <p className="mt-0.5 text-xs text-[var(--color-muted-foreground)]">
            Daemon 在任务派发与审批阶段强制执行硬规则，主 Agent 不可绕过
          </p>
        </div>

        <div className="am-segmented" role="tablist" aria-label="规则配置分区">
          {(
            [
              { id: 'rules', label: '路由硬规则', count: rules.length, icon: Shield },
              {
                id: 'profiles',
                label: '模型画像',
                count: profiles.length,
                icon: Cpu,
              },
              {
                id: 'budgets',
                label: '预算红线',
                count: budgets.length,
                icon: Wallet,
              },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            const active = subTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setSubTab(t.id)}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors ${
                  active
                    ? 'border-[var(--color-info-border)] bg-[var(--color-info-bg)] text-[var(--color-info)]'
                    : 'border-transparent text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]'
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t.label}</span>
                <span className="font-mono text-[10.5px] opacity-80 tabular-nums">
                  {t.count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* SUBTAB 1: ROUTING RULES */}
      {subTab === 'rules' ? (
        <div className="space-y-3.5">
          {/* Action + Collapsible Quick Presets */}
          <div className="am-panel rounded-xl p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <button
                type="button"
                aria-expanded={presetsOpen}
                onClick={() => setPresetsOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--color-secondary-foreground)] hover:text-[var(--color-foreground)]"
              >
                {presetsOpen ? (
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <Sparkles
                  className="h-3.5 w-3.5 text-[var(--color-warn)]"
                  aria-hidden="true"
                />
                一键推荐硬规则预设
              </button>

              <button
                type="button"
                onClick={() => {
                  setEditingRule(null);
                  setRuleModalOpen(true);
                }}
                className="am-btn am-btn-primary h-8 px-3.5"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                新建路由规则
              </button>
            </div>

            {presetsOpen ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-[var(--color-border-subtle)] pt-2.5">
                <button
                  type="button"
                  onClick={() =>
                    void handleApplyPreset({
                      id: 'preset-low-cost-test-docs',
                      name: '单测/文档/Lint 强制低价模型',
                      enabled: true,
                      kind: 'task_type_cost_cap',
                      taskTypes: ['unit-test', 'docs', 'lint'],
                      maxCostTier: 'low',
                    })
                  }
                  className="am-btn am-btn-secondary h-7 px-2.5 text-[11.5px]"
                >
                  + 单测 / 文档限低价
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void handleApplyPreset({
                      id: 'preset-task-cap-5cny',
                      name: '单任务预算封顶 ¥5 / 20 轮',
                      enabled: true,
                      kind: 'task_budget_cap',
                      maxCostPerTask: 5,
                      currency: 'CNY',
                      maxTurns: 20,
                    })
                  }
                  className="am-btn am-btn-secondary h-7 px-2.5 text-[11.5px]"
                >
                  + 单任务封顶 ¥5 / 20 轮
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void handleApplyPreset({
                      id: 'preset-quota-floor-cny',
                      name: '余额低于 ¥2 自动告警降级',
                      enabled: true,
                      kind: 'quota_floor',
                      unit: 'CNY',
                      minRemaining: 2,
                      action: 'warn_and_fallback',
                      fallbackModelIds: allModelIds.slice(0, 2),
                    })
                  }
                  className="am-btn am-btn-secondary h-7 px-2.5 text-[11.5px]"
                >
                  + 余额不足降级守卫
                </button>
              </div>
            ) : null}
          </div>

          {rules.length === 0 ? (
            <EmptyState
              icon={<Shield className="h-4 w-4" aria-hidden="true" />}
              title="尚未配置任何路由硬规则"
              description="硬规则会在 Daemon 层拦截超预算或违规模型派发。可点击上方推荐预设快速启用，或自定义新建规则。"
              action={
                <button
                  type="button"
                  onClick={() => {
                    setEditingRule(null);
                    setRuleModalOpen(true);
                  }}
                  className="am-btn am-btn-primary h-8 px-3.5"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  新建首条路由规则
                </button>
              }
            />
          ) : (
            <div className="space-y-2">
              {rules.map((rule) => (
                <div
                  key={rule.id}
                  className={`am-panel am-panel-hover flex flex-wrap items-center justify-between gap-4 rounded-xl p-3.5 ${
                    !rule.enabled ? 'opacity-65' : ''
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <ToneBadge tone="info" className="text-[10.5px]">
                        {getRuleKindLabel(rule.kind)}
                      </ToneBadge>
                      <h3 className="text-[13px] font-semibold text-[var(--color-foreground)]">
                        {rule.name}
                      </h3>
                      <span className="font-mono text-[11px] text-[var(--color-muted-foreground)]">
                        #{rule.id}
                      </span>
                    </div>
                    <p className="mt-1.5 text-xs text-[var(--color-secondary-foreground)]">
                      {summarizeRule(rule)}
                    </p>
                    {rule.description ? (
                      <p className="mt-1 text-[11.5px] text-[var(--color-muted-foreground)]">
                        {rule.description}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      aria-pressed={rule.enabled}
                      onClick={() => void handleToggleRule(rule)}
                      className={`am-btn h-7 px-2.5 text-[11px] ${
                        rule.enabled
                          ? 'border-[var(--color-success-border)] bg-[var(--color-success-bg)] text-[var(--color-success)] hover:bg-emerald-500/20'
                          : 'am-btn-secondary text-[var(--color-muted-foreground)]'
                      }`}
                    >
                      {rule.enabled ? '已启用' : '已暂停'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingRule(rule);
                        setRuleModalOpen(true);
                      }}
                      aria-label={`编辑规则 ${rule.name}`}
                      title={`编辑规则 ${rule.name}`}
                      className="am-btn am-btn-secondary h-7 w-7 p-0"
                    >
                      <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <InlineConfirmButton
                      onConfirm={() => handleDeleteRule(rule)}
                      triggerLabel="删除"
                      confirmLabel="确认删除"
                      ariaLabel={`删除规则 ${rule.name}`}
                      compactIconOnly
                      icon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {/* SUBTAB 2: MODEL CAPABILITY PROFILES */}
      {subTab === 'profiles' ? (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-[var(--color-muted-foreground)]">
              覆盖自动推断的模型能力标签、成本等级与质量评分；未覆盖模型沿用 Adapter 探测画像。
            </p>
            <button
              type="button"
              onClick={() => {
                setEditingProfile(null);
                setProfileModalOpen(true);
              }}
              className="am-btn am-btn-primary h-8 px-3.5"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              自定义模型画像
            </button>
          </div>

          {profiles.length === 0 ? (
            <EmptyState
              compact
              icon={<Cpu className="h-4 w-4" aria-hidden="true" />}
              title="暂无自定义模型画像覆写"
              description="当前全部模型使用 Adapter 自动推断的能力画像；可从下方实时探测模型列表中一键覆写。"
            />
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {profiles.map((p) => (
                <div
                  key={`${p.workerId}::${p.providerId}::${p.modelId}`}
                  className={`am-panel am-panel-hover rounded-xl p-3.5 ${
                    !p.enabled ? 'opacity-65' : ''
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[13px] font-semibold text-[var(--color-foreground)]">
                          {p.modelId}
                        </span>
                        <CostTierBadge tier={p.capabilities.costTier} />
                        <span className="font-mono text-[11px] font-semibold text-[var(--color-success)]">
                          Q{p.capabilities.qualityTier}
                        </span>
                      </div>
                      <p className="mt-1 font-mono text-[11px] text-[var(--color-muted-foreground)]">
                        {p.workerId} / {p.providerId} · priority {p.priority}
                        {!p.enabled ? ' · 已禁用' : ''}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingProfile(p);
                          setProfileModalOpen(true);
                        }}
                        aria-label={`编辑画像 ${p.modelId}`}
                        title={`编辑画像 ${p.modelId}`}
                        className="am-btn am-btn-secondary h-7 w-7 p-0"
                      >
                        <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <InlineConfirmButton
                        onConfirm={() => handleDeleteProfile(p)}
                        triggerLabel="还原"
                        confirmLabel="确认还原"
                        ariaLabel={`还原默认画像 ${p.modelId}`}
                        compactIconOnly
                        icon={
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        }
                      />
                    </div>
                  </div>
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {p.capabilities.tags.map((tag) => (
                      <span
                        key={tag}
                        className="rounded border border-[var(--color-border-subtle)] bg-[var(--color-inset)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--color-secondary-foreground)]"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                  {p.notes ? (
                    <p className="mt-2 text-[11.5px] text-[var(--color-muted-foreground)]">
                      {p.notes}
                    </p>
                  ) : null}
                </div>
              ))}
            </div>
          )}

          {/* Collapsible Discovered Live Models Override Directory */}
          <div className="am-panel rounded-xl p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <button
                type="button"
                aria-expanded={discoveredOpen}
                onClick={() => setDiscoveredOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--color-foreground)]"
              >
                {discoveredOpen ? (
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                从实时探测模型一键创建 / 覆写画像（{discoveredModels.length}）
              </button>

              {discoveredOpen && discoveredModels.length > 0 ? (
                <div className="relative w-52">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--color-muted-foreground)]"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={discoveredQuery}
                    onChange={(e) => setDiscoveredQuery(e.target.value)}
                    placeholder="过滤探测模型..."
                    aria-label="过滤实时探测模型"
                    className="am-input h-7 py-1 pr-6 pl-7.5 text-[11.5px]"
                  />
                  {discoveredQuery ? (
                    <button
                      type="button"
                      onClick={() => setDiscoveredQuery('')}
                      aria-label="清除过滤"
                      className="absolute top-1/2 right-1.5 -translate-y-1/2 text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>

            {discoveredOpen ? (
              filteredDiscovered.length === 0 ? (
                <p className="mt-3 text-xs text-[var(--color-muted-foreground)]">
                  未匹配到已探测模型。
                </p>
              ) : (
                <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {filteredDiscovered.map((m) => (
                    <div
                      key={`${m.workerId}::${m.providerId}::${m.modelId}`}
                      className="am-inset flex items-center justify-between gap-2 rounded-lg px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono text-xs text-[var(--color-foreground)]">
                          {m.modelId}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[var(--color-muted-foreground)]">
                          <span className="truncate font-mono">
                            {m.providerId}
                          </span>
                          <CostTierBadge tier={m.capabilities.costTier} />
                          <span className="font-mono">
                            Q{m.capabilities.qualityTier}
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingProfile({
                            workerId: m.workerId,
                            providerId: m.providerId,
                            modelId: m.modelId,
                            displayName: m.displayName,
                            capabilities: m.capabilities,
                            enabled: true,
                            priority: 0,
                            updatedAt: new Date().toISOString(),
                          });
                          setProfileModalOpen(true);
                        }}
                        className="am-btn am-btn-secondary h-7 shrink-0 px-2.5 text-[11px] text-[var(--color-info)]"
                      >
                        覆写画像
                      </button>
                    </div>
                  ))}
                </div>
              )
            ) : null}
          </div>
        </div>
      ) : null}

      {/* SUBTAB 3: LOCAL BUDGETS */}
      {subTab === 'budgets' ? (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-[var(--color-muted-foreground)]">
              生效优先级：单模型 (<code className="font-mono">model</code>) &gt; 渠道 (
              <code className="font-mono">provider</code>) &gt; 副 Agent (
              <code className="font-mono">worker</code>) &gt; 全局 (
              <code className="font-mono">global</code>)
            </p>
            <button
              type="button"
              onClick={() => {
                setEditingBudget(null);
                setBudgetModalOpen(true);
              }}
              className="am-btn am-btn-primary h-8 px-3.5"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              新增预算红线
            </button>
          </div>

          {budgets.length === 0 ? (
            <EmptyState
              icon={<Wallet className="h-4 w-4" aria-hidden="true" />}
              title="尚未配置本地预算策略"
              description="建议先添加一个 global 作用域的日/月费用上限，防止多 Agent 并行执行超支。"
              action={
                <button
                  type="button"
                  onClick={() => {
                    setEditingBudget(null);
                    setBudgetModalOpen(true);
                  }}
                  className="am-btn am-btn-primary h-8 px-3.5"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  新增全局预算红线
                </button>
              }
            />
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {budgets.map((b) => (
                <div
                  key={b.id}
                  className={`am-panel am-panel-hover flex items-center justify-between gap-3 rounded-xl p-3.5 ${
                    !b.enabled ? 'opacity-65' : ''
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <ToneBadge
                        tone="info"
                        className="font-mono text-[10px] uppercase"
                      >
                        {b.scopeType}
                      </ToneBadge>
                      <span className="truncate font-mono text-[13px] font-semibold text-[var(--color-foreground)]">
                        {b.scopeKey}
                      </span>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-3 font-mono text-xs text-[var(--color-secondary-foreground)] tabular-nums">
                      <span>
                        日上限：
                        {b.dailyLimitCost !== undefined
                          ? formatCost(b.dailyLimitCost, b.currency)
                          : '未限'}
                      </span>
                      <span>
                        月上限：
                        {b.monthlyLimitCost !== undefined
                          ? formatCost(b.monthlyLimitCost, b.currency)
                          : '未限'}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      aria-pressed={b.enabled}
                      onClick={() => void handleToggleBudget(b)}
                      className={`am-btn h-7 px-2.5 text-[11px] ${
                        b.enabled
                          ? 'border-[var(--color-success-border)] bg-[var(--color-success-bg)] text-[var(--color-success)]'
                          : 'am-btn-secondary text-[var(--color-muted-foreground)]'
                      }`}
                    >
                      {b.enabled ? '已启用' : '已停用'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingBudget(b);
                        setBudgetModalOpen(true);
                      }}
                      aria-label={`编辑预算 ${b.scopeKey}`}
                      title={`编辑预算 ${b.scopeKey}`}
                      className="am-btn am-btn-secondary h-7 w-7 p-0"
                    >
                      <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <InlineConfirmButton
                      onConfirm={() => handleDeleteBudget(b)}
                      triggerLabel="删除"
                      confirmLabel="确认删除"
                      ariaLabel={`删除预算 ${b.scopeKey}`}
                      compactIconOnly
                      icon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {/* ACCESSIBLE EDITOR DIALOGS */}
      <RuleEditorModal
        open={ruleModalOpen}
        initial={editingRule}
        allModelIds={allModelIds}
        allProviderIds={allProviderIds}
        onClose={() => setRuleModalOpen(false)}
        onSave={async (rule) => {
          if (!api) return;
          await api.upsertRule(rule);
          await Promise.all([refreshRulesAndProfiles(), refreshQuotas()]);
          notify('success', '路由规则已保存', rule.name);
          setRuleModalOpen(false);
        }}
      />

      <ProfileEditorModal
        open={profileModalOpen}
        initial={editingProfile}
        onClose={() => setProfileModalOpen(false)}
        onSave={async (profile) => {
          if (!api) return;
          await api.upsertProfile(profile);
          await Promise.all([refreshRulesAndProfiles(), refreshQuotas()]);
          notify(
            'success',
            '模型画像已保存',
            `${profile.providerId}/${profile.modelId}`,
          );
          setProfileModalOpen(false);
        }}
      />

      <BudgetEditorModal
        open={budgetModalOpen}
        initial={editingBudget}
        onClose={() => setBudgetModalOpen(false)}
        onSave={async (id, input) => {
          if (!api) return;
          await api.upsertBudget(id, input);
          await Promise.all([refreshRulesAndProfiles(), refreshQuotas()]);
          notify(
            'success',
            '预算红线已保存',
            `${input.scopeType}: ${input.scopeKey}`,
          );
          setBudgetModalOpen(false);
        }}
      />
    </div>
  );
}

/* ============================================================================
 * Rule Editor Modal (supports all 5 RoutingRule kinds)
 * ========================================================================== */

function RuleEditorModal({
  open,
  initial,
  allModelIds,
  allProviderIds,
  onClose,
  onSave,
}: {
  readonly open: boolean;
  readonly initial: RoutingRule | null;
  readonly allModelIds: readonly string[];
  readonly allProviderIds: readonly string[];
  readonly onClose: () => void;
  readonly onSave: (rule: RoutingRule) => Promise<void>;
}) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [kind, setKind] = useState<RoutingRule['kind']>('task_type_cost_cap');

  const [qfProviderId, setQfProviderId] = useState('');
  const [qfUnit, setQfUnit] = useState<QuotaUnit>('CNY');
  const [qfMin, setQfMin] = useState('2');
  const [qfAction, setQfAction] = useState<'disable' | 'warn_and_fallback'>(
    'warn_and_fallback',
  );
  const [qfFallbacks, setQfFallbacks] = useState('');

  const [capTaskTypes, setCapTaskTypes] = useState<TaskType[]>([
    'unit-test',
    'docs',
  ]);
  const [maxCostTier, setMaxCostTier] = useState<CostTier>('low');

  const [maxCostPerTask, setMaxCostPerTask] = useState('5');
  const [budgetCurrency, setBudgetCurrency] = useState<'CNY' | 'USD'>('CNY');
  const [maxTurns, setMaxTurns] = useState('20');

  const [blockProviders, setBlockProviders] = useState('');
  const [blockModels, setBlockModels] = useState('');
  const [blockReason, setBlockReason] = useState('成本或稳定性受限');

  const [fbTaskTypes, setFbTaskTypes] = useState<TaskType[]>([]);
  const [fbModels, setFbModels] = useState<string[]>([]);
  const [fbCustomModel, setFbCustomModel] = useState('');

  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setId(initial?.id ?? `rule-${Date.now().toString(36)}`);
    setName(initial?.name ?? '');
    setDescription(initial?.description ?? '');
    setEnabled(initial?.enabled ?? true);
    setKind(initial?.kind ?? 'task_type_cost_cap');

    setQfProviderId(
      initial?.kind === 'quota_floor' ? (initial.providerId ?? '') : '',
    );
    setQfUnit(initial?.kind === 'quota_floor' ? initial.unit : 'CNY');
    setQfMin(
      initial?.kind === 'quota_floor' ? String(initial.minRemaining) : '2',
    );
    setQfAction(
      initial?.kind === 'quota_floor' ? initial.action : 'warn_and_fallback',
    );
    setQfFallbacks(
      initial?.kind === 'quota_floor' ? initial.fallbackModelIds.join(', ') : '',
    );

    setCapTaskTypes(
      initial?.kind === 'task_type_cost_cap'
        ? [...initial.taskTypes]
        : ['unit-test', 'docs'],
    );
    setMaxCostTier(
      initial?.kind === 'task_type_cost_cap' ? initial.maxCostTier : 'low',
    );

    setMaxCostPerTask(
      initial?.kind === 'task_budget_cap' ? String(initial.maxCostPerTask) : '5',
    );
    setBudgetCurrency(
      initial?.kind === 'task_budget_cap' ? initial.currency : 'CNY',
    );
    setMaxTurns(
      initial?.kind === 'task_budget_cap' && initial.maxTurns
        ? String(initial.maxTurns)
        : '20',
    );

    setBlockProviders(
      initial?.kind === 'provider_blocklist'
        ? initial.providerIds.join(', ')
        : '',
    );
    setBlockModels(
      initial?.kind === 'provider_blocklist' ? initial.modelIds.join(', ') : '',
    );
    setBlockReason(
      initial?.kind === 'provider_blocklist'
        ? initial.reason
        : '成本或稳定性受限',
    );

    setFbTaskTypes(
      initial?.kind === 'fallback_chain' && initial.taskTypes
        ? [...initial.taskTypes]
        : [],
    );
    setFbModels(
      initial?.kind === 'fallback_chain'
        ? [...initial.orderedModelIds]
        : allModelIds.slice(0, 2),
    );
    setFbCustomModel('');
  }, [open, initial, allModelIds]);

  const toggleTaskType = (
    list: TaskType[],
    setList: (next: TaskType[]) => void,
    t: TaskType,
  ) => {
    setList(list.includes(t) ? list.filter((x) => x !== t) : [...list, t]);
  };

  const moveFbModel = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= fbModels.length) return;
    const copy = [...fbModels];
    const tmp = copy[idx]!;
    copy[idx] = copy[target]!;
    copy[target] = tmp;
    setFbModels(copy);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmedId = id.trim();
    const trimmedName = name.trim();
    if (!trimmedId || !trimmedName) {
      setError('规则 ID 与名称不能为空');
      return;
    }

    const base = {
      id: trimmedId,
      name: trimmedName,
      enabled,
      ...(description.trim() ? { description: description.trim() } : {}),
    };

    let rule: RoutingRule;
    if (kind === 'quota_floor') {
      const min = Number(qfMin);
      if (!Number.isFinite(min) || min < 0) {
        setError('最低余量阈值必须是非负数字');
        return;
      }
      rule = {
        ...base,
        kind: 'quota_floor',
        ...(qfProviderId.trim() ? { providerId: qfProviderId.trim() } : {}),
        unit: qfUnit,
        minRemaining: min,
        action: qfAction,
        fallbackModelIds: qfFallbacks
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      };
    } else if (kind === 'task_type_cost_cap') {
      if (capTaskTypes.length === 0) {
        setError('请至少选择 1 个任务类型');
        return;
      }
      rule = {
        ...base,
        kind: 'task_type_cost_cap',
        taskTypes: capTaskTypes,
        maxCostTier,
      };
    } else if (kind === 'task_budget_cap') {
      const cap = Number(maxCostPerTask);
      if (!Number.isFinite(cap) || cap <= 0) {
        setError('单任务费用上限必须大于 0');
        return;
      }
      const turns = maxTurns.trim() ? Number.parseInt(maxTurns, 10) : undefined;
      if (turns !== undefined && (!Number.isInteger(turns) || turns <= 0)) {
        setError('最大轮数必须是正整数');
        return;
      }
      rule = {
        ...base,
        kind: 'task_budget_cap',
        maxCostPerTask: cap,
        currency: budgetCurrency,
        ...(turns !== undefined ? { maxTurns: turns } : {}),
      };
    } else if (kind === 'provider_blocklist') {
      const pIds = blockProviders
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const mIds = blockModels
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (pIds.length === 0 && mIds.length === 0) {
        setError('请至少填写 1 个屏蔽渠道或模型 ID');
        return;
      }
      if (!blockReason.trim()) {
        setError('请填写屏蔽原因');
        return;
      }
      rule = {
        ...base,
        kind: 'provider_blocklist',
        providerIds: pIds,
        modelIds: mIds,
        reason: blockReason.trim(),
      };
    } else {
      if (fbModels.length === 0) {
        setError('降级链至少需要 1 个模型');
        return;
      }
      rule = {
        ...base,
        kind: 'fallback_chain',
        ...(fbTaskTypes.length > 0 ? { taskTypes: fbTaskTypes } : {}),
        orderedModelIds: fbModels,
      };
    }

    setSaving(true);
    try {
      await onSave(rule);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={saving ? undefined : onClose}
      closable={!saving}
      title={initial ? '编辑路由硬规则' : '新建路由硬规则'}
      subtitle="Daemon 调度硬约束，保存后立即在模型矩阵与审批门禁中生效"
      maxWidthClass="max-w-xl"
    >
      <form onSubmit={handleSubmit} className="space-y-3.5 text-xs" noValidate>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="rule-name"
              className="mb-1 block text-[11.5px] font-medium text-[var(--color-secondary-foreground)]"
            >
              规则名称 *
            </label>
            <input
              id="rule-name"
              type="text"
              data-autofocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="如：单测任务强制使用低价模型"
              className="am-input h-8.5 px-3 text-xs"
            />
          </div>
          <div>
            <label
              htmlFor="rule-id"
              className="mb-1 block text-[11.5px] font-medium text-[var(--color-secondary-foreground)]"
            >
              规则 ID *
            </label>
            <input
              id="rule-id"
              type="text"
              value={id}
              disabled={Boolean(initial)}
              onChange={(e) => setId(e.target.value)}
              className="am-input h-8.5 px-3 font-mono text-xs disabled:opacity-55"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="rule-kind"
              className="mb-1 block text-[11.5px] font-medium text-[var(--color-secondary-foreground)]"
            >
              规则类型
            </label>
            <select
              id="rule-kind"
              value={kind}
              onChange={(e) => setKind(e.target.value as RoutingRule['kind'])}
              className="am-input h-8.5 px-3 text-xs"
            >
              <option value="task_type_cost_cap">
                任务类型限价 (task_type_cost_cap)
              </option>
              <option value="quota_floor">余额下限守卫 (quota_floor)</option>
              <option value="task_budget_cap">
                单任务预算封顶 (task_budget_cap)
              </option>
              <option value="provider_blocklist">
                渠道 / 模型屏蔽 (provider_blocklist)
              </option>
              <option value="fallback_chain">
                默认降级链 (fallback_chain)
              </option>
            </select>
          </div>
          <div className="flex items-end">
            <label className="am-inset flex h-8.5 w-full cursor-pointer items-center gap-2 rounded-lg px-3 text-xs text-[var(--color-secondary-foreground)]">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="accent-emerald-500"
              />
              立即启用此规则
            </label>
          </div>
        </div>

        {/* Dynamic Kind Fields */}
        {kind === 'task_type_cost_cap' ? (
          <div className="am-inset space-y-3 rounded-lg p-3.5">
            <div>
              <span className="mb-1.5 block text-[11.5px] font-medium text-[var(--color-secondary-foreground)]">
                适用任务类型 *
              </span>
              <div className="flex flex-wrap gap-1.5">
                {UI_TASK_TYPES.map((t) => {
                  const selected = capTaskTypes.includes(t);
                  return (
                    <button
                      key={t}
                      type="button"
                      aria-pressed={selected}
                      onClick={() =>
                        toggleTaskType(capTaskTypes, setCapTaskTypes, t)
                      }
                      className={`rounded-md border px-2.5 py-1 font-mono text-[11px] transition-colors ${
                        selected
                          ? 'border-[var(--color-info-border)] bg-[var(--color-info-bg)] text-[var(--color-info)]'
                          : 'border-[var(--color-border)] bg-[var(--color-card)] text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]'
                      }`}
                    >
                      {t}
                    </button>
                  );
                })}
              </div>
            </div>
            <div>
              <label
                htmlFor="rule-max-tier"
                className="mb-1 block text-[11.5px] font-medium text-[var(--color-secondary-foreground)]"
              >
                最高允许成本等级
              </label>
              <select
                id="rule-max-tier"
                value={maxCostTier}
                onChange={(e) => setMaxCostTier(e.target.value as CostTier)}
                className="am-input h-8.5 px-3 font-mono text-xs"
              >
                {UI_COST_TIERS.map((tier) => (
                  <option key={tier} value={tier}>
                    {tier.toUpperCase()}
                  </option>
                ))}
              </select>
            </div>
          </div>
        ) : null}

        {kind === 'quota_floor' ? (
          <div className="am-inset space-y-3 rounded-lg p-3.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label
                  htmlFor="qf-provider"
                  className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
                >
                  限定渠道（留空全部）
                </label>
                <input
                  id="qf-provider"
                  type="text"
                  list="provider-id-list"
                  value={qfProviderId}
                  onChange={(e) => setQfProviderId(e.target.value)}
                  placeholder="如 deepseek-api"
                  className="am-input h-8.5 px-2.5 font-mono text-xs"
                />
                <datalist id="provider-id-list">
                  {allProviderIds.map((p) => (
                    <option key={p} value={p} />
                  ))}
                </datalist>
              </div>
              <div>
                <label
                  htmlFor="qf-unit"
                  className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
                >
                  计费单位
                </label>
                <select
                  id="qf-unit"
                  value={qfUnit}
                  onChange={(e) => setQfUnit(e.target.value as QuotaUnit)}
                  className="am-input h-8.5 px-2.5 font-mono text-xs"
                >
                  {UI_QUOTA_UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label
                  htmlFor="qf-min"
                  className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
                >
                  最低余量阈值
                </label>
                <input
                  id="qf-min"
                  type="number"
                  step="0.1"
                  min="0"
                  value={qfMin}
                  onChange={(e) => setQfMin(e.target.value)}
                  className="am-input h-8.5 px-2.5 font-mono text-xs"
                />
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="qf-action"
                  className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
                >
                  触发动作
                </label>
                <select
                  id="qf-action"
                  value={qfAction}
                  onChange={(e) =>
                    setQfAction(
                      e.target.value as 'disable' | 'warn_and_fallback',
                    )
                  }
                  className="am-input h-8.5 px-2.5 text-xs"
                >
                  <option value="disable">硬禁用该渠道模型</option>
                  <option value="warn_and_fallback">警告并推荐降级模型</option>
                </select>
              </div>
              <div>
                <label
                  htmlFor="qf-fallbacks"
                  className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
                >
                  推荐降级模型（逗号分隔）
                </label>
                <input
                  id="qf-fallbacks"
                  type="text"
                  value={qfFallbacks}
                  onChange={(e) => setQfFallbacks(e.target.value)}
                  placeholder="deepseek-chat, free-coder"
                  className="am-input h-8.5 px-2.5 font-mono text-xs"
                />
              </div>
            </div>
          </div>
        ) : null}

        {kind === 'task_budget_cap' ? (
          <div className="am-inset grid grid-cols-1 gap-3 rounded-lg p-3.5 sm:grid-cols-3">
            <div>
              <label
                htmlFor="tbc-cost"
                className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
              >
                单任务费用封顶 *
              </label>
              <input
                id="tbc-cost"
                type="number"
                step="0.5"
                min="0.01"
                value={maxCostPerTask}
                onChange={(e) => setMaxCostPerTask(e.target.value)}
                className="am-input h-8.5 px-2.5 font-mono text-xs"
              />
            </div>
            <div>
              <label
                htmlFor="tbc-curr"
                className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
              >
                币种
              </label>
              <select
                id="tbc-curr"
                value={budgetCurrency}
                onChange={(e) =>
                  setBudgetCurrency(e.target.value as 'CNY' | 'USD')
                }
                className="am-input h-8.5 px-2.5 font-mono text-xs"
              >
                <option value="CNY">CNY (¥)</option>
                <option value="USD">USD ($)</option>
              </select>
            </div>
            <div>
              <label
                htmlFor="tbc-turns"
                className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
              >
                最大轮数（可选）
              </label>
              <input
                id="tbc-turns"
                type="number"
                min="1"
                value={maxTurns}
                onChange={(e) => setMaxTurns(e.target.value)}
                placeholder="20"
                className="am-input h-8.5 px-2.5 font-mono text-xs"
              />
            </div>
          </div>
        ) : null}

        {kind === 'provider_blocklist' ? (
          <div className="am-inset space-y-3 rounded-lg p-3.5">
            <div>
              <label
                htmlFor="blk-providers"
                className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
              >
                屏蔽渠道 ID（逗号分隔）
              </label>
              <input
                id="blk-providers"
                type="text"
                value={blockProviders}
                onChange={(e) => setBlockProviders(e.target.value)}
                placeholder="如 deepseek-api"
                className="am-input h-8.5 px-2.5 font-mono text-xs"
              />
            </div>
            <div>
              <label
                htmlFor="blk-models"
                className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
              >
                屏蔽模型 ID（逗号分隔）
              </label>
              <input
                id="blk-models"
                type="text"
                value={blockModels}
                onChange={(e) => setBlockModels(e.target.value)}
                placeholder="如 claude-opus-4"
                className="am-input h-8.5 px-2.5 font-mono text-xs"
              />
            </div>
            <div>
              <label
                htmlFor="blk-reason"
                className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
              >
                屏蔽原因 *
              </label>
              <input
                id="blk-reason"
                type="text"
                value={blockReason}
                onChange={(e) => setBlockReason(e.target.value)}
                className="am-input h-8.5 px-2.5 text-xs"
              />
            </div>
          </div>
        ) : null}

        {kind === 'fallback_chain' ? (
          <div className="am-inset space-y-3 rounded-lg p-3.5">
            <div>
              <span className="mb-1.5 block text-[11.5px] text-[var(--color-secondary-foreground)]">
                适用任务类型（留空表示全局默认降级链）
              </span>
              <div className="flex flex-wrap gap-1.5">
                {UI_TASK_TYPES.map((t) => {
                  const selected = fbTaskTypes.includes(t);
                  return (
                    <button
                      key={t}
                      type="button"
                      aria-pressed={selected}
                      onClick={() =>
                        toggleTaskType(fbTaskTypes, setFbTaskTypes, t)
                      }
                      className={`rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors ${
                        selected
                          ? 'border-[var(--color-info-border)] bg-[var(--color-info-bg)] text-[var(--color-info)]'
                          : 'border-[var(--color-border)] bg-[var(--color-card)] text-[var(--color-muted-foreground)]'
                      }`}
                    >
                      {t}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <span className="mb-1.5 block text-[11.5px] text-[var(--color-secondary-foreground)]">
                有序降级模型列表
              </span>
              <div className="space-y-1.5">
                {fbModels.map((m, idx) => (
                  <div
                    key={`${m}-${idx}`}
                    className="flex items-center justify-between gap-2 rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-card)] px-2.5 py-1.5 font-mono text-[11.5px]"
                  >
                    <span>
                      <span className="mr-2 text-[var(--color-muted-foreground)]">
                        {idx + 1}.
                      </span>
                      {m}
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => moveFbModel(idx, -1)}
                        disabled={idx === 0}
                        aria-label={`上移 ${m}`}
                        className="am-btn am-btn-ghost h-6 w-6 p-0"
                      >
                        <ArrowUp className="h-3 w-3" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveFbModel(idx, 1)}
                        disabled={idx === fbModels.length - 1}
                        aria-label={`下移 ${m}`}
                        className="am-btn am-btn-ghost h-6 w-6 p-0"
                      >
                        <ArrowDown className="h-3 w-3" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setFbModels((prev) => prev.filter((_, i) => i !== idx))
                        }
                        aria-label={`移除 ${m}`}
                        className="am-btn am-btn-ghost h-6 w-6 p-0 text-[var(--color-danger)]"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="mt-2 flex gap-2">
                <input
                  type="text"
                  list="all-model-id-list"
                  value={fbCustomModel}
                  onChange={(e) => setFbCustomModel(e.target.value)}
                  placeholder="输入或选择模型 ID 后点击追加"
                  aria-label="追加降级模型 ID"
                  className="am-input h-8 flex-1 px-2.5 font-mono text-xs"
                />
                <datalist id="all-model-id-list">
                  {allModelIds.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
                <button
                  type="button"
                  onClick={() => {
                    const val = fbCustomModel.trim();
                    if (val && !fbModels.includes(val)) {
                      setFbModels((prev) => [...prev, val]);
                      setFbCustomModel('');
                    }
                  }}
                  className="am-btn am-btn-secondary h-8 px-3"
                >
                  追加
                </button>
              </div>
            </div>
          </div>
        ) : null}

        <div>
          <label
            htmlFor="rule-desc"
            className="mb-1 block text-[11.5px] font-medium text-[var(--color-secondary-foreground)]"
          >
            备注说明（可选）
          </label>
          <input
            id="rule-desc"
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="记录此规则的业务背景..."
            className="am-input h-8.5 px-3 text-xs"
          />
        </div>

        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] px-3 py-2 text-xs text-[var(--color-danger)]"
          >
            {error}
          </div>
        ) : null}

        <div className="flex justify-end gap-2 border-t border-[var(--color-border-subtle)] pt-3.5">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="am-btn am-btn-secondary h-8 px-3.5"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={saving}
            className="am-btn am-btn-primary h-8 px-4"
          >
            {saving ? '保存中...' : '保存规则'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/* ============================================================================
 * Model Capability Profile Modal
 * ========================================================================== */

function ProfileEditorModal({
  open,
  initial,
  onClose,
  onSave,
}: {
  readonly open: boolean;
  readonly initial: ModelCapabilityProfile | null;
  readonly onClose: () => void;
  readonly onSave: (
    profile: Omit<ModelCapabilityProfile, 'updatedAt'>,
  ) => Promise<void>;
}) {
  const [workerId, setWorkerId] = useState('dsh-desktop');
  const [providerId, setProviderId] = useState('deepseek-account');
  const [modelId, setModelId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [costTier, setCostTier] = useState<CostTier>('low');
  const [qualityTier, setQualityTier] = useState<QualityTier>(4);
  const [tags, setTags] = useState<string[]>(['coding', 'refactor']);
  const [customTag, setCustomTag] = useState('');
  const [priority, setPriority] = useState('0');
  const [enabled, setEnabled] = useState(true);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setWorkerId(initial?.workerId ?? 'dsh-desktop');
    setProviderId(initial?.providerId ?? 'deepseek-account');
    setModelId(initial?.modelId ?? '');
    setDisplayName(initial?.displayName ?? '');
    setCostTier(initial?.capabilities.costTier ?? 'low');
    setQualityTier(initial?.capabilities.qualityTier ?? 4);
    setTags(initial?.capabilities.tags ?? ['coding', 'refactor']);
    setCustomTag('');
    setPriority(String(initial?.priority ?? 0));
    setEnabled(initial?.enabled ?? true);
    setNotes(initial?.notes ?? '');
  }, [open, initial]);

  const toggleTag = (tag: string) => {
    setTags((prev) =>
      prev.includes(tag) ? prev.filter((x) => x !== tag) : [...prev, tag],
    );
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!workerId.trim() || !providerId.trim() || !modelId.trim()) {
      setError('Worker ID、Provider ID 与 Model ID 均为必填项');
      return;
    }
    setSaving(true);
    try {
      await onSave({
        workerId: workerId.trim(),
        providerId: providerId.trim(),
        modelId: modelId.trim(),
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
        capabilities: {
          tags,
          costTier,
          qualityTier,
        },
        enabled,
        priority: Number.parseInt(priority, 10) || 0,
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={saving ? undefined : onClose}
      closable={!saving}
      title="编辑模型能力画像"
      subtitle="覆写该模型的成本等级、质量评分、能力标签与调度优先级"
      maxWidthClass="max-w-lg"
    >
      <form onSubmit={handleSubmit} className="space-y-3.5 text-xs" noValidate>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="prof-worker"
              className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
            >
              Worker ID *
            </label>
            <input
              id="prof-worker"
              type="text"
              value={workerId}
              onChange={(e) => setWorkerId(e.target.value)}
              className="am-input h-8.5 px-3 font-mono text-xs"
            />
          </div>
          <div>
            <label
              htmlFor="prof-provider"
              className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
            >
              Provider ID *
            </label>
            <input
              id="prof-provider"
              type="text"
              value={providerId}
              onChange={(e) => setProviderId(e.target.value)}
              className="am-input h-8.5 px-3 font-mono text-xs"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="prof-model"
              className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
            >
              Model ID *
            </label>
            <input
              id="prof-model"
              type="text"
              data-autofocus
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
              placeholder="如 deepseek-reasoner"
              className="am-input h-8.5 px-3 font-mono text-xs"
            />
          </div>
          <div>
            <label
              htmlFor="prof-display"
              className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
            >
              展示名（可选）
            </label>
            <input
              id="prof-display"
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className="am-input h-8.5 px-3 text-xs"
            />
          </div>
        </div>

        <div className="grid grid-cols-3 gap-3">
          <div>
            <label
              htmlFor="prof-cost"
              className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
            >
              成本等级
            </label>
            <select
              id="prof-cost"
              value={costTier}
              onChange={(e) => setCostTier(e.target.value as CostTier)}
              className="am-input h-8.5 px-2.5 font-mono text-xs"
            >
              {UI_COST_TIERS.map((t) => (
                <option key={t} value={t}>
                  {t.toUpperCase()}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label
              htmlFor="prof-quality"
              className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
            >
              质量评分 (1-5)
            </label>
            <select
              id="prof-quality"
              value={qualityTier}
              onChange={(e) =>
                setQualityTier(Number(e.target.value) as QualityTier)
              }
              className="am-input h-8.5 px-2.5 font-mono text-xs"
            >
              {[1, 2, 3, 4, 5].map((q) => (
                <option key={q} value={q}>
                  Q{q}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label
              htmlFor="prof-prio"
              className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
            >
              调度优先级
            </label>
            <input
              id="prof-prio"
              type="number"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              className="am-input h-8.5 px-2.5 font-mono text-xs"
            />
          </div>
        </div>

        <div>
          <span className="mb-1.5 block text-[11.5px] text-[var(--color-secondary-foreground)]">
            能力标签
          </span>
          <div className="flex flex-wrap gap-1.5">
            {[...new Set([...UI_CAPABILITY_TAGS, ...tags])].map((tag) => {
              const selected = tags.includes(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => toggleTag(tag)}
                  className={`rounded-md border px-2.5 py-1 font-mono text-[11px] transition-colors ${
                    selected
                      ? 'border-[var(--color-success-border)] bg-[var(--color-success-bg)] text-[var(--color-success)]'
                      : 'border-[var(--color-border)] bg-[var(--color-inset)] text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]'
                  }`}
                >
                  {tag}
                </button>
              );
            })}
          </div>
          <div className="mt-2 flex gap-2">
            <input
              type="text"
              value={customTag}
              onChange={(e) => setCustomTag(e.target.value)}
              placeholder="追加自定义标签..."
              aria-label="自定义能力标签"
              className="am-input h-8 flex-1 px-2.5 font-mono text-xs"
            />
            <button
              type="button"
              onClick={() => {
                const v = customTag.trim();
                if (v && !tags.includes(v)) {
                  setTags((prev) => [...prev, v]);
                  setCustomTag('');
                }
              }}
              className="am-btn am-btn-secondary h-8 px-3"
            >
              添加
            </button>
          </div>
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--color-secondary-foreground)]">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="accent-emerald-500"
          />
          允许调度该模型（取消勾选将软禁用该模型）
        </label>

        <div>
          <label
            htmlFor="prof-notes"
            className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
          >
            备注（可选）
          </label>
          <input
            id="prof-notes"
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="am-input h-8.5 px-3 text-xs"
          />
        </div>

        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] px-3 py-2 text-xs text-[var(--color-danger)]"
          >
            {error}
          </div>
        ) : null}

        <div className="flex justify-end gap-2 border-t border-[var(--color-border-subtle)] pt-3.5">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="am-btn am-btn-secondary h-8 px-3.5"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={saving}
            className="am-btn am-btn-primary h-8 px-4"
          >
            {saving ? '保存中...' : '保存画像'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/* ============================================================================
 * Budget Policy Modal
 * ========================================================================== */

function BudgetEditorModal({
  open,
  initial,
  onClose,
  onSave,
}: {
  readonly open: boolean;
  readonly initial: BudgetPolicyRecord | null;
  readonly onClose: () => void;
  readonly onSave: (
    id: string,
    input: {
      scopeType: BudgetScopeType;
      scopeKey: string;
      dailyLimitCost?: number;
      monthlyLimitCost?: number;
      currency: 'CNY' | 'USD';
      enabled: boolean;
    },
  ) => Promise<void>;
}) {
  const [id, setId] = useState('');
  const [scopeType, setScopeType] = useState<BudgetScopeType>('global');
  const [scopeKey, setScopeKey] = useState('default');
  const [dailyLimit, setDailyLimit] = useState('20');
  const [monthlyLimit, setMonthlyLimit] = useState('300');
  const [currency, setCurrency] = useState<'CNY' | 'USD'>('CNY');
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setId(initial?.id ?? `budget-${Date.now().toString(36)}`);
    setScopeType(initial?.scopeType ?? 'global');
    setScopeKey(initial?.scopeKey ?? 'default');
    setDailyLimit(
      initial?.dailyLimitCost !== undefined
        ? String(initial.dailyLimitCost)
        : '20',
    );
    setMonthlyLimit(
      initial?.monthlyLimitCost !== undefined
        ? String(initial.monthlyLimitCost)
        : '300',
    );
    setCurrency(initial?.currency ?? 'CNY');
    setEnabled(initial?.enabled ?? true);
  }, [open, initial]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmedKey = scopeKey.trim();
    if (!id.trim() || !trimmedKey) {
      setError('预算 ID 与作用域 Key 不能为空');
      return;
    }
    const daily = dailyLimit.trim() ? Number(dailyLimit) : undefined;
    const monthly = monthlyLimit.trim() ? Number(monthlyLimit) : undefined;
    if (daily === undefined && monthly === undefined) {
      setError('日上限与月上限至少填写一项');
      return;
    }
    if (
      (daily !== undefined && (!Number.isFinite(daily) || daily < 0)) ||
      (monthly !== undefined && (!Number.isFinite(monthly) || monthly < 0))
    ) {
      setError('预算金额必须为非负数字');
      return;
    }

    setSaving(true);
    try {
      await onSave(id.trim(), {
        scopeType,
        scopeKey: trimmedKey,
        ...(daily !== undefined ? { dailyLimitCost: daily } : {}),
        ...(monthly !== undefined ? { monthlyLimitCost: monthly } : {}),
        currency,
        enabled,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={saving ? undefined : onClose}
      closable={!saving}
      title={initial ? '编辑预算红线' : '新增预算红线'}
      subtitle="触发日/月费用上限时，Daemon 将自动拦截对应作用域的模型调度"
      maxWidthClass="max-w-md"
    >
      <form onSubmit={handleSubmit} className="space-y-3.5 text-xs" noValidate>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label
              htmlFor="bud-scope-type"
              className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
            >
              作用域类型
            </label>
            <select
              id="bud-scope-type"
              value={scopeType}
              onChange={(e) => {
                const next = e.target.value as BudgetScopeType;
                setScopeType(next);
                if (next === 'global' && !scopeKey) setScopeKey('default');
              }}
              className="am-input h-8.5 px-2.5 font-mono text-xs"
            >
              <option value="global">global (全局)</option>
              <option value="worker">worker (副 Agent)</option>
              <option value="provider">provider (渠道)</option>
              <option value="model">model (单模型)</option>
            </select>
          </div>
          <div>
            <label
              htmlFor="bud-scope-key"
              className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
            >
              作用域 Key *
            </label>
            <input
              id="bud-scope-key"
              type="text"
              data-autofocus
              value={scopeKey}
              onChange={(e) => setScopeKey(e.target.value)}
              placeholder="default / deepseek-api"
              className="am-input h-8.5 px-2.5 font-mono text-xs"
            />
          </div>
        </div>

        <div className="grid grid-cols-3 gap-3">
          <div>
            <label
              htmlFor="bud-daily"
              className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
            >
              日上限
            </label>
            <input
              id="bud-daily"
              type="number"
              step="0.5"
              min="0"
              value={dailyLimit}
              onChange={(e) => setDailyLimit(e.target.value)}
              className="am-input h-8.5 px-2.5 font-mono text-xs"
            />
          </div>
          <div>
            <label
              htmlFor="bud-monthly"
              className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
            >
              月上限
            </label>
            <input
              id="bud-monthly"
              type="number"
              step="1"
              min="0"
              value={monthlyLimit}
              onChange={(e) => setMonthlyLimit(e.target.value)}
              className="am-input h-8.5 px-2.5 font-mono text-xs"
            />
          </div>
          <div>
            <label
              htmlFor="bud-curr"
              className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
            >
              币种
            </label>
            <select
              id="bud-curr"
              value={currency}
              onChange={(e) => setCurrency(e.target.value as 'CNY' | 'USD')}
              className="am-input h-8.5 px-2.5 font-mono text-xs"
            >
              <option value="CNY">CNY</option>
              <option value="USD">USD</option>
            </select>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--color-secondary-foreground)]">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="accent-emerald-500"
            />
            启用此预算策略
          </label>
          <input
            type="text"
            value={id}
            disabled={Boolean(initial)}
            onChange={(e) => setId(e.target.value)}
            aria-label="预算策略 ID"
            className="am-input h-7 w-36 px-2 font-mono text-[11px] disabled:opacity-55"
          />
        </div>

        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] px-3 py-2 text-xs text-[var(--color-danger)]"
          >
            {error}
          </div>
        ) : null}

        <div className="flex justify-end gap-2 border-t border-[var(--color-border-subtle)] pt-3.5">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="am-btn am-btn-secondary h-8 px-3.5"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={saving}
            className="am-btn am-btn-primary h-8 px-4"
          >
            {saving ? '保存中...' : '保存预算'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
