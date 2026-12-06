import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AcpPermissionHandler } from '@agentmesh/adapter-acp';
import { AntigravityWorkerAdapter } from './antigravity-adapter.js';
import { ClaudeCodeWorkerAdapter } from './claude-code-adapter.js';
import { CodexWorkerAdapter } from './codex-adapter.js';
import { OpenCodeWorkerAdapter } from './opencode-adapter.js';
import {
  CliWorkerConfigSchema,
  CliWorkersFileSchema,
  type CliLocalBudgetProvider,
  type CliWorkerConfig,
  type CliWorkerConfigInput,
  type DisposableWorkerAdapter,
} from './types.js';

export interface LoadedCliWorkersResult {
  readonly found: boolean;
  readonly filePath: string;
  readonly configs: readonly CliWorkerConfig[];
}

export function defaultCliWorkersConfigPath(): string {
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
 * Reads and validates the `cliWorkers` section from `~/.agentmesh/workers.json`
 * (or `AGENTMESH_WORKERS_CONFIG`). Safely coexists with `acpWorkers` in the same file.
 * Returns an empty list if the file does not exist.
 */
export async function loadCliWorkerConfigs(
  explicitPath?: string,
): Promise<LoadedCliWorkersResult> {
  const filePath = explicitPath
    ? path.resolve(explicitPath)
    : defaultCliWorkersConfigPath();

  if (!existsSync(filePath)) {
    return {
      found: false,
      filePath,
      configs: [],
    };
  }

  const raw = await readFile(filePath, 'utf8');
  const parsedJson = JSON.parse(raw) as unknown;
  const validated = CliWorkersFileSchema.parse(parsedJson);
  const enabledConfigs = validated.cliWorkers.filter((w) => w.enabled !== false);

  return {
    found: true,
    filePath,
    configs: enabledConfigs,
  };
}

/**
 * Instantiates the matching coding CLI `WorkerAdapter` (`ClaudeCodeWorkerAdapter`,
 * `CodexWorkerAdapter`, or `OpenCodeWorkerAdapter`) from a declarative `CliWorkerConfig`.
 */
export function createCliWorkerFromConfig(
  rawConfig: CliWorkerConfig | CliWorkerConfigInput,
  overrides: {
    readonly localBudgetProvider?: CliLocalBudgetProvider;
    readonly onPermissionRequest?: AcpPermissionHandler;
  } = {},
): DisposableWorkerAdapter {
  const config = CliWorkerConfigSchema.parse(rawConfig);
  const common = {
    workerId: config.workerId,
    ...(config.command ? { command: config.command } : {}),
    baseArgs: config.baseArgs,
    extraArgs: config.extraArgs,
    ...(config.versionArgs ? { versionArgs: config.versionArgs } : {}),
    ...(config.env ? { env: config.env } : {}),
    ...(config.shell !== undefined ? { shell: config.shell } : {}),
    ...(config.defaultProviderId
      ? { defaultProviderId: config.defaultProviderId }
      : {}),
    ...(config.models ? { models: config.models } : {}),
    probeTimeoutMs: config.probeTimeoutMs,
    defaultTurnTimeoutSeconds: config.defaultTurnTimeoutSeconds,
    currency: config.currency,
    ...(config.dailyLimitCost !== undefined
      ? { dailyLimitCost: config.dailyLimitCost }
      : {}),
    ...(config.monthlyLimitCost !== undefined
      ? { monthlyLimitCost: config.monthlyLimitCost }
      : {}),
    ...(config.capabilitiesOverride
      ? { capabilitiesOverride: config.capabilitiesOverride }
      : {}),
    ...(overrides.localBudgetProvider
      ? { localBudgetProvider: overrides.localBudgetProvider }
      : {}),
  };

  if (config.type === 'claude-code') {
    return new ClaudeCodeWorkerAdapter({
      ...common,
      permissionMode: config.permissionMode,
      ...(config.allowedTools ? { allowedTools: config.allowedTools } : {}),
      ...(config.disallowedTools
        ? { disallowedTools: config.disallowedTools }
        : {}),
      ...(config.appendSystemPrompt
        ? { appendSystemPrompt: config.appendSystemPrompt }
        : {}),
      ...(config.maxTurns !== undefined ? { maxTurns: config.maxTurns } : {}),
    });
  }

  if (config.type === 'codex') {
    return new CodexWorkerAdapter({
      ...common,
      sandboxMode: config.sandboxMode,
      skipGitRepoCheck: config.skipGitRepoCheck,
      ephemeral: config.ephemeral,
      ...(config.profile ? { profile: config.profile } : {}),
      configOverrides: config.configOverrides,
      dangerouslyBypassApprovalsAndSandbox:
        config.dangerouslyBypassApprovalsAndSandbox,
    });
  }

  if (config.type === 'antigravity') {
    return new AntigravityWorkerAdapter({
      ...common,
      transport: config.transport,
      promptMode: config.promptMode,
      mode: config.mode,
      ...(config.effort ? { effort: config.effort } : {}),
      acpSubcommand: config.acpSubcommand,
      permissionPolicy: config.permissionPolicy,
      discoverModelsViaProbe: config.discoverModelsViaProbe,
      ...(config.probeCwd ? { probeCwd: config.probeCwd } : {}),
      requestTimeoutMs: config.requestTimeoutMs,
      ...(overrides.onPermissionRequest
        ? { onPermissionRequest: overrides.onPermissionRequest }
        : {}),
    });
  }

  return new OpenCodeWorkerAdapter({
    ...common,
    transport: config.transport,
    promptMode: config.promptMode,
    ...(config.agent ? { agent: config.agent } : {}),
    permissionPolicy: config.permissionPolicy,
    discoverModelsViaProbe: config.discoverModelsViaProbe,
    ...(config.probeCwd ? { probeCwd: config.probeCwd } : {}),
    requestTimeoutMs: config.requestTimeoutMs,
    ...(overrides.onPermissionRequest
      ? { onPermissionRequest: overrides.onPermissionRequest }
      : {}),
  });
}
