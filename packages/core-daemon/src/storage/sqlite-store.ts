import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ApprovalModeSchema,
  AuthorizedRootSchema,
  ModelCapabilityProfileSchema,
  PlanStatusSchema,
  RoutingRuleSchema,
  TaskBudgetCapSchema,
  TaskResultPacketSchema,
  TaskStatusSchema,
  TaskTypeSchema,
  TaskUsageSchema,
  WorkspaceSchema,
  type ApprovalMode,
  type AuthorizedRoot,
  type LocalBudget,
  type ModelCapabilityProfile,
  type PlanNodeInput,
  type PlanStatus,
  type RoutingRule,
  type TaskBudgetCap,
  type TaskResultPacket,
  type TaskStatus,
  type TaskType,
  type TaskUsage,
  type Workspace,
} from '@agentmesh/shared';
import type { LocalBudgetProvider } from '@agentmesh/adapter-dsh';

export type BudgetScopeType = 'global' | 'worker' | 'provider' | 'model';

export interface BudgetPolicyRecord {
  readonly id: string;
  readonly scopeType: BudgetScopeType;
  readonly scopeKey: string;
  readonly dailyLimitCost?: number;
  readonly monthlyLimitCost?: number;
  readonly currency: 'CNY' | 'USD';
  readonly enabled: boolean;
  readonly updatedAt: string;
}

export interface PlanRecord {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly approvalMode: ApprovalMode;
  readonly status: PlanStatus;
  readonly totalUsage: TaskUsage;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskRecord {
  readonly id: string;
  readonly planId: string;
  readonly nodeId: string;
  readonly title?: string;
  readonly dependsOn: readonly string[];
  readonly workspaceId: string;
  readonly workerId: string;
  readonly providerId?: string;
  readonly modelId: string;
  readonly taskType: TaskType;
  readonly goal: string;
  readonly constraints: readonly string[];
  readonly verifyCommands: readonly string[];
  readonly budgetCap?: TaskBudgetCap;
  readonly routingReason?: string;
  readonly status: TaskStatus;
  readonly sessionId?: string;
  readonly worktreeBranch?: string;
  readonly worktreePath?: string;
  readonly baseBranch?: string;
  readonly usage?: TaskUsage;
  readonly resultPacket?: TaskResultPacket;
  readonly error?: string;
  readonly retryCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UsageLedgerInput {
  readonly planId?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly workerId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly estimatedCost?: number;
  readonly costUnit?: 'CNY' | 'USD' | 'credits';
  readonly turns?: number;
  readonly durationMs?: number;
  readonly recordedAt?: string;
}

export interface UsageLedgerEntry {
  readonly id: number;
  readonly planId?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly workerId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly estimatedCost: number;
  readonly costUnit: 'CNY' | 'USD' | 'credits';
  readonly turns: number;
  readonly durationMs: number;
  readonly recordedDay: string;
  readonly recordedMonth: string;
  readonly recordedAt: string;
}

export interface UsageSummaryFilter {
  readonly workerId?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly planId?: string;
  readonly day?: string;
  readonly month?: string;
}

export interface UsageSummaryResult {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly estimatedCost: number;
  readonly turns: number;
  readonly durationMs: number;
  readonly entryCount: number;
}

export interface UsageDailyBreakdown {
  readonly day: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly estimatedCost: number;
  readonly turns: number;
  readonly durationMs: number;
  readonly entryCount: number;
}

export interface UsageModelBreakdown {
  readonly workerId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly costUnit: 'CNY' | 'USD' | 'credits';
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly estimatedCost: number;
  readonly turns: number;
  readonly durationMs: number;
  readonly entryCount: number;
}

export interface UsageReportResult {
  readonly todayDay: string;
  readonly currentMonth: string;
  readonly today: UsageSummaryResult;
  readonly thisMonth: UsageSummaryResult;
  readonly allTime: UsageSummaryResult;
  readonly byDay: readonly UsageDailyBreakdown[];
  readonly byModel: readonly UsageModelBreakdown[];
  readonly recentEntries: readonly UsageLedgerEntry[];
}

export interface SqliteStateStoreOptions {
  /** Path to SQLite file, or ':memory:' for ephemeral in-memory database. */
  readonly dbPath?: string;
  readonly now?: () => number;
}

export function defaultDaemonDbPath(): string {
  const dir =
    process.env.AGENTMESH_DATA_DIR?.trim() ||
    path.join(os.homedir(), '.agentmesh');
  return path.join(dir, 'agentmesh.db');
}

function formatLocalDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function toOptionalString(val: unknown): string | undefined {
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function toOptionalNumber(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function parseJsonOr<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daemon_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS authorized_roots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE COLLATE NOCASE,
  auto_scan INTEGER NOT NULL DEFAULT 1,
  allow_create_subdir INTEGER NOT NULL DEFAULT 1,
  max_depth INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind TEXT NOT NULL,
  parent_root_id TEXT REFERENCES authorized_roots(id) ON DELETE SET NULL,
  is_git_repo INTEGER NOT NULL DEFAULT 0,
  default_branch TEXT,
  concurrency_mode TEXT NOT NULL,
  tech_stack_json TEXT NOT NULL DEFAULT '[]',
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspaces_parent_root ON workspaces(parent_root_id);

CREATE TABLE IF NOT EXISTS routing_rules (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  rule_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_routing_rules_enabled ON routing_rules(enabled, sort_order);

CREATE TABLE IF NOT EXISTS model_profiles (
  worker_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  display_name TEXT,
  capabilities_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (worker_id, provider_id, model_id)
);

CREATE TABLE IF NOT EXISTS budgets (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  daily_limit_cost REAL,
  monthly_limit_cost REAL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  UNIQUE(scope_type, scope_key)
);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  approval_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  total_usage_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plans_status ON plans(status, updated_at);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  title TEXT,
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  workspace_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  provider_id TEXT,
  model_id TEXT NOT NULL,
  task_type TEXT NOT NULL,
  goal TEXT NOT NULL,
  constraints_json TEXT NOT NULL DEFAULT '[]',
  verify_commands_json TEXT NOT NULL DEFAULT '[]',
  budget_cap_json TEXT,
  routing_reason TEXT,
  status TEXT NOT NULL,
  session_id TEXT,
  worktree_branch TEXT,
  worktree_path TEXT,
  base_branch TEXT,
  usage_json TEXT,
  result_packet_json TEXT,
  error TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(plan_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_tasks_plan ON tasks(plan_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id TEXT,
  task_id TEXT,
  session_id TEXT,
  worker_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost REAL NOT NULL DEFAULT 0,
  cost_unit TEXT NOT NULL DEFAULT 'CNY',
  turns INTEGER NOT NULL DEFAULT 0,
  duration_ms REAL NOT NULL DEFAULT 0,
  recorded_day TEXT NOT NULL,
  recorded_month TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_day_scope ON usage_ledger(recorded_day, worker_id, provider_id, model_id);
CREATE INDEX IF NOT EXISTS idx_usage_month_scope ON usage_ledger(recorded_month, worker_id, provider_id, model_id);
CREATE INDEX IF NOT EXISTS idx_usage_plan ON usage_ledger(plan_id);
CREATE INDEX IF NOT EXISTS idx_usage_task ON usage_ledger(task_id);
`;

export class SqliteStateStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private closed = false;

  constructor(options: SqliteStateStoreOptions = {}) {
    this.dbPath = options.dbPath ?? defaultDaemonDbPath();
    this.now = options.now ?? Date.now;

    if (this.dbPath !== ':memory:') {
      mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);
    this.initialize();
  }

  private initialize(): void {
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }

    this.db.exec(SCHEMA_V1_SQL);
    const existing = this.db
      .prepare('SELECT version FROM schema_migrations WHERE version = 1')
      .get();
    if (!existing) {
      this.db
        .prepare(
          'INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)',
        )
        .run(new Date(this.now()).toISOString());
    }
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  // --------------------------------------------------------------------------
  // Settings
  // --------------------------------------------------------------------------

  getSetting<T>(key: string): T | undefined {
    const row = this.db
      .prepare('SELECT value_json FROM daemon_settings WHERE key = ?')
      .get(key) as { value_json?: string } | undefined;
    if (!row?.value_json) return undefined;
    return JSON.parse(row.value_json) as T;
  }

  setSetting(key: string, value: unknown): void {
    const nowIso = new Date(this.now()).toISOString();
    this.db
      .prepare(
        `INSERT INTO daemon_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), nowIso);
  }

  getApprovalMode(): ApprovalMode {
    const stored = this.getSetting<unknown>('approval_mode');
    const parsed = ApprovalModeSchema.safeParse(stored);
    return parsed.success ? parsed.data : 'manual';
  }

  setApprovalMode(mode: ApprovalMode): ApprovalMode {
    const valid = ApprovalModeSchema.parse(mode);
    this.setSetting('approval_mode', valid);
    return valid;
  }

  // --------------------------------------------------------------------------
  // Authorized Roots
  // --------------------------------------------------------------------------

  upsertAuthorizedRoot(root: AuthorizedRoot): AuthorizedRoot {
    const valid = AuthorizedRootSchema.parse(root);
    this.db
      .prepare(
        `INSERT INTO authorized_roots (id, name, path, auto_scan, allow_create_subdir, max_depth, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           path = excluded.path,
           auto_scan = excluded.auto_scan,
           allow_create_subdir = excluded.allow_create_subdir,
           max_depth = excluded.max_depth`,
      )
      .run(
        valid.id,
        valid.name,
        valid.path,
        valid.autoScan ? 1 : 0,
        valid.allowCreateSubdir ? 1 : 0,
        valid.maxDepth,
        valid.createdAt,
      );
    return valid;
  }

  getAuthorizedRoot(id: string): AuthorizedRoot | undefined {
    const row = this.db
      .prepare('SELECT * FROM authorized_roots WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapAuthorizedRoot(row) : undefined;
  }

  getAuthorizedRootByPath(rootPath: string): AuthorizedRoot | undefined {
    const row = this.db
      .prepare('SELECT * FROM authorized_roots WHERE path = ? COLLATE NOCASE')
      .get(rootPath) as Record<string, unknown> | undefined;
    return row ? this.mapAuthorizedRoot(row) : undefined;
  }

  listAuthorizedRoots(): AuthorizedRoot[] {
    const rows = this.db
      .prepare('SELECT * FROM authorized_roots ORDER BY name ASC, id ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAuthorizedRoot(r));
  }

  deleteAuthorizedRoot(id: string): boolean {
    const res = this.db
      .prepare('DELETE FROM authorized_roots WHERE id = ?')
      .run(id);
    return Number(res.changes) > 0;
  }

  private mapAuthorizedRoot(row: Record<string, unknown>): AuthorizedRoot {
    return AuthorizedRootSchema.parse({
      id: String(row.id),
      name: String(row.name),
      path: String(row.path),
      autoScan: Number(row.auto_scan) === 1,
      allowCreateSubdir: Number(row.allow_create_subdir) === 1,
      maxDepth: Number(row.max_depth),
      createdAt: String(row.created_at),
    });
  }

  // --------------------------------------------------------------------------
  // Workspaces
  // --------------------------------------------------------------------------

  upsertWorkspace(workspace: Workspace): Workspace {
    const valid = WorkspaceSchema.parse(workspace);
    this.db
      .prepare(
        `INSERT INTO workspaces (
           id, name, path, kind, parent_root_id, is_git_repo, default_branch,
           concurrency_mode, tech_stack_json, description, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           path = excluded.path,
           kind = excluded.kind,
           parent_root_id = excluded.parent_root_id,
           is_git_repo = excluded.is_git_repo,
           default_branch = excluded.default_branch,
           concurrency_mode = excluded.concurrency_mode,
           tech_stack_json = excluded.tech_stack_json,
           description = excluded.description,
           updated_at = excluded.updated_at`,
      )
      .run(
        valid.id,
        valid.name,
        valid.path,
        valid.kind,
        valid.parentRootId ?? null,
        valid.isGitRepo ? 1 : 0,
        valid.defaultBranch ?? null,
        valid.concurrencyMode,
        JSON.stringify(valid.techStack),
        valid.description ?? null,
        valid.createdAt,
        valid.updatedAt,
      );
    return valid;
  }

  getWorkspace(id: string): Workspace | undefined {
    const row = this.db
      .prepare('SELECT * FROM workspaces WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapWorkspace(row) : undefined;
  }

  getWorkspaceByPath(workspacePath: string): Workspace | undefined {
    const row = this.db
      .prepare('SELECT * FROM workspaces WHERE path = ? COLLATE NOCASE')
      .get(workspacePath) as Record<string, unknown> | undefined;
    return row ? this.mapWorkspace(row) : undefined;
  }

  listWorkspaces(): Workspace[] {
    const rows = this.db
      .prepare('SELECT * FROM workspaces ORDER BY kind DESC, name ASC, id ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkspace(r));
  }

  deleteWorkspace(id: string): boolean {
    const res = this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  private mapWorkspace(row: Record<string, unknown>): Workspace {
    const parentRootId = toOptionalString(row.parent_root_id);
    const defaultBranch = toOptionalString(row.default_branch);
    const description = toOptionalString(row.description);
    return WorkspaceSchema.parse({
      id: String(row.id),
      name: String(row.name),
      path: String(row.path),
      kind: String(row.kind),
      ...(parentRootId ? { parentRootId } : {}),
      isGitRepo: Number(row.is_git_repo) === 1,
      ...(defaultBranch ? { defaultBranch } : {}),
      concurrencyMode: String(row.concurrency_mode),
      techStack: parseJsonOr<string[]>(row.tech_stack_json, []),
      ...(description ? { description } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    });
  }

  // --------------------------------------------------------------------------
  // Routing Rules
  // --------------------------------------------------------------------------

  upsertRoutingRule(rule: RoutingRule, sortOrder = 0): RoutingRule {
    const valid = RoutingRuleSchema.parse(rule);
    const nowIso = new Date(this.now()).toISOString();
    this.db
      .prepare(
        `INSERT INTO routing_rules (id, kind, name, enabled, sort_order, rule_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           name = excluded.name,
           enabled = excluded.enabled,
           sort_order = excluded.sort_order,
           rule_json = excluded.rule_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        valid.id,
        valid.kind,
        valid.name,
        valid.enabled ? 1 : 0,
        sortOrder,
        JSON.stringify(valid),
        nowIso,
        nowIso,
      );
    return valid;
  }

  getRoutingRule(id: string): RoutingRule | undefined {
    const row = this.db
      .prepare('SELECT rule_json FROM routing_rules WHERE id = ?')
      .get(id) as { rule_json?: string } | undefined;
    if (!row?.rule_json) return undefined;
    return RoutingRuleSchema.parse(JSON.parse(row.rule_json));
  }

  listRoutingRules(enabledOnly = false): RoutingRule[] {
    const sql = enabledOnly
      ? 'SELECT rule_json FROM routing_rules WHERE enabled = 1 ORDER BY sort_order ASC, id ASC'
      : 'SELECT rule_json FROM routing_rules ORDER BY sort_order ASC, id ASC';
    const rows = this.db.prepare(sql).all() as Array<{ rule_json: string }>;
    return rows.map((r) => RoutingRuleSchema.parse(JSON.parse(r.rule_json)));
  }

  deleteRoutingRule(id: string): boolean {
    const res = this.db
      .prepare('DELETE FROM routing_rules WHERE id = ?')
      .run(id);
    return Number(res.changes) > 0;
  }

  // --------------------------------------------------------------------------
  // Model Capability Profiles
  // --------------------------------------------------------------------------

  upsertModelProfile(profile: ModelCapabilityProfile): ModelCapabilityProfile {
    const valid = ModelCapabilityProfileSchema.parse(profile);
    this.db
      .prepare(
        `INSERT INTO model_profiles (
           worker_id, provider_id, model_id, display_name, capabilities_json,
           enabled, priority, notes, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(worker_id, provider_id, model_id) DO UPDATE SET
           display_name = excluded.display_name,
           capabilities_json = excluded.capabilities_json,
           enabled = excluded.enabled,
           priority = excluded.priority,
           notes = excluded.notes,
           updated_at = excluded.updated_at`,
      )
      .run(
        valid.workerId,
        valid.providerId,
        valid.modelId,
        valid.displayName ?? null,
        JSON.stringify(valid.capabilities),
        valid.enabled ? 1 : 0,
        valid.priority,
        valid.notes ?? null,
        valid.updatedAt,
      );
    return valid;
  }

  getModelProfile(
    workerId: string,
    providerId: string,
    modelId: string,
  ): ModelCapabilityProfile | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM model_profiles WHERE worker_id = ? AND provider_id = ? AND model_id = ?',
      )
      .get(workerId, providerId, modelId) as Record<string, unknown> | undefined;
    return row ? this.mapModelProfile(row) : undefined;
  }

  listModelProfiles(workerId?: string): ModelCapabilityProfile[] {
    const rows = (
      workerId
        ? this.db
            .prepare(
              'SELECT * FROM model_profiles WHERE worker_id = ? ORDER BY priority DESC, provider_id ASC, model_id ASC',
            )
            .all(workerId)
        : this.db
            .prepare(
              'SELECT * FROM model_profiles ORDER BY priority DESC, worker_id ASC, provider_id ASC, model_id ASC',
            )
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapModelProfile(r));
  }

  deleteModelProfile(
    workerId: string,
    providerId: string,
    modelId: string,
  ): boolean {
    const res = this.db
      .prepare(
        'DELETE FROM model_profiles WHERE worker_id = ? AND provider_id = ? AND model_id = ?',
      )
      .run(workerId, providerId, modelId);
    return Number(res.changes) > 0;
  }

  private mapModelProfile(row: Record<string, unknown>): ModelCapabilityProfile {
    const displayName = toOptionalString(row.display_name);
    const notes = toOptionalString(row.notes);
    return ModelCapabilityProfileSchema.parse({
      workerId: String(row.worker_id),
      providerId: String(row.provider_id),
      modelId: String(row.model_id),
      ...(displayName ? { displayName } : {}),
      capabilities: JSON.parse(String(row.capabilities_json)),
      enabled: Number(row.enabled) === 1,
      priority: Number(row.priority),
      ...(notes ? { notes } : {}),
      updatedAt: String(row.updated_at),
    });
  }

  // --------------------------------------------------------------------------
  // Budgets
  // --------------------------------------------------------------------------

  upsertBudget(
    budget: Omit<BudgetPolicyRecord, 'updatedAt'> & { updatedAt?: string },
  ): BudgetPolicyRecord {
    const record: BudgetPolicyRecord = {
      ...budget,
      updatedAt: budget.updatedAt ?? new Date(this.now()).toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO budgets (
           id, scope_type, scope_key, daily_limit_cost, monthly_limit_cost,
           currency, enabled, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           scope_type = excluded.scope_type,
           scope_key = excluded.scope_key,
           daily_limit_cost = excluded.daily_limit_cost,
           monthly_limit_cost = excluded.monthly_limit_cost,
           currency = excluded.currency,
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.id,
        record.scopeType,
        record.scopeKey,
        record.dailyLimitCost ?? null,
        record.monthlyLimitCost ?? null,
        record.currency,
        record.enabled ? 1 : 0,
        record.updatedAt,
      );
    return record;
  }

  listBudgets(enabledOnly = false): BudgetPolicyRecord[] {
    const sql = enabledOnly
      ? 'SELECT * FROM budgets WHERE enabled = 1 ORDER BY scope_type ASC, scope_key ASC'
      : 'SELECT * FROM budgets ORDER BY scope_type ASC, scope_key ASC';
    const rows = this.db.prepare(sql).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapBudget(r));
  }

  deleteBudget(id: string): boolean {
    const res = this.db.prepare('DELETE FROM budgets WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  private mapBudget(row: Record<string, unknown>): BudgetPolicyRecord {
    const dailyLimitCost = toOptionalNumber(row.daily_limit_cost);
    const monthlyLimitCost = toOptionalNumber(row.monthly_limit_cost);
    return {
      id: String(row.id),
      scopeType: String(row.scope_type) as BudgetScopeType,
      scopeKey: String(row.scope_key),
      ...(dailyLimitCost !== undefined ? { dailyLimitCost } : {}),
      ...(monthlyLimitCost !== undefined ? { monthlyLimitCost } : {}),
      currency: String(row.currency) === 'USD' ? 'USD' : 'CNY',
      enabled: Number(row.enabled) === 1,
      updatedAt: String(row.updated_at),
    };
  }

  // --------------------------------------------------------------------------
  // Plans & Tasks
  // --------------------------------------------------------------------------

  createPlanWithTasks(input: {
    readonly planId: string;
    readonly title: string;
    readonly description?: string;
    readonly approvalMode: ApprovalMode;
    readonly initialStatus: PlanStatus;
    readonly initialTaskStatus: TaskStatus;
    readonly nodes: readonly (PlanNodeInput & { readonly taskId: string })[];
  }): { plan: PlanRecord; tasks: TaskRecord[] } {
    const nowIso = new Date(this.now()).toISOString();
    const emptyUsage = TaskUsageSchema.parse({});
    const validPlanStatus = PlanStatusSchema.parse(input.initialStatus);
    const validApprovalMode = ApprovalModeSchema.parse(input.approvalMode);
    const validTaskStatus = TaskStatusSchema.parse(input.initialTaskStatus);

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO plans (id, title, description, approval_mode, status, total_usage_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.planId,
          input.title,
          input.description ?? null,
          validApprovalMode,
          validPlanStatus,
          JSON.stringify(emptyUsage),
          nowIso,
          nowIso,
        );

      const insertTask = this.db.prepare(
        `INSERT INTO tasks (
           id, plan_id, node_id, title, depends_on_json, workspace_id,
           worker_id, provider_id, model_id, task_type, goal,
           constraints_json, verify_commands_json, budget_cap_json, routing_reason,
           status, retry_count, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      );

      for (const node of input.nodes) {
        insertTask.run(
          node.taskId,
          input.planId,
          node.id,
          node.title ?? null,
          JSON.stringify(node.dependsOn),
          node.workspaceId,
          node.workerId,
          node.providerId ?? null,
          node.modelId,
          TaskTypeSchema.parse(node.taskType),
          node.goal,
          JSON.stringify(node.constraints),
          JSON.stringify(node.verifyCommands),
          node.budgetCap ? JSON.stringify(TaskBudgetCapSchema.parse(node.budgetCap)) : null,
          node.routingReason ?? null,
          validTaskStatus,
          nowIso,
          nowIso,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const plan = this.getPlan(input.planId)!;
    const tasks = this.listTasksByPlan(input.planId);
    return { plan, tasks };
  }

  getPlan(planId: string): PlanRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM plans WHERE id = ?')
      .get(planId) as Record<string, unknown> | undefined;
    return row ? this.mapPlan(row) : undefined;
  }

  listPlans(status?: PlanStatus): PlanRecord[] {
    const rows = (
      status
        ? this.db
            .prepare(
              'SELECT * FROM plans WHERE status = ? ORDER BY created_at DESC',
            )
            .all(status)
        : this.db
            .prepare('SELECT * FROM plans ORDER BY created_at DESC')
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPlan(r));
  }

  updatePlan(
    planId: string,
    patch: {
      readonly status?: PlanStatus;
      readonly totalUsage?: TaskUsage;
    },
  ): PlanRecord | undefined {
    const existing = this.getPlan(planId);
    if (!existing) return undefined;
    const status = patch.status
      ? PlanStatusSchema.parse(patch.status)
      : existing.status;
    const totalUsage = patch.totalUsage
      ? TaskUsageSchema.parse(patch.totalUsage)
      : existing.totalUsage;
    const updatedAt = new Date(this.now()).toISOString();

    this.db
      .prepare(
        'UPDATE plans SET status = ?, total_usage_json = ?, updated_at = ? WHERE id = ?',
      )
      .run(status, JSON.stringify(totalUsage), updatedAt, planId);
    return this.getPlan(planId);
  }

  getTask(taskId: string): TaskRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : undefined;
  }

  getTaskByPlanAndNode(planId: string, nodeId: string): TaskRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE plan_id = ? AND node_id = ?')
      .get(planId, nodeId) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : undefined;
  }

  getTaskBySessionId(sessionId: string): TaskRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : undefined;
  }

  listTasksByPlan(planId: string): TaskRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE plan_id = ? ORDER BY created_at ASC, node_id ASC')
      .all(planId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTask(r));
  }

  updateTask(
    taskId: string,
    patch: {
      readonly status?: TaskStatus;
      readonly workspaceId?: string;
      readonly workerId?: string;
      readonly providerId?: string | null;
      readonly modelId?: string;
      readonly verifyCommands?: readonly string[];
      readonly budgetCap?: TaskBudgetCap | null;
      readonly routingReason?: string | null;
      readonly sessionId?: string | null;
      readonly worktreeBranch?: string | null;
      readonly worktreePath?: string | null;
      readonly baseBranch?: string | null;
      readonly usage?: TaskUsage | null;
      readonly resultPacket?: TaskResultPacket | null;
      readonly error?: string | null;
      readonly retryCount?: number;
    },
  ): TaskRecord | undefined {
    const existing = this.getTask(taskId);
    if (!existing) return undefined;

    const status =
      patch.status !== undefined
        ? TaskStatusSchema.parse(patch.status)
        : existing.status;
    const workspaceId = patch.workspaceId ?? existing.workspaceId;
    const workerId = patch.workerId ?? existing.workerId;
    const providerId =
      patch.providerId === undefined ? existing.providerId ?? null : patch.providerId;
    const modelId = patch.modelId ?? existing.modelId;
    const verifyCommandsJson =
      patch.verifyCommands === undefined
        ? JSON.stringify(existing.verifyCommands)
        : JSON.stringify(patch.verifyCommands);
    const budgetCapJson =
      patch.budgetCap === undefined
        ? existing.budgetCap
          ? JSON.stringify(existing.budgetCap)
          : null
        : patch.budgetCap
          ? JSON.stringify(TaskBudgetCapSchema.parse(patch.budgetCap))
          : null;
    const routingReason =
      patch.routingReason === undefined
        ? existing.routingReason ?? null
        : patch.routingReason;
    const sessionId =
      patch.sessionId === undefined ? existing.sessionId ?? null : patch.sessionId;
    const worktreeBranch =
      patch.worktreeBranch === undefined
        ? existing.worktreeBranch ?? null
        : patch.worktreeBranch;
    const worktreePath =
      patch.worktreePath === undefined
        ? existing.worktreePath ?? null
        : patch.worktreePath;
    const baseBranch =
      patch.baseBranch === undefined ? existing.baseBranch ?? null : patch.baseBranch;
    const usageJson =
      patch.usage === undefined
        ? existing.usage
          ? JSON.stringify(existing.usage)
          : null
        : patch.usage
          ? JSON.stringify(TaskUsageSchema.parse(patch.usage))
          : null;
    const resultJson =
      patch.resultPacket === undefined
        ? existing.resultPacket
          ? JSON.stringify(existing.resultPacket)
          : null
        : patch.resultPacket
          ? JSON.stringify(TaskResultPacketSchema.parse(patch.resultPacket))
          : null;
    const error =
      patch.error === undefined ? existing.error ?? null : patch.error;
    const retryCount = patch.retryCount ?? existing.retryCount;
    const updatedAt = new Date(this.now()).toISOString();

    this.db
      .prepare(
        `UPDATE tasks SET
           status = ?, workspace_id = ?, worker_id = ?, provider_id = ?, model_id = ?,
           verify_commands_json = ?, budget_cap_json = ?, routing_reason = ?,
           session_id = ?, worktree_branch = ?, worktree_path = ?, base_branch = ?,
           usage_json = ?, result_packet_json = ?, error = ?, retry_count = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        status,
        workspaceId,
        workerId,
        providerId,
        modelId,
        verifyCommandsJson,
        budgetCapJson,
        routingReason,
        sessionId,
        worktreeBranch,
        worktreePath,
        baseBranch,
        usageJson,
        resultJson,
        error,
        retryCount,
        updatedAt,
        taskId,
      );
    return this.getTask(taskId);
  }

  private mapPlan(row: Record<string, unknown>): PlanRecord {
    const description = toOptionalString(row.description);
    return {
      id: String(row.id),
      title: String(row.title),
      ...(description ? { description } : {}),
      approvalMode: ApprovalModeSchema.parse(String(row.approval_mode)),
      status: PlanStatusSchema.parse(String(row.status)),
      totalUsage: TaskUsageSchema.parse(
        parseJsonOr(row.total_usage_json, {}),
      ),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapTask(row: Record<string, unknown>): TaskRecord {
    const title = toOptionalString(row.title);
    const providerId = toOptionalString(row.provider_id);
    const routingReason = toOptionalString(row.routing_reason);
    const sessionId = toOptionalString(row.session_id);
    const worktreeBranch = toOptionalString(row.worktree_branch);
    const worktreePath = toOptionalString(row.worktree_path);
    const baseBranch = toOptionalString(row.base_branch);
    const error = toOptionalString(row.error);

    const budgetCapRaw = parseJsonOr<unknown>(row.budget_cap_json, undefined);
    const usageRaw = parseJsonOr<unknown>(row.usage_json, undefined);
    const resultRaw = parseJsonOr<unknown>(row.result_packet_json, undefined);

    return {
      id: String(row.id),
      planId: String(row.plan_id),
      nodeId: String(row.node_id),
      ...(title ? { title } : {}),
      dependsOn: parseJsonOr<string[]>(row.depends_on_json, []),
      workspaceId: String(row.workspace_id),
      workerId: String(row.worker_id),
      ...(providerId ? { providerId } : {}),
      modelId: String(row.model_id),
      taskType: TaskTypeSchema.parse(String(row.task_type)),
      goal: String(row.goal),
      constraints: parseJsonOr<string[]>(row.constraints_json, []),
      verifyCommands: parseJsonOr<string[]>(row.verify_commands_json, []),
      ...(budgetCapRaw !== undefined
        ? { budgetCap: TaskBudgetCapSchema.parse(budgetCapRaw) }
        : {}),
      ...(routingReason ? { routingReason } : {}),
      status: TaskStatusSchema.parse(String(row.status)),
      ...(sessionId ? { sessionId } : {}),
      ...(worktreeBranch ? { worktreeBranch } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(baseBranch ? { baseBranch } : {}),
      ...(usageRaw !== undefined ? { usage: TaskUsageSchema.parse(usageRaw) } : {}),
      ...(resultRaw !== undefined
        ? { resultPacket: TaskResultPacketSchema.parse(resultRaw) }
        : {}),
      ...(error ? { error } : {}),
      retryCount: Number(row.retry_count ?? 0),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  // --------------------------------------------------------------------------
  // Usage Ledger & Adapter LocalBudgetProvider Integration
  // --------------------------------------------------------------------------

  recordUsage(input: UsageLedgerInput): UsageLedgerEntry {
    const nowMs = input.recordedAt ? Date.parse(input.recordedAt) : this.now();
    const validMs = Number.isFinite(nowMs) ? nowMs : this.now();
    const recordedAt = new Date(validMs).toISOString();
    const recordedDay = formatLocalDay(validMs);
    const recordedMonth = recordedDay.slice(0, 7);

    const res = this.db
      .prepare(
        `INSERT INTO usage_ledger (
           plan_id, task_id, session_id, worker_id, provider_id, model_id,
           input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
           estimated_cost, cost_unit, turns, duration_ms,
           recorded_day, recorded_month, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.planId ?? null,
        input.taskId ?? null,
        input.sessionId ?? null,
        input.workerId,
        input.providerId,
        input.modelId,
        Math.max(0, Math.round(input.inputTokens ?? 0)),
        Math.max(0, Math.round(input.outputTokens ?? 0)),
        Math.max(0, Math.round(input.cacheReadTokens ?? 0)),
        Math.max(0, Math.round(input.cacheWriteTokens ?? 0)),
        Math.max(0, input.estimatedCost ?? 0),
        input.costUnit ?? 'CNY',
        Math.max(0, Math.round(input.turns ?? 0)),
        Math.max(0, input.durationMs ?? 0),
        recordedDay,
        recordedMonth,
        recordedAt,
      );

    const id = Number(res.lastInsertRowid);
    const row = this.db
      .prepare('SELECT * FROM usage_ledger WHERE id = ?')
      .get(id) as Record<string, unknown>;
    return this.mapUsageEntry(row);
  }

  queryUsageSummary(filter: UsageSummaryFilter = {}): UsageSummaryResult {
    const clauses: string[] = [];
    const params: Array<string> = [];

    if (filter.workerId) {
      clauses.push('worker_id = ?');
      params.push(filter.workerId);
    }
    if (filter.providerId) {
      clauses.push('provider_id = ?');
      params.push(filter.providerId);
    }
    if (filter.modelId) {
      clauses.push('model_id = ?');
      params.push(filter.modelId);
    }
    if (filter.planId) {
      clauses.push('plan_id = ?');
      params.push(filter.planId);
    }
    if (filter.day) {
      clauses.push('recorded_day = ?');
      params.push(filter.day);
    }
    if (filter.month) {
      clauses.push('recorded_month = ?');
      params.push(filter.month);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
           COALESCE(SUM(estimated_cost), 0) AS estimated_cost,
           COALESCE(SUM(turns), 0) AS turns,
           COALESCE(SUM(duration_ms), 0) AS duration_ms,
           COUNT(*) AS entry_count
         FROM usage_ledger ${where}`,
      )
      .get(...params) as Record<string, unknown>;

    return {
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      cacheReadTokens: Number(row.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
      estimatedCost: Number(Number(row.estimated_cost ?? 0).toFixed(6)),
      turns: Number(row.turns ?? 0),
      durationMs: Number(row.duration_ms ?? 0),
      entryCount: Number(row.entry_count ?? 0),
    };
  }

  listTasksWithWorktree(): TaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE (worktree_path IS NOT NULL AND worktree_path != '')
            OR (worktree_branch IS NOT NULL AND worktree_branch != '')
         ORDER BY updated_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapTask(row));
  }

  queryUsageReport(
    options: { readonly days?: number; readonly recentLimit?: number } = {},
  ): UsageReportResult {
    const days = Math.min(90, Math.max(1, Math.round(options.days ?? 14)));
    const recentLimit = Math.min(
      100,
      Math.max(1, Math.round(options.recentLimit ?? 25)),
    );
    const nowMs = this.now();
    const todayDay = formatLocalDay(nowMs);
    const currentMonth = todayDay.slice(0, 7);
    const startDay = formatLocalDay(nowMs - (days - 1) * 86_400_000);

    const today = this.queryUsageSummary({ day: todayDay });
    const thisMonth = this.queryUsageSummary({ month: currentMonth });
    const allTime = this.queryUsageSummary();

    const dayRows = this.db
      .prepare(
        `SELECT
           recorded_day AS day,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
           COALESCE(SUM(estimated_cost), 0) AS estimated_cost,
           COALESCE(SUM(turns), 0) AS turns,
           COALESCE(SUM(duration_ms), 0) AS duration_ms,
           COUNT(*) AS entry_count
         FROM usage_ledger
         WHERE recorded_day >= ?
         GROUP BY recorded_day
         ORDER BY recorded_day ASC`,
      )
      .all(startDay) as Array<Record<string, unknown>>;

    const dayMap = new Map<string, UsageDailyBreakdown>();
    for (const row of dayRows) {
      const day = String(row.day);
      dayMap.set(day, {
        day,
        inputTokens: Number(row.input_tokens ?? 0),
        outputTokens: Number(row.output_tokens ?? 0),
        cacheReadTokens: Number(row.cache_read_tokens ?? 0),
        cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
        estimatedCost: Number(Number(row.estimated_cost ?? 0).toFixed(6)),
        turns: Number(row.turns ?? 0),
        durationMs: Number(row.duration_ms ?? 0),
        entryCount: Number(row.entry_count ?? 0),
      });
    }

    const byDay: UsageDailyBreakdown[] = [];
    for (let i = days - 1; i >= 0; i -= 1) {
      const d = formatLocalDay(nowMs - i * 86_400_000);
      byDay.push(
        dayMap.get(d) ?? {
          day: d,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          estimatedCost: 0,
          turns: 0,
          durationMs: 0,
          entryCount: 0,
        },
      );
    }

    const modelRows = this.db
      .prepare(
        `SELECT
           worker_id,
           provider_id,
           model_id,
           cost_unit,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
           COALESCE(SUM(estimated_cost), 0) AS estimated_cost,
           COALESCE(SUM(turns), 0) AS turns,
           COALESCE(SUM(duration_ms), 0) AS duration_ms,
           COUNT(*) AS entry_count
         FROM usage_ledger
         GROUP BY worker_id, provider_id, model_id, cost_unit
         ORDER BY estimated_cost DESC, (input_tokens + output_tokens) DESC`,
      )
      .all() as Array<Record<string, unknown>>;

    const byModel: UsageModelBreakdown[] = modelRows.map((row) => {
      const rawUnit = String(row.cost_unit);
      const costUnit: 'CNY' | 'USD' | 'credits' =
        rawUnit === 'USD' || rawUnit === 'credits' ? rawUnit : 'CNY';
      return {
        workerId: String(row.worker_id),
        providerId: String(row.provider_id),
        modelId: String(row.model_id),
        costUnit,
        inputTokens: Number(row.input_tokens ?? 0),
        outputTokens: Number(row.output_tokens ?? 0),
        cacheReadTokens: Number(row.cache_read_tokens ?? 0),
        cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
        estimatedCost: Number(Number(row.estimated_cost ?? 0).toFixed(6)),
        turns: Number(row.turns ?? 0),
        durationMs: Number(row.duration_ms ?? 0),
        entryCount: Number(row.entry_count ?? 0),
      };
    });

    const recentRows = this.db
      .prepare(
        `SELECT * FROM usage_ledger
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(recentLimit) as Array<Record<string, unknown>>;

    return {
      todayDay,
      currentMonth,
      today,
      thisMonth,
      allTime,
      byDay,
      byModel,
      recentEntries: recentRows.map((row) => this.mapUsageEntry(row)),
    };
  }

  /**
   * Produces a `LocalBudgetProvider` callback compatible with
   * `@agentmesh/adapter-dsh`'s `DshQuotaAggregator`, resolving real daily/monthly
   * spend from `usage_ledger` and matching limits from `budgets`
   * (precedence: model > provider > worker > global).
   */
  createLocalBudgetProvider(): LocalBudgetProvider {
    return ({ workerId, providerId, modelId }): LocalBudget => {
      const nowMs = this.now();
      const today = formatLocalDay(nowMs);
      const month = today.slice(0, 7);

      const policies = this.listBudgets(true);
      const modelPolicy =
        policies.find(
          (b) =>
            b.scopeType === 'model' &&
            (b.scopeKey === `${providerId}/${modelId}` ||
              b.scopeKey === modelId),
        );
      const providerPolicy = policies.find(
        (b) => b.scopeType === 'provider' && b.scopeKey === providerId,
      );
      const workerPolicy = policies.find(
        (b) => b.scopeType === 'worker' && b.scopeKey === workerId,
      );
      const globalPolicy = policies.find((b) => b.scopeType === 'global');

      const matched = modelPolicy ?? providerPolicy ?? workerPolicy ?? globalPolicy;
      const scopeFilter: UsageSummaryFilter = modelPolicy
        ? { workerId, providerId, modelId }
        : providerPolicy
          ? { workerId, providerId }
          : workerPolicy
            ? { workerId }
            : globalPolicy
              ? {}
              : { workerId };

      const daily = this.queryUsageSummary({ ...scopeFilter, day: today });
      const monthly = this.queryUsageSummary({ ...scopeFilter, month });

      return {
        dailyUsedCost: daily.estimatedCost,
        ...(matched?.dailyLimitCost !== undefined
          ? { dailyLimitCost: matched.dailyLimitCost }
          : {}),
        monthlyUsedCost: Math.max(monthly.estimatedCost, daily.estimatedCost),
        ...(matched?.monthlyLimitCost !== undefined
          ? { monthlyLimitCost: matched.monthlyLimitCost }
          : {}),
        currency: matched?.currency ?? 'CNY',
      };
    };
  }

  private mapUsageEntry(row: Record<string, unknown>): UsageLedgerEntry {
    const planId = toOptionalString(row.plan_id);
    const taskId = toOptionalString(row.task_id);
    const sessionId = toOptionalString(row.session_id);
    const rawUnit = String(row.cost_unit);
    const costUnit: 'CNY' | 'USD' | 'credits' =
      rawUnit === 'USD' || rawUnit === 'credits' ? rawUnit : 'CNY';

    return {
      id: Number(row.id),
      ...(planId ? { planId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(sessionId ? { sessionId } : {}),
      workerId: String(row.worker_id),
      providerId: String(row.provider_id),
      modelId: String(row.model_id),
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      cacheReadTokens: Number(row.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
      estimatedCost: Number(row.estimated_cost ?? 0),
      costUnit,
      turns: Number(row.turns ?? 0),
      durationMs: Number(row.duration_ms ?? 0),
      recordedDay: String(row.recorded_day),
      recordedMonth: String(row.recorded_month),
      recordedAt: String(row.recorded_at),
    };
  }
}
