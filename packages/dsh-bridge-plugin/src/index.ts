import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { DshContext } from './dsh-types.js';
import { DEFAULT_BRIDGE_PORT } from './security.js';
import {
  startBridgeServer,
  type BridgeServerHandle,
  type BridgeServerOptions,
} from './server.js';

export const name = 'agentmesh-dsh-bridge';

export interface Config {
  readonly port?: number;
  readonly runtimeFilePath?: string;
  readonly dshVersion?: string;
}

function parseEnvPort(): number | undefined {
  const raw = process.env.AGENTMESH_DSH_BRIDGE_PORT;
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65_535) {
    return parsed;
  }
  return undefined;
}

function detectDshVersion(configVersion?: string): string | undefined {
  if (configVersion) return configVersion;
  if (process.env.DSH_VERSION) return process.env.DSH_VERSION;
  try {
    const candidate = path.resolve(
      path.dirname(process.execPath),
      'resources',
      'app',
      'package.json',
    );
    const raw = readFileSync(candidate, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Ignore when running outside packaged DSH Desktop.
  }
  return undefined;
}

/**
 * Cordis plugin entry point.
 *
 * IMPORTANT: Never declare optional services (`deepseekAccount`, `webServer`,
 * `agentPresets`, `sessionQuery`, `subagents`) in top-level `inject`, so this
 * plugin loads cleanly in any DSH profile (desktop, web, headless, acp).
 */
export function apply(ctx: DshContext, config: Config = {}): void {
  ctx.inject(['llm', 'agents', 'sessions'], (readyCtx) => {
    const llm = readyCtx.get('llm') ?? readyCtx.llm;
    const agents = readyCtx.get('agents') ?? readyCtx.agents;
    const sessions = readyCtx.get('sessions') ?? readyCtx.sessions;
    if (!llm || !agents || !sessions) {
      return;
    }

    const serverOptions: BridgeServerOptions = {
      port: parseEnvPort() ?? config.port ?? DEFAULT_BRIDGE_PORT,
      ...(config.runtimeFilePath ? { runtimeFilePath: config.runtimeFilePath } : {}),
      ...(detectDshVersion(config.dshVersion)
        ? { dshVersion: detectDshVersion(config.dshVersion) }
        : {}),
    };

    let handle: BridgeServerHandle | undefined;
    let disposed = false;

    const bootPromise = startBridgeServer(
      readyCtx,
      { llm, agents, sessions },
      serverOptions,
    )
      .then((started) => {
        if (disposed) {
          return started.close();
        }
        handle = started;
        return undefined;
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        // Never log tokens or sensitive paths; emit a minimal diagnostic line.
        process.stderr.write(`[agentmesh-dsh-bridge] failed to start: ${message}\n`);
      });

    readyCtx.effect(() => {
      return async () => {
        disposed = true;
        await bootPromise;
        if (handle) {
          await handle.close();
          handle = undefined;
        }
      };
    }, 'agentmesh-dsh-bridge:http-server');
  });
}

export default {
  name,
  apply,
};

export {
  startBridgeServer,
  type BridgeServerHandle,
  type BridgeServerOptions,
} from './server.js';
export { collectModels, collectQuotas } from './quotas.js';
export { BridgeHttpError, BridgeSessionManager } from './sessions.js';
export {
  BRIDGE_VERSION,
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  defaultRuntimeFilePath,
  generateBearerToken,
  isAllowedOriginHeader,
  isLoopbackHostHeader,
  validateWorkspacePath,
  verifyBearerToken,
  type BridgeRuntimeInfo,
} from './security.js';
export type * from './dsh-types.js';
