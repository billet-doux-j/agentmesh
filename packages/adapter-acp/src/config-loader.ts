import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AcpWorkersFileSchema,
  type AcpWorkerConfig,
} from './types.js';

export interface LoadedAcpWorkersResult {
  readonly found: boolean;
  readonly filePath: string;
  readonly configs: readonly AcpWorkerConfig[];
}

export function defaultAcpWorkersConfigPath(): string {
  const explicit = process.env.AGENTMESH_WORKERS_CONFIG?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  const dataDir =
    process.env.AGENTMESH_DATA_DIR?.trim() ||
    path.join(os.homedir(), '.agentmesh');
  return path.join(dataDir, 'workers.json');
}

/**
 * Reads and validates an optional external ACP workers definition file
 * (`~/.agentmesh/workers.json` or `AGENTMESH_WORKERS_CONFIG`).
 * Returns an empty list if the file does not exist.
 */
export async function loadAcpWorkerConfigs(
  explicitPath?: string,
): Promise<LoadedAcpWorkersResult> {
  const filePath = explicitPath
    ? path.resolve(explicitPath)
    : defaultAcpWorkersConfigPath();

  if (!existsSync(filePath)) {
    return {
      found: false,
      filePath,
      configs: [],
    };
  }

  const raw = await readFile(filePath, 'utf8');
  const parsedJson = JSON.parse(raw) as unknown;
  const validated = AcpWorkersFileSchema.parse(parsedJson);
  const enabledConfigs = validated.acpWorkers.filter((w) => w.enabled !== false);

  return {
    found: true,
    filePath,
    configs: enabledConfigs,
  };
}
