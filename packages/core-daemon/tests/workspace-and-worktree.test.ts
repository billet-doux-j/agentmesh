import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GitWorktreeManager,
  runGit,
  SqliteStateStore,
  WorkspaceManager,
  WorkspaceNotFoundError,
  WorkspaceSecurityError,
} from '../src/index.js';

async function initTempGitRepo(repoDir: string): Promise<void> {
  await mkdir(repoDir, { recursive: true });
  const initMain = await runGit(['init', '-b', 'main'], repoDir);
  if (initMain.exitCode !== 0) {
    await runGit(['init'], repoDir);
  }
  await runGit(['config', 'user.name', 'Test User'], repoDir);
  await runGit(['config', 'user.email', 'test@agentmesh.local'], repoDir);
  await writeFile(path.join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  await writeFile(path.join(repoDir, 'shared.txt'), 'line1-original\nline2\n', 'utf8');
  await writeFile(
    path.join(repoDir, 'package.json'),
    JSON.stringify({
      name: 'demo-repo',
      description: 'Demo TypeScript repository',
      devDependencies: { typescript: '^5.0.0', vitest: '^3.0.0' },
    }),
    'utf8',
  );
  await writeFile(path.join(repoDir, 'tsconfig.json'), '{}', 'utf8');
  await runGit(['add', '-A'], repoDir);
  const commit = await runGit(['commit', '-m', 'chore: initial commit'], repoDir);
  expect(commit.exitCode).toBe(0);
}

describe('@agentmesh/core-daemon WorkspaceManager & GitWorktreeManager', () => {
  let tempDir: string;
  let store: SqliteStateStore;
  let workspaceManager: WorkspaceManager;
  let worktreeManager: GitWorktreeManager;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'agentmesh-ws-test-'));
    store = new SqliteStateStore({ dbPath: ':memory:' });
    workspaceManager = new WorkspaceManager(store);
    worktreeManager = new GitWorktreeManager({
      worktreeBaseDir: path.join(tempDir, '_worktrees'),
    });
  });

  afterEach(async () => {
    store.close();
    await rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });

  it('blocks sensitive, system, relative, UNC, and unauthorized paths rigorously', async () => {
    const blockedPaths = [
      'C:\\Windows\\System32',
      'C:\\Users\\Alice\\.dsh',
      'C:\\Users\\Alice\\.ssh',
      'C:\\Users\\Alice\\.gemini',
      'C:\\Users\\Alice\\workbuddy-vault',
      'C:\\',
      'C:\\Users\\Alice',
      'relative/project',
      '\\\\fileserver\\share\\repo',
    ];

    for (const p of blockedPaths) {
      await expect(
        workspaceManager.registerWorkspace({ path: p }),
      ).rejects.toThrow(WorkspaceSecurityError);
      await expect(
        workspaceManager.registerAuthorizedRoot({ path: p }),
      ).rejects.toThrow(WorkspaceSecurityError);
      await expect(
        workspaceManager.assertPathAuthorized(p),
      ).rejects.toThrow(WorkspaceSecurityError);
    }

    // Valid directory outside any registered workspace/root is still blocked by assertPathAuthorized
    const unregistered = path.join(tempDir, 'unregistered-dir');
    await mkdir(unregistered, { recursive: true });
    await expect(
      workspaceManager.assertPathAuthorized(unregistered),
    ).rejects.toThrow(WorkspaceSecurityError);
  });

  it('scans authorized parent roots, detects tech stack & concurrency mode, and enforces ensureWorkspace boundaries', async () => {
    const projectsRoot = path.join(tempDir, 'projects');
    const gitProj = path.join(projectsRoot, 'web-app');
    const plainDir = path.join(projectsRoot, 'docs-notes');
    const ignoredDir = path.join(projectsRoot, 'node_modules');

    await initTempGitRepo(gitProj);
    await mkdir(plainDir, { recursive: true });
    await writeFile(path.join(plainDir, 'notes.md'), '# Notes\n', 'utf8');
    await mkdir(ignoredDir, { recursive: true });

    const root = await workspaceManager.registerAuthorizedRoot({
      path: projectsRoot,
      name: 'My Projects',
      autoScan: true,
      allowCreateSubdir: true,
      maxDepth: 1,
    });

    const all = await workspaceManager.listWorkspaces();
    expect(all.map((w) => w.name).sort()).toEqual(['docs-notes', 'web-app']);

    const gitWs = all.find((w) => w.name === 'web-app');
    expect(gitWs?.isGitRepo).toBe(true);
    expect(gitWs?.concurrencyMode).toBe('git-worktree');
    expect(gitWs?.techStack).toEqual(
      expect.arrayContaining(['nodejs', 'typescript', 'vitest']),
    );
    expect(gitWs?.description).toBe('Demo TypeScript repository');

    const plainWs = all.find((w) => w.name === 'docs-notes');
    expect(plainWs?.isGitRepo).toBe(false);
    expect(plainWs?.concurrencyMode).toBe('serial-lock');

    // Filtering
    const onlyGit = await workspaceManager.listWorkspaces({ onlyGitRepos: true });
    expect(onlyGit).toHaveLength(1);
    expect(onlyGit[0]?.name).toBe('web-app');

    const tsOnly = await workspaceManager.listWorkspaces({ techStack: 'typescript' });
    expect(tsOnly).toHaveLength(1);

    // Safe ensureWorkspace creation with git init
    const created = await workspaceManager.ensureWorkspace({
      parentRootId: root.id,
      dirName: 'new-service',
      initGit: true,
      description: 'New microservice',
    });
    expect(created.name).toBe('new-service');
    expect(created.isGitRepo).toBe(true);
    expect(created.concurrencyMode).toBe('git-worktree');

    // Block unsafe dirName traversal / separators / unknown root / disallowed root
    await expect(
      workspaceManager.ensureWorkspace({
        parentRootId: root.id,
        dirName: '../escape',
        initGit: false,
      }),
    ).rejects.toThrow(WorkspaceSecurityError);

    await expect(
      workspaceManager.ensureWorkspace({
        parentRootId: 'root-does-not-exist',
        dirName: 'ok-name',
        initGit: false,
      }),
    ).rejects.toThrow(WorkspaceNotFoundError);

    const readOnlyRootDir = path.join(tempDir, 'readonly-root');
    await mkdir(readOnlyRootDir, { recursive: true });
    const roRoot = await workspaceManager.registerAuthorizedRoot({
      path: readOnlyRootDir,
      allowCreateSubdir: false,
    });
    await expect(
      workspaceManager.ensureWorkspace({
        parentRootId: roRoot.id,
        dirName: 'forbidden-child',
        initGit: false,
      }),
    ).rejects.toThrow(WorkspaceSecurityError);

    // Rescan prunes deleted discovered workspace
    await rm(plainDir, { recursive: true, force: true });
    const afterRescan = await workspaceManager.listWorkspaces({ rescan: true });
    expect(afterRescan.some((w) => w.name === 'docs-notes')).toBe(false);
    expect(afterRescan.some((w) => w.name === 'web-app')).toBe(true);
  }, 20_000);

  it('executes 2 parallel mutually-exclusive tasks in isolated Git worktrees, verifies commands, and merges both conflict-free', async () => {
    const repoDir = path.join(tempDir, 'parallel-repo');
    await initTempGitRepo(repoDir);
    const workspace = await workspaceManager.registerWorkspace({
      path: repoDir,
      name: 'parallel-repo',
    });
    expect(workspace.concurrencyMode).toBe('git-worktree');

    // Acquire 2 isolated worktrees concurrently
    const [ctxA, ctxB] = await Promise.all([
      worktreeManager.acquireExecutionContext(workspace, {
        planId: 'plan-par',
        nodeId: 'feat-a',
        taskId: 'task-a',
      }),
      worktreeManager.acquireExecutionContext(workspace, {
        planId: 'plan-par',
        nodeId: 'feat-b',
        taskId: 'task-b',
      }),
    ]);

    expect(ctxA.mode).toBe('git-worktree');
    expect(ctxB.mode).toBe('git-worktree');
    expect(ctxA.executionPath).not.toBe(repoDir);
    expect(ctxB.executionPath).not.toBe(repoDir);
    expect(ctxA.executionPath).not.toBe(ctxB.executionPath);
    expect(ctxA.branch).toBeDefined();
    expect(ctxB.branch).toBeDefined();
    expect(ctxA.branch).not.toBe(ctxB.branch);

    // Mutate distinct files in parallel inside each worktree (uncommitted, simulating worker agents)
    await Promise.all([
      writeFile(
        path.join(ctxA.executionPath, 'feature-a.txt'),
        'export const a = 1;\n',
        'utf8',
      ),
      writeFile(
        path.join(ctxB.executionPath, 'feature-b.txt'),
        'export const b = 2;\n',
        'utf8',
      ),
    ]);

    // Inspect diffs non-destructively
    const [diffA, diffB] = await Promise.all([
      worktreeManager.inspectChanges(ctxA.executionPath, ctxA.baseCommitSha!),
      worktreeManager.inspectChanges(ctxB.executionPath, ctxB.baseCommitSha!),
    ]);
    expect(diffA.changedFiles).toContain('feature-a.txt');
    expect(diffA.diffPreview).toContain('export const a = 1;');
    expect(diffB.changedFiles).toContain('feature-b.txt');
    expect(diffB.diffPreview).toContain('export const b = 2;');

    // Run verification commands in isolated worktree
    const verifyA = await worktreeManager.runVerifyCommands(ctxA.executionPath, [
      `node -e "const fs=require('node:fs'); if(!fs.existsSync('feature-a.txt')) process.exit(1); console.log('VERIFY_A_OK')"`,
    ]);
    expect(verifyA).toHaveLength(1);
    expect(verifyA[0]?.passed).toBe(true);
    expect(verifyA[0]?.stdout).toContain('VERIFY_A_OK');

    const verifyFail = await worktreeManager.runVerifyCommands(ctxB.executionPath, [
      `node -e "console.error('BOOM'); process.exit(2)"`,
      `node -e "console.log('SHOULD_NOT_RUN')"`,
    ]);
    expect(verifyFail).toHaveLength(1);
    expect(verifyFail[0]?.passed).toBe(false);
    expect(verifyFail[0]?.exitCode).toBe(2);
    expect(verifyFail[0]?.stderr).toContain('BOOM');

    // Merge both concurrently (one squash, one merge) — critical-section mutex prevents git race!
    const [mergeA, mergeB] = await Promise.all([
      worktreeManager.mergeWorktree({
        repoPath: repoDir,
        worktreePath: ctxA.executionPath,
        branch: ctxA.branch!,
        mode: 'squash',
        commitMessage: 'feat: merge feature A',
      }),
      worktreeManager.mergeWorktree({
        repoPath: repoDir,
        worktreePath: ctxB.executionPath,
        branch: ctxB.branch!,
        mode: 'merge',
        commitMessage: 'feat: merge feature B',
      }),
    ]);

    expect(mergeA.merged).toBe(true);
    expect(mergeA.conflictFiles).toEqual([]);
    expect(mergeA.commitSha).toBeTruthy();

    expect(mergeB.merged).toBe(true);
    expect(mergeB.conflictFiles).toEqual([]);
    expect(mergeB.commitSha).toBeTruthy();

    // Both files are present on main, and main repo working tree is spotless
    const contentA = await readFile(path.join(repoDir, 'feature-a.txt'), 'utf8');
    const contentB = await readFile(path.join(repoDir, 'feature-b.txt'), 'utf8');
    expect(contentA).toContain('export const a = 1;');
    expect(contentB).toContain('export const b = 2;');

    const mainStatus = await runGit(['status', '--porcelain'], repoDir);
    expect(mainStatus.stdout.trim()).toBe('');

    const branches = await runGit(['branch', '--list'], repoDir);
    expect(branches.stdout).not.toContain(ctxA.branch!);
    expect(branches.stdout).not.toContain(ctxB.branch!);
  }, 30_000);

  it('detects merge conflicts, reports conflict files, rolls back cleanly, and supports keep_branch + cleanupWorktree', async () => {
    const repoDir = path.join(tempDir, 'conflict-repo');
    await initTempGitRepo(repoDir);
    const workspace = await workspaceManager.registerWorkspace({
      path: repoDir,
    });

    const ctxC = await worktreeManager.acquireExecutionContext(workspace, {
      planId: 'plan-cf',
      nodeId: 'c',
      taskId: 'task-c',
    });
    const ctxD = await worktreeManager.acquireExecutionContext(workspace, {
      planId: 'plan-cf',
      nodeId: 'd',
      taskId: 'task-d',
    });

    // Both tasks rewrite line 1 of shared.txt differently
    await writeFile(
      path.join(ctxC.executionPath, 'shared.txt'),
      'line1-from-C\nline2\n',
      'utf8',
    );
    await writeFile(
      path.join(ctxD.executionPath, 'shared.txt'),
      'line1-from-D\nline2\n',
      'utf8',
    );

    const mergeC = await worktreeManager.mergeWorktree({
      repoPath: repoDir,
      worktreePath: ctxC.executionPath,
      branch: ctxC.branch!,
      mode: 'squash',
    });
    expect(mergeC.merged).toBe(true);

    const mergeD = await worktreeManager.mergeWorktree({
      repoPath: repoDir,
      worktreePath: ctxD.executionPath,
      branch: ctxD.branch!,
      mode: 'squash',
    });
    expect(mergeD.merged).toBe(false);
    expect(mergeD.conflictFiles).toContain('shared.txt');

    // Main repo MUST remain clean with C's committed content and no leftover conflict markers
    const mainStatus = await runGit(['status', '--porcelain'], repoDir);
    expect(mainStatus.stdout.trim()).toBe('');
    const sharedMain = await readFile(path.join(repoDir, 'shared.txt'), 'utf8');
    expect(sharedMain.replace(/\r\n/g, '\n')).toBe('line1-from-C\nline2\n');

    // keep_branch preserves branch, then cleanupWorktree deletes worktree & branch cleanly
    const keepRes = await worktreeManager.mergeWorktree({
      repoPath: repoDir,
      worktreePath: ctxD.executionPath,
      branch: ctxD.branch!,
      mode: 'keep_branch',
    });
    expect(keepRes.merged).toBe(false);
    expect(keepRes.mode).toBe('keep_branch');

    await worktreeManager.cleanupWorktree({
      repoPath: repoDir,
      worktreePath: ctxD.executionPath,
      branch: ctxD.branch!,
      keepBranch: false,
    });
    const branchCheck = await runGit(['branch', '--list', ctxD.branch!], repoDir);
    expect(branchCheck.stdout.trim()).toBe('');
  }, 30_000);

  it('degrades non-Git workspaces to strict FIFO serial locking with zero overlap', async () => {
    const nonGitDir = path.join(tempDir, 'plain-workspace');
    await mkdir(nonGitDir, { recursive: true });
    const workspace = await workspaceManager.registerWorkspace({
      path: nonGitDir,
      name: 'plain-workspace',
    });
    expect(workspace.isGitRepo).toBe(false);
    expect(workspace.concurrencyMode).toBe('serial-lock');

    const timeline: string[] = [];

    const runTask = async (label: string, holdMs: number): Promise<void> => {
      const ctx = await worktreeManager.acquireExecutionContext(workspace, {
        planId: 'plan-serial',
        nodeId: label,
        taskId: `task-${label}`,
      });
      expect(ctx.mode).toBe('serial-lock');
      expect(ctx.executionPath).toBe(workspace.path);
      try {
        timeline.push(`${label}:start`);
        await new Promise((r) => setTimeout(r, holdMs));
        timeline.push(`${label}:end`);
      } finally {
        ctx.release();
      }
    };

    await Promise.all([runTask('T1', 100), runTask('T2', 40)]);

    // T2 MUST NOT start before T1 finishes
    expect(timeline).toEqual(['T1:start', 'T1:end', 'T2:start', 'T2:end']);
  });
});
