# AgentMesh Antigravity Plugin (`@agentmesh/agy-plugin`)

Packages the AgentMesh MCP server, orchestration skill (`agentmesh-orchestrator`), and always-on safety rules as a native Antigravity plugin bundle.

## Contents

- `plugin.json`: Antigravity plugin manifest (`name: "agentmesh"`).
- `mcp_config.json`: Local Stdio MCP server configuration for `@agentmesh/mcp-server` (exposing all 10 standard AgentMesh orchestration tools).
- `skills/agentmesh-orchestrator/SKILL.md`: End-to-end multi-agent orchestration SOP (quota inspection → workspace check → DAG dispatch → review/rework → worktree merge).
- `rules/AGENTS.md`: Always-on safety and context-efficiency guardrails.
- `scripts/install-agy-plugin.mjs`: Safe installer / uninstaller targeting `~/.gemini/config/plugins/agentmesh` with automatic timestamped backups.

## Install / Update Locally

Ensure the workspace is built first (`bun run build`), then run:

```powershell
node packages/agy-plugin/scripts/install-agy-plugin.mjs
```

## Uninstall

```powershell
node packages/agy-plugin/scripts/install-agy-plugin.mjs --uninstall
```
