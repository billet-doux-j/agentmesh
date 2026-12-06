import { existsSync } from 'node:fs';
import path from 'node:path';

export interface DshSpawnSpec {
  readonly command: string;
  readonly baseArgs: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

export interface ResolveDshCliOptions {
  readonly dshInstallDir?: string;
  readonly customSpawn?: {
    readonly command: string;
    readonly baseArgs?: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
  };
}

function getDefaultDshInstallDirs(): string[] {
  const dirs: string[] = [];
  const pushUnique = (dir: string | undefined): void => {
    if (!dir || dir.trim().length === 0) return;
    const normalized = path.resolve(dir.trim());
    if (!dirs.includes(normalized)) {
      dirs.push(normalized);
    }
  };

  pushUnique(process.env.DSH_INSTALL_DIR);

  // Discover install root from PATH if `dsh.cmd` is registered
  const pathEnv = process.env.PATH ?? '';
  for (const segment of pathEnv.split(path.delimiter)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const cmdPath = path.join(trimmed, 'dsh.cmd');
    if (existsSync(cmdPath)) {
      // `<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd` -> walk up 4 levels
      pushUnique(path.resolve(trimmed, '..', '..', '..', '..'));
    }
  }

  if (process.env.LOCALAPPDATA) {
    pushUnique(
      path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness'),
    );
  }
  pushUnique(
    path.join(
      process.env.ProgramFiles || 'C:\\Program Files',
      'DeepSeek Harness',
    ),
  );
  if (process.env['ProgramFiles(x86)']) {
    pushUnique(
      path.join(process.env['ProgramFiles(x86)'], 'DeepSeek Harness'),
    );
  }

  return dirs;
}

/**
 * Resolves how to invoke DSH CLI directly without spawning cmd.exe on Windows,
 * mirroring `<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd` (`ELECTRON_RUN_AS_NODE=1`).
 */
export function resolveDshCliSpawn(
  options: ResolveDshCliOptions = {},
): DshSpawnSpec | undefined {
  if (options.customSpawn) {
    return {
      command: options.customSpawn.command,
      baseArgs: options.customSpawn.baseArgs ?? [],
      env: { ...process.env, ...options.customSpawn.env },
    };
  }

  const candidates = options.dshInstallDir
    ? [options.dshInstallDir]
    : getDefaultDshInstallDirs();

  for (const dir of candidates) {
    const exePath = path.join(dir, 'DeepSeek Harness.exe');
    if (!existsSync(exePath)) continue;

    const resourcesDir = path.join(dir, 'resources');
    const asarPath = path.join(resourcesDir, 'app.asar');
    const unpackedPath = path.join(resourcesDir, 'app.asar.unpacked');
    const relCli = path.join(
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-desktop-host',
      'lib',
      'cli.js',
    );

    let entryPath: string;
    if (existsSync(asarPath)) {
      entryPath = path.join(asarPath, relCli);
    } else if (existsSync(unpackedPath)) {
      entryPath = path.join(unpackedPath, relCli);
    } else {
      entryPath = path.join(resourcesDir, 'app', relCli);
    }

    return {
      command: exePath,
      baseArgs: ['--expose-internals', entryPath],
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
      },
    };
  }

  return undefined;
}
