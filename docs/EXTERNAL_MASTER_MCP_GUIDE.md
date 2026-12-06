# 外部主 Agent MCP 接入与主/副角色互换指南

AgentMesh 的核心编排引擎（`@agentmesh/core-daemon`）与标准 MCP Server（`@agentmesh/mcp-server`）**完全不绑定 Antigravity**。任何支持 Model Context Protocol（Stdio 或 Streamable HTTP）的编码 Agent——包括 **DeepSeek Harness (DSH)**、**Claude Code**、**Codex CLI**、**OpenCode**、**Cursor** 等——都可以作为 **Master Agent（主大脑）** 接入 AgentMesh，并反向编排包括 **Antigravity（`AntigravityWorkerAdapter`）**、DSH、Claude Code、Codex CLI、OpenCode 及任意 ACP 协议 Agent 在内的全部副 Agent。

---

## 1. 主/副角色互换架构

```mermaid
flowchart LR
    subgraph ExternalMasters["外部主 Agent（任选其一担任主大脑）"]
        DSHM["DeepSeek Harness (DSH)"]
        CCM["Claude Code"]
        CDXM["Codex CLI"]
        OCM["OpenCode / Cursor / 通用 MCP 客户端"]
    end

    subgraph MCP["@agentmesh/mcp-server（10 个标准 MCP 工具）"]
        STDIO["Stdio 传输（cli.js）"]
        HTTP["Streamable HTTP（127.0.0.1:47823/mcp）"]
    end

    subgraph Core["@agentmesh/core-daemon（127.0.0.1:47821）"]
        Engine["额度感知 + 硬规则路由 + DAG 调度 + Git Worktree 隔离 + 计划审批闸门"]
    end

    subgraph Workers["副 Agent 池（~/.agentmesh/workers.json）"]
        AGYW["AntigravityWorkerAdapter（agy CLI / ACP）"]
        DSHW["DshWorkerAdapter（Cordis Bridge / ACP / Headless）"]
        CLAUDEW["ClaudeCodeWorkerAdapter（claude -p stream-json）"]
        CODEXW["CodexWorkerAdapter（codex exec --json）"]
        OCW["OpenCodeWorkerAdapter（opencode run / acp）"]
        ACPW["AcpWorkerAdapter（任意 ACP 协议 Agent）"]
    end

    DSHM --> STDIO
    CCM --> STDIO
    CDXM --> STDIO
    OCM --> HTTP
    STDIO --> Engine
    HTTP --> Engine
    Engine --> AGYW
    Engine --> DSHW
    Engine --> CLAUDEW
    Engine --> CODEXW
    Engine --> OCW
    Engine --> ACPW
```

---

## 2. 前置条件：构建并配置副 Agent 池（`~/.agentmesh/workers.json`）

1. 在仓库根目录构建全部包：
   ```powershell
   bun install
   bun run build
   ```
2. 按需创建 `~/.agentmesh/workers.json`（或通过环境变量 `AGENTMESH_WORKERS_CONFIG` / 启动参数 `--workers-config <path>` 指定），声明要被编排的副 Agent——例如将 **Antigravity CLI（`agy`）**、**Claude Code**、**Codex CLI**、**OpenCode** 或通用 **ACP Agent** 注册为副 Agent：

```json
{
  "version": 1,
  "cliWorkers": [
    {
      "type": "antigravity",
      "workerId": "antigravity-worker",
      "transport": "cli",
      "command": "agy",
      "mode": "accept-edits",
      "effort": "high",
      "currency": "USD",
      "dailyLimitCost": 10
    },
    {
      "type": "claude-code",
      "workerId": "claude-code",
      "command": "claude",
      "permissionMode": "acceptEdits",
      "currency": "USD",
      "dailyLimitCost": 10
    },
    {
      "type": "codex",
      "workerId": "codex-cli",
      "command": "codex",
      "sandboxMode": "workspace-write",
      "currency": "USD",
      "dailyLimitCost": 10
    },
    {
      "type": "opencode",
      "workerId": "opencode-cli",
      "transport": "cli",
      "command": "opencode",
      "currency": "USD",
      "dailyLimitCost": 5
    }
  ],
  "acpWorkers": [
    {
      "workerId": "custom-acp-agent",
      "kind": "acp",
      "command": "opencode",
      "args": ["acp"],
      "permissionPolicy": "allow-once",
      "currency": "USD",
      "dailyLimitCost": 5
    }
  ]
}
```

> **提示**：
> - `AntigravityWorkerAdapter` 默认走官方 `agy -p --output-format stream-json [--conversation <id>]`（CLI 通道），也可将 `"transport": "acp"` 用于对接基于 Antigravity Python SDK 封装的 ACP 桥接进程。
> - 如果外部主 Agent 本身就是 DSH，可将 `AGENTMESH_DSH_TRANSPORT` 保留默认或按需配置，AgentMesh Daemon 支持任何副 Agent 组合并统一在 SQLite 中按 `workerId` 独立统计消耗与预算。

---

## 3. 启动 AgentMesh MCP Server 的两种传输方式

### 方式 A：Stdio（推荐，客户端自动拉起，零常驻端口配置）

```powershell
node <REPO_ROOT>/packages/mcp-server/dist/cli.js --transport stdio
```

常用环境变量：
- `AGENTMESH_AUTO_START_DAEMON=true`：若本地 Daemon 尚未运行，自动静默拉起；
- `AGENTMESH_DAEMON_URL` / `AGENTMESH_DAEMON_TOKEN` / `AGENTMESH_RUNTIME_FILE`：显式指向已运行的 Daemon；
- `AGENTMESH_WORKERS_CONFIG`：指定自定义 `workers.json` 路径。

### 方式 B：Streamable HTTP（适合多主 Agent 共享或远程本地工具接入）

```powershell
node <REPO_ROOT>/packages/mcp-server/dist/cli.js --transport http --port 47823 --token "<your-local-secret>"
```

- 仅绑定 `127.0.0.1:47823/mcp`（防 DNS Rebinding + Bearer Token 鉴权）。
- 如需无状态模式可追加 `--stateless`。

---

## 4. 常见外部主 Agent 接入配置

### 4.1 Codex CLI 作为主 Agent（已实机验证 `codex-cli 0.172.0`）

**Stdio 接入（推荐）**：
```powershell
codex mcp add agentmesh --env AGENTMESH_AUTO_START_DAEMON=true -- node <REPO_ROOT>/packages/mcp-server/dist/cli.js
codex mcp list
```

**Streamable HTTP 接入**：
```powershell
$env:AGENTMESH_MCP_TOKEN = "<your-local-secret>"
codex mcp add agentmesh --url http://127.0.0.1:47823/mcp --bearer-token-env-var AGENTMESH_MCP_TOKEN
```

### 4.2 Claude Code 作为主 Agent

**命令行一键添加**：
```powershell
claude mcp add agentmesh -e AGENTMESH_AUTO_START_DAEMON=true -- node <REPO_ROOT>/packages/mcp-server/dist/cli.js
```

**项目级 `.mcp.json`**：
```json
{
  "mcpServers": {
    "agentmesh": {
      "command": "node",
      "args": ["<REPO_ROOT>/packages/mcp-server/dist/cli.js"],
      "env": {
        "AGENTMESH_AUTO_START_DAEMON": "true"
      }
    }
  }
}
```

### 4.3 DeepSeek Harness (DSH) 作为主 Agent

DSH 支持通过以下两种方式作为主大脑连接 AgentMesh MCP Server：

1. **DSH Desktop / CLI MCP 配置**：在 DSH 的 MCP 服务器配置中登记 Stdio 服务器（`command: "node"`，`args: ["<REPO_ROOT>/packages/mcp-server/dist/cli.js"]`，`env: { "AGENTMESH_AUTO_START_DAEMON": "true" }`）或指向已启动的 Streamable HTTP 端点 `http://127.0.0.1:47823/mcp`。
2. **ACP `session/new` 注入 `mcpServers`**：当通过 ACP 会话启动 DSH 时，可在 `session/new` 的 `mcpServers` 数组中直接传入 AgentMesh MCP Server：
   ```json
   {
     "name": "agentmesh",
     "command": "node",
     "args": ["<REPO_ROOT>/packages/mcp-server/dist/cli.js"],
     "env": [{ "name": "AGENTMESH_AUTO_START_DAEMON", "value": "true" }]
   }
   ```

### 4.4 OpenCode / Cursor / 其他标准 MCP 客户端

大多数 MCP 客户端均兼容标准 `mcpServers` JSON 配置：

```json
{
  "mcpServers": {
    "agentmesh": {
      "command": "node",
      "args": ["<REPO_ROOT>/packages/mcp-server/dist/cli.js"],
      "env": {
        "AGENTMESH_AUTO_START_DAEMON": "true"
      }
    }
  }
}
```

---

## 5. 外部主 Agent 推荐编排流程（10 个标准 MCP 工具）

1. **`list_workers_and_quotas`**（`{ "refresh": true }`）：查看全部在线副 Agent（如 `antigravity-worker`、`codex-cli`、`claude-code`、`dsh-desktop`）、实时剩余额度/本地预算以及硬规则过滤结果。
2. **`list_workspaces`** / **`ensure_workspace`**：发现已登记项目或安全地在授权父目录下新建 Git 仓库。
3. **`submit_execution_plan`**：一次性提交单任务或并行 DAG 计划（指定每个节点的 `workerId`、`modelId`、`workspaceId`、`dependsOn`、`verifyCommands`、`budgetCap`）。
   - 默认处于 `manual` 审批模式：工具返回 `pending_approval`，用户在 AgentMesh 桌面托盘端 / Web 面板确认或修改模型后批准。
4. **`get_plan_status`**：轮询紧凑拓扑状态与累计 Token / 费用。
5. **`get_task_result`**：获取结构化交接包（`sessionId`、`changedFiles`、`diffStat`、`diffPreview`、`verifyResults`、`usage`），保护主 Agent 上下文不膨胀。
6. **`continue_task_session`**（按需）：基于 `sessionId` 在同一隔离 Git Worktree 和原会话上下文中多轮返工（例如自动向 Antigravity CLI 传 `--conversation <id>`，向 Claude Code 传 `--resume <id>`，向 Codex 传 `exec resume <thread_id>`）。
7. **`get_task_trace`**（按需）：分页或仅过滤错误查看详细工具调用与思考轨迹。
8. **`merge_task_worktree`**：将验收通过的隔离分支通过 `squash` / `merge` / `keep_branch` 安全合入主分支并清理 Worktree。
9. **`cancel_task_or_plan`**（按需）：中止任务或整张计划并自动回收子进程与 Worktree。

---

## 6. 实测验证脚本

仓库内置了完整的一键实测脚本与自动化集成测试：

```powershell
# 1. 运行自动化角色互换集成测试（Stdio + Streamable HTTP 双通道，外部主 Agent 编排 Antigravity + Codex）
npx vitest run packages/mcp-server/tests/role-reversal.test.ts

# 2. 运行实机验证脚本（含真 Stdio MCP 子进程 + 隔离 CODEX_HOME 下真实 `codex mcp add/list` 验证）
node packages/mcp-server/scripts/verify-external-master-live.mjs
```

> **安全边界**：
> - AgentMesh 所有 HTTP/WS 与 Streamable HTTP MCP 端点严格仅监听 `127.0.0.1` 并要求 Bearer Token；
> - 工作区路径守卫强制拦截 Windows 系统目录、`.ssh`、`.dsh`、`.gemini` 等敏感路径；
> - 验证脚本使用独立临时 `CODEX_HOME` 与临时目录，绝不修改本机用户 `~/.codex` 或读取任何凭据文件。
