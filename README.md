# AgentMesh

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6.svg)](https://www.typescriptlang.org/)
[![Tauri v2](https://img.shields.io/badge/Tauri-v2-FFC131.svg)](https://v2.tauri.app/)
[![MCP](https://img.shields.io/badge/MCP-10%20Standard%20Tools-10B981.svg)](https://modelcontextprotocol.io/)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%20x64-0078D6.svg)](#环境要求)

> **面向 Windows 的可扩展多 AI-Agent 本地编排中枢** —— 用「本地编排中枢 Daemon + 标准 MCP 服务 + Tauri v2 桌面托盘控制中心」三层解耦架构，让主 Agent 实时感知多副 Agent 的剩余额度与能力画像，通过 DAG 依赖编排与 Git Worktree 隔离并行安全协作。

---

## 核心能力

- **Antigravity 主控 DeepSeek Harness（DSH）**：内置 `@agentmesh/dsh-bridge-plugin`（零依赖 Cordis Bridge 主通道）与 `@agentmesh/adapter-dsh`（自动降级至 DSH ACP / Headless 兜底），每次任务的模型选择严格隔离在单次会话中，不污染用户桌面端默认设置。
- **四路实时额度聚合与预算红线**：统一归一化聚合四大来源并实时反馈给主 Agent：
  1. **DeepSeek 官方账号 / DSH 客户端内置额度**（`ctx.deepseekAccount` 与 `.dshw-usage.json` 今日消耗/余额/峰谷提示）；
  2. **DeepSeek 官方 API Key 余额**（可选只读查询 `GET /user/balance`，带 TTL 缓存与异常降级）；
  3. **WorkBuddy 反代渠道**（`dsh-connect-workbuddy` 积分余额、账号池状态、模型积分倍率与夜间折扣时段）；
  4. **本地 SQLite 消耗账本与自定义预算 + 免费模型状态**（按 Worker / Provider / Model 独立统计日/月预算与红线熔断）。
- **能力画像 + 不可绕过硬规则路由**：面板可视化配置模型能力标签（`coding`、`refactor`、`test`、`docs`、`reasoning` 等）、性价比与降级链；Daemon 侧强制校验额度阈值、按任务类型限价、黑名单模型与单任务预算封顶，主 Agent 在合规候选集中自主择优。
- **Git Worktree 隔离并行与安全工作区**：支持白名单项目与授权父目录自动扫描/新建；同一 Git 仓库的并行子任务自动分配独立 `git worktree`，验收后支持 `squash` / `merge` / `keep_branch` 合入与冲突检测；非 Git 目录自动退化为串行锁。
- **DAG 依赖编排、审批闸门与同会话返工**：支持一次提交带 `dependsOn` 拓扑依赖的执行计划（自动环检测）；默认开启 **计划审批模式（`manual`）**，支持在桌面端修改节点模型/工作区后再批准，也可一键切换至 `auto` 自动放行；任务交付紧凑结构化交接包，支持基于 `sessionId` 的同会话多轮返工与按需分页轨迹查询。
- **多副 Agent 横向扩展与主/副角色互换**：内置通用 **ACP 适配器**（`@agentmesh/adapter-acp`）与常见编码 CLI 适配器（`@agentmesh/adapter-cli`：**Claude Code**、**Codex CLI**、**OpenCode**、**Antigravity `agy`**），支持 `~/.agentmesh/workers.json` 声明式加载；任何支持 MCP（Stdio / Streamable HTTP）的 Agent 均可反客为主担任主大脑。
- **Tauri v2 Windows 桌面控制中心**：采用 Obsidian-Graphite 深色精密控制台设计语言，提供四路额度总览与 SVG 消耗趋势图、路由规则与预算配置、工作区与活跃 Worktree 管理、交互式点阵 DAG 图与审批聚光灯、WebSocket 实时执行日志流、系统托盘常驻、无黑窗 Daemon 托管及原生 Windows Toast 审批通知。

---

## 系统架构

```mermaid
flowchart TD
    subgraph MasterLayer["主 Agent 层（支持主/副角色互换）"]
        AGY["Antigravity（原生插件）"]
        EXT["外部主 Agent（DSH / Claude Code / Codex / OpenCode / Cursor）"]
    end

    subgraph MCPLayer["标准 MCP 接入层（@agentmesh/mcp-server）"]
        STDIO["Stdio 传输"]
        HTTP["Streamable HTTP (127.0.0.1:47823/mcp)"]
    end

    subgraph CoreLayer["本地编排中枢（@agentmesh/core-daemon · 127.0.0.1:47821）"]
        Router["能力画像与硬规则路由引擎"]
        DAG["DAG 拓扑调度器与审批闸门 (manual / auto)"]
        WT["工作区白名单与 Git Worktree 隔离引擎"]
        DB["SQLite 状态与预算账本 (node:sqlite)"]
    end

    subgraph UILayer["Windows 桌面控制中心（apps/desktop）"]
        WebUI["React 19 + Vite + Tailwind v4 控制台"]
        Tauri["Tauri v2 托盘壳 + Toast 审批通知 + Daemon 托管"]
    end

    subgraph WorkerLayer["副 Agent 适配层（统一 WorkerAdapter 接口）"]
        DSH["@agentmesh/adapter-dsh (Bridge / ACP / Headless)"]
        ACP["@agentmesh/adapter-acp (通用 ACP JSON-RPC 2.0)"]
        CLI["@agentmesh/adapter-cli (Claude / Codex / OpenCode / Antigravity)"]
    end

    AGY --> STDIO
    EXT --> STDIO
    EXT --> HTTP
    STDIO --> CoreLayer
    HTTP --> CoreLayer
    UILayer <-->|"HTTP + WebSocket (Loopback + Bearer)"| CoreLayer
    CoreLayer --> DSH
    CoreLayer --> ACP
    CoreLayer --> CLI
```

---

## 10 个标准 MCP 工具速查

| # | 工具名 | 核心职责 | 典型使用时机 |
| :-: | :--- | :--- | :--- |
| 1 | `list_workers_and_quotas` | 查询所有在线副 Agent、实时四路额度、本地预算与硬规则过滤结果 | 每次规划或选型前必调 |
| 2 | `list_workspaces` | 列出已登记白名单项目与授权父目录下自动发现的仓库 | 选择目标工作区 |
| 3 | `ensure_workspace` | 在已授权父目录下安全新建子项目目录（可选 `git init`） | 需要新建独立项目目录时 |
| 4 | `submit_execution_plan` | 提交单任务或带 `dependsOn` 依赖关系的 DAG 执行计划 | 下发拆解后的开发/测试任务 |
| 5 | `get_plan_status` | 获取紧凑的计划拓扑状态、各节点进度与累计消耗 | 轮询任务进展（保护主上下文） |
| 6 | `get_task_result` | 获取单节点结构化交接包（摘要、改动文件、Diff 预览、验收输出、费用） | 副 Agent 完成后验收审查 |
| 7 | `continue_task_session` | 基于 `sessionId` 在原会话与原 Worktree 中追加反馈返工 | 验收不通过或测试失败需修复 |
| 8 | `get_task_trace` | 按需分页拉取详细执行轨迹（支持 `onlyErrors` 与工具调用过滤） | 排查报错或深挖执行细节 |
| 9 | `merge_task_worktree` | 将验收通过的隔离分支按 `squash` / `merge` / `keep_branch` 合入并清理 | 验收通过后安全落盘代码 |
| 10 | `cancel_task_or_plan` | 中止单个任务或整个计划并自动回收子进程与 Worktree 资源 | 需求变更、超预算或紧急止损 |

---

## Monorepo 目录总览

```text
agentmesh/
├── apps/
│   └── desktop/                  # React 19 + Vite 6 + Tailwind v4 控制台与 Tauri v2 Windows 托盘壳
├── packages/
│   ├── shared/                   # 共享 Zod Schema、协议常量、DAG 环检测与敏感路径守卫
│   ├── core-daemon/              # 本地编排中枢（node:sqlite、工作区/Worktree、硬规则路由、DAG、HTTP/WS）
│   ├── dsh-bridge-plugin/        # 零依赖 DSH Desktop Cordis Bridge 插件（127.0.0.1 + 随机 Bearer）
│   ├── adapter-dsh/              # DSH WorkerAdapter（Bridge 主通道 + ACP/Headless 降级 + 四路额度聚合）
│   ├── adapter-acp/              # 通用 ACP（Agent Client Protocol）JSON-RPC 2.0 副 Agent 适配器
│   ├── adapter-cli/              # Claude Code / Codex CLI / OpenCode / Antigravity CLI 适配器
│   ├── mcp-server/               # 标准 MCP Server（Stdio + Streamable HTTP，暴露 10 个编排工具）
│   └── agy-plugin/               # Antigravity 原生插件包（plugin.json、Skill、Rules 与安装脚本）
├── design-system/                # Obsidian-Graphite 控制台设计令牌与页面规范
└── docs/                         # 架构蓝图、DSH 集成调研、外部主 Agent MCP 指南与进度文档
```

---

## 快速上手

### 环境要求

- **操作系统**：Windows 10 / 11 x64（PowerShell）
- **Node.js**：`>= 24.0.0`（使用内置 `node:sqlite`，无需原生编译）
- **Bun**：`>= 1.4.0`（Workspace 依赖安装与构建脚本）
- **Git**：`>= 2.40`（用于 `git worktree` 并行隔离）
- **Rustup + MSVC Build Tools**（仅在从源码编译 Tauri v2 Windows 桌面安装包时需要；也可直接在 [Releases](https://github.com/billet-doux-j/agentmesh/releases) 下载预编译安装包）

### 1. 安装依赖、构建与验证

```powershell
git clone https://github.com/billet-doux-j/agentmesh.git
cd agentmesh

# 安装依赖并构建全部 9 个工作区包
bun install
bun run build

# 运行全量类型检查与单元测试（TypeScript + Rust）
bun run typecheck
bun run test
```

### 2. 启动本地编排中枢与控制台

```powershell
# 启动 Core Daemon（默认仅监听 127.0.0.1:47821，并自动托管 Web 监控面板）
node packages/core-daemon/dist/cli.js
```

如需构建并运行原生 Windows 托盘桌面端：

```powershell
# 开发模式启动 Tauri v2 窗口
bun run desktop:dev

# 打包 Windows NSIS 安装包
bun run desktop:build
```

### 3. 安装 Antigravity 插件（可选）

构建完成后运行内置安装脚本（自动备份已有配置，并在 `~/.gemini/config/plugins/agentmesh/` 生成适配本机路径的 `mcp_config.json`）：

```powershell
# 安装或更新插件
node packages/agy-plugin/scripts/install-agy-plugin.mjs

# 一键卸载（自动保留时间戳备份）
node packages/agy-plugin/scripts/install-agy-plugin.mjs --uninstall
```

### 4. 挂载 DSH Bridge 插件（可选，用于增强 DeepSeek Harness 主通道）

若本机安装了 DeepSeek Harness Desktop，可将零依赖 Bridge 插件挂载到 DSH Desktop profile（若未挂载，AgentMesh 会自动降级走 DSH ACP 通道，也可通过 `DSH_INSTALL_DIR` 指定 DSH 安装路径）：

```powershell
# 建议先备份 %USERPROFILE%\.dsh\profiles\desktop\package.json 与 cordis.patch.yml
& "<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add link:<REPO_ROOT>\packages\dsh-bridge-plugin

# 如需卸载回滚
& "<DSH_INSTALL_DIR>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop remove @agentmesh/dsh-bridge-plugin
```

### 5. 外部主 Agent 接入与主/副角色互换

任何支持 MCP 的编码 Agent（**DeepSeek Harness**、**Claude Code**、**Codex CLI**、**OpenCode**、**Cursor** 等）均可通过 Stdio 或 Streamable HTTP 接入 `@agentmesh/mcp-server` 担任主大脑，并通过 `~/.agentmesh/workers.json` 声明式配置任意副 Agent 组合（包括反向调度 Antigravity CLI）。

完整配置示例与实测脚本请参阅：[**外部主 Agent MCP 接入与主/副角色互换指南**](./docs/EXTERNAL_MASTER_MCP_GUIDE.md)。

---

## 安全与隐私声明

AgentMesh 从底层协议到桌面端均按本地零信任边界设计：

- **严格本地回环通信**：Core Daemon（`127.0.0.1:47821`）、DSH Bridge 插件与 Streamable HTTP MCP 端点均强制仅绑定 `127.0.0.1`，拒绝非回环 Origin / Host 请求（防 DNS Rebinding）。
- **随机 Shared Secret 鉴权**：每次启动自动生成高熵本地 Bearer Token 并以最小权限写入运行态文件，所有 HTTP / WebSocket / MCP HTTP 请求均经常量时间比对校验。
- **敏感路径硬拦截**：路径守卫内置不可绕过黑名单，强制拦截盘符根目录、Windows 系统目录、用户主目录根以及 `.ssh`、`.dsh`、`.gemini`、`.credentials.yaml`、`workbuddy-vault` 等敏感路径及 UNC / 路径穿越访问。
- **绝不读取、不存储、不上传外部凭据**：额度探测严格复用 DSH 内部只读服务与公开统计文件，绝不读取外部 Agent 的凭据库或私钥文件；全部状态与账本仅保存在本地 SQLite，无任何遥测与外部上报。

---

## 延伸文档

- [架构蓝图与接口契约 (`docs/ARCHITECTURE_PLAN.md`)](./docs/ARCHITECTURE_PLAN.md)
- [外部主 Agent MCP 接入与角色互换指南 (`docs/EXTERNAL_MASTER_MCP_GUIDE.md`)](./docs/EXTERNAL_MASTER_MCP_GUIDE.md)
- [DeepSeek Harness 集成技术笔记 (`docs/DSH_INTEGRATION_NOTES.md`)](./docs/DSH_INTEGRATION_NOTES.md)
- [项目进度与验收记录 (`docs/PROGRESS.md`)](./docs/PROGRESS.md)

---

## 开源协议与致谢

本项目基于 [MIT License](./LICENSE) 开源。

感谢以下开源生态与协议标准的支持：[Model Context Protocol (MCP)](https://modelcontextprotocol.io/)、[Agent Client Protocol (ACP)](https://agentclientprotocol.com/)、[Tauri v2](https://v2.tauri.app/)、[React](https://react.dev/)、[Tailwind CSS](https://tailwindcss.com/) 与 [DeepSeek Harness](https://github.com/deepseek-ai)。
