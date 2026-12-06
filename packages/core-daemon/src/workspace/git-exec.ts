import { execFile } from 'node:child_process';
import { access, realpath } from 'node:fs/promises';
import path from 'node:path';

export interface GitExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface GitExecOptions {
  readonly timeoutMs?: number;
  readonly maxBuffer?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export function runGit(
  args: readonly string[],
  cwd: string,
  options: GitExecOptions = {},
): Promise<GitExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        windowsHide: true,
        timeout: options.timeoutMs ?? 60_000,
        maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
        env: options.env ?? process.env,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            exitCode: 0,
          });
          return;
        }
        const errWithCode = error as NodeJS.ErrnoException & {
          code?: number | string;
        };
        if (errWithCode.code === 'ENOENT') {
          reject(new Error('git executable not found on PATH'));
          return;
        }
        const exitCode =
          typeof errWithCode.code === 'number' ? errWithCode.code : 1;
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? error.message ?? ''),
          exitCode,
        });
      },
    );
  });
}

export interface GitRepoProbe {
  readonly isGitRepo: boolean;
  readonly defaultBranch?: string;
  readonly hasHeadCommit: boolean;
  readonly headCommitSha?: string;
}

function normalizePathForCompare(p: string): string {
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
}

/**
 * Checks whether `dirPath` ITSELF is the root of a Git working tree
 * (verifying `.git` exists directly in `dirPath` and `--show-toplevel` matches
 * `dirPath` so nested non-Git subdirectories inside an ancestor Git repo are NOT
 * misclassified as Git repos, and non-Git folders avoid spawning git processes).
 */
export async function probeGitRepo(dirPath: string): Promise<GitRepoProbe> {
  try {
    await access(path.join(dirPath, '.git'));
  } catch {
    return { isGitRepo: false, hasHeadCommit: false };
  }

  const [inside, top, headRef, headSha] = await Promise.all([
    runGit(['rev-parse', '--is-inside-work-tree'], dirPath),
    runGit(['rev-parse', '--show-toplevel'], dirPath),
    runGit(['symbolic-ref', '--short', 'HEAD'], dirPath),
    runGit(['rev-parse', '--verify', 'HEAD'], dirPath),
  ]);

  if (inside.exitCode !== 0 || inside.stdout.trim() !== 'true') {
    return { isGitRepo: false, hasHeadCommit: false };
  }
  if (top.exitCode !== 0 || !top.stdout.trim()) {
    return { isGitRepo: false, hasHeadCommit: false };
  }

  let realDir = dirPath;
  let realTop = top.stdout.trim();
  try {
    realDir = await realpath(dirPath);
  } catch {
    // Keep original if realpath fails
  }
  try {
    realTop = await realpath(realTop);
  } catch {
    // Keep original if realpath fails
  }

  if (normalizePathForCompare(realDir) !== normalizePathForCompare(realTop)) {
    return { isGitRepo: false, hasHeadCommit: false };
  }

  const defaultBranch =
    headRef.exitCode === 0 && headRef.stdout.trim()
      ? headRef.stdout.trim()
      : undefined;
  const hasHeadCommit =
    headSha.exitCode === 0 && headSha.stdout.trim().length > 0;

  return {
    isGitRepo: true,
    ...(defaultBranch ? { defaultBranch } : {}),
    hasHeadCommit,
    ...(hasHeadCommit ? { headCommitSha: headSha.stdout.trim() } : {}),
  };
}

export async function resolveGitCommitIdentityArgs(
  cwd: string,
): Promise<string[]> {
  const [nameRes, emailRes] = await Promise.all([
    runGit(['config', '--get', 'user.name'], cwd),
    runGit(['config', '--get', 'user.email'], cwd),
  ]);
  const args: string[] = [];
  if (nameRes.exitCode !== 0 || !nameRes.stdout.trim()) {
    args.push('-c', 'user.name=AgentMesh');
  }
  if (emailRes.exitCode !== 0 || !emailRes.stdout.trim()) {
    args.push('-c', 'user.email=agentmesh@local');
  }
  return args;
}
