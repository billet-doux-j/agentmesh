import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * Dev-only middleware that lets the local Vite dev server (`127.0.0.1`) discover
 * `~/.agentmesh/daemon.runtime.json` automatically without copy-pasting tokens.
 * Never included in production builds (`configureServer` only runs during `vite dev`).
 */
function agentmeshDevRuntimePlugin(): Plugin {
  return {
    name: 'agentmesh-dev-runtime',
    configureServer(server) {
      server.middlewares.use('/__agentmesh_dev_runtime', async (req, res) => {
        if (req.method !== 'GET') {
          res.statusCode = 405;
          res.end();
          return;
        }
        const runtimeDir =
          process.env.AGENTMESH_RUNTIME_DIR?.trim() ||
          path.join(os.homedir(), '.agentmesh');
        const runtimePath = path.join(runtimeDir, 'daemon.runtime.json');
        try {
          const raw = await readFile(runtimePath, 'utf8');
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(
            JSON.stringify({
              found: true,
              baseUrl: parsed.baseUrl,
              wsUrl: parsed.wsUrl,
              token: parsed.token,
              version: parsed.version,
              pid: parsed.pid,
            }),
          );
        } catch {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.statusCode = 404;
          res.end(
            JSON.stringify({
              found: false,
              message: 'Local daemon.runtime.json not found',
            }),
          );
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), agentmeshDevRuntimePlugin()],
  server: {
    host: '127.0.0.1',
    port: 47825,
    strictPort: false,
  },
  preview: {
    host: '127.0.0.1',
    port: 47825,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
  },
});
