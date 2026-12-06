#!/usr/bin/env node
import {
  access,
  cp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_SOURCE_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PLUGIN_SOURCE_DIR, '..', '..');
const MCP_CLI_DIST = path.join(
  REPO_ROOT,
  'packages',
  'mcp-server',
  'dist',
  'cli.js',
);
const DAEMON_CLI_DIST = path.join(
  REPO_ROOT,
  'packages',
  'core-daemon',
  'dist',
  'cli.js',
);

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  let targetDir = path.join(
    os.homedir(),
    '.gemini',
    'config',
    'plugins',
    'agentmesh',
  );
  let uninstall = false;
  let force = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--uninstall') {
      uninstall = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--target' && argv[i + 1]) {
      targetDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { targetDir, uninstall, force };
}

async function main() {
  const { targetDir, uninstall } = parseArgs(process.argv.slice(2));
  const pluginsRoot = path.dirname(targetDir);
  const backupsRoot = path.join(pluginsRoot, '.agentmesh-backups');

  if (uninstall) {
    if (!(await exists(targetDir))) {
      console.log(`[agentmesh-plugin] Not installed at ${targetDir}`);
      return;
    }
    const backupDir = path.join(backupsRoot, `uninstall-${formatTimestamp()}`);
    await mkdir(backupDir, { recursive: true });
    await cp(targetDir, backupDir, { recursive: true });
    await rm(targetDir, { recursive: true, force: true });
    console.log(
      JSON.stringify(
        {
          action: 'uninstalled',
          removedDir: targetDir,
          backupDir,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (!(await exists(MCP_CLI_DIST)) || !(await exists(DAEMON_CLI_DIST))) {
    throw new Error(
      `Built artifacts missing. Run "bun run build" in ${REPO_ROOT} first.\nExpected:\n  - ${MCP_CLI_DIST}\n  - ${DAEMON_CLI_DIST}`,
    );
  }

  await mkdir(pluginsRoot, { recursive: true });

  let backupDir = null;
  if (await exists(targetDir)) {
    backupDir = path.join(backupsRoot, formatTimestamp());
    await mkdir(backupDir, { recursive: true });
    await cp(targetDir, backupDir, { recursive: true });
    await rm(targetDir, { recursive: true, force: true });
  }

  await mkdir(targetDir, { recursive: true });

  // Copy static bundle components
  for (const rel of ['plugin.json', 'README.md', 'skills', 'rules']) {
    const src = path.join(PLUGIN_SOURCE_DIR, rel);
    const dst = path.join(targetDir, rel);
    await cp(src, dst, { recursive: true });
  }

  // Generate machine-exact mcp_config.json with forward slashes for Windows compatibility
  const mcpCliPosix = MCP_CLI_DIST.replace(/\\/g, '/');
  const mcpConfig = {
    mcpServers: {
      mcp: {
        command: 'node',
        args: [mcpCliPosix],
        env: {
          AGENTMESH_AUTO_START_DAEMON: 'true',
        },
      },
    },
  };
  await writeFile(
    path.join(targetDir, 'mcp_config.json'),
    `${JSON.stringify(mcpConfig, null, 2)}\n`,
    'utf8',
  );

  // Sanity-check generated manifest
  const manifest = JSON.parse(
    await readFile(path.join(targetDir, 'plugin.json'), 'utf8'),
  );

  console.log(
    JSON.stringify(
      {
        action: 'installed',
        pluginName: manifest.name,
        version: manifest.version,
        installedDir: targetDir,
        mcpEntrypoint: mcpCliPosix,
        backupDir,
        rollbackCommand: backupDir
          ? `Remove-Item -Recurse -Force "${targetDir}"; Copy-Item -Recurse -Force "${backupDir}" "${targetDir}"`
          : `Remove-Item -Recurse -Force "${targetDir}"`,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(`[agentmesh-plugin] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
