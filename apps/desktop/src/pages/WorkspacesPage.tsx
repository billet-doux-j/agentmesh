import { useMemo, useState, type FormEvent } from 'react';
import {
  FolderGit2,
  FolderPlus,
  FolderRoot,
  GitBranch,
  GitMerge,
  Lock,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  Dialog,
  EmptyState,
  InlineConfirmButton,
  PlanTaskStatusBadge,
  ToneBadge,
} from '../components/ui';
import { useDaemon } from '../context/DaemonContext';
import { formatRelativeTime } from '../lib/format';
import type { MergeWorktreeMode, WorktreeInfo } from '../lib/types';

export function WorkspacesPage() {
  const {
    api,
    workspaces,
    authorizedRoots,
    worktrees,
    refreshWorkspaces,
    refreshPlansAndWorktrees,
    notify,
  } = useDaemon();

  const [rescanning, setRescanning] = useState(false);
  const [search, setSearch] = useState('');
  const [onlyGit, setOnlyGit] = useState(false);

  // Progressive disclosure dialogs (keeps main table & worktrees above the fold)
  const [addWsOpen, setAddWsOpen] = useState(false);
  const [wsPath, setWsPath] = useState('');
  const [wsName, setWsName] = useState('');
  const [wsDesc, setWsDesc] = useState('');
  const [wsError, setWsError] = useState<string | null>(null);
  const [addingWs, setAddingWs] = useState(false);

  const [addRootOpen, setAddRootOpen] = useState(false);
  const [rootPath, setRootPath] = useState('');
  const [rootName, setRootName] = useState('');
  const [rootMaxDepth, setRootMaxDepth] = useState('1');
  const [rootAutoScan, setRootAutoScan] = useState(true);
  const [rootAllowCreate, setRootAllowCreate] = useState(true);
  const [rootError, setRootError] = useState<string | null>(null);
  const [addingRoot, setAddingRoot] = useState(false);

  // Ensure subproject dialog
  const [ensureRootId, setEnsureRootId] = useState<string | null>(null);
  const [ensureDirName, setEnsureDirName] = useState('');
  const [ensureInitGit, setEnsureInitGit] = useState(true);
  const [ensureDesc, setEnsureDesc] = useState('');
  const [ensureError, setEnsureError] = useState<string | null>(null);
  const [ensuring, setEnsuring] = useState(false);

  // Worktree action busy indicator
  const [busyWorktreeId, setBusyWorktreeId] = useState<string | null>(null);

  const filteredWorkspaces = useMemo(() => {
    const q = search.trim().toLowerCase();
    return workspaces.filter((w) => {
      if (onlyGit && !w.isGitRepo) return false;
      if (!q) return true;
      return [w.name, w.path, w.id, ...(w.techStack ?? []), w.description ?? '']
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [workspaces, search, onlyGit]);

  const activeWorktreesCount = worktrees.filter((w) => w.active).length;
  const gitReposCount = workspaces.filter((w) => w.isGitRepo).length;

  const handleRescan = async () => {
    setRescanning(true);
    try {
      await refreshWorkspaces(true);
      notify('success', '工作区目录已重新扫描');
    } finally {
      setRescanning(false);
    }
  };

  const handleAddWorkspace = async (e: FormEvent) => {
    e.preventDefault();
    if (!api) return;
    setWsError(null);
    if (!wsPath.trim()) {
      setWsError('请输入本地目录绝对路径（例如 D:\\projects\\my-app）');
      return;
    }
    setAddingWs(true);
    try {
      const saved = await api.registerWorkspace({
        path: wsPath.trim(),
        ...(wsName.trim() ? { name: wsName.trim() } : {}),
        ...(wsDesc.trim() ? { description: wsDesc.trim() } : {}),
      });
      setWsPath('');
      setWsName('');
      setWsDesc('');
      setAddWsOpen(false);
      await refreshWorkspaces(false);
      notify('success', '已登记白名单工作区', saved.name);
    } catch (err) {
      setWsError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddingWs(false);
    }
  };

  const handleAddRoot = async (e: FormEvent) => {
    e.preventDefault();
    if (!api) return;
    setRootError(null);
    if (!rootPath.trim()) {
      setRootError('请输入授权父目录绝对路径（例如 D:\\projects）');
      return;
    }
    setAddingRoot(true);
    try {
      const saved = await api.registerAuthorizedRoot({
        path: rootPath.trim(),
        ...(rootName.trim() ? { name: rootName.trim() } : {}),
        autoScan: rootAutoScan,
        allowCreateSubdir: rootAllowCreate,
        maxDepth: Number.parseInt(rootMaxDepth, 10) || 1,
      });
      setRootPath('');
      setRootName('');
      setAddRootOpen(false);
      await refreshWorkspaces(true);
      notify('success', '已添加授权父目录并完成扫描', saved.name);
    } catch (err) {
      setRootError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddingRoot(false);
    }
  };

  const handleEnsureWorkspace = async (e: FormEvent) => {
    e.preventDefault();
    if (!api || !ensureRootId) return;
    setEnsureError(null);
    if (!ensureDirName.trim()) {
      setEnsureError('请输入合法的子目录名');
      return;
    }
    setEnsuring(true);
    try {
      const created = await api.ensureWorkspace({
        parentRootId: ensureRootId,
        dirName: ensureDirName.trim(),
        initGit: ensureInitGit,
        ...(ensureDesc.trim() ? { description: ensureDesc.trim() } : {}),
      });
      setEnsureRootId(null);
      setEnsureDirName('');
      setEnsureDesc('');
      await refreshWorkspaces(false);
      notify('success', '已新建项目工作区', created.path);
    } catch (err) {
      setEnsureError(err instanceof Error ? err.message : String(err));
    } finally {
      setEnsuring(false);
    }
  };

  const handleMergeWorktree = async (
    wt: WorktreeInfo,
    mode: MergeWorktreeMode,
  ) => {
    if (!api) return;
    setBusyWorktreeId(wt.taskId);
    try {
      const res = await api.mergeTask(wt.taskId, {
        mode,
        deleteBranchAfterMerge: mode !== 'keep_branch',
      });
      await refreshPlansAndWorktrees();
      if (res.merged) {
        notify('success', `Worktree 合并成功 (${mode})`, res.message);
      } else {
        notify(
          'warn',
          '合并存在冲突',
          res.conflictFiles.length
            ? `冲突文件: ${res.conflictFiles.join(', ')}`
            : res.message,
        );
      }
    } catch (err) {
      notify(
        'error',
        'Worktree 合并失败',
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setBusyWorktreeId(null);
    }
  };

  const handleCleanupWorktree = async (wt: WorktreeInfo) => {
    if (!api) return;
    setBusyWorktreeId(wt.taskId);
    try {
      await api.cancelTask(wt.taskId, {
        keepBranch: false,
        reason: 'Cleaned from Workspaces panel',
      });
      await refreshPlansAndWorktrees();
      notify('info', '已取消并清理 Worktree', wt.branch ?? wt.nodeId);
    } catch (err) {
      notify(
        'error',
        '清理失败',
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setBusyWorktreeId(null);
    }
  };

  const ensureRootObj = authorizedRoots.find((r) => r.id === ensureRootId);

  return (
    <div className="space-y-4">
      {/* Page Header with Progressive Disclosure Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--color-foreground)]">
            工作区与 Git Worktree 隔离管理
          </h1>
          <p className="mt-0.5 text-xs text-[var(--color-muted-foreground)]">
            Git 仓库并行自动隔离 Worktree，非 Git 自动退化串行锁；严禁越权访问系统及凭据目录
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleRescan()}
            disabled={rescanning}
            className="am-btn am-btn-secondary h-8 px-3"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                rescanning ? 'animate-spin text-[var(--color-info)]' : ''
              }`}
              aria-hidden="true"
            />
            重新扫描
          </button>
          <button
            type="button"
            onClick={() => {
              setRootError(null);
              setAddRootOpen(true);
            }}
            className="am-btn am-btn-secondary h-8 px-3"
          >
            <FolderRoot
              className="h-3.5 w-3.5 text-[var(--color-info)]"
              aria-hidden="true"
            />
            添加授权父目录
          </button>
          <button
            type="button"
            onClick={() => {
              setWsError(null);
              setAddWsOpen(true);
            }}
            className="am-btn am-btn-primary h-8 px-3.5"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            登记白名单工作区
          </button>
        </div>
      </div>

      {/* Compact Overview Strip */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="am-panel rounded-xl p-3.5">
          <div className="text-xs text-[var(--color-muted-foreground)]">
            可用工作区
          </div>
          <div className="mt-1 flex items-baseline gap-2 font-mono tabular-nums">
            <span className="text-[20px] font-semibold text-[var(--color-foreground)]">
              {workspaces.length}
            </span>
            <span className="text-[11.5px] text-[var(--color-muted-foreground)]">
              {gitReposCount} 个支持 Git Worktree 并行
            </span>
          </div>
        </div>
        <div className="am-panel rounded-xl p-3.5">
          <div className="text-xs text-[var(--color-muted-foreground)]">
            活跃隔离 Worktree
          </div>
          <div className="mt-1 flex items-baseline gap-2 font-mono tabular-nums">
            <span className="text-[20px] font-semibold text-[var(--color-info)]">
              {activeWorktreesCount}
            </span>
            <span className="text-[11.5px] text-[var(--color-muted-foreground)]">
              / {worktrees.length} 总记录
            </span>
          </div>
        </div>
        <div className="am-panel rounded-xl p-3.5">
          <div className="text-xs text-[var(--color-muted-foreground)]">
            授权扫描父目录
          </div>
          <div className="mt-1 flex items-baseline gap-2 font-mono tabular-nums">
            <span className="text-[20px] font-semibold text-[var(--color-foreground)]">
              {authorizedRoots.length}
            </span>
            <span className="text-[11.5px] text-[var(--color-muted-foreground)]">
              支持自动发现与安全新建子项目
            </span>
          </div>
        </div>
      </div>

      {/* Active Git Worktrees Panel (Prioritized when active) */}
      <section className="am-panel rounded-xl p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-[13px] font-semibold text-[var(--color-foreground)]">
            <GitBranch
              className="h-4 w-4 text-[var(--color-info)]"
              aria-hidden="true"
            />
            活跃 Git Worktree 与保留分支（{worktrees.length}）
          </h2>
          <ToneBadge
            tone={activeWorktreesCount > 0 ? 'info' : 'neutral'}
            className="font-mono"
          >
            活跃中: {activeWorktreesCount}
          </ToneBadge>
        </div>

        {worktrees.length === 0 ? (
          <div className="mt-3">
            <EmptyState
              compact
              icon={<GitBranch className="h-4 w-4" aria-hidden="true" />}
              title="当前没有挂起或运行中的 Git Worktree"
              description="并行派发 Git 仓库子任务时将自动创建隔离分支并在此展示，支持一键 Squash / Merge 或回收。"
            />
          </div>
        ) : (
          <div className="mt-3 space-y-2">
            {worktrees.map((wt) => {
              const busy = busyWorktreeId === wt.taskId;
              const canMerge =
                wt.active &&
                wt.status !== 'running' &&
                wt.status !== 'pending_approval';
              return (
                <div
                  key={wt.taskId}
                  className="am-inset flex flex-wrap items-center justify-between gap-3 rounded-lg p-3 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <PlanTaskStatusBadge status={wt.status} />
                      <span className="font-semibold text-[var(--color-foreground)]">
                        {wt.workspaceName}
                      </span>
                      <span className="font-mono text-[11.5px] text-[var(--color-info)]">
                        {wt.branch ?? '—'}
                      </span>
                      {wt.baseBranch ? (
                        <span className="font-mono text-[11px] text-[var(--color-muted-foreground)]">
                          → {wt.baseBranch}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-1 truncate font-mono text-[11px] text-[var(--color-secondary-foreground)]">
                      计划：{wt.planTitle} · 节点 {wt.nodeId} · 模型 {wt.modelId}{' '}
                      · {formatRelativeTime(wt.updatedAt)}
                    </p>
                    {wt.worktreePath ? (
                      <p className="mt-0.5 truncate font-mono text-[11px] text-[var(--color-muted-foreground)]">
                        {wt.worktreePath}
                      </p>
                    ) : null}
                  </div>

                  {canMerge ? (
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleMergeWorktree(wt, 'squash')}
                        className="am-btn h-7 border-[var(--color-success-border)] bg-[var(--color-success-bg)] px-2.5 text-[11px] text-[var(--color-success)] hover:bg-emerald-500/20"
                      >
                        <GitMerge className="h-3 w-3" aria-hidden="true" />
                        Squash 合并
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleMergeWorktree(wt, 'merge')}
                        className="am-btn am-btn-secondary h-7 px-2.5 text-[11px]"
                      >
                        Merge 合并
                      </button>
                      <InlineConfirmButton
                        disabled={busy}
                        onConfirm={() => handleCleanupWorktree(wt)}
                        triggerLabel="清理回收"
                        confirmLabel="确认回收"
                        ariaLabel={`清理并回收 Worktree ${wt.branch ?? wt.nodeId}`}
                      />
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Workspaces Table */}
      <section className="am-panel rounded-xl p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-[13px] font-semibold text-[var(--color-foreground)]">
            <FolderGit2
              className="h-4 w-4 text-[var(--color-success)]"
              aria-hidden="true"
            />
            可用工作区列表（{filteredWorkspaces.length}）
          </h2>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--color-muted-foreground)]"
                aria-hidden="true"
              />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索路径 / 技术栈..."
                aria-label="搜索工作区路径或技术栈"
                className="am-input h-8 w-48 py-1 pr-7 pl-8 text-xs"
              />
              {search ? (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  aria-label="清除搜索"
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <button
              type="button"
              aria-pressed={onlyGit}
              onClick={() => setOnlyGit((v) => !v)}
              className={`am-btn h-8 px-2.5 text-xs ${
                onlyGit
                  ? 'border-[var(--color-success-border)] bg-[var(--color-success-bg)] text-[var(--color-success)]'
                  : 'am-btn-secondary'
              }`}
            >
              <GitBranch className="h-3 w-3" aria-hidden="true" />
              仅 Git 仓库
            </button>
          </div>
        </div>

        <div className="am-inset mt-3 overflow-x-auto rounded-lg">
          <table className="w-full min-w-[780px] border-collapse text-left text-xs">
            <thead className="bg-[var(--color-card)]">
              <tr className="border-b border-[var(--color-border-subtle)] text-[11px] font-medium uppercase tracking-wider text-[var(--color-muted-foreground)]">
                <th className="py-2.5 pr-3 pl-3.5">项目名称 / ID</th>
                <th className="px-3 py-2.5">路径</th>
                <th className="px-3 py-2.5">来源 / 并发模式</th>
                <th className="px-3 py-2.5">技术栈</th>
                <th className="py-2.5 pr-3.5 pl-3 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-border-subtle)]">
              {filteredWorkspaces.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="py-8 text-center text-xs text-[var(--color-muted-foreground)]"
                  >
                    暂无登记或扫描到的工作区，请点击右上角「登记白名单工作区」或「添加授权父目录」。
                  </td>
                </tr>
              ) : (
                filteredWorkspaces.map((ws) => (
                  <tr
                    key={ws.id}
                    className="transition-colors hover:bg-white/[0.025]"
                  >
                    <td className="py-2.5 pr-3 pl-3.5">
                      <div className="font-semibold text-[var(--color-foreground)]">
                        {ws.name}
                      </div>
                      <div className="font-mono text-[11px] text-[var(--color-muted-foreground)]">
                        {ws.id}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11.5px] text-[var(--color-secondary-foreground)]">
                      <div className="max-w-[320px] truncate" title={ws.path}>
                        {ws.path}
                      </div>
                      {ws.description ? (
                        <div className="mt-0.5 text-[11px] text-[var(--color-muted-foreground)]">
                          {ws.description}
                        </div>
                      ) : null}
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <ToneBadge
                          tone={ws.kind === 'whitelist' ? 'success' : 'info'}
                          className="text-[10.5px]"
                        >
                          {ws.kind === 'whitelist' ? '白名单' : '自动发现'}
                        </ToneBadge>
                        {ws.concurrencyMode === 'git-worktree' ? (
                          <ToneBadge
                            tone="success"
                            icon={
                              <GitBranch
                                className="h-3 w-3 shrink-0"
                                aria-hidden="true"
                              />
                            }
                            className="font-mono text-[10.5px]"
                          >
                            worktree
                            {ws.defaultBranch ? ` · ${ws.defaultBranch}` : ''}
                          </ToneBadge>
                        ) : (
                          <ToneBadge
                            tone="warn"
                            icon={
                              <Lock
                                className="h-3 w-3 shrink-0"
                                aria-hidden="true"
                              />
                            }
                            className="font-mono text-[10.5px]"
                          >
                            serial-lock
                          </ToneBadge>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex flex-wrap gap-1">
                        {ws.techStack.length > 0 ? (
                          ws.techStack.map((t) => (
                            <span
                              key={t}
                              className="rounded border border-[var(--color-border-subtle)] bg-[var(--color-card)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--color-secondary-foreground)]"
                            >
                              {t}
                            </span>
                          ))
                        ) : (
                          <span className="text-[var(--color-faint-foreground)]">
                            —
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3.5 pl-3 text-right">
                      <InlineConfirmButton
                        onConfirm={async () => {
                          if (!api) return;
                          await api.removeWorkspace(ws.id);
                          await refreshWorkspaces(false);
                          notify('info', '已移除工作区登记', ws.name);
                        }}
                        triggerLabel="移除"
                        confirmLabel="确认移除"
                        ariaLabel={`移除工作区 ${ws.name}`}
                        compactIconOnly
                        icon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
                      />
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Authorized Parent Roots */}
      <section className="am-panel rounded-xl p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-[13px] font-semibold text-[var(--color-foreground)]">
            <FolderRoot
              className="h-4 w-4 text-[var(--color-info)]"
              aria-hidden="true"
            />
            已授权扫描父目录（{authorizedRoots.length}）
          </h2>
        </div>

        {authorizedRoots.length === 0 ? (
          <div className="mt-3">
            <EmptyState
              compact
              icon={<FolderRoot className="h-4 w-4" aria-hidden="true" />}
              title="暂未登记授权父目录"
              description="添加后主 Agent 可自动发现其中的项目并安全调用 ensure_workspace 创建新项目。"
              action={
                <button
                  type="button"
                  onClick={() => {
                    setRootError(null);
                    setAddRootOpen(true);
                  }}
                  className="am-btn am-btn-secondary h-7.5 px-3"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  添加授权父目录
                </button>
              }
            />
          </div>
        ) : (
          <div className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-2">
            {authorizedRoots.map((root) => (
              <div
                key={root.id}
                className="am-inset flex items-center justify-between gap-3 rounded-lg p-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-[var(--color-foreground)]">
                      {root.name}
                    </span>
                    <ToneBadge tone="neutral" className="font-mono text-[10px]">
                      depth {root.maxDepth}
                    </ToneBadge>
                    {root.autoScan ? (
                      <ToneBadge tone="info" className="text-[10px]">
                        自动扫描
                      </ToneBadge>
                    ) : null}
                  </div>
                  <p className="mt-1 truncate font-mono text-[11px] text-[var(--color-muted-foreground)]">
                    {root.path}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {root.allowCreateSubdir ? (
                    <button
                      type="button"
                      onClick={() => {
                        setEnsureRootId(root.id);
                        setEnsureError(null);
                      }}
                      className="am-btn am-btn-secondary h-7 px-2.5 text-[11px] text-[var(--color-success)]"
                    >
                      <FolderPlus className="h-3 w-3" aria-hidden="true" />
                      新建子项目
                    </button>
                  ) : null}
                  <InlineConfirmButton
                    onConfirm={async () => {
                      if (!api) return;
                      await api.removeAuthorizedRoot(root.id);
                      await refreshWorkspaces(false);
                      notify('info', '已移除授权父目录', root.name);
                    }}
                    triggerLabel="移除"
                    confirmLabel="确认移除"
                    ariaLabel={`移除授权父目录 ${root.name}`}
                    compactIconOnly
                    icon={<Trash2 className="h-3.5 w-3.5" aria-hidden="true" />}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="flex items-center gap-2 text-[11.5px] text-[var(--color-muted-foreground)]">
        <ShieldCheck
          className="h-3.5 w-3.5 shrink-0 text-[var(--color-success)]"
          aria-hidden="true"
        />
        <span>
          路径边界防护：Daemon 自动拦截系统根目录以及 <code className="font-mono">.ssh</code> /{' '}
          <code className="font-mono">.dsh</code> / <code className="font-mono">.gemini</code>{' '}
          等敏感凭据目录的登记与访问请求。
        </span>
      </div>

      {/* DIALOG 1: Register Whitelist Workspace */}
      <Dialog
        open={addWsOpen}
        onClose={addingWs ? undefined : () => setAddWsOpen(false)}
        closable={!addingWs}
        title="登记手动白名单工作区"
        subtitle="将指定本机项目目录加入允许副 Agent 编排的安全白名单"
        maxWidthClass="max-w-lg"
      >
        <form onSubmit={handleAddWorkspace} className="space-y-3.5 text-xs" noValidate>
          <div>
            <label
              htmlFor="ws-path-input"
              className="mb-1 block text-[11.5px] font-medium text-[var(--color-secondary-foreground)]"
            >
              本地目录绝对路径 *
            </label>
            <input
              id="ws-path-input"
              type="text"
              data-autofocus
              value={wsPath}
              aria-invalid={Boolean(wsError)}
              onChange={(e) => {
                setWsPath(e.target.value);
                if (wsError) setWsError(null);
              }}
              placeholder="例如 D:\projects\my-app"
              className="am-input h-8.5 px-3 font-mono text-xs"
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="ws-name-input"
                className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
              >
                展示名（可选，默认目录名）
              </label>
              <input
                id="ws-name-input"
                type="text"
                value={wsName}
                onChange={(e) => setWsName(e.target.value)}
                placeholder="如 AgentMesh"
                className="am-input h-8.5 px-3 text-xs"
              />
            </div>
            <div>
              <label
                htmlFor="ws-desc-input"
                className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
              >
                简介说明（可选）
              </label>
              <input
                id="ws-desc-input"
                type="text"
                value={wsDesc}
                onChange={(e) => setWsDesc(e.target.value)}
                placeholder="项目用途或技术栈备忘"
                className="am-input h-8.5 px-3 text-xs"
              />
            </div>
          </div>

          {wsError ? (
            <div
              role="alert"
              className="rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] px-3 py-2 text-xs text-[var(--color-danger)]"
            >
              {wsError}
            </div>
          ) : null}

          <div className="flex justify-end gap-2 border-t border-[var(--color-border-subtle)] pt-3.5">
            <button
              type="button"
              disabled={addingWs}
              onClick={() => setAddWsOpen(false)}
              className="am-btn am-btn-secondary h-8 px-3.5"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={addingWs}
              className="am-btn am-btn-primary h-8 px-4"
            >
              {addingWs ? '登记中...' : '登记工作区'}
            </button>
          </div>
        </form>
      </Dialog>

      {/* DIALOG 2: Register Authorized Parent Root */}
      <Dialog
        open={addRootOpen}
        onClose={addingRoot ? undefined : () => setAddRootOpen(false)}
        closable={!addingRoot}
        title="添加授权父目录"
        subtitle="自动发现子项目，并允许主 Agent 通过 ensure_workspace 安全新建项目目录"
        maxWidthClass="max-w-lg"
      >
        <form onSubmit={handleAddRoot} className="space-y-3.5 text-xs" noValidate>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label
                htmlFor="root-path-input"
                className="mb-1 block text-[11.5px] font-medium text-[var(--color-secondary-foreground)]"
              >
                父目录绝对路径 *
              </label>
              <input
                id="root-path-input"
                type="text"
                data-autofocus
                value={rootPath}
                aria-invalid={Boolean(rootError)}
                onChange={(e) => {
                  setRootPath(e.target.value);
                  if (rootError) setRootError(null);
                }}
                placeholder="例如 D:\projects"
                className="am-input h-8.5 px-3 font-mono text-xs"
              />
            </div>
            <div>
              <label
                htmlFor="root-name-input"
                className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
              >
                别名（可选）
              </label>
              <input
                id="root-name-input"
                type="text"
                value={rootName}
                onChange={(e) => setRootName(e.target.value)}
                placeholder="个人项目库"
                className="am-input h-8.5 px-3 text-xs"
              />
            </div>
          </div>

          <div className="am-inset flex flex-wrap items-center justify-between gap-3 rounded-lg p-3 text-xs text-[var(--color-secondary-foreground)]">
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={rootAutoScan}
                onChange={(e) => setRootAutoScan(e.target.checked)}
                className="accent-sky-400"
              />
              自动扫描子项目
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={rootAllowCreate}
                onChange={(e) => setRootAllowCreate(e.target.checked)}
                className="accent-sky-400"
              />
              允许新建子目录
            </label>
            <label className="flex items-center gap-1.5">
              <span>扫描深度</span>
              <select
                value={rootMaxDepth}
                onChange={(e) => setRootMaxDepth(e.target.value)}
                aria-label="扫描深度"
                className="am-input h-7 w-auto px-2 font-mono text-xs"
              >
                <option value="1">1 层</option>
                <option value="2">2 层</option>
                <option value="3">3 层</option>
              </select>
            </label>
          </div>

          {rootError ? (
            <div
              role="alert"
              className="rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] px-3 py-2 text-xs text-[var(--color-danger)]"
            >
              {rootError}
            </div>
          ) : null}

          <div className="flex justify-end gap-2 border-t border-[var(--color-border-subtle)] pt-3.5">
            <button
              type="button"
              disabled={addingRoot}
              onClick={() => setAddRootOpen(false)}
              className="am-btn am-btn-secondary h-8 px-3.5"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={addingRoot}
              className="am-btn am-btn-primary h-8 px-4"
            >
              {addingRoot ? '添加并扫描...' : '添加授权父目录'}
            </button>
          </div>
        </form>
      </Dialog>

      {/* DIALOG 3: Ensure Subproject Workspace */}
      <Dialog
        open={Boolean(ensureRootId)}
        onClose={ensuring ? undefined : () => setEnsureRootId(null)}
        closable={!ensuring}
        title="在授权父目录下新建项目"
        subtitle={
          ensureRootObj
            ? `目标父目录：${ensureRootObj.path}`
            : '安全创建新项目子目录并登记为可用工作区'
        }
        maxWidthClass="max-w-md"
      >
        <form
          onSubmit={handleEnsureWorkspace}
          className="space-y-3.5 text-xs"
          noValidate
        >
          <div>
            <label
              htmlFor="ensure-dir-name"
              className="mb-1 block text-[11.5px] font-medium text-[var(--color-secondary-foreground)]"
            >
              子目录名 *
            </label>
            <input
              id="ensure-dir-name"
              type="text"
              data-autofocus
              value={ensureDirName}
              aria-invalid={Boolean(ensureError)}
              onChange={(e) => {
                setEnsureDirName(e.target.value);
                if (ensureError) setEnsureError(null);
              }}
              placeholder="my-new-service"
              className="am-input h-8.5 px-3 font-mono text-xs"
            />
          </div>
          <div>
            <label
              htmlFor="ensure-desc"
              className="mb-1 block text-[11.5px] text-[var(--color-secondary-foreground)]"
            >
              项目简介（可选）
            </label>
            <input
              id="ensure-desc"
              type="text"
              value={ensureDesc}
              onChange={(e) => setEnsureDesc(e.target.value)}
              className="am-input h-8.5 px-3 text-xs"
            />
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--color-secondary-foreground)]">
            <input
              type="checkbox"
              checked={ensureInitGit}
              onChange={(e) => setEnsureInitGit(e.target.checked)}
              className="accent-emerald-500"
            />
            自动执行 <code className="font-mono">git init</code> 初始化仓库（支持
            Worktree 并行隔离）
          </label>

          {ensureError ? (
            <div
              role="alert"
              className="rounded-lg border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] px-3 py-2 text-xs text-[var(--color-danger)]"
            >
              {ensureError}
            </div>
          ) : null}

          <div className="flex justify-end gap-2 border-t border-[var(--color-border-subtle)] pt-3.5">
            <button
              type="button"
              disabled={ensuring}
              onClick={() => setEnsureRootId(null)}
              className="am-btn am-btn-secondary h-8 px-3.5"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={ensuring}
              className="am-btn am-btn-primary h-8 px-4"
            >
              {ensuring ? '创建中...' : '创建并登记'}
            </button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
