import { randomUUID } from 'node:crypto';
import {
  access,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import {
  AuthorizedRootSchema,
  checkPathSafety,
  EnsureWorkspaceInputSchema,
  isPathWithinRoot,
  WorkspaceSchema,
  type AuthorizedRoot,
  type EnsureWorkspaceInput,
  type ListWorkspacesInput,
  type Workspace,
} from '@agentmesh/shared';
import type { SqliteStateStore } from '../storage/sqlite-store.js';
import { probeGitRepo, runGit } from './git-exec.js';

export class WorkspaceSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceSecurityError';
  }
}

export class WorkspaceNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceNotFoundError';
  }
}

export class WorkspaceValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceValidationError';
  }
}

export interface RegisterWorkspaceInput {
  readonly id?: string;
  readonly path: string;
  readonly name?: string;
  readonly description?: string;
}

export interface RegisterAuthorizedRootInput {
  readonly id?: string;
  readonly path: string;
  readonly name?: string;
  readonly autoScan?: boolean;
  readonly allowCreateSubdir?: boolean;
  readonly maxDepth?: number;
}

const SKIP_SCAN_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '__pycache__',
  'venv',
  '.venv',
  '.git',
  '.hg',
  '.svn',
  '$recycle.bin',
  'system volume information',
]);

const PROJECT_MARKER_FILES = [
  'package.json',
  'tsconfig.json',
  'Cargo.toml',
  'pyproject.toml',
  'requirements.txt',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'CMakeLists.txt',
  'Makefile',
  'README.md',
];

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    return s.isDirectory();
  } catch {
    return false;
  }
}

function assertAbsoluteSafePath(targetPath: string): string {
  const trimmed = targetPath.trim();
  if (!path.isAbsolute(trimmed)) {
    throw new WorkspaceSecurityError(
      `Workspace path must be absolute: "${targetPath}"`,
    );
  }
  const check = checkPathSafety(trimmed);
  if (!check.safe) {
    throw new WorkspaceSecurityError(
      `Blocked unsafe workspace path "${targetPath}": ${check.reason ?? 'security policy'}`,
    );
  }
  return check.normalizedPath;
}

async function detectTechStackAndDescription(dirPath: string): Promise<{
  readonly techStack: string[];
  readonly description?: string;
}> {
  const stack = new Set<string>();
  let description: string | undefined;

  const pkgPath = path.join(dirPath, 'package.json');
  if (await pathExists(pkgPath)) {
    stack.add('nodejs');
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as {
        description?: unknown;
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      if (typeof pkg.description === 'string' && pkg.description.trim()) {
        description = pkg.description.trim().slice(0, 500);
      }
      const allDeps = {
        ...(pkg.dependencies ?? {}),
        ...(pkg.devDependencies ?? {}),
      };
      if ('typescript' in allDeps) stack.add('typescript');
      if ('react' in allDeps) stack.add('react');
      if ('vite' in allDeps) stack.add('vite');
      if ('next' in allDeps) stack.add('nextjs');
      if ('vue' in allDeps) stack.add('vue');
      if ('vitest' in allDeps) stack.add('vitest');
      if ('tailwindcss' in allDeps) stack.add('tailwind');
      if ('hono' in allDeps) stack.add('hono');
      if ('fastify' in allDeps) stack.add('fastify');
      if ('express' in allDeps) stack.add('express');
      if ('@tauri-apps/api' in allDeps || '@tauri-apps/cli' in allDeps) {
        stack.add('tauri');
      }
    } catch {
      // Ignore invalid package.json
    }
  }

  const checks: Array<[string, string]> = [
    ['tsconfig.json', 'typescript'],
    ['bun.lock', 'bun'],
    ['bun.lockb', 'bun'],
    ['Cargo.toml', 'rust'],
    ['pyproject.toml', 'python'],
    ['requirements.txt', 'python'],
    ['go.mod', 'go'],
    ['pom.xml', 'java'],
    ['build.gradle', 'java'],
    ['build.gradle.kts', 'kotlin'],
    ['Dockerfile', 'docker'],
  ];

  await Promise.all(
    checks.map(async ([file, tag]) => {
      if (await pathExists(path.join(dirPath, file))) {
        stack.add(tag);
      }
    }),
  );

  return {
    techStack: [...stack].sort(),
    ...(description ? { description } : {}),
  };
}

async function hasProjectMarker(dirPath: string): Promise<boolean> {
  if (await pathExists(path.join(dirPath, '.git'))) {
    return true;
  }
  for (const marker of PROJECT_MARKER_FILES) {
    if (await pathExists(path.join(dirPath, marker))) {
      return true;
    }
  }
  return false;
}

export interface WorkspaceManagerOptions {
  readonly now?: () => number;
}

export class WorkspaceManager {
  private readonly now: () => number;

  constructor(
    private readonly store: SqliteStateStore,
    options: WorkspaceManagerOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  /**
   * Registers an explicit whitelisted workspace directory.
   * Rejects sensitive/system paths, relative paths, non-directories, and symlink escapes.
   */
  async registerWorkspace(input: RegisterWorkspaceInput): Promise<Workspace> {
    const normalized = assertAbsoluteSafePath(input.path);
    if (!(await isDirectory(normalized))) {
      throw new WorkspaceValidationError(
        `Workspace directory does not exist or is not a directory: "${normalized}"`,
      );
    }

    const real = await realpath(normalized);
    assertAbsoluteSafePath(real);

    const existing = this.store.getWorkspaceByPath(normalized);
    const git = await probeGitRepo(normalized);
    const detected = await detectTechStackAndDescription(normalized);
    const nowIso = new Date(this.now()).toISOString();

    const workspace = WorkspaceSchema.parse({
      id: input.id ?? existing?.id ?? `ws-${randomUUID().slice(0, 8)}`,
      name: input.name?.trim() || path.basename(normalized),
      path: normalized,
      kind: 'whitelist',
      isGitRepo: git.isGitRepo,
      ...(git.defaultBranch ? { defaultBranch: git.defaultBranch } : {}),
      concurrencyMode: git.isGitRepo ? 'git-worktree' : 'serial-lock',
      techStack: detected.techStack,
      ...(input.description?.trim() ?? detected.description
        ? { description: input.description?.trim() ?? detected.description }
        : {}),
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    });

    return this.store.upsertWorkspace(workspace);
  }

  removeWorkspace(workspaceId: string): boolean {
    return this.store.deleteWorkspace(workspaceId);
  }

  getWorkspace(workspaceId: string): Workspace | undefined {
    return this.store.getWorkspace(workspaceId);
  }

  /**
   * Registers an authorized parent root directory for project auto-scanning
   * and controlled subproject creation (`ensureWorkspace`).
   */
  async registerAuthorizedRoot(
    input: RegisterAuthorizedRootInput,
  ): Promise<AuthorizedRoot> {
    const normalized = assertAbsoluteSafePath(input.path);
    if (!(await isDirectory(normalized))) {
      throw new WorkspaceValidationError(
        `Authorized root directory does not exist or is not a directory: "${normalized}"`,
      );
    }

    const real = await realpath(normalized);
    assertAbsoluteSafePath(real);

    const existing = this.store.getAuthorizedRootByPath(normalized);
    const nowIso = new Date(this.now()).toISOString();

    const root = AuthorizedRootSchema.parse({
      id: input.id ?? existing?.id ?? `root-${randomUUID().slice(0, 8)}`,
      name: input.name?.trim() || path.basename(normalized),
      path: normalized,
      autoScan: input.autoScan ?? true,
      allowCreateSubdir: input.allowCreateSubdir ?? true,
      maxDepth: input.maxDepth ?? 1,
      createdAt: existing?.createdAt ?? nowIso,
    });

    const saved = this.store.upsertAuthorizedRoot(root);
    if (saved.autoScan) {
      await this.scanAuthorizedRoots(saved.id);
    }
    return saved;
  }

  listAuthorizedRoots(): AuthorizedRoot[] {
    return this.store.listAuthorizedRoots();
  }

  removeAuthorizedRoot(rootId: string): boolean {
    // Also clean up discovered workspaces under this root
    for (const ws of this.store.listWorkspaces()) {
      if (ws.kind === 'discovered' && ws.parentRootId === rootId) {
        this.store.deleteWorkspace(ws.id);
      }
    }
    return this.store.deleteAuthorizedRoot(rootId);
  }

  /**
   * Scans authorized parent roots up to `maxDepth`, discovering safe project
   * subdirectories while blocking symlink escapes and sensitive directories.
   */
  async scanAuthorizedRoots(rootId?: string): Promise<Workspace[]> {
    const roots = rootId
      ? [this.store.getAuthorizedRoot(rootId)].filter(
          (r): r is AuthorizedRoot => r !== undefined,
        )
      : this.store.listAuthorizedRoots().filter((r) => r.autoScan);

    const discovered: Workspace[] = [];

    for (const root of roots) {
      if (!(await isDirectory(root.path))) {
        continue;
      }
      const realRoot = await realpath(root.path);
      const seenPaths = new Set<string>();

      const walk = async (currentDir: string, depth: number): Promise<void> => {
        if (depth > root.maxDepth) return;
        let entries;
        try {
          entries = await readdir(currentDir, { withFileTypes: true });
        } catch {
          return;
        }

        for (const entry of entries) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          const lowerName = entry.name.toLowerCase();
          if (lowerName.startsWith('.') || SKIP_SCAN_DIRS.has(lowerName)) {
            continue;
          }

          const candidatePath = path.join(currentDir, entry.name);
          const safety = checkPathSafety(candidatePath);
          if (!safety.safe || !isPathWithinRoot(safety.normalizedPath, root.path)) {
            continue;
          }

          if (!(await isDirectory(safety.normalizedPath))) {
            continue;
          }

          // Block symlinks/junctions escaping the authorized root or targeting sensitive paths
          let realCandidate: string;
          try {
            realCandidate = await realpath(safety.normalizedPath);
          } catch {
            continue;
          }
          const realSafety = checkPathSafety(realCandidate);
          if (!realSafety.safe || !isPathWithinRoot(realSafety.normalizedPath, realRoot)) {
            continue;
          }

          const isProject =
            depth === 1 || (await hasProjectMarker(safety.normalizedPath));

          if (isProject) {
            const git = await probeGitRepo(safety.normalizedPath);
            const detected = await detectTechStackAndDescription(
              safety.normalizedPath,
            );
            const existing = this.store.getWorkspaceByPath(safety.normalizedPath);
            const nowIso = new Date(this.now()).toISOString();
            seenPaths.add(safety.normalizedPath.toLowerCase());

            // Preserve explicit whitelist classification if user already whitelisted this directory
            const ws = WorkspaceSchema.parse({
              id: existing?.id ?? `ws-${randomUUID().slice(0, 8)}`,
              name: existing?.name ?? entry.name,
              path: safety.normalizedPath,
              kind: existing?.kind === 'whitelist' ? 'whitelist' : 'discovered',
              parentRootId:
                existing?.kind === 'whitelist'
                  ? existing.parentRootId
                  : root.id,
              isGitRepo: git.isGitRepo,
              ...(git.defaultBranch ? { defaultBranch: git.defaultBranch } : {}),
              concurrencyMode: git.isGitRepo ? 'git-worktree' : 'serial-lock',
              techStack: detected.techStack,
              ...(existing?.description ?? detected.description
                ? { description: existing?.description ?? detected.description }
                : {}),
              createdAt: existing?.createdAt ?? nowIso,
              updatedAt: nowIso,
            });
            discovered.push(this.store.upsertWorkspace(ws));

            // Don't descend inside a Git repository when scanning nested folders
            if (git.isGitRepo) {
              continue;
            }
          }

          if (depth < root.maxDepth) {
            await walk(safety.normalizedPath, depth + 1);
          }
        }
      };

      await walk(root.path, 1);

      // Prune stale discovered workspaces under this root that no longer exist
      for (const ws of this.store.listWorkspaces()) {
        if (
          ws.kind === 'discovered' &&
          ws.parentRootId === root.id &&
          !seenPaths.has(ws.path.toLowerCase()) &&
          !(await isDirectory(ws.path))
        ) {
          this.store.deleteWorkspace(ws.id);
        }
      }
    }

    return discovered;
  }

  /**
   * Lists registered & discovered workspaces with optional rescan and filters.
   */
  async listWorkspaces(
    filter: Partial<ListWorkspacesInput> = {},
  ): Promise<Workspace[]> {
    if (filter.rescan) {
      await this.scanAuthorizedRoots();
    }

    let items = this.store.listWorkspaces();

    if (filter.onlyGitRepos) {
      items = items.filter((w) => w.isGitRepo);
    }
    if (filter.techStack?.trim()) {
      const target = filter.techStack.trim().toLowerCase();
      items = items.filter((w) =>
        w.techStack.some((t) => t.toLowerCase().includes(target)),
      );
    }
    if (filter.query?.trim()) {
      const q = filter.query.trim().toLowerCase();
      items = items.filter(
        (w) =>
          w.name.toLowerCase().includes(q) ||
          w.path.toLowerCase().includes(q) ||
          (w.description?.toLowerCase().includes(q) ?? false),
      );
    }
    return items;
  }

  /**
   * Safely creates (or ensures) a subproject directory under an authorized root
   * with optional `git init`, rejecting path escapes and disallowed roots.
   */
  async ensureWorkspace(rawInput: EnsureWorkspaceInput): Promise<Workspace> {
    const parsed = EnsureWorkspaceInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new WorkspaceSecurityError(
        `Invalid ensure_workspace input: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      );
    }
    const input = parsed.data;

    const root = this.store.getAuthorizedRoot(input.parentRootId);
    if (!root) {
      throw new WorkspaceNotFoundError(
        `Authorized parent root not found: "${input.parentRootId}"`,
      );
    }
    if (!root.allowCreateSubdir) {
      throw new WorkspaceSecurityError(
        `Authorized root "${root.id}" does not permit creating subdirectories`,
      );
    }
    if (!(await isDirectory(root.path))) {
      throw new WorkspaceValidationError(
        `Authorized root path does not exist on disk: "${root.path}"`,
      );
    }

    const candidate = path.join(root.path, input.dirName);
    const normalized = assertAbsoluteSafePath(candidate);
    if (!isPathWithinRoot(normalized, root.path)) {
      throw new WorkspaceSecurityError(
        `Target path "${normalized}" escapes authorized root "${root.path}"`,
      );
    }

    await mkdir(normalized, { recursive: true });

    const [realRoot, realTarget] = await Promise.all([
      realpath(root.path),
      realpath(normalized),
    ]);
    assertAbsoluteSafePath(realTarget);
    if (!isPathWithinRoot(realTarget, realRoot)) {
      throw new WorkspaceSecurityError(
        `Resolved target path "${realTarget}" escapes authorized root "${realRoot}"`,
      );
    }

    let git = await probeGitRepo(normalized);
    if (input.initGit && !git.isGitRepo) {
      const initMain = await runGit(['init', '-b', 'main'], normalized);
      if (initMain.exitCode !== 0) {
        const initFallback = await runGit(['init'], normalized);
        if (initFallback.exitCode !== 0) {
          throw new Error(
            `git init failed in "${normalized}": ${initFallback.stderr}`,
          );
        }
      }
      git = await probeGitRepo(normalized);
    }

    const detected = await detectTechStackAndDescription(normalized);
    const existing = this.store.getWorkspaceByPath(normalized);
    const nowIso = new Date(this.now()).toISOString();

    const workspace = WorkspaceSchema.parse({
      id: existing?.id ?? `ws-${randomUUID().slice(0, 8)}`,
      name: existing?.name ?? input.dirName,
      path: normalized,
      kind: existing?.kind === 'whitelist' ? 'whitelist' : 'discovered',
      parentRootId:
        existing?.kind === 'whitelist' ? existing.parentRootId : root.id,
      isGitRepo: git.isGitRepo,
      ...(git.defaultBranch ? { defaultBranch: git.defaultBranch } : {}),
      concurrencyMode: git.isGitRepo ? 'git-worktree' : 'serial-lock',
      techStack: detected.techStack,
      ...(input.description?.trim() ?? existing?.description ?? detected.description
        ? {
            description:
              input.description?.trim() ??
              existing?.description ??
              detected.description,
          }
        : {}),
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    });

    return this.store.upsertWorkspace(workspace);
  }

  /**
   * Authoritative security gate verifying a path is safe AND belongs either to
   * a registered workspace or inside an authorized parent root.
   */
  async assertPathAuthorized(targetPath: string): Promise<{
    readonly normalizedPath: string;
    readonly workspace?: Workspace;
    readonly authorizedRoot?: AuthorizedRoot;
  }> {
    const normalized = assertAbsoluteSafePath(targetPath);

    let effectiveReal = normalized;
    if (await pathExists(normalized)) {
      effectiveReal = await realpath(normalized);
      assertAbsoluteSafePath(effectiveReal);
    }

    for (const ws of this.store.listWorkspaces()) {
      if (isPathWithinRoot(normalized, ws.path)) {
        const realWs = (await pathExists(ws.path))
          ? await realpath(ws.path)
          : ws.path;
        if (isPathWithinRoot(effectiveReal, realWs)) {
          return { normalizedPath: normalized, workspace: ws };
        }
      }
    }

    for (const root of this.store.listAuthorizedRoots()) {
      if (isPathWithinRoot(normalized, root.path)) {
        const realRoot = (await pathExists(root.path))
          ? await realpath(root.path)
          : root.path;
        if (isPathWithinRoot(effectiveReal, realRoot)) {
          return { normalizedPath: normalized, authorizedRoot: root };
        }
      }
    }

    throw new WorkspaceSecurityError(
      `Path "${normalized}" is not inside any whitelisted workspace or authorized root`,
    );
  }
}
