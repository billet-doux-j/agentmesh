import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  checkPathSafety,
  MergeWorktreeResultSchema,
  TaskVerifyResultSchema,
  type MergeWorktreeMode,
  type MergeWorktreeResult,
  type TaskVerifyResult,
  type Workspace,
} from '@agentmesh/shared';
import {
  probeGitRepo,
  resolveGitCommitIdentityArgs,
  runGit,
} from './git-exec.js';

export interface GitWorktreeManagerOptions {
  /** Base folder where isolated worktrees are created outside the main repo. */
  readonly worktreeBaseDir?: string;
  readonly defaultVerifyTimeoutMs?: number;
  readonly maxVerifyOutputBytes?: number;
}

export interface AcquireExecutionContextInput {
  readonly planId: string;
  readonly nodeId: string;
  readonly taskId: string;
  readonly baseBranch?: string;
}

export interface ExecutionContext {
  readonly workspace: Workspace;
  readonly mode: 'git-worktree' | 'serial-lock';
  readonly executionPath: string;
  readonly branch?: string;
  readonly baseBranch?: string;
  readonly baseCommitSha?: string;
  /** Releases serial-lock mutex (no-op for git-worktree, which lives until merge/cleanup). */
  release(): void;
}

export interface DiffInspectionResult {
  readonly changedFiles: string[];
  readonly diffStat: string;
  readonly diffPreview: string;
  readonly hasUncommittedChanges: boolean;
}

export interface MergeWorktreeOptions {
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly targetBranch?: string;
  readonly mode?: MergeWorktreeMode;
  readonly commitMessage?: string;
  readonly deleteBranchAfterMerge?: boolean;
  readonly removeWorktreeOnKeepBranch?: boolean;
}

export interface CleanupWorktreeOptions {
  readonly repoPath: string;
  readonly worktreePath?: string;
  readonly branch?: string;
  readonly keepBranch?: boolean;
}

export interface VerifyCommandsOptions {
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly continueOnError?: boolean;
}

function defaultWorktreeBaseDir(): string {
  const dir =
    process.env.AGENTMESH_WORKTREE_DIR?.trim() ||
    path.join(os.homedir(), '.agentmesh', 'worktrees');
  return dir;
}

function sanitizeRefSegment(value: string): string {
  const cleaned = value
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return cleaned || 'task';
}

function normalizeLockKey(dirPath: string): string {
  return path.resolve(dirPath).replace(/[\\/]+$/, '').toLowerCase();
}

/**
 * Simple FIFO async mutex guaranteeing strict serial execution order.
 */
class FifoMutex {
  private locked = false;
  private readonly waiters: Array<() => void> = [];

  async acquire(): Promise<() => void> {
    if (this.locked) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    this.locked = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next();
      } else {
        this.locked = false;
      }
    };
  }

  get isLocked(): boolean {
    return this.locked;
  }
}

function parsePorcelainStatus(stdout: string): {
  readonly allFiles: string[];
  readonly untrackedFiles: string[];
} {
  const allFiles: string[] = [];
  const untrackedFiles: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2);
    let filePart = rawLine.slice(3).trim();
    if (!filePart) continue;

    // Strip surrounding quotes produced by git for paths with special chars
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      filePart = filePart.slice(1, -1);
    }
    // Rename format: "old/path -> new/path"
    const arrowIdx = filePart.lastIndexOf(' -> ');
    if (arrowIdx >= 0) {
      filePart = filePart.slice(arrowIdx + 4).trim();
    }

    allFiles.push(filePart);
    if (status === '??') {
      untrackedFiles.push(filePart);
    }
  }
  return { allFiles, untrackedFiles };
}

async function runShellVerifyCommand(
  cwd: string,
  command: string,
  timeoutMs: number,
  maxOutputBytes: number,
): Promise<TaskVerifyResult> {
  const startedAt = Date.now();

  return await new Promise<TaskVerifyResult>((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }, 2_000).unref();
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < maxOutputBytes) {
        const remaining = maxOutputBytes - stdoutBytes;
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += Math.min(chunk.length, remaining);
        if (chunk.length > remaining) stdoutTruncated = true;
      } else {
        stdoutTruncated = true;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < maxOutputBytes) {
        const remaining = maxOutputBytes - stderrBytes;
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += Math.min(chunk.length, remaining);
        if (chunk.length > remaining) stderrTruncated = true;
      } else {
        stderrTruncated = true;
      }
    });

    const finalize = (code: number | null, errMsg?: string) => {
      clearTimeout(timer);
      let stdout = Buffer.concat(stdoutChunks).toString('utf8');
      let stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (stdoutTruncated) stdout += '\n...[stdout truncated]';
      if (stderrTruncated) stderr += '\n...[stderr truncated]';
      if (timedOut) {
        stderr = `${stderr}\n[command timed out after ${String(timeoutMs)}ms]`.trim();
      } else if (errMsg) {
        stderr = `${stderr}\n${errMsg}`.trim();
      }
      const exitCode = timedOut ? 124 : code ?? 1;
      resolve(
        TaskVerifyResultSchema.parse({
          command,
          exitCode,
          stdout,
          stderr,
          durationMs: Math.max(0, Date.now() - startedAt),
          passed: !timedOut && exitCode === 0,
        }),
      );
    };

    child.on('error', (err) => finalize(1, err.message));
    child.on('close', (code) => finalize(code));
  });
}

/**
 * Manages parallel isolated `git worktree` sandboxes for Git repositories
 * and FIFO serial locks for non-Git workspaces, plus diff inspection,
 * verification command execution, conflict-safe merging, and cleanup.
 */
export class GitWorktreeManager {
  private readonly worktreeBaseDir: string;
  private readonly defaultVerifyTimeoutMs: number;
  private readonly maxVerifyOutputBytes: number;

  private readonly serialLocks = new Map<string, FifoMutex>();
  private readonly repoCriticalLocks = new Map<string, FifoMutex>();

  constructor(options: GitWorktreeManagerOptions = {}) {
    this.worktreeBaseDir = options.worktreeBaseDir ?? defaultWorktreeBaseDir();
    this.defaultVerifyTimeoutMs = options.defaultVerifyTimeoutMs ?? 120_000;
    this.maxVerifyOutputBytes = options.maxVerifyOutputBytes ?? 32 * 1024;
  }

  private getSerialLock(workspacePath: string): FifoMutex {
    const key = normalizeLockKey(workspacePath);
    let lock = this.serialLocks.get(key);
    if (!lock) {
      lock = new FifoMutex();
      this.serialLocks.set(key, lock);
    }
    return lock;
  }

  private getRepoCriticalLock(repoPath: string): FifoMutex {
    const key = normalizeLockKey(repoPath);
    let lock = this.repoCriticalLocks.get(key);
    if (!lock) {
      lock = new FifoMutex();
      this.repoCriticalLocks.set(key, lock);
    }
    return lock;
  }

  /**
   * Acquires an isolated execution context for a task:
   * - Git repos (`git-worktree`): creates a dedicated branch & worktree outside the main tree.
   * - Non-Git directories (`serial-lock`): acquires a FIFO exclusive lock on the directory.
   */
  async acquireExecutionContext(
    workspace: Workspace,
    input: AcquireExecutionContextInput,
  ): Promise<ExecutionContext> {
    const safety = checkPathSafety(workspace.path);
    if (!safety.safe) {
      throw new Error(
        `Refused to execute in unsafe workspace "${workspace.path}": ${safety.reason ?? 'blocked'}`,
      );
    }

    if (workspace.concurrencyMode === 'serial-lock' || !workspace.isGitRepo) {
      const release = await this.getSerialLock(workspace.path).acquire();
      return {
        workspace,
        mode: 'serial-lock',
        executionPath: workspace.path,
        release,
      };
    }

    const releaseRepoLock = await this.getRepoCriticalLock(
      workspace.path,
    ).acquire();
    try {
      const probe = await probeGitRepo(workspace.path);
      if (!probe.isGitRepo) {
        // Fallback safely to serial lock if .git disappeared since registration
        releaseRepoLock();
        const release = await this.getSerialLock(workspace.path).acquire();
        return {
          workspace,
          mode: 'serial-lock',
          executionPath: workspace.path,
          release,
        };
      }
      if (!probe.hasHeadCommit || !probe.headCommitSha) {
        throw new Error(
          `Git repository "${workspace.path}" has no commits yet; create an initial commit before using git worktree isolation`,
        );
      }

      const baseBranch = input.baseBranch ?? probe.defaultBranch ?? workspace.defaultBranch;
      const baseRef = baseBranch ?? probe.headCommitSha;
      const baseShaRes = await runGit(
        ['rev-parse', '--verify', baseRef],
        workspace.path,
      );
      const baseCommitSha =
        baseShaRes.exitCode === 0 && baseShaRes.stdout.trim()
          ? baseShaRes.stdout.trim()
          : probe.headCommitSha;

      const shortId = randomUUID().slice(0, 8);
      const branch = `agentmesh/${sanitizeRefSegment(input.planId)}-${sanitizeRefSegment(input.nodeId)}-${shortId}`;
      const worktreeDir = path.join(
        this.worktreeBaseDir,
        sanitizeRefSegment(workspace.id),
        `${sanitizeRefSegment(input.taskId)}-${shortId}`,
      );
      await mkdir(path.dirname(worktreeDir), { recursive: true });

      const addRes = await runGit(
        ['worktree', 'add', '-b', branch, worktreeDir, baseCommitSha],
        workspace.path,
      );
      if (addRes.exitCode !== 0) {
        throw new Error(
          `git worktree add failed for "${workspace.path}": ${addRes.stderr.trim() || addRes.stdout.trim()}`,
        );
      }

      return {
        workspace,
        mode: 'git-worktree',
        executionPath: worktreeDir,
        branch,
        ...(baseBranch ? { baseBranch } : {}),
        baseCommitSha,
        release() {
          // Worktree stays intact until mergeWorktree() or cleanupWorktree()
        },
      };
    } finally {
      releaseRepoLock();
    }
  }

  /**
   * Non-destructively inspects both committed and uncommitted/untracked changes
   * inside a task worktree relative to `baseRef`.
   */
  async inspectChanges(
    worktreePath: string,
    baseRef: string,
    options: { readonly maxDiffLines?: number } = {},
  ): Promise<DiffInspectionResult> {
    const maxDiffLines = Math.min(Math.max(options.maxDiffLines ?? 120, 10), 1_000);

    const [committedRes, statusRes, diffStatRes, diffRes] = await Promise.all([
      runGit(['diff', '--name-only', `${baseRef}...HEAD`], worktreePath),
      runGit(['status', '--porcelain=v1', '-uall'], worktreePath),
      runGit(['diff', '--stat', baseRef], worktreePath),
      runGit(['diff', baseRef], worktreePath),
    ]);

    const committedFiles =
      committedRes.exitCode === 0
        ? committedRes.stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
        : [];
    const statusParsed = parsePorcelainStatus(statusRes.stdout);
    const hasUncommittedChanges = statusParsed.allFiles.length > 0;

    const changedSet = new Set<string>([
      ...committedFiles,
      ...statusParsed.allFiles,
    ]);
    const changedFiles = [...changedSet].sort();

    const statParts: string[] = [];
    if (diffStatRes.stdout.trim()) {
      statParts.push(diffStatRes.stdout.trimEnd());
    }
    if (statusParsed.untrackedFiles.length > 0) {
      statParts.push(
        ...statusParsed.untrackedFiles.map((f) => ` ${f} | [untracked]`),
      );
    }
    const diffStat = statParts.join('\n');

    const previewLines: string[] = [];
    if (diffRes.stdout.trim()) {
      previewLines.push(...diffRes.stdout.split(/\r?\n/));
    }

    for (const relFile of statusParsed.untrackedFiles) {
      if (previewLines.length >= maxDiffLines) break;
      const absFile = path.join(worktreePath, relFile);
      try {
        const info = await stat(absFile);
        if (!info.isFile()) continue;
        if (info.size > 64 * 1024) {
          previewLines.push(`+++ ${relFile} (untracked, ${String(info.size)} bytes)`);
          continue;
        }
        const content = await readFile(absFile, 'utf8');
        previewLines.push(`+++ ${relFile} (untracked)`);
        for (const line of content.split(/\r?\n/).slice(0, 40)) {
          previewLines.push(`+${line}`);
          if (previewLines.length >= maxDiffLines) break;
        }
      } catch {
        previewLines.push(`+++ ${relFile} (untracked)`);
      }
    }

    let diffPreview: string;
    if (previewLines.length > maxDiffLines) {
      diffPreview = `${previewLines.slice(0, maxDiffLines).join('\n')}\n...(${String(previewLines.length - maxDiffLines)} more lines truncated)`;
    } else {
      diffPreview = previewLines.join('\n');
    }

    return {
      changedFiles,
      diffStat,
      diffPreview,
      hasUncommittedChanges,
    };
  }

  /**
   * Runs verification commands sequentially in `cwd` and collects structured results.
   */
  async runVerifyCommands(
    cwd: string,
    commands: readonly string[],
    options: VerifyCommandsOptions = {},
  ): Promise<TaskVerifyResult[]> {
    const timeoutMs = options.timeoutMs ?? this.defaultVerifyTimeoutMs;
    const maxOutputBytes = options.maxOutputBytes ?? this.maxVerifyOutputBytes;
    const continueOnError = options.continueOnError ?? false;
    const results: TaskVerifyResult[] = [];

    for (const cmd of commands) {
      const trimmed = cmd.trim();
      if (!trimmed) continue;
      const res = await runShellVerifyCommand(
        cwd,
        trimmed,
        timeoutMs,
        maxOutputBytes,
      );
      results.push(res);
      if (!res.passed && !continueOnError) {
        break;
      }
    }
    return results;
  }

  /**
   * Commits any uncommitted changes on the isolated task branch, merges it into
   * the repository target branch (`squash`, `merge`, or `keep_branch`), detects
   * conflicts safely without leaving dirty merge state, and cleans up resources.
   */
  async mergeWorktree(
    options: MergeWorktreeOptions,
  ): Promise<MergeWorktreeResult> {
    const mode: MergeWorktreeMode = options.mode ?? 'squash';
    const deleteBranchAfterMerge = options.deleteBranchAfterMerge ?? true;

    const releaseRepoLock = await this.getRepoCriticalLock(
      options.repoPath,
    ).acquire();
    try {
      // 1. Auto-commit any pending worktree edits onto the isolated task branch
      const wtStatus = await runGit(
        ['status', '--porcelain=v1', '-uall'],
        options.worktreePath,
      );
      if (wtStatus.exitCode === 0 && wtStatus.stdout.trim().length > 0) {
        const addAll = await runGit(['add', '-A'], options.worktreePath);
        if (addAll.exitCode !== 0) {
          throw new Error(
            `git add failed in worktree "${options.worktreePath}": ${addAll.stderr}`,
          );
        }
        const idArgs = await resolveGitCommitIdentityArgs(options.worktreePath);
        const commitMsg =
          options.commitMessage ??
          `agentmesh: checkpoint task changes on ${options.branch}`;
        const commitRes = await runGit(
          [...idArgs, 'commit', '-m', commitMsg],
          options.worktreePath,
        );
        if (
          commitRes.exitCode !== 0 &&
          !commitRes.stdout.includes('nothing to commit')
        ) {
          throw new Error(
            `git commit failed in worktree "${options.worktreePath}": ${commitRes.stderr || commitRes.stdout}`,
          );
        }
      }

      const currentBranchRes = await runGit(
        ['symbolic-ref', '--short', 'HEAD'],
        options.repoPath,
      );
      const currentBranch =
        currentBranchRes.exitCode === 0 && currentBranchRes.stdout.trim()
          ? currentBranchRes.stdout.trim()
          : undefined;
      const targetBranch = options.targetBranch ?? currentBranch;

      // 2. keep_branch mode: preserve branch without touching target branch
      if (mode === 'keep_branch') {
        if (options.removeWorktreeOnKeepBranch) {
          await this.removeWorktreeUnsafe(options.repoPath, options.worktreePath);
        }
        return MergeWorktreeResultSchema.parse({
          merged: false,
          mode,
          branch: options.branch,
          ...(targetBranch ? { targetBranch } : {}),
          conflictFiles: [],
          message: `Kept task branch "${options.branch}" without merging`,
        });
      }

      if (!targetBranch) {
        throw new Error(
          `Cannot determine target branch in "${options.repoPath}" (detached HEAD); specify targetBranch explicitly`,
        );
      }

      // 3. Ensure target branch is checked out in main repository
      if (currentBranch !== targetBranch) {
        const checkoutRes = await runGit(
          ['checkout', targetBranch],
          options.repoPath,
        );
        if (checkoutRes.exitCode !== 0) {
          throw new Error(
            `Failed to checkout target branch "${targetBranch}": ${checkoutRes.stderr || checkoutRes.stdout}`,
          );
        }
      }

      // Check whether the task branch actually has commits ahead of targetBranch
      const aheadRes = await runGit(
        ['rev-list', '--count', `${targetBranch}..${options.branch}`],
        options.repoPath,
      );
      const aheadCount = Number.parseInt(aheadRes.stdout.trim(), 10);
      if (aheadRes.exitCode === 0 && aheadCount === 0) {
        const headSha = (
          await runGit(['rev-parse', 'HEAD'], options.repoPath)
        ).stdout.trim();
        await this.removeWorktreeUnsafe(options.repoPath, options.worktreePath);
        if (deleteBranchAfterMerge) {
          await runGit(['branch', '-D', options.branch], options.repoPath);
        }
        return MergeWorktreeResultSchema.parse({
          merged: true,
          mode,
          branch: options.branch,
          targetBranch,
          ...(headSha ? { commitSha: headSha } : {}),
          conflictFiles: [],
          message: `Branch "${options.branch}" had no new changes ahead of "${targetBranch}"`,
        });
      }

      const idArgs = await resolveGitCommitIdentityArgs(options.repoPath);
      const mergeMessage =
        options.commitMessage ??
        (mode === 'squash'
          ? `agentmesh: squash merge ${options.branch}`
          : `agentmesh: merge ${options.branch}`);

      if (mode === 'squash') {
        const squashRes = await runGit(
          ['merge', '--squash', options.branch],
          options.repoPath,
        );
        if (squashRes.exitCode !== 0) {
          const conflictFiles = await this.collectConflictFiles(options.repoPath);
          await this.abortMergeState(options.repoPath);
          return MergeWorktreeResultSchema.parse({
            merged: false,
            mode,
            branch: options.branch,
            targetBranch,
            conflictFiles,
            message:
              conflictFiles.length > 0
                ? `Squash merge conflict in ${String(conflictFiles.length)} file(s): ${conflictFiles.join(', ')}`
                : `Squash merge failed: ${squashRes.stderr.trim() || squashRes.stdout.trim()}`,
          });
        }

        const stagedDiff = await runGit(
          ['diff', '--cached', '--quiet'],
          options.repoPath,
        );
        if (stagedDiff.exitCode !== 0) {
          const commitRes = await runGit(
            [...idArgs, 'commit', '-m', mergeMessage],
            options.repoPath,
          );
          if (commitRes.exitCode !== 0) {
            await this.abortMergeState(options.repoPath);
            throw new Error(
              `git commit after squash failed: ${commitRes.stderr || commitRes.stdout}`,
            );
          }
        }
      } else {
        const mergeRes = await runGit(
          [...idArgs, 'merge', '--no-ff', options.branch, '-m', mergeMessage],
          options.repoPath,
        );
        if (mergeRes.exitCode !== 0) {
          const conflictFiles = await this.collectConflictFiles(options.repoPath);
          await this.abortMergeState(options.repoPath);
          return MergeWorktreeResultSchema.parse({
            merged: false,
            mode,
            branch: options.branch,
            targetBranch,
            conflictFiles,
            message:
              conflictFiles.length > 0
                ? `Merge conflict in ${String(conflictFiles.length)} file(s): ${conflictFiles.join(', ')}`
                : `Merge failed: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`,
          });
        }
      }

      const shaRes = await runGit(['rev-parse', 'HEAD'], options.repoPath);
      const commitSha =
        shaRes.exitCode === 0 && shaRes.stdout.trim()
          ? shaRes.stdout.trim()
          : undefined;

      // 4. Remove worktree and optionally delete merged branch
      await this.removeWorktreeUnsafe(options.repoPath, options.worktreePath);
      if (deleteBranchAfterMerge) {
        await runGit(['branch', '-D', options.branch], options.repoPath);
      }

      return MergeWorktreeResultSchema.parse({
        merged: true,
        mode,
        branch: options.branch,
        targetBranch,
        ...(commitSha ? { commitSha } : {}),
        conflictFiles: [],
        message: `Successfully merged "${options.branch}" into "${targetBranch}" (${mode})`,
      });
    } finally {
      releaseRepoLock();
    }
  }

  /**
   * Removes an isolated worktree directory and optionally deletes its branch
   * (used on cancellation or abandoned runs).
   */
  async cleanupWorktree(options: CleanupWorktreeOptions): Promise<void> {
    const releaseRepoLock = await this.getRepoCriticalLock(
      options.repoPath,
    ).acquire();
    try {
      if (options.worktreePath) {
        await this.removeWorktreeUnsafe(options.repoPath, options.worktreePath);
      }
      if (options.branch && !options.keepBranch) {
        await runGit(['branch', '-D', options.branch], options.repoPath);
      }
    } finally {
      releaseRepoLock();
    }
  }

  private async collectConflictFiles(repoPath: string): Promise<string[]> {
    const res = await runGit(
      ['diff', '--name-only', '--diff-filter=U'],
      repoPath,
    );
    if (res.exitCode !== 0) return [];
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .sort();
  }

  private async abortMergeState(repoPath: string): Promise<void> {
    const abortRes = await runGit(['merge', '--abort'], repoPath);
    if (abortRes.exitCode !== 0) {
      // `git merge --squash` does not create MERGE_HEAD, so reset --merge restores index & worktree safely
      await runGit(['reset', '--merge'], repoPath);
    }
    await rm(path.join(repoPath, '.git', 'SQUASH_MSG'), { force: true });
  }

  private async removeWorktreeUnsafe(
    repoPath: string,
    worktreePath: string,
  ): Promise<void> {
    const rmRes = await runGit(
      ['worktree', 'remove', '--force', worktreePath],
      repoPath,
    );
    if (rmRes.exitCode !== 0) {
      await rm(worktreePath, { recursive: true, force: true });
    }
    await runGit(['worktree', 'prune'], repoPath);
  }
}
